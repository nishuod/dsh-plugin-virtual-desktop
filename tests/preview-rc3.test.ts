import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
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
import { ChildSessionClient } from '../src/child-session-client.ts'
import { VirtualDesktopController } from '../src/controller.ts'
import { DesktopTasks } from '../src/desktop-tasks.ts'
import { NativeSession } from '../src/native-session.ts'
import { registerNativeTools } from '../src/native-tools.ts'
import { closedPreview, panelUnavailableHint, previewHint, type PreviewStatus } from '../src/preview-status.ts'
import { windowsPreview } from '../src/windows-preview.ts'
import type { DiagnosticWorker } from '../src/worker-client.ts'

async function createRc3Host(t: TestContext, historyDir: string, previewState: { visible: boolean; unavailable: boolean; showCalls: boolean[] }) {
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  await ctx.plugin(SystemPrompt, {})
  await ctx.plugin(ToolRuntime, {})
  await ctx.plugin(NativeToolExecutor)

  const agent = {
    session: { requestHeader: () => undefined },
    options: { provider: 'rc3-qa', model: 'vision' },
  } as unknown as NonNullable<ToolExecution['agent']>

  let approvalPolicy: 'ask' | 'never' = 'never'
  let approvalDecision = 'allowed-once'
  const approvalRequests: string[] = []
  ctx.provide('approval', {
    config: { get policy() { return approvalPolicy } },
    overrideOf: () => undefined,
    async request(req: { toolName: string }) {
      approvalRequests.push(req.toolName)
      return approvalDecision
    },
  } as unknown as Context['approval'])
  ctx.provide('sandboxPolicy', { resolve: () => ({ mode: 'danger-full-access' }) } as unknown as Context['sandboxPolicy'])
  ctx.provide('permissionPresets', { current: () => 'danger-full-access' } as unknown as Context['permissionPresets'])
  ctx.provide('llm', { resolveModelInfo: async () => ({ inputModalities: ['image'] }) } as unknown as Context['llm'])
  ctx.provide('attachments', {
    saveImage: async (input: SaveImageAttachment) => ({
      attachmentId: AttachmentId(createHash('sha256').update(input.data).digest('hex')),
      mediaType: input.mediaType,
      width: 2,
      height: 2,
      bytes: input.data.length,
    }),
  } as unknown as Context['attachments'])

  const native = new NativeSession({
    timeoutMs: 5000,
    frameAgeMs: 60000,
    maxDimension: 1280,
    imageBytes: 512000,
    sessionHistoryDirectory: historyDir,
  })
  const worker = {
    pid: process.pid,
    start: async () => {},
    request: async () => ({ sequence: 1 }),
    close: async () => {},
  } as unknown as DiagnosticWorker
  const tasks = new DesktopTasks(native, {
    routes: async () => [],
    plan: async () => { throw new Error('unused') },
  })
  const controller = new VirtualDesktopController(ctx, worker, native, tasks)
  registerNativeTools(ctx, controller)

  // Patch previewWindow lookup & PreviewWindows methods cleanly on win32
  const previewApi = windowsPreview()
  if (previewApi) {
    t.mock.method(previewApi, 'status', (binding?: { pid: number; hwnd: string }): PreviewStatus => {
      if (!binding || !previewState.visible || previewState.unavailable) return closedPreview('desktop_open_preview')
      return { mounted: true, hwnd: binding.hwnd, rect: { x: 40, y: 40, width: 1024, height: 576 } }
    })
    t.mock.method(previewApi, 'setVisible', (_binding: { pid: number; hwnd: string }, visible: boolean) => {
      previewState.showCalls.push(visible)
      if (previewState.unavailable && visible) throw new Error('simulated host panel unavailable')
      previewState.visible = visible
    })
  }

  async function callTool(name: string, args: Record<string, unknown> = {}) {
    const id = ToolCallId(randomUUID())
    const { results } = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id, name, arguments: JSON.stringify(args) }],
      agent,
      signal: AbortSignal.timeout(10000),
    })
    const result = results[0].result
    const text = result.content.filter(b => b.type === 'text').map(b => b.text).join('\n')
    const parsed = text ? JSON.parse(text) : result.structuredContent
    return { isError: Boolean(result.isError), parsed, result }
  }

  return {
    ctx,
    controller,
    native,
    approvalRequests,
    setApproval(policy: 'ask' | 'never', decision: string) {
      approvalPolicy = policy
      approvalDecision = decision
    },
    callTool,
  }
}

