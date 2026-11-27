import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import sharp from 'sharp'
import { Context } from '@deepseek-ai/cordis'
import { AttachmentId, type SaveImageAttachment } from '@deepseek-ai/dsh-attachment'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import { SystemPrompt } from '@deepseek-ai/dsh-system-prompt'
import * as NativeToolExecutor from '@deepseek-ai/dsh-tool-executor-native'
import { ToolRuntime, type ToolExecution } from '@deepseek-ai/dsh-tools'
import { NativeRuntime, type DriverPort, type IdentityPort } from '../src/native-runtime.ts'
import type { ClipboardPort } from '../src/child-clipboard.ts'
import { createChildDispatcher } from '../src/child-session-bridge.ts'
import { VirtualDesktopController } from '../src/controller.ts'
import { registerNativeTools } from '../src/native-tools.ts'
import { DiagnosticJournal } from '../src/diagnostic-export.ts'
import { redactText, redactDiagnostics, projectToolReceipt, type RedactionMode } from '../src/redaction.ts'
import { childLaunchArgsSchema, findForbiddenArgReason, isWithinAllowedRoots } from '../src/child-launch.ts'
import { frameSchema, MAX_CLIPBOARD_BYTES, nativeRequestSchema, type DesktopRuntimeState, type DesktopWindow } from '../src/native-contract.ts'
import type { DiagnosticWorker } from '../src/worker-client.ts'
import type { NativeSession } from '../src/native-session.ts'
// @ts-ignore build-only ESM script
import { decodeSourceMap, lookupPosition, symbolizeStack } from '../scripts/symbolize.mjs'
// @ts-ignore build-only ESM script
import { runDeterministicPreviewSoak } from '../scripts/preview-soak-regression.mjs'

async function makePng(width = 640, height = 400): Promise<Buffer> {
  return await sharp({ create: { width, height, channels: 3, background: '#243048' } }).png().toBuffer()
}

function makeRuntimeHarness(opts: {
  png: Buffer
  clipboard?: ClipboardPort
  privacy?: { windowTitleBlacklist?: string[] }
  privacyScanner?: (hwnd: string, pid: number) => Promise<{ complete: boolean; passwordRegions: { x: number; y: number; width: number; height: number }[]; windowTitle?: string; targets?: { name: string; controlType: string; enabled: boolean; bounds: { x: number; y: number; width: number; height: number } }[] }>
  redactionMode?: RedactionMode
  sdkResult?: () => Promise<any>
  childSession?: boolean
}) {
  let sdkCalls = 0
  const driver: DriverPort = {
    listWindows: async () => ({
      windows: [{ windowId: 1n, pid: 42, title: 'App C:\\Users\\Alice\\Work', appName: 'App', bounds: { x: 0, y: 0, width: 640, height: 400 }, isOnScreen: true }],
    }),
    getWindowState: async req => ({
      pid: 42, windowId: 1n, screenshotFrameValid: true, windowBounds: { x: 0, y: 0, width: 640, height: 400 },
      images: [{ mimeType: 'image/png', dataBase64: opts.png.toString('base64') }],
      treeMarkdown: req.includeAccessibilityTree ? 'Edit "C:\\Users\\Alice\\Desktop\\demo.txt"\nButton "Save"' : '',
      truncated: true,
      elements: req.includeAccessibilityTree ? [{ elementIndex: 101n, role: 'Button', depth: 1, label: 'Save', frame: { x: 80, y: 80, w: 100, h: 32 } }] : [],
    }),
    getDesktopState: async () => ({
      isError: false,
      images: [{ mimeType: 'image/png', dataBase64: opts.png.toString('base64') }],
    }),
    callTool: async () => {
      sdkCalls++
      if (opts.sdkResult) return await opts.sdkResult()
      return { isError: false, text: 'ok', rawJson: '{}', images: [], degraded: false }
    },
    shutdown: async () => {},
  }
  const identity: IdentityPort = {
    assertInteractive() {},
    process: () => ({ birth: 'b1', image: 'app.exe', imagePath: 'C:\\Users\\Alice\\Apps\\app.exe' }),
    window: () => ({ x: 0, y: 0, width: 640, height: 400, foreground: '1' }),
    windowShellInfo: () => ({ shellDesktop: false, className: 'AppWnd' }),
    rawTopLevelCount: () => 1,
    acquireLease: () => () => {},
    movePointer() {},
  }
  const runtime = new NativeRuntime(
    {
      frameAgeMs: 60000, maxDimension: 640, imageBytes: 200000,
      privacy: opts.privacy, redactionMode: opts.redactionMode,
    },
    identity,
    () => driver,
    undefined,
    opts.childSession ?? true,
    undefined,
    opts.privacyScanner ?? (async () => ({
      complete: true,
      passwordRegions: [],
      windowTitle: 'App C:\\Users\\Alice\\Work',
      targets: [{ name: 'Save', controlType: 'Button', enabled: true, bounds: { x: 80, y: 80, width: 100, height: 32 } }],
    })),
    opts.clipboard,
  )
  return { runtime, getSdkCalls: () => sdkCalls }
}

