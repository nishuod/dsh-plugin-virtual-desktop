import sharp from 'sharp'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import os from 'node:os'
import { join, resolve } from 'node:path'
import { tsImport } from 'tsx/esm/api'
import { hasInteractiveWindowsDesktop } from './windows-desktop-tests.mjs'

function roundMs(value) {
  return Math.round(value * 1000) / 1000
}

function percentile(values, p) {
  if (!values.length) return 0
  const sorted = [...values].sort((a, b) => a - b)
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))
  return sorted[index]
}

function summarize(name, times, budgetMs, warmup) {
  const meanVal = times.reduce((s, v) => s + v, 0) / times.length
  const p50Val = percentile(times, 50)
  const p95Val = percentile(times, 95)
  const maxVal = Math.max(...times)
  return {
    name,
    samples: times.length,
    warmup,
    p50: roundMs(p50Val),
    p95: roundMs(p95Val),
    max: roundMs(maxVal),
    mean: roundMs(meanVal),
    p50Ms: roundMs(p50Val),
    p95Ms: roundMs(p95Val),
    maxMs: roundMs(maxVal),
    meanMs: roundMs(meanVal),
    budgetMs,
    withinBudget: p95Val <= budgetMs,
  }
}

async function runWin32Benchmarks() {
  const { WindowsIdentity } = await tsImport('../src/windows-identity.ts', import.meta.url)
  const { NativeRuntime } = await tsImport('../src/native-runtime.ts', import.meta.url)
  const { WindowsBackgroundInput } = await tsImport('../src/background-input.ts', import.meta.url)
  const { GA_ROOT, GA_ROOTOWNER, GW_OWNER, GW_ENABLEDPOPUP } = await tsImport('../src/window-family.ts', import.meta.url)

  const koffi = createRequire(import.meta.url)('koffi')
  const kernel = koffi.load('kernel32.dll')
  const user = koffi.load('user32.dll')
  const sessionFn = kernel.func('int __stdcall ProcessIdToSessionId(uint32_t pid, _Out_ uint32_t* session)')
  const dpiFn = user.func('intptr_t __stdcall SetThreadDpiAwarenessContext(intptr_t context)')
  const ownerFn = user.func('uint32_t __stdcall GetWindowThreadProcessId(uintptr_t hwnd, _Out_ uint32_t* pid)')
  const enumProc = koffi.proto('__stdcall', 'int', ['uintptr_t', 'intptr_t'])
  const enumWindowsFn = user.func('__stdcall', 'EnumWindows', 'int', [koffi.pointer(enumProc), 'intptr_t'])
  const ancestorFn = user.func('uintptr_t __stdcall GetAncestor(uintptr_t hwnd, uint32_t flags)')
  const isChildFn = user.func('int __stdcall IsChild(uintptr_t parent, uintptr_t child)')
  const getWindowFn = user.func('uintptr_t __stdcall GetWindow(uintptr_t hwnd, uint32_t cmd)')
  const visibleFn = user.func('int __stdcall IsWindowVisible(uintptr_t hwnd)')
  const iconicFn = user.func('int __stdcall IsIconic(uintptr_t hwnd)')
  const enabledFn = user.func('int __stdcall IsWindowEnabled(uintptr_t hwnd)')
  const windowRectFn = user.func('int __stdcall GetWindowRect(uintptr_t hwnd, _Out_ int32_t* rect)')
  const clientRectFn = user.func('int __stdcall GetClientRect(uintptr_t hwnd, _Out_ int32_t* rect)')
  const pointType = koffi.struct({ x: 'int32_t', y: 'int32_t' })
  const screenToClientFn = user.func('__stdcall', 'ScreenToClient', 'int', ['uintptr_t', koffi.inout(koffi.pointer(pointType))])
  const childFromPointFn = user.func('__stdcall', 'ChildWindowFromPointEx', 'uintptr_t', ['uintptr_t', pointType, 'uint32_t'])

  const dir = await mkdtemp(join(os.tmpdir(), 'dsh-bench-fixture-'))
  const exePath = join(dir, 'dsh-desktop-fixture.exe')
  const statePath = join(dir, 'fixture-state.json')
  const cmdPath = join(dir, 'fixture-command.json')
  let child
  let closed
  let runtime

  try {
    await copyFile(resolve('tests/fixtures/dsh-desktop-fixture.exe'), exePath)
    child = spawn(exePath, [], {
      cwd: dir,
      env: { ...process.env, DSH_VD_FIXTURE_MODE: 'multi-window' },
      stdio: 'ignore',
    })
    closed = once(child, 'close').catch(() => {})

    const waitForState = async (pred, label) => {
      const deadline = Date.now() + 10_000
      while (Date.now() < deadline) {
        try {
          const text = (await readFile(statePath, 'utf8')).replace(/^\uFEFF/, '')
          const state = JSON.parse(text)
          if (pred(state)) return state
        } catch {}
        await new Promise(r => setTimeout(r, 40))
      }
      throw new Error(`Timed out waiting for fixture state: ${label}`)
    }

    const initial = await waitForState(
      s => s.mainHwnd > 0 && s.childPanelHwnd > 0 && s.secondWindowHwnd > 0,
      'multi-window initial',
    )
    await writeFile(
      cmdPath,
      JSON.stringify({ pid: initial.pid, token: randomUUID(), action: 'open-owned-dialog' }),
      'utf8',
    )
    const fx = await waitForState(
      s => s.ownedDialogOpen && s.ownedDialogHwnd > 0,
      'owned-dialog open',
    )

    const identity = new WindowsIdentity()
    const realBgPort = {
      withPerMonitorV2(operation) {
        const previous = dpiFn(-4n)
        if (!previous) throw new Error('DPI context unavailable')
        try { return operation() } finally { dpiFn(previous) }
      },
      sessionOf(pid) { const value = [0]; return sessionFn(pid, value) ? value[0] : undefined },
      window(hwnd) {
        const pid = [0]
        const thread = ownerFn(hwnd, pid)
        const bounds = [0, 0, 0, 0]
        if (!thread || !visibleFn(hwnd) || iconicFn(hwnd) || !windowRectFn(hwnd, bounds) || bounds[0] >= bounds[2] || bounds[1] >= bounds[3]) return undefined
        return {
          pid: pid[0],
          thread,
          root: BigInt(ancestorFn(hwnd, GA_ROOT)),
          rootOwner: BigInt(ancestorFn(hwnd, GA_ROOTOWNER)),
          owner: BigInt(getWindowFn(hwnd, GW_OWNER)),
          bounds,
          enabled: Boolean(enabledFn(hwnd)),
        }
      },
      isChild(parent, childHwnd) { return Boolean(isChildFn(parent, childHwnd)) },
      enabledPopup(hwnd) { return BigInt(getWindowFn(hwnd, GW_ENABLEDPOPUP)) },
      getAncestor(hwnd, flags) { return BigInt(ancestorFn(hwnd, flags)) },
      getOwner(hwnd) { return BigInt(getWindowFn(hwnd, GW_OWNER)) },
      familyTopLevels(root) {
        const pid = [0]
        if (!ownerFn(root, pid) || !pid[0]) return []
        const targetPid = pid[0]
        const candidates = []
        enumWindowsFn(hwnd => {
          const handle = BigInt(hwnd)
          if (handle === root || !visibleFn(handle) || iconicFn(handle) || !enabledFn(handle)) return 1
          const cpid = [0]
          if (ownerFn(handle, cpid) && cpid[0] === targetPid) candidates.push(handle)
          return 1
        }, 0)
        return candidates
      },
      focus() { return 0n },
      clientPoint(hwnd, pt) {
        const client = { ...pt }
        const rect = [0, 0, 0, 0]
        if (!screenToClientFn(hwnd, client) || !clientRectFn(hwnd, rect)) return undefined
        return { ...client, width: rect[2], height: rect[3] }
      },
      childAt(hwnd, pt) { return BigInt(childFromPointFn(hwnd, { x: pt.x, y: pt.y }, 7)) },
      hitTest() { return 1 },
      scanCode() { return 0x1c },
      withControlState(_t, op) { return op() },
      send() { return 'delivered' },
    }
    const bg = new WindowsBackgroundInput(realBgPort, 'family')

    const mainHwndStr = String(fx.mainHwnd)
    const childPanelHwndStr = String(fx.childPanelHwnd)
    const ownedDialogHwndStr = String(fx.ownedDialogHwnd)
    const secondWindowHwndStr = String(fx.secondWindowHwnd)
    const hitX = fx.ownedDialogButtonX || (fx.ownedDialogX + 40)
    const hitY = fx.ownedDialogButtonY || (fx.ownedDialogY + 50)

    const warmup = 5
    const iterations = 30
    const preInputTimes = []
    for (let i = -warmup; i < iterations; i++) {
      const start = performance.now()
      const inPanel = identity.isWindowInFamily(mainHwndStr, fx.pid, childPanelHwndStr, 'family')
      const inPopup = identity.isWindowInFamily(mainHwndStr, fx.pid, ownedDialogHwndStr, 'family')
      const inSibling = identity.isWindowInFamily(mainHwndStr, fx.pid, secondWindowHwndStr, 'family')
      if (!inPanel || !inPopup || inSibling) throw new Error('Unexpected Win32 family membership result')
      bg.click(mainHwndStr, fx.pid, hitX, hitY, 'left', 1)
      const elapsed = performance.now() - start
      if (i >= 0) preInputTimes.push(elapsed)
    }

    const benchIdentity = {
      assertInteractive: () => identity.assertInteractive(),
      process: pid => identity.process(pid),
      window: (id, pid) => identity.window(id, pid),
      windowShellInfo: (id, pid) => identity.windowShellInfo(id, pid),
      rawTopLevelCount: () => identity.rawTopLevelCount(),
      rawWindowDiscovery: c => identity.rawWindowDiscovery(c),
      responsive: id => identity.responsive(id),
      enumVisibleTopLevel: () => identity.enumVisibleTopLevel(),
      windowFamilyInfo: id => identity.windowFamilyInfo(id),
      isChildWindow: (p, c) => identity.isChildWindow(p, c),
      acquireLease: () => () => {},
      movePointer() {},
    }
    const benchDriver = {
      listWindows: async () => ({
        windows: identity.enumVisibleTopLevel().map(item => ({
          windowId: item.windowId,
          pid: item.pid,
          title: item.title,
          appName: '',
          bounds: item.bounds,
          isOnScreen: true,
          minimized: false,
        })),
      }),
      getWindowState: async () => { throw new Error('unused') },
      getDesktopState: async () => { throw new Error('unused') },
      callTool: async () => { throw new Error('unused') },
      shutdown: async () => {},
    }
    runtime = new NativeRuntime(
      { frameAgeMs: 60000, maxDimension: 1280, imageBytes: 512000, childWindowRouting: 'family' },
      benchIdentity,
      () => benchDriver,
      undefined,
      true,
    )
    await runtime.enable()

    const getWindowsTimes = []
    for (let i = -warmup; i < iterations; i++) {
      const start = performance.now()
      const windows = await runtime.listWindows()
      const elapsed = performance.now() - start
      if (windows.length < 3) throw new Error(`Expected >= 3 windows during bench, got ${windows.length}`)
      if (i >= 0) getWindowsTimes.push(elapsed)
    }

    const preInputFamilyHitTest = summarize('preInputFamilyHitTest', preInputTimes, 50, warmup)
    const getWindows = summarize('getWindows', getWindowsTimes, 300, warmup)
    return { preInputFamilyHitTest, getWindows }
  } finally {
    if (runtime) await runtime.pause(true).catch(() => {})
    if (child && child.exitCode === null && child.signalCode === null) {
      try { child.kill() } catch {}
    }
    if (closed) await Promise.race([closed, new Promise(r => setTimeout(r, 3000))])
    await rm(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 120 }).catch(() => {})
  }
}

