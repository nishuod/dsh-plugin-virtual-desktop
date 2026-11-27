import koffi from 'koffi'
import { closedPreview, type OwnedPreviewWindow, type PreviewRect, type PreviewStatus, type PreviewUnmountReason } from './preview-status.ts'

export interface PreviewInspectResult {
  status: PreviewStatus
  reason?: PreviewUnmountReason
}

interface PreviewWindowApi {
  isOwnedTopLevel(binding: OwnedPreviewWindow): boolean
  visibleRect(hwnd: string): PreviewRect | undefined
  inspectVisible?(binding: OwnedPreviewWindow): { rect?: PreviewRect; reason?: PreviewUnmountReason }
  show(hwnd: string, visible: boolean): void
}

/** Display-only inspection and show/hide of the broker's exact registered viewer. */
export class PreviewWindows {
  constructor(private readonly api: PreviewWindowApi) {}

  inspect(binding?: OwnedPreviewWindow): PreviewInspectResult {
    if (!binding) return { status: closedPreview(), reason: 'no-binding' }
    if (this.api.inspectVisible) {
      const result = this.api.inspectVisible(binding)
      if (result.rect) return { status: { mounted: true, hwnd: binding.hwnd, rect: result.rect } }
      const reason = result.reason ?? 'hidden'
      return { status: closedPreview(), reason }
    }
    if (!this.api.isOwnedTopLevel(binding)) {
      return { status: closedPreview(), reason: 'not-top-level' }
    }
    const rect = this.api.visibleRect(binding.hwnd)
    if (!rect || !this.api.isOwnedTopLevel(binding)) {
      return { status: closedPreview(), reason: 'hidden' }
    }
    return { status: { mounted: true, hwnd: binding.hwnd, rect } }
  }

  inspectReason(binding?: OwnedPreviewWindow): PreviewUnmountReason | undefined {
    return this.inspect(binding).reason
  }

  status(binding?: OwnedPreviewWindow): PreviewStatus {
    return this.inspect(binding).status
  }

  setVisible(binding: OwnedPreviewWindow, visible: boolean): void {
    if (!this.api.isOwnedTopLevel(binding)) throw new Error('无法核实当前画中画预览窗口')
    this.api.show(binding.hwnd, visible)
  }
}

function loadWindowsApi(): PreviewWindowApi {
  const user = koffi.load('user32.dll')
  const dwm = koffi.load('dwmapi.dll')
  const isWindow = user.func('int __stdcall IsWindow(uintptr_t hwnd)')
  const ancestor = user.func('uintptr_t __stdcall GetAncestor(uintptr_t hwnd, uint32_t flags)')
  const windowPid = user.func('uint32_t __stdcall GetWindowThreadProcessId(uintptr_t hwnd, _Out_ uint32_t* pid)')
  const isVisible = user.func('int __stdcall IsWindowVisible(uintptr_t hwnd)')
  const isMinimized = user.func('int __stdcall IsIconic(uintptr_t hwnd)')
  const windowPlacement = user.func('int __stdcall GetWindowPlacement(uintptr_t hwnd, _Inout_ uint32_t* placement)')
  const windowRect = user.func('int __stdcall GetWindowRect(uintptr_t hwnd, _Out_ int32_t* rect)')
  const monitorFromRect = user.func('uintptr_t __stdcall MonitorFromRect(const int32_t* rect, uint32_t flags)')
  const dpiContext = user.func('intptr_t __stdcall SetThreadDpiAwarenessContext(intptr_t context)')
  const attribute = dwm.func('int32_t __stdcall DwmGetWindowAttribute(uintptr_t hwnd, uint32_t attribute, _Out_ uint32_t* value, uint32_t size)')
  const showWindow = user.func('int __stdcall ShowWindowAsync(uintptr_t hwnd, int command)')
  const position = user.func('int __stdcall SetWindowPos(uintptr_t hwnd, uintptr_t insertAfter, int x, int y, int cx, int cy, uint32_t flags)')

  // VD-08/VD-09: Direct O(1) HWND verification avoids transient EnumWindows callback misses
  // and surfaces exact diagnostic reasons whenever a preview stops being mounted.
  function verifyOwnedTopLevel(binding: OwnedPreviewWindow): PreviewUnmountReason | undefined {
    const hwnd = BigInt(binding.hwnd)
    if (!isWindow(hwnd)) return 'window-missing'
    if (BigInt(ancestor(hwnd, 2)) !== hwnd) return 'not-top-level'
    const pid = [0]
    if (!windowPid(hwnd, pid) || pid[0] !== binding.pid) return 'owner-mismatch'
    return undefined
  }

  function inspectRect(value: string): { rect?: PreviewRect; reason?: PreviewUnmountReason } {
    const hwnd = BigInt(value)
    const saved = dpiContext(-4n) // PER_MONITOR_AWARE_V2
    if (!saved) return { reason: 'dpi-error' }
    try {
      if (!isVisible(hwnd)) return { reason: 'hidden' }
      if (isMinimized(hwnd)) return { reason: 'minimized' }
      const placement = [44, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]
      if (windowPlacement(hwnd, placement) && placement[2] === 2) return { reason: 'minimized' } // SW_SHOWMINIMIZED
      const cloaked = [0]
      if (attribute(hwnd, 14, cloaked, 4) !== 0 || cloaked[0]) return { reason: 'cloaked' }
      const area = [0, 0, 0, 0]
      if (!windowRect(hwnd, area)) return { reason: 'invalid-rect' }
      if (!monitorFromRect(area, 0)) return { reason: 'off-monitor' }
      const [x, y, right, bottom] = area
      const width = right - x, height = bottom - y
      if (x <= -30000 || y <= -30000 || width <= 1 || height <= 1) return { reason: 'invalid-rect' }
      if (width <= 240 && height <= 60) return { reason: 'minimized' } // Iconic titlebar transition rect
      if (!isVisible(hwnd)) return { reason: 'hidden' }
      if (isMinimized(hwnd)) return { reason: 'minimized' }
      return { rect: { x, y, width, height } }
    } finally { dpiContext(saved) }
  }

  return {
    isOwnedTopLevel(binding) {
      return verifyOwnedTopLevel(binding) === undefined
    },
    visibleRect(value) {
      return inspectRect(value).rect
    },
    inspectVisible(binding) {
      const ownerError = verifyOwnedTopLevel(binding)
      if (ownerError) return { reason: ownerError }
      const inspected = inspectRect(binding.hwnd)
      if (!inspected.rect) return inspected
      const recheck = verifyOwnedTopLevel(binding)
      if (recheck) return { reason: recheck }
      return inspected
    },
    show(value, visible) {
      const hwnd = BigInt(value)
      const minimized = Boolean(isMinimized(hwnd))
      if (!visible) {
        if (!showWindow(hwnd, 0)) throw new Error('Windows 无法隐藏画中画预览')
        return
      }
      if (minimized) {
        // Restore a minimized preview to its full normal placement without racing SWP_NOSIZE.
        if (!showWindow(hwnd, 9)) throw new Error('Windows 无法恢复已最小化的画中画预览')
        return
      }
      if (!showWindow(hwnd, 4)) throw new Error('Windows 无法显示画中画预览')
      // HWND_TOP, without moving, resizing or activating. Async across UI threads.
      position(hwnd, 0, 0, 0, 0, 0, 0x0001 | 0x0002 | 0x0010 | 0x0040 | 0x4000)
    },
  }
}

let windows: PreviewWindows | undefined
export function windowsPreview(): PreviewWindows | undefined {
  if (process.platform !== 'win32') return undefined
  return windows ??= new PreviewWindows(loadWindowsApi())
}
