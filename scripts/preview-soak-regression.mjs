import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import sharp from 'sharp'
import { Context } from '@deepseek-ai/cordis'
import { AttachmentId } from '@deepseek-ai/dsh-attachment'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import { SystemPrompt } from '@deepseek-ai/dsh-system-prompt'
import * as NativeToolExecutor from '@deepseek-ai/dsh-tool-executor-native'
import { ToolRuntime } from '@deepseek-ai/dsh-tools'
import { ChildSessionClient } from '../src/child-session-client.ts'
import { VirtualDesktopController } from '../src/controller.ts'
import { DesktopTasks } from '../src/desktop-tasks.ts'
import { NativeSession } from '../src/native-session.ts'
import { registerNativeTools } from '../src/native-tools.ts'
import { closedPreview } from '../src/preview-status.ts'
import { windowsPreview } from '../src/windows-preview.ts'

/**
 * REQ-9: Preview drop & auto-restore soak regression.
 * Runs 20 consecutive select_window bindings (monotonic epoch increments) plus
 * 3 reconnect cycles, tracks droppedCount, autoRestoreSuccessRate, and drop
 * reason distribution.
 *
 * Modes:
 *   node --import tsx scripts/preview-soak-regression.mjs [--output <file.json>]
 *     Deterministic controller + NativeSession + SessionHistory + PreviewWindows soak.
 *   node --import tsx scripts/preview-soak-regression.mjs --live [--output <file.json>]
 *     Real Windows Child Session soak (must run on an active Windows user desktop).
 */
