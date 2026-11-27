import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import test from 'node:test'
import sharp from 'sharp'
import { z } from 'zod'
import { Context } from '@deepseek-ai/cordis'
import { AttachmentId, type SaveImageAttachment } from '@deepseek-ai/dsh-attachment'
import ComputerUseRegistry from '@deepseek-ai/dsh-computer-use'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import { SystemPrompt } from '@deepseek-ai/dsh-system-prompt'
import * as NativeToolExecutor from '@deepseek-ai/dsh-tool-executor-native'
import { ToolRuntime, type ToolExecution } from '@deepseek-ai/dsh-tools'
import * as builtPlugin from '../lib/index.js'
import { Config, VirtualDesktopController } from '../src/index.ts'
import * as contract from '../src/native-contract.ts'
import { NativeRuntime, type DriverPort, type IdentityPort } from '../src/native-runtime.ts'
import { registerNativeTools } from '../src/native-tools.ts'
import type { NativeSession } from '../src/native-session.ts'
import type { DiagnosticWorker } from '../src/worker-client.ts'
import type { RedactionMode } from '../src/redaction.ts'

const GOLDEN_PATH = resolve('tests/golden/contract-snapshot.json')

function sortDeep(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortDeep)
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>
    return Object.fromEntries(Object.keys(record).sort().map(k => [k, sortDeep(record[k])]))
  }
  return value
}

async function extractLiveToolSchemas(opts: Record<string, unknown> = {}) {
  const ctx = new Context()
  try {
    await ctx.plugin(SystemPrompt, {})
    await ctx.plugin(ToolRuntime, {})
    await ctx.plugin(NativeToolExecutor)
    await ctx.plugin(ComputerUseRegistry)
    await ctx.plugin(builtPlugin, opts)
    return ctx.tools
      .schemas()
      .filter(s => s.name.startsWith('desktop_'))
      .sort((a, b) => a.name.localeCompare(b.name))
  } finally {
    await ctx.fiber.dispose()
  }
}

async function loadGoldenSnapshot() {
  const raw = await readFile(GOLDEN_PATH)
  const hasBom = raw.length >= 3 && raw[0] === 0xef && raw[1] === 0xbb && raw[2] === 0xbf
  assert.equal(hasBom, false, 'tests/golden/contract-snapshot.json MUST be UTF-8 without BOM')
  return JSON.parse(raw.toString('utf8')) as Record<string, any>
}

