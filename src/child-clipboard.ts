import koffi from 'koffi'
import { MAX_CLIPBOARD_BYTES } from './native-contract.ts'

export interface ClipboardPort {
  readText(): Promise<{ hasText: boolean; text: string }>
  writeText(text: string): Promise<void>
}

const CF_UNICODETEXT = 13
const GMEM_MOVEABLE = 0x0002

function sleepMs(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

/**
 * Windows session-local plain-text clipboard access via Win32 CF_UNICODETEXT.
 * Runs exclusively inside the child-session native worker, so it can only access
 * the child session's window station clipboard (RDP RedirectClipboard stays false).
 */
export class WindowsSessionClipboard implements ClipboardPort {
  private readonly user = koffi.load('user32.dll')
  private readonly kernel = koffi.load('kernel32.dll')
  private readonly openClipboard = this.user.func('int __stdcall OpenClipboard(uintptr_t hwnd)')
  private readonly closeClipboard = this.user.func('int __stdcall CloseClipboard()')
  private readonly emptyClipboard = this.user.func('int __stdcall EmptyClipboard()')
  private readonly isClipboardFormatAvailable = this.user.func('int __stdcall IsClipboardFormatAvailable(uint32_t format)')
  private readonly getClipboardData = this.user.func('void* __stdcall GetClipboardData(uint32_t format)')
  private readonly setClipboardData = this.user.func('void* __stdcall SetClipboardData(uint32_t format, void* hMem)')
  private readonly globalAlloc = this.kernel.func('void* __stdcall GlobalAlloc(uint32_t flags, size_t bytes)')
  private readonly globalFree = this.kernel.func('void* __stdcall GlobalFree(void* hMem)')
  private readonly globalLock = this.kernel.func('void* __stdcall GlobalLock(void* hMem)')
  private readonly globalUnlock = this.kernel.func('int __stdcall GlobalUnlock(void* hMem)')
  private readonly globalSize = this.kernel.func('size_t __stdcall GlobalSize(void* hMem)')

  private async withClipboard<T>(work: () => T): Promise<T> {
    let opened = false
    for (let attempt = 0; attempt < 5; attempt++) {
      if (this.openClipboard(0n)) {
        opened = true
        break
      }
      await sleepMs(20)
    }
    if (!opened) throw new Error('无法打开子会话剪贴板（可能正被子会话内其他窗口占用），请稍后重试')
    try {
      return work()
    } finally {
      this.closeClipboard()
    }
  }

  async readText(): Promise<{ hasText: boolean; text: string }> {
    return await this.withClipboard(() => {
      if (!this.isClipboardFormatAvailable(CF_UNICODETEXT)) {
        return { hasText: false, text: '' }
      }
      const handle = this.getClipboardData(CF_UNICODETEXT)
      if (!handle) return { hasText: false, text: '' }
      const rawBytes = Number(this.globalSize(handle))
      if (!Number.isFinite(rawBytes) || rawBytes <= 0) return { hasText: false, text: '' }
      // UTF-16LE worst case is 2 bytes/char; allow bounded buffer before UTF-8 byte check.
      const maxReadBytes = MAX_CLIPBOARD_BYTES * 2 + 2
      if (rawBytes > maxReadBytes) {
        throw Object.assign(new Error('子会话剪贴板文本超过 2 MiB 上限，已拒绝读取'), { reason: 'clipboard-too-large' })
      }
      const ptr = this.globalLock(handle)
      if (!ptr) throw new Error('无法锁定子会话剪贴板内存')
      try {
        const words = Math.floor(rawBytes / 2)
        const bytes = koffi.decode(ptr, koffi.array('uint8_t', words * 2)) as Uint8Array
        const decoded = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('utf16le')
        const nul = decoded.indexOf('\0')
        const text = nul >= 0 ? decoded.slice(0, nul) : decoded
        if (Buffer.byteLength(text, 'utf8') > MAX_CLIPBOARD_BYTES) {
          throw Object.assign(new Error('子会话剪贴板文本超过 2 MiB 上限，已拒绝读取'), { reason: 'clipboard-too-large' })
        }
        return { hasText: true, text }
      } finally {
        this.globalUnlock(handle)
      }
    })
  }

  async writeText(text: string): Promise<void> {
    if (Buffer.byteLength(text, 'utf8') > MAX_CLIPBOARD_BYTES) {
      throw Object.assign(new Error('剪贴板写入内容超过 2 MiB 纯文本上限'), { reason: 'clipboard-too-large' })
    }
    const payload = Buffer.from(`${text}\0`, 'utf16le')
    await this.withClipboard(() => {
      const hMem = this.globalAlloc(GMEM_MOVEABLE, payload.byteLength)
      if (!hMem) throw new Error('无法为子会话剪贴板分配内存')
      const ptr = this.globalLock(hMem)
      if (!ptr) {
        this.globalFree(hMem)
        throw new Error('无法锁定子会话剪贴板写入缓冲')
      }
      try {
        koffi.encode(ptr, koffi.array('uint8_t', payload.byteLength), payload)
      } catch (error) {
        this.globalUnlock(hMem)
        this.globalFree(hMem)
        throw error
      }
      this.globalUnlock(hMem)
      if (!this.emptyClipboard()) {
        this.globalFree(hMem)
        throw new Error('无法清空子会话剪贴板')
      }
      if (!this.setClipboardData(CF_UNICODETEXT, hMem)) {
        this.globalFree(hMem)
        throw new Error('无法写入子会话纯文本剪贴板')
      }
      // On success, Windows owns hMem; never call GlobalFree on it.
    })
  }
}
