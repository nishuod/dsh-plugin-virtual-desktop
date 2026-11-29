import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import test from 'node:test'
import { hasInteractiveWindowsDesktop } from '../scripts/windows-desktop-tests.mjs'
import { WindowsBackgroundInput, type BackgroundInputPort } from '../src/background-input.ts'
import { NativeRuntime, type DriverPort, type IdentityPort } from '../src/native-runtime.ts'
import { isWindowInFamily, type WindowFamilyPort } from '../src/window-family.ts'

function percentile(values: number[], p: number): number {
  const sorted = [...values].sort((a, b) => a - b)
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))
  return sorted[index]
}

test('F10 benchmark report has valid encoding measurements and enforces desktop budgets where measured', async () => {
  const latestPath = resolve('artifacts/bench/latest.json')
  const raw = await readFile(latestPath)
  const hasBom = raw.length >= 3 && raw[0] === 0xef && raw[1] === 0xbb && raw[2] === 0xbf
  assert.equal(hasBom, false, 'artifacts/bench/latest.json MUST NOT contain a UTF-8 BOM')

  const report = JSON.parse(raw.toString('utf8')) as Record<string, any>
  assert.equal(report.environment?.platform, process.platform)
  assert.ok(Array.isArray(report.measurements) && report.measurements.length >= 2)

  if (!hasInteractiveWindowsDesktop) {
    assert.equal(report.kind, 'synthetic-local-encoding-microbenchmark')
    assert.equal(report.benchmarks, undefined)
    return
  }

  const preInput = report.benchmarks?.preInputFamilyHitTest
  const getWindows = report.benchmarks?.getWindows
  assert.ok(preInput, 'benchmarks.preInputFamilyHitTest must be present')
  assert.ok(getWindows, 'benchmarks.getWindows must be present')
  assert.equal(typeof preInput.p95, 'number')
  assert.equal(typeof preInput.p50, 'number')
  assert.equal(typeof getWindows.p95, 'number')
  assert.equal(typeof getWindows.p50, 'number')

  const tradeoff = String(report.tradeoff ?? '')
  assert.ok(preInput.p95 <= 50 || tradeoff.length > 0, `preInput p95=${preInput.p95}ms > 50ms without tradeoff`)
  assert.ok(getWindows.p95 <= 300 || tradeoff.length > 0, `getWindows p95=${getWindows.p95}ms > 300ms without tradeoff`)
})

test('F10 NativeRuntime.listWindows deduplicates process(pid) and windowShellInfo(hwnd) per call and stays <= 300 ms for 32 windows', async t => {
  let processCalls = 0
  let shellInfoCalls = 0
  const windows = Array.from({ length: 32 }, (_, i) => ({
    windowId: BigInt(1000 + i),
    pid: 500 + (i % 4), // 4 unique PIDs across 32 windows
    title: `App Window ${i}`,
    appName: 'app.exe',
    bounds: { x: 100 + i * 2, y: 100, width: 640, height: 400 },
    isOnScreen: true,
    minimized: false,
  }))
  const identity: IdentityPort = {
    assertInteractive() {},
    process: pid => {
      processCalls++
      return { birth: `b-${pid}`, image: 'app.exe', imagePath: 'C:\\Apps\\app.exe' }
    },
    window: () => ({ x: 100, y: 100, width: 640, height: 400, foreground: '1000' }),
    windowShellInfo: () => {
      shellInfoCalls++
      return { shellDesktop: false, className: 'AppWnd', hasOwner: false, isToolWindow: false, enabled: true }
    },
    rawTopLevelCount: () => windows.length,
    enumVisibleTopLevel: () => windows.map((w, i) => ({
      windowId: w.windowId, pid: w.pid, title: w.title, bounds: w.bounds,
      zOrder: i, hasOwner: false, isToolWindow: false, enabled: true,
    })),
    responsive: () => true,
    acquireLease: () => () => {},
    movePointer() {},
  }
  const driver: DriverPort = {
    listWindows: async () => ({ windows }),
    getWindowState: async () => { throw new Error('unused') },
    getDesktopState: async () => { throw new Error('unused') },
    callTool: async () => { throw new Error('unused') },
    shutdown: async () => {},
  }
  const runtime = new NativeRuntime(
    { frameAgeMs: 60000, maxDimension: 1280, imageBytes: 512000 },
    identity, () => driver, undefined, true,
  )
  t.after(() => runtime.pause(true))
  await runtime.enable()

  const listed = await runtime.listWindows()
  assert.equal(listed.length, 32)
  assert.equal(processCalls, 4, 'identity.process(pid) must be cached per unique PID within listWindows()')
  assert.equal(shellInfoCalls, 32, 'identity.windowShellInfo() must be called once per window, never twice')

  const times: number[] = []
  for (let i = 0; i < 20; i++) {
    const start = performance.now()
    const res = await runtime.listWindows()
    assert.equal(res.length, 32)
    times.push(performance.now() - start)
  }
  const p95 = percentile(times, 95)
  assert.ok(p95 <= 300, `listWindows p95=${p95.toFixed(2)}ms exceeded 300ms`)
})