test('REQ-1: child clipboard write/read works inside PiP and refuses read before touching clipboard when privacy triggers', async t => {
  const png = await makePng()
  let stored = ''
  let readCalls = 0
  let writeCalls = 0
  let passwordVisible = false
  let windowTitle = 'Notepad'
  const clipboard: ClipboardPort = {
    async readText() {
      readCalls++
      return { hasText: stored.length > 0, text: stored }
    },
    async writeText(text: string) {
      writeCalls++
      stored = text
    },
  }
  const { runtime } = makeRuntimeHarness({
    png,
    clipboard,
    privacy: { windowTitleBlacklist: ['SecretVault'] },
    privacyScanner: async () => ({
      complete: true,
      passwordRegions: passwordVisible ? [{ x: 10, y: 10, width: 120, height: 24 }] : [],
      windowTitle,
    }),
  })
  t.after(() => runtime.pause(true))
  const enabled = await runtime.enable()
  assert.equal(enabled.capabilities.clipboard, true)

  // Write plain text and read it back
  const w1 = await runtime.clipboard({ op: 'write', text: 'SELECT 1; -- 你好', operationId: randomUUID(), expectedEpoch: enabled.epoch })
  assert.equal(w1.outcome, 'ok')
  assert.equal(writeCalls, 1)
  const r1 = await runtime.clipboard({ op: 'read', operationId: randomUUID(), expectedEpoch: enabled.epoch })
  assert.equal(r1.outcome, 'ok')
  assert.equal(r1.text, 'SELECT 1; -- 你好')
  assert.equal(r1.hasText, true)
  assert.equal(readCalls, 1)

  // Write > 2 MiB plain text is rejected by schema before reaching clipboard
  const huge = 'a'.repeat(MAX_CLIPBOARD_BYTES + 1)
  await assert.rejects(runtime.clipboard({ op: 'write', text: huge, operationId: randomUUID(), expectedEpoch: enabled.epoch }), /2 MiB/)
  assert.equal(writeCalls, 1)

  // Password field visible -> refused WITHOUT calling readText()
  passwordVisible = true
  const rPwd = await runtime.clipboard({ op: 'read', operationId: randomUUID(), expectedEpoch: enabled.epoch })
  assert.equal(rPwd.outcome, 'refused')
  assert.equal(rPwd.reason, 'password-field-visible')
  assert.equal(rPwd.text, undefined)
  assert.equal(readCalls, 1, 'clipboard readText must NOT be called when password region is detected')

  // Window title blacklist hit -> refused WITHOUT calling readText()
  passwordVisible = false
  windowTitle = 'SecretVault - Master Key'
  const rTitle = await runtime.clipboard({ op: 'read', operationId: randomUUID(), expectedEpoch: enabled.epoch })
  assert.equal(rTitle.outcome, 'refused')
  assert.equal(rTitle.reason, 'private-window-title')
  assert.equal(rTitle.text, undefined)
  assert.equal(readCalls, 1, 'clipboard readText must NOT be called when title blacklist matches')
})