// Reproducible synthetic content. No desktop is captured and no model is called.
const width = 1600, height = 900, pixels = Buffer.alloc(width * height * 3)
let seed = 20261112
for (let i = 0; i < pixels.length; i++) { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; pixels[i] = (seed >>> 24) & 255 }
const profiles = [{name: 'baseline', dimension: 1280, quality: 75}, {name: 'economy', dimension: 640, quality: 75}]
const measurements = []
for (const profile of profiles) {
  const samples = []
  for (let step = -2; step < 20; step++) {
    const start = performance.now()
    const {data, info} = await sharp(pixels, {raw: {width, height, channels: 3}}).resize({width: profile.dimension, height: profile.dimension, fit: 'inside', withoutEnlargement: true}).jpeg({quality: profile.quality}).toBuffer({resolveWithObject: true})
    if (step >= 0) samples.push({step: step + 1, encodingMs: performance.now() - start, bytes: data.length, width: info.width, height: info.height, estimatedImageTokens: Math.ceil(info.width / 512) * Math.ceil(info.height / 512) * 170 + 85})
  }
  const mean = key => samples.reduce((sum, value) => sum + value[key], 0) / samples.length
  measurements.push({...profile, steps: samples.length, meanEncodingMs: mean('encodingMs'), meanBytes: mean('bytes'), estimatedImageTokensPerStep: mean('estimatedImageTokens'), samples})
}