test('F9 golden snapshot: 27/22 tools, per-tool schemas, Config defaults, and native-contract schemas match frozen snapshot', async () => {
  const golden = await loadGoldenSnapshot()

  const allTools = await extractLiveToolSchemas({})
  const nonDepTools = await extractLiveToolSchemas({ includeDeprecatedTools: false })
  const liveToolNames = allTools.map(t => t.name)
  const liveNonDepNames = nonDepTools.map(t => t.name)
  const liveToolParams = Object.fromEntries(allTools.map(t => [t.name, sortDeep((t as any).parameters)]))

  assert.deepEqual(liveToolNames, golden.tools.all)
  assert.deepEqual(liveNonDepNames, golden.tools.nonDeprecated)
  assert.deepEqual(liveToolParams, golden.tools.parameters)

  const dict = (Config as unknown as { dict: Record<string, any> }).dict
  const liveConfigShape = Object.fromEntries(
    Object.keys(dict)
      .sort()
      .map(k => {
        const s = dict[k]
        const values = s.type === 'union' && Array.isArray(s.list) ? s.list.map((x: any) => x.value) : undefined
        return [k, sortDeep({ type: s.type, default: s.meta?.default, ...(values ? { values } : {}) })]
      }),
  )
  assert.deepEqual(sortDeep(Config({})), golden.config.defaults)
  assert.deepEqual(liveConfigShape, golden.config.shape)

  const liveSchemas = {
    receiptSchema: sortDeep(z.toJSONSchema(contract.receiptSchema, { target: 'draft-7', io: 'output' })),
    frameSchema: sortDeep(z.toJSONSchema(contract.frameSchema, { target: 'draft-7', io: 'output' })),
    windowSchema: sortDeep(z.toJSONSchema(contract.windowSchema, { target: 'draft-7', io: 'output' })),
    runtimeStateSchema: sortDeep(z.toJSONSchema(contract.runtimeStateSchema, { target: 'draft-7', io: 'output' })),
    windowControlRequestSchema: sortDeep(z.toJSONSchema(contract.windowControlRequestSchema, { target: 'draft-7', io: 'input' })),
    windowControlResultSchema: sortDeep(z.toJSONSchema(contract.windowControlResultSchema, { target: 'draft-7', io: 'output' })),
    clipboardRequestSchema: sortDeep(z.toJSONSchema(contract.clipboardRequestSchema, { target: 'draft-7', io: 'input' })),
    clipboardResultSchema: sortDeep(z.toJSONSchema(contract.clipboardResultSchema, { target: 'draft-7', io: 'output' })),
    nativeRestoreResultSchema: sortDeep(z.toJSONSchema(contract.nativeRestoreResultSchema, { target: 'draft-7', io: 'output' })),
    restoreWindowResultSchema: sortDeep(z.toJSONSchema(contract.restoreWindowResultSchema, { target: 'draft-7', io: 'output' })),
    nativeRequestSchema: sortDeep(z.toJSONSchema(contract.nativeRequestSchema, { target: 'draft-7', io: 'input' })),
    nativeReplySchema: sortDeep(z.toJSONSchema(contract.nativeReplySchema, { target: 'draft-7', io: 'output' })),
  }
  assert.deepEqual(liveSchemas, golden.schemas)

  // Verify specific frozen rc.4-rc.6 schema invariants inside frameSchema
  const frameDefs = liveSchemas.frameSchema as any
  assert.deepEqual(frameDefs.properties.accessibility.properties.status.enum, ['available', 'limited', 'unavailable', 'omitted'])
  const suggestedBranches = (frameDefs.properties.accessibility.properties.suggestedTargets.items.oneOf ?? frameDefs.properties.accessibility.properties.suggestedTargets.items.anyOf) as any[]
  const visualBranch = suggestedBranches.find(b => b.properties?.basis?.const === 'visual')
  assert.ok(visualBranch, 'suggestedTargets visual branch must exist')
  assert.equal(visualBranch.properties.stable.const, true, 'visual branch must require stable: true')
})