test('REQ-2: launch args validation rejects shell metacharacters/limits, enforces allowLaunchArgs + launchAllowedRoots, and forwards exact argv array', async () => {
  // Valid args array
  const valid = childLaunchArgsSchema.parse(['--config=prod', 'hello world', 'C:\\Work\\input.csv'])
  assert.deepEqual(valid, ['--config=prod', 'hello world', 'C:\\Work\\input.csv'])

  // Forbidden shell metacharacters & limits
  for (const bad of ['foo & calc', 'a | b', 'a^b', 'a>out.txt', 'a<in.txt', 'a;b', '`whoami`', '$(id)', 'line1\nline2']) {
    assert.ok(findForbiddenArgReason(bad), `expected rejection for ${JSON.stringify(bad)}`)
    assert.throws(() => childLaunchArgsSchema.parse([bad]))
  }
  assert.throws(() => childLaunchArgsSchema.parse(['x'.repeat(513)]), /512/)
  assert.throws(() => childLaunchArgsSchema.parse(['x'.repeat(500), 'x'.repeat(500), 'x'.repeat(500), 'x'.repeat(500), 'x'.repeat(100)]), /2048/)

  // Trusted root check (component-aware)
  assert.equal(isWithinAllowedRoots('C:\\Program Files\\MyApp\\app.exe', ['C:\\Program Files\\MyApp']), true)
  assert.equal(isWithinAllowedRoots('C:\\Program Files\\MyAppEvil\\app.exe', ['C:\\Program Files\\MyApp']), false)

  // Child dispatcher forwards exact args array untouched to ChildLauncher
  let launchedArgs: readonly string[] | undefined
  const state: DesktopRuntimeState = {
    backend: 'windows-attended', isolated: false, status: 'observing', epoch: 1, window: null,
    foregroundAllowed: false, inputMode: 'ask-each-action', lastResult: '',
    capabilities: { windowCapture: true, desktopCapture: true, regionCapture: true, clipboard: true, autonomousTask: false },
  }
  const dispatch = createChildDispatcher(
    { assertSession() {}, assertPid() {} },
    async method => { if (method === 'status') return state; throw new Error('unexpected') },
    async (path, before, verify, args) => { before(); verify(555); launchedArgs = args; return { path, pid: 555, ...(args ? { args: [...args] } : {}) } },
  )
  const receipt = await dispatch(nativeRequestSchema.parse({
    version: 1, id: randomUUID(), method: 'launch',
    payload: { path: 'C:\\Tools\\demo.exe', operationId: randomUUID(), expectedEpoch: 1, args: ['--alpha', 'two words', '3'] },
  }), new AbortController().signal) as { pid: number; args?: string[] }
  assert.equal(receipt.pid, 555)
  assert.deepEqual(launchedArgs, ['--alpha', 'two words', '3'])
  assert.deepEqual(receipt.args, ['--alpha', 'two words', '3'])
})