test('F10 pre-input window-family + hit-test latency p95 <= 50 ms in both family and strict modes', () => {
  const mainHwnd = 100n
  const childHwnd = 101n
  const popupHwnd = 200n
  const siblingHwnd = 300n
  const pid = 4242

  const nodes = new Map<bigint, any>([
    [mainHwnd, { pid, thread: 1, root: mainHwnd, rootOwner: mainHwnd, owner: 0n, bounds: [100, 100, 900, 700] as const, enabled: true }],
    [childHwnd, { pid, thread: 1, root: mainHwnd, rootOwner: mainHwnd, owner: 0n, bounds: [150, 150, 450, 400] as const, enabled: true }],
    [popupHwnd, { pid, thread: 1, root: popupHwnd, rootOwner: mainHwnd, owner: mainHwnd, bounds: [500, 250, 820, 480] as const, enabled: true }],
    [siblingHwnd, { pid, thread: 2, root: siblingHwnd, rootOwner: siblingHwnd, owner: 0n, bounds: [950, 100, 1400, 600] as const, enabled: true }],
  ])

  const port: BackgroundInputPort & WindowFamilyPort = {
    withPerMonitorV2: op => op(),
    sessionOf: () => 2,
    window: hwnd => nodes.get(hwnd),
    isChild: (parent, child) => parent === mainHwnd && child === childHwnd,
    enabledPopup: () => 0n,
    getAncestor: (hwnd, flags) => {
      const n = nodes.get(hwnd)
      if (!n) return 0n
      return flags === 2 ? n.root : n.rootOwner
    },
    getOwner: hwnd => nodes.get(hwnd)?.owner ?? 0n,
    familyTopLevels: () => [popupHwnd],
    focus: () => childHwnd,
    clientPoint: (hwnd, pt) => {
      const n = nodes.get(hwnd)
      if (!n) return undefined
      return { x: pt.x - n.bounds[0], y: pt.y - n.bounds[1], width: n.bounds[2] - n.bounds[0], height: n.bounds[3] - n.bounds[1] }
    },
    childAt: (hwnd, pt) => {
      if (hwnd === mainHwnd) {
        const sx = 100 + pt.x
        const sy = 100 + pt.y
        if (sx >= 150 && sx < 450 && sy >= 150 && sy < 400) return childHwnd
      }
      return hwnd
    },
    hitTest: () => 1,
    scanCode: () => 0x1c,
    withControlState: (_t, op) => op(),
    send: () => 'delivered',
  }

  for (const mode of ['family', 'strict'] as const) {
    const bg = new WindowsBackgroundInput(port, mode)
    const times: number[] = []
    for (let i = -3; i < 30; i++) {
      const start = performance.now()
      assert.equal(isWindowInFamily(port, mainHwnd, pid, childHwnd, mode), true)
      assert.equal(isWindowInFamily(port, mainHwnd, pid, popupHwnd, mode), mode === 'family')
      assert.equal(isWindowInFamily(port, mainHwnd, pid, siblingHwnd, mode), false)
      bg.click(mainHwnd.toString(), pid, 200, 200, 'left', 1)
      const elapsed = performance.now() - start
      if (i >= 0) times.push(elapsed)
    }
    const p95 = percentile(times, 95)
    assert.ok(p95 <= 50, `${mode}-mode pre-input p95=${p95.toFixed(2)}ms exceeded 50ms`)
  }
})