test('R2/R3/R5/R6 end-to-end controller flow: false->true->false, 10 shots, session-lost restart, and preview auto-restore', { skip: process.platform !== 'win32' }, async t => {
  const historyDir = await mkdtemp(join(tmpdir(), 'dsh-rc3-e2e-history-'))
  t.after(() => rm(historyDir, { recursive: true, force: true }))

  let nextSessionId = 41
  let nextPid = 5100
  let currentWindowId = randomUUID()
  let currentEpoch = 1
  let bound = false
  const fakeJpeg = (await sharp({ create: { width: 16, height: 16, channels: 3, background: '#3a66aa' } }).jpeg().toBuffer()).toString('base64')

  const makeWindow = () => ({
    id: currentWindowId,
    title: 'DSH Desktop Test Fixture',
    app: 'DesktopFixture.exe',
    pid: nextPid,
    x: 200,
    y: 100,
    width: 900,
    height: 680,
  })

  t.mock.method(ChildSessionClient.prototype, 'open', async function (this: ChildSessionClient) {
    const sessionId = nextSessionId++
    Object.assign(this, {
      identity: { parentSessionId: 1, childSessionId: sessionId },
      previewHwnd: String(700000 + sessionId),
      process: { pid: 9000 + sessionId, exitCode: null, signalCode: null },
    })
    return { parentSessionId: 1, childSessionId: sessionId }
  })
  t.mock.method(ChildSessionClient.prototype, 'close', async () => {})
  t.mock.method(ChildSessionClient.prototype, 'call', async (method: string) => {
    const base = () => ({
      backend: 'windows-attended',
      isolated: false,
      status: bound ? 'enabled' : 'observing',
      epoch: currentEpoch,
      window: bound ? makeWindow() : null,
      foregroundAllowed: false,
      inputMode: 'ask-each-action',
      lastResult: 'ok',
      capabilities: { windowCapture: true, desktopCapture: false, regionCapture: true, clipboard: false, autonomousTask: false },
    })
    if (method === 'enable') { bound = false; return base() }
    if (method === 'windows') return [makeWindow()]
    if (method === 'select') { bound = true; currentEpoch++; return base() }
    if (method === 'capture') {
      return {
        id: randomUUID(),
        windowId: currentWindowId,
        epoch: currentEpoch,
        capturedAt: Date.now(),
        width: 16,
        height: 16,
        mimeType: 'image/jpeg',
        source: 'window',
        data: fakeJpeg,
        tree: 'DSH Desktop Test Fixture',
      }
    }
    if (method === 'stop') { bound = false; return { ...base(), status: 'stopped', window: null } }
    return base()
  })

  const previewState = { visible: false, unavailable: false, showCalls: [] as boolean[] }
  const host1 = await createRc3Host(t, historyDir, previewState)

  // R2: disconnected -> no-session
  const noSession = await host1.callTool('desktop_open_preview', { operationId: randomUUID() })
  assert.equal(noSession.isError, true)
  assert.equal(noSession.parsed.reason, 'no-session')
  assert.equal(noSession.parsed.nextTool, 'desktop_open_child_session')

  // Open child session -> preview.mounted=false with nextTool=desktop_open_preview
  const opened1 = await host1.callTool('desktop_open_child_session')
  assert.equal(opened1.isError, false, JSON.stringify(opened1.parsed))
  const connId1 = opened1.parsed.state.connectionId
  assert.equal(opened1.parsed.preview.mounted, false)
  assert.equal(opened1.parsed.preview.hint, previewHint)
  assert.equal(opened1.parsed.preview.nextTool, 'desktop_open_preview')
  assert.deepEqual(opened1.parsed.preview.nextToolArgs, {})
  assert.equal(opened1.parsed.nextTool, 'desktop_open_preview')
  assert.deepEqual(opened1.parsed.nextToolArgs, {})

  // Bind window
  const sel1 = await host1.callTool('desktop_select_window', { windowId: currentWindowId })
  assert.equal(sel1.isError, false)

  // R2: denied when approval rejected
  host1.setApproval('ask', 'rejected')
  const denied = await host1.callTool('desktop_open_preview', { operationId: randomUUID() })
  assert.equal(denied.isError, true)
  assert.equal(denied.parsed.reason, 'denied')
  assert.equal(previewState.visible, false)

  // R2: authorized mount (false -> true) + idempotent repeat
  host1.setApproval('ask', 'allowed-once')
  const mounted = await host1.callTool('desktop_open_preview', { operationId: randomUUID() })
  assert.equal(mounted.isError, false, JSON.stringify(mounted.parsed))
  assert.equal(mounted.parsed.mounted, true)
  assert.equal(mounted.parsed.already, false)
  assert.equal(mounted.parsed.hwnd, '700041')
  assert.equal(mounted.parsed.nextTool, 'desktop_get_screenshot')
  assert.equal(previewState.showCalls.length, 1)

  const repeat = await host1.callTool('desktop_open_preview', { operationId: randomUUID() })
  assert.equal(repeat.isError, false)
  assert.equal(repeat.parsed.mounted, true)
  assert.equal(repeat.parsed.already, true)
  assert.equal(previewState.showCalls.length, 1, 'repeat open must not call setVisible again')

  // R3: 10 consecutive screenshots while toggling preview true/false
  host1.setApproval('never', 'allowed-once')
  for (let i = 0; i < 10; i++) {
    const want = i % 2 === 0
    const res = await host1.controller.setPreviewVisible(connId1, want, AbortSignal.timeout(5000))
    assert.equal(res.mounted, want)
    const shot = await host1.callTool('desktop_get_screenshot', { mode: 'image' })
    assert.equal(shot.isError, false, `shot ${i} failed`)
    assert.match(shot.parsed.screenshotSha256, /^[0-9a-f]{64}$/)
  }

  // Turn preview ON before simulated Harness restart (R5 + R6)
  const beforeRestartPreview = await host1.controller.setPreviewVisible(connId1, true, AbortSignal.timeout(5000))
  assert.equal(beforeRestartPreview.mounted, true)

  // Simulate Harness restart -> host1 closes cleanly via shutdown path (records session-lost with previewPreferred=true)
  await host1.controller.close()
  previewState.visible = false

  // Host 2 boots on same historyDir -> first desktop_get_task_status reports session-lost
  const host2 = await createRc3Host(t, historyDir, previewState)
  const lostStatus = await host2.callTool('desktop_get_task_status')
  assert.equal(lostStatus.isError, false)
  assert.equal(lostStatus.parsed.status, 'session-lost')
  assert.equal(lostStatus.parsed.lastConnectionId, connId1)
  assert.equal(lostStatus.parsed.lastChildSessionId, 41)
  assert.match(lostStatus.parsed.lostAt, /^\d{4}-\d\d-\d\dT.+Z$/)
  assert.equal(lostStatus.parsed.nextTool, 'desktop_open_child_session')

  // R6: Reconnect automatically restores preview (mounted:true, previewAutoRestored:true)
  nextPid = 5200
  currentWindowId = randomUUID()
  const recovered = await host2.callTool('desktop_open_child_session')
  assert.equal(recovered.isError, false, JSON.stringify(recovered.parsed))
  assert.notEqual(recovered.parsed.state.connectionId, connId1)
  assert.equal(recovered.parsed.preview.mounted, true)
  assert.equal(recovered.parsed.preview.hwnd, '700042')
  assert.equal(recovered.parsed.previewAutoRestored, true)

  // R6 failure case: if host preview panel is unavailable on restart, reconnect & screenshots still work and hint is returned
  await host2.controller.close()
  previewState.visible = false
  previewState.unavailable = true
  const host3 = await createRc3Host(t, historyDir, previewState)
  const recoveredUnavailable = await host3.callTool('desktop_open_child_session')
  assert.equal(recoveredUnavailable.isError, false, JSON.stringify(recoveredUnavailable.parsed))
  assert.equal(recoveredUnavailable.parsed.preview.mounted, false)
  assert.equal(recoveredUnavailable.parsed.previewAutoRestored, false)
  assert.equal(recoveredUnavailable.parsed.previewRestoreReason, 'panel-unavailable')
  assert.equal(recoveredUnavailable.parsed.previewRestoreHint, panelUnavailableHint)

  // Screenshots still succeed when preview auto-restore failed
  const sel3 = await host3.callTool('desktop_select_window', { windowId: currentWindowId })
  assert.equal(sel3.isError, false)
  const shot3 = await host3.callTool('desktop_get_screenshot', { mode: 'image' })
  assert.equal(shot3.isError, false)

  // Explicit desktop_open_preview when unavailable returns honest panel-unavailable
  const failedOpen = await host3.callTool('desktop_open_preview', { operationId: randomUUID() })
  assert.equal(failedOpen.isError, true)
  assert.equal(failedOpen.parsed.reason, 'panel-unavailable')
  assert.equal(failedOpen.parsed.mounted, false)
  assert.equal(failedOpen.parsed.hint, panelUnavailableHint)

  await host3.controller.close()
})