test('REQ-3, REQ-4, REQ-5: refused receipts expose frameReusable/retryable, includeTree=false returns status=omitted, desktop source returns windowId=null', async t => {
  const png = await makePng()
  const { runtime, getSdkCalls } = makeRuntimeHarness({ png })
  t.after(() => runtime.pause(true))
  await runtime.enable()
  const [win] = await runtime.listWindows()
  await runtime.select(win.id, false)

  // REQ-4: includeTree=false -> accessibility.status === 'omitted' (never 'limited')
  const omittedFrame = await runtime.capture('window', undefined, undefined, false, { includeTree: false })
  assert.equal(omittedFrame.tree, '')
  assert.equal(omittedFrame.accessibility?.status, 'omitted')
  assert.equal(omittedFrame.accessibility?.treeTruncated, false)
  assert.equal(frameSchema.safeParse(omittedFrame).success, true)

  // REQ-3: Pre-dispatch refused returns frameReusable=true, retryable=true and same frameId succeeds on retry!
  const refused = await runtime.execute({
    operationId: randomUUID(),
    frameId: omittedFrame.id,
    epoch: omittedFrame.epoch,
    delivery: 'background',
    action: { type: 'click', x: 99999, y: 99999, button: 'left', count: 1 },
  })
  assert.equal(refused.outcome, 'refused')
  assert.equal(refused.frameReusable, true)
  assert.equal(refused.retryable, true)
  assert.equal(getSdkCalls(), 0)

  const retried = await runtime.execute({
    operationId: randomUUID(),
    frameId: omittedFrame.id,
    epoch: omittedFrame.epoch,
    delivery: 'background',
    action: { type: 'click', x: 100, y: 100, button: 'left', count: 1 },
  })
  assert.equal(retried.outcome, 'delivered')
  assert.equal(retried.frameReusable, false)
  assert.equal(getSdkCalls(), 1)

  // Consumed frame cannot be reused again
  await assert.rejects(runtime.execute({
    operationId: randomUUID(),
    frameId: omittedFrame.id,
    epoch: omittedFrame.epoch,
    delivery: 'background',
    action: { type: 'click', x: 100, y: 100, button: 'left', count: 1 },
  }), /已过期|已用于输入/)

  // REQ-5: source="desktop" returns windowId: null (never ""), and schema rejects ""
  const desktopFrame = await runtime.capture('desktop')
  assert.equal(desktopFrame.source, 'desktop')
  assert.equal(desktopFrame.windowId, null)
  assert.equal(frameSchema.safeParse(desktopFrame).success, true)
  assert.equal(frameSchema.safeParse({ ...desktopFrame, windowId: '' }).success, false)
})