test('F9 runtime invariants: delivered/refused/unknown receipts, operationId dedup, omitted tree, desktop windowId: null, and releaseLease', async t => {
  const golden = await loadGoldenSnapshot()
  const png = await sharp({ create: { width: 640, height: 400, channels: 3, background: '#203040' } }).png().toBuffer()
  let sdkCalls = 0
  let failPostDispatch = false
  let leaseAcquired = 0
  let leaseReleased = 0
  const bounds = { x: 0, y: 0, width: 640, height: 400 }

  const driver: DriverPort = {
    listWindows: async () => ({
      windows: [{ windowId: 1n, pid: 42, title: 'App', appName: 'App', bounds, isOnScreen: true }],
    }),
    getWindowState: async req => ({
      pid: 42, windowId: 1n, screenshotFrameValid: true, windowBounds: bounds,
      images: [{ mimeType: 'image/png', dataBase64: png.toString('base64') }],
      treeMarkdown: req.includeAccessibilityTree ? 'Button "Save"' : '',
      elements: req.includeAccessibilityTree ? [{ elementIndex: 101n, role: 'Button', depth: 1, label: 'Save', frame: { x: 80, y: 80, w: 100, h: 32 } }] : [],
    }),
    getDesktopState: async () => ({
      isError: false, text: '', rawJson: '{}',
      images: [{ mimeType: 'image/png', dataBase64: png.toString('base64') }],
    }),
    callTool: async () => {
      sdkCalls++
      if (failPostDispatch) {
        return { isError: true, errorCode: 'POST_DISPATCH_TIMEOUT', text: 'uncertain', rawJson: '{}', images: [], degraded: false }
      }
      return { isError: false, text: 'ok', rawJson: '{}', images: [], degraded: false }
    },
    shutdown: async () => {},
  }
  const identity: IdentityPort = {
    assertInteractive() {},
    process: () => ({ birth: 'b1', image: 'app.exe' }),
    window: () => ({ ...bounds, foreground: '1' }),
    windowShellInfo: () => ({ shellDesktop: false, className: 'AppWnd' }),
    rawTopLevelCount: () => 1,
    acquireLease: () => {
      leaseAcquired++
      return () => { leaseReleased++ }
    },
    movePointer() {},
  }
  const runtime = new NativeRuntime(
    { frameAgeMs: 60000, maxDimension: 640, imageBytes: 200000 },
    identity, () => driver, undefined, true, undefined,
    async () => ({
      complete: true, passwordRegions: [], windowTitle: 'App',
      targets: [{ name: 'Save', controlType: 'Button', enabled: true, bounds: { x: 80, y: 80, width: 100, height: 32 } }],
    }),
  )
  t.after(async () => {
    await runtime.pause(true)
  })

  await runtime.enable()
  const [win] = await runtime.listWindows()
  await runtime.select(win.id, false)
  assert.equal(leaseAcquired, 1)

  // 1. includeTree: false -> accessibility.status === 'omitted'
  const omitted = await runtime.capture('window', undefined, undefined, false, { includeTree: false })
  assert.equal(omitted.tree, golden.runtimeInvariants.omittedTreeFrame.tree)
  assert.equal(omitted.accessibility?.status, golden.runtimeInvariants.omittedTreeFrame.accessibilityStatus)
  assert.equal(omitted.accessibility?.treeTruncated, golden.runtimeInvariants.omittedTreeFrame.treeTruncated)

  // 2. Pre-dispatch refused -> frameReusable: true, retryable: true, frame.used reset
  const refused = await runtime.execute({
    operationId: randomUUID(), frameId: omitted.id, epoch: omitted.epoch, delivery: 'background',
    action: { type: 'click', x: 9999, y: 9999, button: 'left', count: 1 },
  })
  assert.equal(refused.outcome, golden.runtimeInvariants.preDispatchRefusedReceipt.outcome)
  assert.equal(refused.frameReusable, golden.runtimeInvariants.preDispatchRefusedReceipt.frameReusable)
  assert.equal(refused.retryable, golden.runtimeInvariants.preDispatchRefusedReceipt.retryable)
  assert.equal(refused.after, golden.runtimeInvariants.preDispatchRefusedReceipt.after)
  assert.equal(sdkCalls, 0)

  // 3. Same frameId succeeds on retry -> delivered receipt keys match snapshot
  const opId = randomUUID()
  const okOp = {
    operationId: opId, frameId: omitted.id, epoch: omitted.epoch, delivery: 'background',
    action: { type: 'click', x: 100, y: 100, button: 'left', count: 1 },
  }
  const delivered = await runtime.execute(okOp)
  assert.equal(delivered.outcome, 'delivered')
  assert.equal(delivered.frameReusable, false)
  assert.deepEqual(Object.keys(delivered).sort(), golden.runtimeInvariants.deliveredReceiptKeys)
  assert.equal(sdkCalls, 1)

  // 4. operationId dedup returns cached receipt (after: null) without extra dispatch, mismatch throws
  const replay = await runtime.execute(okOp)
  assert.equal(replay.outcome, 'delivered')
  assert.equal(replay.after, null)
  assert.equal(sdkCalls, 1)
  await assert.rejects(
    runtime.execute({ ...okOp, action: { type: 'click', x: 101, y: 100, button: 'left', count: 1 } }),
    /operationId 已用于不同动作/,
  )

  // 5. Post-dispatch unknown -> frameReusable: false, retryable: false, frame NOT reusable
  const frame2 = await runtime.capture()
  failPostDispatch = true
  const unknown = await runtime.execute({
    operationId: randomUUID(), frameId: frame2.id, epoch: frame2.epoch, delivery: 'background',
    action: { type: 'click', x: 100, y: 100, button: 'left', count: 1 },
  })
  assert.equal(unknown.outcome, golden.runtimeInvariants.postDispatchUnknownReceipt.outcome)
  assert.equal(unknown.frameReusable, golden.runtimeInvariants.postDispatchUnknownReceipt.frameReusable)
  assert.equal(unknown.retryable, golden.runtimeInvariants.postDispatchUnknownReceipt.retryable)
  assert.equal(unknown.after, golden.runtimeInvariants.postDispatchUnknownReceipt.after)
  await assert.rejects(
    runtime.execute({
      operationId: randomUUID(), frameId: frame2.id, epoch: frame2.epoch, delivery: 'background',
      action: { type: 'click', x: 100, y: 100, button: 'left', count: 1 },
    }),
    /已过期|已用于输入/,
  )

  // 6. source: 'desktop' -> windowId: null and execute() refuses
  const desktopFrame = await runtime.capture('desktop')
  assert.equal(desktopFrame.source, golden.runtimeInvariants.desktopObservationFrame.source)
  assert.equal(desktopFrame.windowId, golden.runtimeInvariants.desktopObservationFrame.windowId)
  await assert.rejects(
    runtime.execute({
      operationId: randomUUID(), frameId: desktopFrame.id, epoch: desktopFrame.epoch, delivery: 'background',
      action: { type: 'click', x: 100, y: 100, button: 'left', count: 1 },
    }),
    /已过期|被替换|已用于输入/,
  )

  // 7. pause(true) releases lease
  await runtime.pause(true)
  assert.equal(leaseReleased, 1)
})

