import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import koffi from 'koffi'
import { closedPreview, previewHint, previewStatusSchema, type PreviewRect } from '../src/preview-status.ts'
import { PreviewWindows } from '../src/windows-preview.ts'

test('closedPreview exposes unified hint and optional desktop_open_preview nextToolArgs', () => {
  const disconnected = previewStatusSchema.parse(closedPreview())
  assert.equal(disconnected.mounted, false)
  if (disconnected.mounted) throw new Error('expected closed')
  assert.equal(disconnected.hint, previewHint)
  assert.match(disconnected.hint, /右下角「打开画中画预览」/)
  assert.equal(disconnected.nextTool, 'desktop_get_diagnostics')
  assert.equal(disconnected.nextToolArgs, undefined)

  const connectedClosed = previewStatusSchema.parse(closedPreview('desktop_open_preview'))
  assert.equal(connectedClosed.mounted, false)
  if (connectedClosed.mounted) throw new Error('expected closed')
  assert.equal(connectedClosed.hint, previewHint)
  assert.equal(connectedClosed.nextTool, 'desktop_open_preview')
  assert.deepEqual(connectedClosed.nextToolArgs, {})
})

test('preview reports only the registered owned top-level HWND with visible geometry', () => {
  const binding = { pid: 1234, hwnd: '471001' }
  const rect = { x: -800, y: 20, width: 640, height: 480 }
  let desktopRect: PreviewRect | undefined
  let currentPid = binding.pid
  let reads = 0
  const toggles: boolean[] = []
  const windows = new PreviewWindows({
    isOwnedTopLevel: b => b.pid === currentPid && b.hwnd === binding.hwnd,
    visibleRect: () => { reads++; return desktopRect },
    show: (_hwnd, visible) => { toggles.push(visible) },
  })
  assert.deepEqual(windows.status(), closedPreview())
  assert.deepEqual(windows.status({ ...binding, hwnd: '117' }), closedPreview())
  assert.equal(reads, 0)
  assert.deepEqual(windows.status(binding), closedPreview())
  windows.setVisible(binding, true)
  desktopRect = rect
  assert.deepEqual(windows.status(binding), { mounted: true, hwnd: binding.hwnd, rect })
  windows.setVisible(binding, false)
  assert.deepEqual(toggles, [true, false])
  currentPid++
  assert.deepEqual(windows.status(binding), closedPreview())
  assert.throws(() => windows.setVisible(binding, true), /无法核实/)
  assert.deepEqual(toggles, [true, false])
})

test('multiple bundled builds load windows-preview and run real EnumWindows callbacks without koffi collision', { skip: process.platform !== 'win32' }, async () => {
  const root = resolve('artifacts')
  await mkdir(root, { recursive: true })
  const dir = await mkdtemp(join(root, 'preview-builds-'))
  try {
    const loaders = []
    for (const index of [0, 1]) {
      const outfile = join(dir, `preview-${index}.mjs`)
      await build({
        entryPoints: ['src/windows-preview.ts'],
        outfile,
        bundle: true,
        platform: 'node',
        format: 'esm',
        packages: 'external',
        target: 'node24',
      })
      const mod = await import(pathToFileURL(outfile).href) as typeof import('../src/windows-preview.ts')
      const preview = mod.windowsPreview()
      assert.ok(preview, 'windowsPreview() must initialize on win32')
      loaders.push(preview)
    }

    // Both independent bundles execute real EnumWindows callbacks cleanly for an unowned handle.
    for (const preview of loaders) {
      assert.deepEqual(preview.status({ pid: process.pid, hwnd: '999999999999' }), closedPreview())
    }

    // Independently enumerate top-level windows to cross-check real EnumWindows ownership + rect matching.
    const user = koffi.load('user32.dll')
    const dwm = koffi.load('dwmapi.dll')
    const proto = koffi.proto('__stdcall', 'int', ['uintptr_t', 'intptr_t'])
    const enumWindows = user.func('__stdcall', 'EnumWindows', 'int', [koffi.pointer(proto), 'intptr_t'])
    const getPid = user.func('uint32_t __stdcall GetWindowThreadProcessId(uintptr_t hwnd, _Out_ uint32_t* pid)')
    const isVisible = user.func('int __stdcall IsWindowVisible(uintptr_t hwnd)')
    const isIconic = user.func('int __stdcall IsIconic(uintptr_t hwnd)')
    const getRect = user.func('int __stdcall GetWindowRect(uintptr_t hwnd, _Out_ int32_t* rect)')
    const monitorFromRect = user.func('uintptr_t __stdcall MonitorFromRect(const int32_t* rect, uint32_t flags)')
    const setDpi = user.func('intptr_t __stdcall SetThreadDpiAwarenessContext(intptr_t context)')
    const dwmAttr = dwm.func('int32_t __stdcall DwmGetWindowAttribute(uintptr_t hwnd, uint32_t attribute, _Out_ uint32_t* value, uint32_t size)')

    let sample: { hwnd: string; pid: number; rect: PreviewRect } | undefined
    const saved = setDpi(-4n)
    try {
      enumWindows((hwnd: bigint | number) => {
        if (!isVisible(hwnd) || isIconic(hwnd)) return 1
        const cloaked = [0]
        if (dwmAttr(hwnd, 14, cloaked, 4) !== 0 || cloaked[0]) return 1
        const area = [0, 0, 0, 0]
        if (!getRect(hwnd, area) || !monitorFromRect(area, 0)) return 1
        const [x, y, right, bottom] = area
        const width = right - x
        const height = bottom - y
        if (x <= -30000 || y <= -30000 || width <= 1 || height <= 1) return 1
        const pid = [0]
        if (!getPid(hwnd, pid) || pid[0] <= 0) return 1
        sample = { hwnd: String(hwnd), pid: pid[0], rect: { x, y, width, height } }
        return 0
      }, 0)
    } finally {
      if (saved) setDpi(saved)
    }

    if (sample) {
      for (const preview of loaders) {
        const result = preview.status({ pid: sample.pid, hwnd: sample.hwnd })
        assert.equal(result.mounted, true)
        if (result.mounted) {
          assert.equal(result.hwnd, sample.hwnd)
          assert.equal(typeof result.rect.width, 'number')
          assert.ok(result.rect.width > 1 && result.rect.height > 1)
        }
        // Wrong PID for the same real HWND must still fail closed.
        assert.deepEqual(preview.status({ pid: sample.pid + 1, hwnd: sample.hwnd }), closedPreview())
      }
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