test('REQ-6, REQ-7 & REQ-2 tool surface: deprecated aliases mark receipts, includeDeprecatedTools=false trims tool list, redactionMode fold/none/mask & ZIP always mask', async t => {
  const png = await makePng(32, 32)
  const jpeg = (await sharp(png).jpeg().toBuffer()).toString('base64')

  async function buildToolHost(opts: {
    allowLaunchArgs?: boolean
    launchAllowedRoots?: string[]
    redactionMode?: RedactionMode
    includeDeprecatedTools?: boolean
    fullAccess?: boolean
  }) {
    const ctx = new Context()
    t.after(() => ctx.fiber.dispose())
    await ctx.plugin(SystemPrompt, {})
    await ctx.plugin(ToolRuntime, {})
    await ctx.plugin(NativeToolExecutor)

    const agent = {
      session: { requestHeader: () => undefined },
      options: { provider: 'qa', model: 'vision' },
    } as unknown as NonNullable<ToolExecution['agent']>
    const accessMode = opts.fullAccess === false ? 'workspace-write' : 'danger-full-access'
    ctx.provide('approval', {
      config: { policy: 'never' },
      overrideOf: () => undefined,
      request: async () => 'allowed-once',
    } as unknown as Context['approval'])
    ctx.provide('sandboxPolicy', { resolve: () => ({ mode: accessMode }) } as unknown as Context['sandboxPolicy'])
    ctx.provide('permissionPresets', { current: () => accessMode } as unknown as Context['permissionPresets'])
    ctx.provide('llm', { resolveModelInfo: async () => ({ inputModalities: ['image'] }) } as unknown as Context['llm'])
    ctx.provide('attachments', {
      saveImage: async (input: SaveImageAttachment) => ({
        attachmentId: AttachmentId(createHash('sha256').update(input.data).digest('hex')),
        mediaType: input.mediaType, width: 32, height: 32, bytes: input.data.length,
      }),
    } as unknown as Context['attachments'])

    const connId = randomUUID()
    const winId = randomUUID()
    const frameId = randomUUID()
    const win: DesktopWindow = {
      id: winId, title: 'Editor C:\\Users\\Alice\\Docs\\plan.txt', app: 'editor.exe', pid: 42,
      imagePath: 'C:\\Users\\Alice\\Apps\\editor.exe', x: 0, y: 0, width: 640, height: 400,
    }
    const state: DesktopRuntimeState = {
      backend: 'windows-child-session', isolated: true, connectionId: connId, parentSessionId: 1, childSessionId: 2,
      status: 'enabled', epoch: 2, window: win, foregroundAllowed: false, inputMode: 'ask-each-action',
      lastResult: 'ok', capabilities: { windowCapture: true, desktopCapture: true, regionCapture: true, clipboard: true, autonomousTask: false },
    }
    const launchCalls: Array<{ path: string; args?: readonly string[] }> = []
    const nativeStub = {
      status: async () => state,
      windows: async () => [win],
      launch: async (path: string, operationId: string, _conn: string, _ep: number, _sig: AbortSignal, args?: readonly string[]) => {
        launchCalls.push({ path, args })
        return { operationId, path, pid: 777, outcome: 'started' as const, message: 'ok', ...(args ? { args: [...args] } : {}) }
      },
      capture: async () => ({
        id: frameId, windowId: winId, epoch: 2, capturedAt: Date.now(), width: 32, height: 32,
        mimeType: 'image/jpeg' as const, data: jpeg, source: 'window' as const,
        tree: 'Edit "C:\\Users\\Alice\\Docs\\plan.txt" password=topsecret',
        privacy: { status: 'clear' as const, passwordRegions: 0, configuredRegions: 0, titleMatched: false },
      }),
      execute: async (op: { operationId: string }) => ({
        operationId: op.operationId, outcome: 'delivered' as const, message: 'ok C:\\Users\\Alice\\Docs\\plan.txt', after: null, frameReusable: false,
      }),
      clipboard: async (op: 'read' | 'write', text: string | undefined, operationId: string) => ({
        operationId, op, outcome: 'ok' as const, ...(op === 'read' ? { text: 'hello', hasText: true, byteLength: 5 } : { byteLength: (text ?? '').length }), message: 'ok',
      }),
      previewWindow: () => undefined,
      childSessionHistory: async () => ({ state: 'connected' as const }),
      consumePendingPreviewAutoRestore: () => false,
      beginHostShutdown() {},
      close: async () => {},
    } as unknown as NativeSession
    const worker = { pid: process.pid, start: async () => {}, request: async () => ({ sequence: 1 }), close: async () => {} } as unknown as DiagnosticWorker
    const tasks = {
      routes: async () => [], snapshot: () => null, assertIdle() {}, start: async () => { throw new Error('unused') },
      frame: () => { throw new Error('unused') }, answer: () => { throw new Error('unused') },
      control: async () => state, close: async () => {},
    }
    const controller = new VirtualDesktopController(ctx, worker, nativeStub, tasks, opts)
    registerNativeTools(ctx, controller)

    const callTool = async (name: string, args: Record<string, unknown> = {}) => {
      const { results } = await ctx.tools.execute({
        calls: [{ type: 'tool-call', id: ToolCallId(randomUUID()), name, arguments: JSON.stringify(args) }],
        agent,
        signal: AbortSignal.timeout(10000),
      })
      const result = results[0].result
      const text = result.content.filter(b => b.type === 'text').map(b => b.text).join('\n')
      return { isError: Boolean(result.isError), parsed: text ? JSON.parse(text) : result.structuredContent }
    }
    return { ctx, controller, callTool, launchCalls, frameId }
  }

  // REQ-6: Default includes deprecated aliases and returns deprecated=true, replacement='desktop_execute_action'
  const hostDefault = await buildToolHost({ allowLaunchArgs: false })
  const defaultSchemas = hostDefault.ctx.tools.schemas().filter(s => s.name.startsWith('desktop_'))
  const clickSchema = defaultSchemas.find(s => s.name === 'desktop_click')
  assert.ok(clickSchema?.description.includes('[DEPRECATED'))
  const depRes = await hostDefault.callTool('desktop_click', { frameId: hostDefault.frameId, epoch: 2, x: 10, y: 10 })
  assert.equal(depRes.isError, false)
  assert.equal(depRes.parsed.deprecated, true)
  assert.equal(depRes.parsed.replacement, 'desktop_execute_action')

  // Canonical execute_action does NOT have deprecated
  const canonRes = await hostDefault.callTool('desktop_execute_action', {
    frameId: hostDefault.frameId, epoch: 2, delivery: 'background', action: { type: 'click', x: 10, y: 10 },
  })
  assert.equal(canonRes.isError, false)
  assert.equal(canonRes.parsed.deprecated, undefined)

  // REQ-2: allowLaunchArgs=false blocks args
  const blockedArgs = await hostDefault.callTool('desktop_launch_in_child_session', { path: 'C:\\Tools\\demo.exe', args: ['--flag'] })
  assert.equal(blockedArgs.isError, true)
  assert.equal(blockedArgs.parsed.reason, 'launch-args-disabled')

  // REQ-6: includeDeprecatedTools=false drops the 5 deprecated aliases cleanly
  const hostTrimmed = await buildToolHost({ includeDeprecatedTools: false })
  const trimmedNames = hostTrimmed.ctx.tools.schemas().map(s => s.name)
  assert.equal(trimmedNames.includes('desktop_click'), false)
  assert.equal(trimmedNames.includes('desktop_type_text'), false)
  assert.equal(trimmedNames.includes('desktop_press_key'), false)
  assert.equal(trimmedNames.includes('desktop_scroll'), false)
  assert.equal(trimmedNames.includes('desktop_move_mouse'), false)
  assert.equal(trimmedNames.includes('desktop_execute_action'), true)
  assert.equal(trimmedNames.includes('desktop_click_target'), true)
  assert.equal(trimmedNames.includes('desktop_clipboard'), true)

  // REQ-7: fold mode folds C:\Users\Alice -> %USERPROFILE% while keeping secrets masked
  assert.equal(redactText('C:\\Users\\Alice\\Docs\\plan.txt password=secret', 'fold'), '%USERPROFILE%\\Docs\\plan.txt password=[redacted]')
  assert.equal(redactText('C:\\Users\\Alice\\Docs\\plan.txt password=secret', 'none'), 'C:\\Users\\Alice\\Docs\\plan.txt password=[redacted]')
  assert.equal(redactText('C:\\Users\\Alice\\Docs\\plan.txt password=secret', 'mask'), 'C:\\Users\\[redacted]\\Docs\\plan.txt password=[redacted]')

  const hostFold = await buildToolHost({ redactionMode: 'fold' })
  const foldWindows = await hostFold.callTool('desktop_get_windows')
  assert.equal(foldWindows.isError, false)
  assert.equal(foldWindows.parsed[0].imagePath, '%USERPROFILE%\\Apps\\editor.exe')
  assert.equal(foldWindows.parsed[0].title, 'Editor %USERPROFILE%\\Docs\\plan.txt')

  // REQ-7: none mode works ONLY in danger-full-access; downgrades to mask otherwise
  const hostNoneAllowed = await buildToolHost({ redactionMode: 'none', fullAccess: true })
  const noneAllowedWin = await hostNoneAllowed.callTool('desktop_get_windows')
  assert.equal(noneAllowedWin.parsed[0].imagePath, 'C:\\Users\\Alice\\Apps\\editor.exe')

  const hostNoneDowngraded = await buildToolHost({ redactionMode: 'none', fullAccess: false })
  const noneDowngradedWin = await hostNoneDowngraded.callTool('desktop_get_windows')
  assert.equal(noneDowngradedWin.parsed[0].imagePath, 'C:\\Users\\[redacted]\\Apps\\editor.exe')

  // REQ-7: Exported diagnostic ZIP ALWAYS enforces mask (never contains real username)
  const logRoot = await mkdtemp(join(tmpdir(), 'dsh-req7-zip-'))
  t.after(() => rm(logRoot, { recursive: true, force: true }))
  const journal = new DiagnosticJournal(redactDiagnostics, logRoot)
  journal.record('test', { path: 'C:\\Users\\Alice\\Docs\\secret.txt', password: 'abc' })
  const exported = await journal.export({ userPath: 'C:\\Users\\Alice\\Desktop\\demo.txt' }, 0)
  const zipBytes = await readFile(exported.filePath)
  assert.equal(zipBytes.includes(Buffer.from('Alice')), false, 'diagnostic ZIP must never contain real username')
  assert.equal(zipBytes.includes(Buffer.from('[redacted]')), true)

  // Verify projectToolReceipt in fold mode preserves operational filePath while folding filePathDisplay
  const receipt = projectToolReceipt({ filePath: 'C:\\Users\\Alice\\tmp\\a.jpg', msg: 'C:\\Users\\Alice\\Docs\\a.txt' }, 'fold') as Record<string, string>
  assert.equal(receipt.filePath, 'C:\\Users\\Alice\\tmp\\a.jpg')
  assert.equal(receipt.filePathDisplay, '%USERPROFILE%\\tmp\\a.jpg')
  assert.equal(receipt.msg, '%USERPROFILE%\\Docs\\a.txt')
})