test('F9 single execute() entry point and redactionMode downgrade across all 7 action tools', async t => {
  const golden = await loadGoldenSnapshot()
  const source = await readFile(join(resolve('src'), 'native-tools.ts'), 'utf8')

  // Static structural check: service.executeApproved appears ONLY once in src/native-tools.ts (inside execute())
  const executeApprovedCalls = source.match(/service\.executeApproved\s*\(/g) ?? []
  assert.equal(executeApprovedCalls.length, 1, 'service.executeApproved must only be called inside execute()')

  // Runtime proof: all 7 action tools route through execute() -> service.executeApproved()
  const png = await sharp({ create: { width: 32, height: 32, channels: 3, background: '#112233' } }).png().toBuffer()
  const jpeg = (await sharp(png).jpeg().toBuffer()).toString('base64')
  const connId = randomUUID()
  const winId = randomUUID()
  const frameId = randomUUID()

  const buildHost = async (redactionMode: RedactionMode, fullAccess: boolean, childSession = true) => {
    const ctx = new Context()
    t.after(() => ctx.fiber.dispose())
    await ctx.plugin(SystemPrompt, {})
    await ctx.plugin(ToolRuntime, {})
    await ctx.plugin(NativeToolExecutor)

    const accessMode = fullAccess ? 'danger-full-access' : 'workspace-write'
    ctx.provide('approval', { config: { policy: fullAccess ? 'never' : 'on-request' }, overrideOf: () => undefined, request: async () => 'allowed-once' } as any)
    ctx.provide('sandboxPolicy', { resolve: () => ({ mode: accessMode }) } as any)
    ctx.provide('permissionPresets', { current: () => accessMode } as any)
    ctx.provide('llm', { resolveModelInfo: async () => ({ inputModalities: ['image'] }) } as any)
    ctx.provide('attachments', {
      saveImage: async (input: SaveImageAttachment) => ({
        attachmentId: AttachmentId(createHash('sha256').update(input.data).digest('hex')),
        mediaType: input.mediaType, width: 32, height: 32, bytes: input.data.length,
      }),
    } as any)

    const win: contract.DesktopWindow = {
      id: winId, title: 'App C:\\Users\\Alice\\Work', app: 'app.exe', pid: 42,
      imagePath: 'C:\\Users\\Alice\\Apps\\app.exe', x: 0, y: 0, width: 640, height: 400,
    }
    const state: contract.DesktopRuntimeState = {
      backend: childSession ? 'windows-child-session' : 'windows-attended',
      isolated: childSession,
      ...(childSession ? { connectionId: connId, parentSessionId: 1, childSessionId: 2 } : {}),
      status: 'enabled', epoch: 2, window: win, foregroundAllowed: !childSession, inputMode: 'ask-each-action',
      lastResult: 'ok', capabilities: { windowCapture: true, desktopCapture: true, regionCapture: true, clipboard: childSession, autonomousTask: false },
    }
    const executedOps: Array<{ actionType: string }> = []
    const nativeStub = {
      status: async () => state,
      windows: async () => [win],
      capture: async () => ({
        id: frameId, windowId: winId, epoch: 2, capturedAt: Date.now(), width: 32, height: 32,
        mimeType: 'image/jpeg' as const, data: jpeg, source: 'window' as const, tree: '',
        accessibility: {
          status: 'available' as const, scope: 'window' as const, treeTruncated: false, guidance: 'ok',
          suggestedTargets: [{ id: 'uia-0', name: 'Save', controlType: 'Button', basis: 'uia-bounds' as const, bbox: { x: 4, y: 4, width: 10, height: 10 }, crop: { x: 4, y: 4, width: 10, height: 10 } }],
        },
        privacy: { status: 'clear' as const, passwordRegions: 0, configuredRegions: 0, titleMatched: false },
      }),
      execute: async (op: contract.DesktopOperation) => {
        executedOps.push({ actionType: op.action.type })
        return {
          operationId: op.operationId,
          outcome: 'delivered' as const,
          message: 'ok C:\\Users\\Alice\\out.txt',
          after: null,
          frameReusable: false,
          coordinates: 'screenshot-pixels' as const,
          sourceScale: { rawWidth: 640, rawHeight: 400, width: 32, height: 32 },
          sourcePoint: { x: 10, y: 10 },
          effectivePoint: { x: 10, y: 10 },
          effectivePointSpace: 'physical-screen-pixels' as const,
          delivery: { kind: 'WM_MOUSE_MESSAGES' as const, command: null },
          evidence: [{ channel: 'coordinates' as const, result: 'ok' }],
        }
      },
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
    const controller = new VirtualDesktopController(ctx, worker, nativeStub, tasks, { redactionMode })
    registerNativeTools(ctx, controller)

    const agent = { session: { requestHeader: () => undefined }, options: { provider: 'qa', model: 'vision' } } as unknown as NonNullable<ToolExecution['agent']>
    const callTool = async (name: string, args: Record<string, unknown>) => {
      const { results } = await ctx.tools.execute({
        calls: [{ type: 'tool-call', id: ToolCallId(randomUUID()), name, arguments: JSON.stringify(args) }],
        agent, signal: AbortSignal.timeout(10000),
      })
      const r = results[0].result
      const text = r.content.filter(b => b.type === 'text').map(b => b.text).join('\n')
      return { isError: Boolean(r.isError), parsed: text ? JSON.parse(text) : r.structuredContent }
    }
    return { callTool, executedOps }
  }

  const host = await buildHost('none', false, true)
  const attendedHost = await buildHost('none', false, false)
  const calls: Array<[string, Record<string, unknown>, typeof host]> = [
    ['desktop_execute_action', { frameId, epoch: 2, delivery: 'background', action: { type: 'click', x: 10, y: 10 } }, host],
    ['desktop_click_target', { frameId, epoch: 2, target: { id: 'uia-0' } }, host],
    ['desktop_click', { frameId, epoch: 2, x: 10, y: 10 }, host],
    ['desktop_move_mouse', { frameId, epoch: 2, x: 10, y: 10 }, attendedHost],
    ['desktop_type_text', { frameId, epoch: 2, x: 10, y: 10, text: 'hi' }, host],
    ['desktop_press_key', { frameId, epoch: 2, x: 10, y: 10, key: 'enter' }, host],
    ['desktop_scroll', { frameId, epoch: 2, x: 10, y: 10, direction: 'down' }, host],
  ]
  assert.deepEqual(calls.map(([name]) => name).sort(), golden.runtimeInvariants.actionToolsThroughExecute)

  for (const [name, args, targetHost] of calls) {
    const res = await targetHost.callTool(name, args)
    assert.equal(res.isError, false, `${name} failed: ${JSON.stringify(res)}`)
    // redactionMode: 'none' MUST downgrade to 'mask' outside danger-full-access
    assert.match(res.parsed.message, /C:\\Users\\\[redacted\]\\out\.txt/)
    assert.doesNotMatch(res.parsed.message, /Alice/)
    if (name !== 'desktop_execute_action' && name !== 'desktop_click_target') {
      assert.deepEqual(Object.keys(res.parsed).sort(), golden.runtimeInvariants.deprecatedAliasReceiptKeys)
      assert.equal(res.parsed.deprecated, true)
      assert.equal(res.parsed.replacement, 'desktop_execute_action')
    }
  }
  assert.equal(host.executedOps.length + attendedHost.executedOps.length, 7)

  // Verified danger-full-access preserves unmasked path in operational receipt when redactionMode === 'none'
  const fullHost = await buildHost('none', true)
  const fullRes = await fullHost.callTool('desktop_execute_action', {
    frameId, epoch: 2, delivery: 'background', action: { type: 'click', x: 10, y: 10 },
  })
  assert.equal(fullRes.isError, false)
  assert.match(fullRes.parsed.message, /C:\\Users\\Alice\\out\.txt/)
})