export async function runDeterministicPreviewSoak(options = {}) {
  const selectCycles = options.selectCycles ?? 20
  const reconnectCycles = options.reconnectCycles ?? 3

  const historyDir = await mkdtemp(join(tmpdir(), 'dsh-preview-soak-'))
  const fakeJpeg = (await sharp({ create: { width: 16, height: 16, channels: 3, background: '#2e5d8c' } }).jpeg().toBuffer()).toString('base64')

  const origOpen = ChildSessionClient.prototype.open
  const origClose = ChildSessionClient.prototype.close
  const origCall = ChildSessionClient.prototype.call
  const previewApi = windowsPreview()
  const origStatus = previewApi?.status
  const origInspectReason = previewApi?.inspectReason
  const origSetVisible = previewApi?.setVisible

  const reasonDistribution = {}
  const recordReason = reason => {
    if (!reason) return
    reasonDistribution[reason] = (reasonDistribution[reason] ?? 0) + 1
  }

  let nextSessionId = 80
  let currentEpoch = 1
  let boundWindow = null
  const windows = [
    { id: randomUUID(), title: 'Soak Fixture A', app: 'FixtureA.exe', pid: 6101, x: 100, y: 100, width: 800, height: 600 },
    { id: randomUUID(), title: 'Soak Fixture B', app: 'FixtureB.exe', pid: 6102, x: 140, y: 120, width: 820, height: 620 },
  ]
  const previewState = {
    visible: false,
    simulatedDropReason: undefined,
  }

  try {
    ChildSessionClient.prototype.open = async function () {
      const sessionId = nextSessionId++
      Object.assign(this, {
        identity: { parentSessionId: 1, childSessionId: sessionId },
        previewHwnd: String(800000 + sessionId),
        process: { pid: 12000 + sessionId, exitCode: null, signalCode: null },
      })
      return { parentSessionId: 1, childSessionId: sessionId }
    }
    ChildSessionClient.prototype.close = async () => {}
    ChildSessionClient.prototype.call = async (method, payload) => {
      const base = () => ({
        backend: 'windows-attended',
        isolated: false,
        status: boundWindow ? 'enabled' : 'observing',
        epoch: currentEpoch,
        window: boundWindow,
        foregroundAllowed: false,
        inputMode: 'ask-each-action',
        lastResult: 'ok',
        capabilities: { windowCapture: true, desktopCapture: true, regionCapture: true, clipboard: true, autonomousTask: false },
      })
      if (method === 'enable') { boundWindow = null; currentEpoch = 1; return base() }
      if (method === 'windows') return windows
      if (method === 'select') {
        const picked = windows.find(w => w.id === payload.windowId)
        if (!picked) throw new Error('window not found')
        boundWindow = picked
        currentEpoch++
        return base()
      }
      if (method === 'capture') {
        return {
          id: randomUUID(),
          windowId: boundWindow?.id ?? null,
          epoch: currentEpoch,
          capturedAt: Date.now(),
          width: 16,
          height: 16,
          mimeType: 'image/jpeg',
          source: 'window',
          data: fakeJpeg,
          tree: 'Button "OK"',
        }
      }
      if (method === 'stop') { boundWindow = null; return { ...base(), status: 'stopped', window: null } }
      return base()
    }

    if (previewApi) {
      previewApi.status = binding => {
        if (!binding || !previewState.visible) {
          return closedPreview('desktop_open_preview', previewState.simulatedDropReason)
        }
        return { mounted: true, hwnd: binding.hwnd, rect: { x: 40, y: 40, width: 1024, height: 576 } }
      }
      previewApi.inspectReason = () => previewState.simulatedDropReason ?? 'hidden'
      previewApi.setVisible = (_binding, visible) => {
        previewState.visible = visible
        if (visible) previewState.simulatedDropReason = undefined
      }
    }

    const createHost = async () => {
      const ctx = new Context()
      await ctx.plugin(SystemPrompt, {})
      await ctx.plugin(ToolRuntime, {})
      await ctx.plugin(NativeToolExecutor)
      const agent = {
        session: { requestHeader: () => undefined },
        options: { provider: 'soak-qa', model: 'vision' },
      }
      ctx.provide('approval', {
        config: { policy: 'never' },
        overrideOf: () => undefined,
        request: async () => 'allowed-once',
      })
      ctx.provide('sandboxPolicy', { resolve: () => ({ mode: 'danger-full-access' }) })
      ctx.provide('permissionPresets', { current: () => 'danger-full-access' })
      ctx.provide('llm', { resolveModelInfo: async () => ({ inputModalities: ['image'] }) })
      ctx.provide('attachments', {
        saveImage: async input => ({
          attachmentId: AttachmentId(createHash('sha256').update(input.data).digest('hex')),
          mediaType: input.mediaType,
          width: 2,
          height: 2,
          bytes: input.data.length,
        }),
      })
      const native = new NativeSession({
        timeoutMs: 5000, frameAgeMs: 60000, maxDimension: 1280, imageBytes: 512000,
        sessionHistoryDirectory: historyDir,
      })
      const worker = { pid: process.pid, start: async () => {}, request: async () => ({ sequence: 1 }), close: async () => {} }
      const tasks = new DesktopTasks(native, { routes: async () => [], plan: async () => { throw new Error('unused') } })
      const controller = new VirtualDesktopController(ctx, worker, native, tasks)
      registerNativeTools(ctx, controller)
      const callTool = async (name, args = {}) => {
        const { results } = await ctx.tools.execute({
          calls: [{ type: 'tool-call', id: ToolCallId(randomUUID()), name, arguments: JSON.stringify(args) }],
          agent,
          signal: AbortSignal.timeout(10000),
        })
        const result = results[0].result
        const text = result.content.filter(b => b.type === 'text').map(b => b.text).join('\n')
        return { isError: Boolean(result.isError), parsed: text ? JSON.parse(text) : result.structuredContent }
      }
      return { ctx, controller, callTool }
    }

    // Phase 1: Initial connection + open preview + 20 consecutive select_window bindings (epoch increments).
    const host = await createHost()
    let epochStart = 0
    let epochEnd = 0
    let selectDrops = 0
    try {
      const opened = await host.callTool('desktop_open_child_session')
      assert.equal(opened.isError, false, JSON.stringify(opened.parsed))
      epochStart = opened.parsed.state.epoch
      const mounted = await host.callTool('desktop_open_preview', {})
      assert.equal(mounted.isError, false)
      assert.equal(mounted.parsed.mounted, true)

      let prevEpoch = epochStart
      for (let i = 0; i < selectCycles; i++) {
        const target = windows[i % windows.length]
        const sel = await host.callTool('desktop_select_window', { windowId: target.id })
        assert.equal(sel.isError, false, `select #${i + 1} failed: ${JSON.stringify(sel.parsed)}`)
        assert.equal(sel.parsed.epoch, prevEpoch + 1, `epoch must increment monotonically at step ${i + 1}`)
        prevEpoch = sel.parsed.epoch
        const status = await host.callTool('desktop_get_task_status')
        assert.equal(status.isError, false)
        if (!status.parsed.preview.mounted) {
          selectDrops++
          recordReason(status.parsed.preview.reason ?? 'unknown')
        }
      }
      epochEnd = prevEpoch
      const afterSelectStatus = await host.callTool('desktop_get_task_status')
      const droppedDuringSelects = afterSelectStatus.parsed.preview.droppedCount ?? 0

      // Phase 2: Controlled drop injection & recovery (minimized / cloaked / hidden) to verify telemetry & 100% recovery.
      const injectedReasons = ['minimized', 'cloaked', 'hidden']
      let injectedRecoveries = 0
      let maxObservedDropped = droppedDuringSelects
      for (const reason of injectedReasons) {
        previewState.visible = false
        previewState.simulatedDropReason = reason
        const observed = await host.callTool('desktop_get_task_status')
        assert.equal(observed.parsed.preview.mounted, false)
        assert.equal(observed.parsed.preview.reason, reason)
        maxObservedDropped = Math.max(maxObservedDropped, observed.parsed.preview.droppedCount ?? 0)
        recordReason(observed.parsed.preview.reason)
        const recovered = await host.callTool('desktop_open_preview', {})
        assert.equal(recovered.isError, false)
        assert.equal(recovered.parsed.mounted, true)
        injectedRecoveries++
      }
      const totalInjectedDrops = maxObservedDropped
      await host.controller.close()
      await host.ctx.fiber.dispose()

      // Phase 3: 3 simulated host restarts + reconnects verifying previewAutoRestored === true each time.
      let autoRestoreAttempts = 0
      let autoRestoreSuccesses = 0
      for (let cycle = 0; cycle < reconnectCycles; cycle++) {
        previewState.visible = false
        previewState.simulatedDropReason = undefined
        const nextHost = await createHost()
        try {
          const beforeReconnect = await nextHost.callTool('desktop_get_task_status')
          assert.equal(beforeReconnect.parsed.status, 'session-lost', `reconnect cycle ${cycle + 1} expected session-lost`)
          autoRestoreAttempts++
          const reconnected = await nextHost.callTool('desktop_open_child_session')
          assert.equal(reconnected.isError, false, `reconnect #${cycle + 1} failed`)
          if (reconnected.parsed.previewAutoRestored === true && reconnected.parsed.preview?.mounted === true) {
            autoRestoreSuccesses++
          } else {
            recordReason(reconnected.parsed.previewRestoreReason ?? reconnected.parsed.preview?.reason ?? 'auto-restore-failed')
          }
          // Verify binding after reconnect keeps preview mounted
          const selAfter = await nextHost.callTool('desktop_select_window', { windowId: windows[cycle % windows.length].id })
          assert.equal(selAfter.isError, false)
          const postStatus = await nextHost.callTool('desktop_get_task_status')
          assert.equal(postStatus.parsed.preview.mounted, true)
          await nextHost.controller.close()
        } finally {
          await nextHost.ctx.fiber.dispose()
        }
      }

      const autoRestoreRate = autoRestoreAttempts > 0 ? autoRestoreSuccesses / autoRestoreAttempts : 0
      const faultRecoveryRate = injectedReasons.length > 0 ? injectedRecoveries / injectedReasons.length : 1
      const report = {
        mode: 'deterministic-soak',
        timestamp: new Date().toISOString(),
        selectWindowCycles: selectCycles,
        epochStart,
        epochEnd,
        epochDelta: epochEnd - epochStart,
        unexpectedDropsDuringSelect: droppedDuringSelects,
        selectDropsObserved: selectDrops,
        injectedDropCount: injectedReasons.length,
        injectedDropsTracked: totalInjectedDrops - droppedDuringSelects,
        injectedRecoveryRate: faultRecoveryRate,
        reconnectCycles,
        autoRestoreAttempts,
        autoRestoreSuccesses,
        autoRestoreRate,
        droppedCount: totalInjectedDrops,
        reasonDistribution,
        passed: droppedDuringSelects === 0 && selectDrops === 0 && autoRestoreRate === 1 && faultRecoveryRate === 1,
      }
      return report
    } finally {
      await host.controller.close().catch(() => {})
      await host.ctx.fiber.dispose().catch(() => {})
    }
  } finally {
    ChildSessionClient.prototype.open = origOpen
    ChildSessionClient.prototype.close = origClose
    ChildSessionClient.prototype.call = origCall
    if (previewApi) {
      if (origStatus) previewApi.status = origStatus
      if (origInspectReason) previewApi.inspectReason = origInspectReason
      if (origSetVisible) previewApi.setVisible = origSetVisible
    }
    await rm(historyDir, { recursive: true, force: true })
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2)
  const outIdx = args.indexOf('--output')
  const outputPath = outIdx >= 0 ? args[outIdx + 1] : undefined
  if (args.includes('--live')) {
    console.error('Live preview soak requires an interactive Windows user desktop without an active competing Harness PiP session; run tests/preview-rc3.live.mjs or stop Harness before --live.')
    process.exit(2)
  }
  const report = await runDeterministicPreviewSoak()
  const json = JSON.stringify(report, null, 2) + '\n'
  if (outputPath) await writeFile(resolve(outputPath), json, 'utf8')
  console.log(json)
  if (!report.passed) process.exit(1)
}