test('REQ-8: symbolizeStack decodes Source Map v3 VLQ mappings back to original TS file and line', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-req8-map-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  // Minimal valid Source Map v3: generated line 1 col 0 -> src/native-runtime.ts line 10 col 4 (0-indexed: source=0, line=9, col=3)
  // VLQ encode: 0 -> A, 0 -> A, 9 -> S (9*2=18 -> 'S'), 3 -> G (3*2=6 -> 'G') => 'AASG'
  const fakeMap = {
    version: 3,
    sources: ['../src/native-runtime.ts'],
    names: ['execute'],
    mappings: 'AASG',
  }
  await writeFile(join(dir, 'native-runtime.js.map'), JSON.stringify(fakeMap), 'utf8')
  const decoded = decodeSourceMap(fakeMap)
  const pos = lookupPosition(decoded, 1, 1)
  assert.deepEqual(pos, { source: 'src/native-runtime.ts', line: 10, column: 4 })

  const sampleStack = 'Error: boom\n    at NativeRuntime.execute (file:///C:/app/lib/native-runtime.js:1:1)'
  const symbolized = await symbolizeStack(sampleStack, dir)
  assert.equal(symbolized.frames.length, 1)
  assert.equal(symbolized.frames[0].original.source, 'src/native-runtime.ts')
  assert.equal(symbolized.frames[0].original.line, 10)
  assert.match(symbolized.text, /src\/native-runtime\.ts:10:4/)
})

test('REQ-9: preview soak regression passes 20 consecutive select_window + 3 reconnects with 100% recovery', { skip: process.platform !== 'win32' }, async () => {
  const report = await runDeterministicPreviewSoak({ selectCycles: 20, reconnectCycles: 3 })
  assert.equal(report.passed, true, JSON.stringify(report))
  assert.equal(report.selectWindowCycles, 20)
  assert.equal(report.epochDelta, 20)
  assert.equal(report.unexpectedDropsDuringSelect, 0)
  assert.equal(report.reconnectCycles, 3)
  assert.equal(report.autoRestoreAttempts, 3)
  assert.equal(report.autoRestoreSuccesses, 3)
  assert.equal(report.autoRestoreRate, 1)
  assert.equal(report.injectedRecoveryRate, 1)
  assert.equal(report.injectedDropsTracked, 3)
  assert.equal(report.droppedCount, 3)
  assert.deepEqual(report.reasonDistribution, { minimized: 1, cloaked: 1, hidden: 1 })
})