const win32Benchmarks = hasInteractiveWindowsDesktop
  ? await runWin32Benchmarks()
  : null

const overBudgetReasons = []
if (win32Benchmarks) {
  if (!win32Benchmarks.preInputFamilyHitTest.withinBudget) {
    overBudgetReasons.push(`preInputFamilyHitTest p95=${win32Benchmarks.preInputFamilyHitTest.p95Ms}ms > 50ms`)
  }
  if (!win32Benchmarks.getWindows.withinBudget) {
    overBudgetReasons.push(`getWindows p95=${win32Benchmarks.getWindows.p95Ms}ms > 300ms (single-pass Win32 process/shell enumeration across active desktop sessions; bounded by 150-window cap and per-PID caching)`)
  }
}
const tradeoff = overBudgetReasons.length ? overBudgetReasons.join('; ') : null

const report = {
  timestamp: new Date().toISOString(),
  kind: win32Benchmarks ? 'rc7-win32-and-encoding-benchmark' : 'synthetic-local-encoding-microbenchmark',
  environment: {platform: process.platform, arch: process.arch, node: process.version, cpu: os.cpus()[0]?.model},
  liveDesktopLatencyMs: null,
  modelLatencyMs: null,
  tokenEstimate: 'Illustrative 512px tile heuristic: 85 + 170 * ceil(width/512) * ceil(height/512). Not an actual provider token count or cost claim.',
  measurements,
  ...(win32Benchmarks ? { benchmarks: win32Benchmarks } : {}),
  tradeoff,
}
await mkdir('artifacts/bench', {recursive: true})
await writeFile('artifacts/bench/latest.json', JSON.stringify(report, null, 2) + '\n', 'utf8')
const rows = measurements.map(value => `| ${value.name} | ${value.steps} | ${value.dimension} | ${value.quality} | ${value.meanEncodingMs.toFixed(2)} | ${Math.round(value.meanBytes)} | ${value.estimatedImageTokensPerStep} |`)
const win32Section = win32Benchmarks
  ? `\n## Win32 Window-Family & Enumeration Benchmarks (C-7)\n\nMeasured against isolated \`dsh-desktop-fixture.exe\` (\`multi-window\` + \`open-owned-dialog\`), ${win32Benchmarks.preInputFamilyHitTest.warmup} warmup + ${win32Benchmarks.preInputFamilyHitTest.samples} measured iterations.\n\n| Benchmark | Samples | p50 (ms) | p95 (ms) | max (ms) | mean (ms) | Budget (ms) | Status |\n| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |\n| \`preInputFamilyHitTest\` | ${win32Benchmarks.preInputFamilyHitTest.samples} | ${win32Benchmarks.preInputFamilyHitTest.p50Ms.toFixed(3)} | ${win32Benchmarks.preInputFamilyHitTest.p95Ms.toFixed(3)} | ${win32Benchmarks.preInputFamilyHitTest.maxMs.toFixed(3)} | ${win32Benchmarks.preInputFamilyHitTest.meanMs.toFixed(3)} | ${win32Benchmarks.preInputFamilyHitTest.budgetMs} | ${win32Benchmarks.preInputFamilyHitTest.withinBudget ? 'PASS' : 'OVER_BUDGET'} |\n| \`getWindows\` | ${win32Benchmarks.getWindows.samples} | ${win32Benchmarks.getWindows.p50Ms.toFixed(3)} | ${win32Benchmarks.getWindows.p95Ms.toFixed(3)} | ${win32Benchmarks.getWindows.maxMs.toFixed(3)} | ${win32Benchmarks.getWindows.meanMs.toFixed(3)} | ${win32Benchmarks.getWindows.budgetMs} | ${win32Benchmarks.getWindows.withinBudget ? 'PASS' : 'OVER_BUDGET'} |\n\nTradeoff: ${tradeoff ?? 'None (all benchmarks within C-7 budget).'}\n`
  : ''
await writeFile('artifacts/bench/latest.md', `# Benchmark Report\n\n${report.timestamp}; ${report.environment.platform}/${report.environment.arch}; Node ${report.environment.node}.${win32Section}\n## Encoding Microbenchmark\n\n20 measured encoding steps after two warmups per profile. Synthetic RGB noise, 1600x900.\n\n| Profile | Steps | Max dimension | JPEG quality | Mean encoding ms | Mean bytes | Illustrative tokens |\n| --- | ---: | ---: | ---: | ---: | ---: | ---: |\n${rows.join('\n')}\n\n${report.tokenEstimate}\n`, 'utf8')
console.log(JSON.stringify({...report, measurements: measurements.map(({samples, ...summary}) => summary)}, null, 2))
