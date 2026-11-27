import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { join } from 'node:path'
import test from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { SystemPrompt } from '@deepseek-ai/dsh-system-prompt'
import * as NativeToolExecutor from '@deepseek-ai/dsh-tool-executor-native'
import { ToolRuntime } from '@deepseek-ai/dsh-tools'
import { ActionEffect } from '@trycua/cua-driver'
import { WindowsBackgroundInput } from '../../src/background-input.ts'
import type { DesktopWindow } from '../../src/native-contract.ts'
import {
  createE2EHost,
  getWin32Inspector,
  importWindowFamilyModule,
  IS_WIN_X64,
  launchIsolatedFixture,
  percentile,
  readJsonNoBom,
  REPO_ROOT,
  validateAgainstJsonSchema,
  WindowFamilySim,
} from './harness.ts'

// ============================================================================
// Tier 3 — Cross-Feature Pairwise Combinations (T3-01 .. T3-16)
// ============================================================================

test('T3-01: F3 + F4 + F7 (family + owned popup + password redaction blocks frame, clipboard read, and execute)', async (t) => {
  const host = await createE2EHost(t, { config: { childWindowRouting: 'family' }, clipboardInitial: 'secret-clip' })
  await host.openAndSelectMain()
  host.sim.openOwnedDialog({ modal: false, password: true })
  host.sim.focusedHwnd.set(101, host.sim.childPanelHwnd)

  const shot = await host.captureWindow({ source: 'window' })
  assert.equal(shot.privacy.status, 'blocked')
  assert.ok(shot.privacy.passwordRegions >= 1)

  const clip = await host.callTool('desktop_clipboard', { op: 'read' })
  assert.equal(clip.parsed.outcome, 'refused')
  assert.equal(host.sim.clipboardReadCalls, 0)

  const act = await host.callTool('desktop_execute_action', {
    frameId: shot.id,
    epoch: shot.epoch,
    action: { type: 'click', x: 740, y: 127, button: 'left', count: 1 },
  })
  assert.equal(act.isError, true)
  assert.equal(host.sim.sdkCalls.length, 0)
})

test('T3-02: F4 + F6 (strict rejects owned popup with frameReusable=true; explicit select_window(P.id) succeeds)', async (t) => {
  await importWindowFamilyModule()
  const host = await createE2EHost(t, { config: { childWindowRouting: 'strict' } })
  await host.openAndSelectMain()
  host.sim.openOwnedDialog({ modal: false, overlapMain: true })

  const f1 = await host.captureWindow({ source: 'window' })
  const refused = await host.callTool('desktop_execute_action', {
    frameId: f1.id,
    epoch: f1.epoch,
    action: { type: 'key', x: 190, y: 190, key: 'enter', modifiers: [] },
  })
  assert.equal(refused.parsed.outcome, 'refused')
  assert.equal(refused.parsed.frameReusable, true)
  assert.equal(refused.parsed.retryable, true)

  const windows = (await host.callTool('desktop_get_windows', {})).parsed as DesktopWindow[]
  const popup = windows.find(w => w.title === 'DSH Owned Dialog Fixture')!
  const selP = await host.callTool('desktop_select_window', { windowId: popup.id })
  assert.equal(selP.isError, false, selP.text)

  const f2 = await host.captureWindow({ source: 'window' })
  const ok = await host.callTool('desktop_execute_action', {
    frameId: f2.id,
    epoch: f2.epoch,
    action: { type: 'key', x: 100, y: 100, key: 'enter', modifiers: [] },
  })
  assert.equal(ok.isError, false, ok.text)
  assert.equal(ok.parsed.outcome, 'delivered')
})

test('T3-03: F1 + F4 + F9 (select_window switch M -> T2 advances epoch while operationId dedup replays M receipt without hitting T2)', async (t) => {
  const host = await createE2EHost(t, { config: { childWindowRouting: 'family' } })
  const { state: sM } = await host.openAndSelectMain()
  host.sim.openUnownedToplevel({ overlapMain: false })

  const fM = await host.captureWindow({ source: 'window' })
  const op1 = randomUUID()
  const act1 = await host.callTool('desktop_execute_action', {
    operationId: op1,
    frameId: fM.id,
    epoch: fM.epoch,
    action: { type: 'click', x: 740, y: 127, button: 'left', count: 1 },
  })
  assert.equal(act1.parsed.outcome, 'delivered')
  assert.equal(host.sim.getMain().clicks, 1)

  const windows = (await host.callTool('desktop_get_windows', {})).parsed as DesktopWindow[]
  const t2 = windows.find(w => w.title === 'DSH Second Window Fixture')!
  const selT2 = await host.callTool('desktop_select_window', { windowId: t2.id })
  assert.equal(selT2.parsed.epoch, sM.epoch + 1)

  // Replay op1 with exact original args -> cached M receipt (after: null) and zero T2 clicks
  const replay1 = await host.callTool('desktop_execute_action', {
    operationId: op1,
    frameId: fM.id,
    epoch: fM.epoch,
    action: { type: 'click', x: 740, y: 127, button: 'left', count: 1 },
  })
  assert.equal(replay1.parsed.outcome, 'delivered')
  assert.equal(replay1.parsed.after, null)
  assert.equal(host.sim.getUnownedToplevel().clicks, 0)

  // New op2 on T2 delivers to T2
  const fT2 = await host.captureWindow({ source: 'window' })
  const op2 = randomUUID()
  const act2 = await host.callTool('desktop_execute_action', {
    operationId: op2,
    frameId: fT2.id,
    epoch: fT2.epoch,
    action: { type: 'click', x: 80, y: 60, button: 'left', count: 1 },
  })
  assert.equal(act2.parsed.outcome, 'delivered')
  assert.equal(host.sim.getUnownedToplevel().clicks, 1)
})

test('T3-04: F5 + F8 + F9 (source="desktop" + includeTree=false -> windowId=null, tree="" and execute() refuses)', async (t) => {
  const host = await createE2EHost(t)
  await host.openAndSelectMain()
  const desktopFrame = await host.captureWindow({ source: 'desktop', includeTree: false })
  assert.equal(desktopFrame.source, 'desktop')
  assert.equal(desktopFrame.windowId, null)
  assert.equal(desktopFrame.tree, '')

  const act = await host.callTool('desktop_execute_action', {
    frameId: desktopFrame.id,
    epoch: desktopFrame.epoch,
    action: { type: 'click', x: 100, y: 100, button: 'left', count: 1 },
  })
  assert.equal(act.isError, true)
  assert.equal(host.sim.sdkCalls.length, 0)
})

test('T3-05: F2 + F4 + F9 (modal-blocking fixture + frameReusable=true + dismiss_dialog recovery)', { skip: !IS_WIN_X64 }, async (t) => {
  const fx = await launchIsolatedFixture(t, { mode: 'modal-blocking' })
  const modalState = await fx.waitForState(
    s => s.fixtureMode === 'modal-blocking' && s.ownedDialogOpen && !s.mainEnabled,
    'fixture modal-blocking',
  )
  const host = await createE2EHost(t, { config: { childWindowRouting: 'family' } })
  await host.openAndSelectMain()
  host.sim.openOwnedDialog({ modal: true })
  const frame = await host.captureWindow({ source: 'window' })
  assert.equal(frame.width, 280)
  assert.equal(frame.height, 240)

  // Out-of-modal main-form coordinate is refused pre-dispatch with frameReusable=true & retryable=true
  const refused = await host.callTool('desktop_execute_action', {
    frameId: frame.id,
    epoch: frame.epoch,
    action: { type: 'click', x: 600, y: 295, button: 'right', count: 1 },
  })
  assert.equal(refused.isError, false, refused.text)
  assert.equal(refused.parsed.outcome, 'refused')
  assert.equal(refused.parsed.frameReusable, true)
  assert.equal(refused.parsed.retryable, true)
  assert.equal(host.sim.bgSendCalls.length, 0)
  assert.equal(host.sim.sdkCalls.length, 0)

  // Direct main-form modal refusal cites blocking popup HWND and dismiss_dialog
  const bg = new WindowsBackgroundInput(host.sim.createBackgroundInputPort(), 'family')
  assert.throws(
    () => bg.click(host.sim.mainHwnd.toString(), host.sim.pid, 950, 220, 'right', 1),
    (err: unknown) => err instanceof Error &&
      new RegExp(host.sim.ownedPopupHwnd.toString()).test(err.message) &&
      /dismiss_dialog|activate/.test(err.message),
  )

  const dismissed = await host.callTool('desktop_window_control', { action: 'dismiss_dialog' })
  assert.equal(dismissed.isError, false, dismissed.text)
  assert.equal(host.sim.ownedPopupOpen, false)

  // Also dismiss real fixture modal & verify real fixture mainEnabled recovers
  const closeTok = await fx.sendCommand('close-owned-dialog')
  const recovered = await fx.waitForState(s => s.commandToken === closeTok && !s.ownedDialogOpen && s.mainEnabled, 'fixture recovered')
  assert.equal(recovered.mainEnabled, true)
  assert.equal(modalState.ownedDialogOpen, true)

  const f2 = await host.captureWindow({ source: 'window' })
  assert.equal(f2.width, 900)
  assert.equal(f2.height, 680)
  const delivered = await host.callTool('desktop_execute_action', {
    frameId: f2.id,
    epoch: f2.epoch,
    action: { type: 'click', x: 740, y: 127, button: 'left', count: 1 },
  })
  assert.equal(delivered.parsed.outcome, 'delivered')
  assert.equal(host.sim.getMain().clicks, 1)
})

test('T3-06: F1 + F3 + F8 (child Panel HWND + background-scroll + bbox inside crop)', async (t) => {
  const host = await createE2EHost(t, { config: { childWindowRouting: 'family' } })
  // Add a UIA target inside childPanel bounds [810, 355, 1080, 470]
  host.sim.getMain().targets.push({
    name: '子面板按钮',
    controlType: 'Button',
    enabled: true,
    bounds: { x: 830, y: 390, width: 120, height: 34 },
  })
  await host.openAndSelectMain()

  // Crop around childPanel relative to main (250, 100): (550, 245, 290x135)
  const frame = await host.captureWindow({ source: 'window', crop: { x: 550, y: 245, width: 290, height: 135 } })
  const targets = frame.accessibility?.suggestedTargets ?? []
  const cpTarget = targets.find((x: any) => x.name === '子面板按钮')
  assert.ok(cpTarget, 'childPanel target inside crop must be present')
  assert.ok(cpTarget.bbox.x >= 0 && cpTarget.bbox.y >= 0)
  assert.ok(cpTarget.bbox.x + cpTarget.bbox.width <= frame.width)
  assert.ok(cpTarget.bbox.y + cpTarget.bbox.height <= frame.height)

  const scrollRes = await host.callTool('desktop_execute_action', {
    frameId: frame.id,
    epoch: frame.epoch,
    action: { type: 'scroll', x: 60, y: 60, direction: 'down', amount: 3 },
  })
  assert.equal(scrollRes.isError, false, scrollRes.text)
  assert.equal(scrollRes.parsed.outcome, 'delivered')
  assert.equal(scrollRes.parsed.delivery.kind, 'WM_MOUSEWHEEL')
  assert.equal(host.sim.getChildPanel().scrollOffsetY, 120)
})

test('T3-07: F2 + F8 + F9 (resize fault refuses click_target cleanly and fresh screenshot reports notice)', { skip: !IS_WIN_X64 }, async (t) => {
  const fx = await launchIsolatedFixture(t, { mode: 'resize' })
  await fx.waitForState(s => s.resized && s.resizeCount >= 1, 'fixture resized at least once')

  const host = await createE2EHost(t)
  await host.openAndSelectMain()
  const f1 = await host.captureWindow({ source: 'window' })

  // Trigger resize right before click_target
  host.sim.getMain().bounds = [250, 100, 1210, 820]
  const act = await host.callTool('desktop_click_target', {
    frameId: f1.id,
    epoch: f1.epoch,
    target: { id: 'uia-0' },
  })
  assert.equal(act.isError, true)
  assert.equal(host.sim.sdkCalls.length, 0)

  const f2 = await host.captureWindow({ source: 'window' })
  assert.ok(f2.notice, 'fresh screenshot after resize must include notice')
  assert.ok(f2.scale && f2.scale.rawWidth > f1.scale.rawWidth)
})

test('T3-08: F7 + F9 (redactionMode="none" downgrade in non-full-access + export_diagnostics masks ZIP)', async (t) => {
  const host = await createE2EHost(t, {
    config: { redactionMode: 'none' },
    sandboxMode: 'workspace-write',
    permissionPreset: 'workspace-write',
    onSdkCall: () => ({
      isError: false,
      action: { effect: ActionEffect.Refused },
      text: 'op C:\\Users\\Bob\\work.txt',
      rawJson: '{}',
      images: [],
      degraded: false,
    }),
  })
  await host.openAndSelectMain()
  const frame = await host.captureWindow({ source: 'window' })
  const act = await host.callTool('desktop_execute_action', {
    frameId: frame.id,
    epoch: frame.epoch,
    action: { type: 'click', x: 740, y: 127, button: 'left', count: 1 },
  })
  assert.match(act.parsed.message, /C:\\Users\\\[redacted\]\\work\.txt/)

  const exp = await host.callTool('desktop_export_diagnostics', { recentFrames: 1 })
  assert.equal(exp.isError, false, exp.text)
  assert.equal(exp.parsed.frames, 1)
  assert.doesNotMatch(exp.parsed.filePathDisplay, /Users\\[^[\r\n]+\\/)
})

test('T3-09: F4 + F7 (clipboard write + Ctrl+V paste into owned popup edit control in family mode)', async (t) => {
  await importWindowFamilyModule()
  const host = await createE2EHost(t, { config: { childWindowRouting: 'family' } })
  await host.openAndSelectMain()
  host.sim.openOwnedDialog({ modal: false })
  const frame = await host.captureWindow({ source: 'window' })

  const clip = await host.callTool('desktop_clipboard', { op: 'write', text: 'hello' })
  assert.equal(clip.parsed.outcome, 'ok')
  assert.equal(host.sim.clipboardText, 'hello')

  const paste = await host.callTool('desktop_execute_action', {
    frameId: frame.id,
    epoch: frame.epoch,
    action: { type: 'key', x: 190, y: 190, key: 'v', modifiers: ['ctrl'] },
  })
  assert.equal(paste.isError, false, paste.text)
  assert.equal(paste.parsed.outcome, 'delivered')
  assert.ok(host.sim.bgSendCalls.some(c => c.hwnd === host.sim.ownedPopupHwnd))
})

test('T3-10: F2 + F9 (closing fault triggers reconcileDeadSelection + releaseLease and rejects stale execute)', { skip: !IS_WIN_X64 }, async (t) => {
  const fx = await launchIsolatedFixture(t, { mode: 'closing' })
  const win32 = await getWin32Inspector()
  const sClose = await fx.waitForState(s => s.closing && s.closingPhase === 'closing', 'closing phase')

  const host = await createE2EHost(t)
  await host.openAndSelectMain()
  const frame = await host.captureWindow({ source: 'window' })
  assert.equal(host.sim.leaseCount, 1)

  const closedP = once(fx.child, 'close')
  win32.postClose(BigInt(sClose.mainHwnd))
  await closedP

  // Mirror dead fixture process in sim
  host.sim.processInfo.delete(host.sim.pid)
  await host.callTool('desktop_get_windows', {})
  const status = await host.callTool('desktop_get_task_status', {})
  assert.equal(status.parsed.window, null)
  assert.equal(status.parsed.status, 'observing')
  assert.equal(host.sim.leaseReleaseCount, 1)

  const act = await host.callTool('desktop_execute_action', {
    frameId: frame.id,
    epoch: frame.epoch,
    action: { type: 'click', x: 740, y: 127, button: 'left', count: 1 },
  })
  assert.equal(act.isError, true)
})

test('T3-11: F5 + F6 (includeDeprecatedTools=false omits desktop_click while move stays refused in PiP)', async (t) => {
  const host = await createE2EHost(t, { config: { includeDeprecatedTools: false, childWindowRouting: 'family' } })
  assert.equal(host.getTools().some(s => s.name === 'desktop_click'), false)
  await host.openAndSelectMain()
  const frame = await host.captureWindow({ source: 'window' })
  const moveRes = await host.callTool('desktop_execute_action', {
    frameId: frame.id,
    epoch: frame.epoch,
    action: { type: 'move', x: 50, y: 50 },
  })
  assert.equal(moveRes.isError, true)
  assert.equal(host.sim.movePointerCalls.length, 0)
  // Frame remains reusable after rejected move
  const ok = await host.callTool('desktop_execute_action', {
    frameId: frame.id,
    epoch: frame.epoch,
    action: { type: 'click', x: 740, y: 127, button: 'left', count: 1 },
  })
  assert.equal(ok.parsed.outcome, 'delivered')
})

test('T3-12: F6 + F8 (desktop_click_target with [id=66646] alias + compactAfter=true returns uiaOnly after)', async (t) => {
  const host = await createE2EHost(t, { sdkAliases: true })
  await host.openAndSelectMain()
  const frame = await host.captureWindow({ source: 'window' })

  const res = await host.callTool('desktop_click_target', {
    frameId: frame.id,
    epoch: frame.epoch,
    target: { id: '[id=66646]' },
    compactAfter: true,
  })
  assert.equal(res.isError, false, res.text)
  assert.equal(res.parsed.outcome, 'delivered')
  assert.equal(res.parsed.after.tree, '')
  assert.equal(res.parsed.after.accessibility.visualCandidates, undefined)
  assert.equal(host.sim.getMain().clicks, 1)
})

test('T3-13: F3 + F10 (family vs strict pre-input latency parity both <= 50 ms p95)', async (t) => {
  const wf = await importWindowFamilyModule()
  const sim = new WindowFamilySim()
  const port = sim.createBackgroundInputPort()
  const bg = new WindowsBackgroundInput(port)

  for (const mode of ['family', 'strict'] as const) {
    for (let i = 0; i < 3; i++) {
      wf.isWindowInFamily(port, sim.mainHwnd, sim.pid, sim.childPanelHwnd, mode)
      bg.click(sim.mainHwnd.toString(), sim.pid, 850, 390, 'right', 1)
    }
    const times: number[] = []
    for (let i = 0; i < 20; i++) {
      const s = performance.now()
      assert.equal(wf.isWindowInFamily(port, sim.mainHwnd, sim.pid, sim.childPanelHwnd, mode), true)
      bg.click(sim.mainHwnd.toString(), sim.pid, 850, 390, 'right', 1)
      times.push(performance.now() - s)
    }
    assert.ok(percentile(times, 95) <= 50, `${mode} mode exceeded 50ms p95`)
  }

  if (IS_WIN_X64) {
    const fx = await launchIsolatedFixture(t, { mode: 'normal' })
    const win32 = await getWin32Inspector()
    const realPort = win32.createRealWin32Port()
    const mainHwnd = BigInt(fx.initialState.mainHwnd)
    const panelHwnd = BigInt(fx.initialState.childPanelHwnd)
    win32.withPerMonitorV2(() => {
      for (const mode of ['family', 'strict'] as const) {
        for (let i = 0; i < 3; i++) {
          wf.isWindowInFamily(realPort, mainHwnd, fx.pid, panelHwnd, mode)
        }
        const realTimes: number[] = []
        for (let i = 0; i < 20; i++) {
          const s = performance.now()
          assert.equal(wf.isWindowInFamily(realPort, mainHwnd, fx.pid, panelHwnd, mode), true)
          realTimes.push(performance.now() - s)
        }
        assert.ok(percentile(realTimes, 95) <= 50, `real Win32 ${mode} mode exceeded 50ms p95`)
      }
    })
  }
})

test('T3-14: F1 + F7 + F8 (excludedRectangles blocks screenshot and withholds visualCandidates/suggestedTargets)', async (t) => {
  const host = await createE2EHost(t, {
    visualCard: true,
    config: { privacy: { excludedRectangles: [{ x: 260, y: 120, width: 60, height: 40 }], windowTitleBlacklist: [] } },
  })
  await host.openAndSelectMain()
  const frame = await host.captureWindow({ source: 'window', mode: 'image' })
  assert.equal(frame.privacy.status, 'blocked')
  assert.equal(frame.privacy.reason, 'sensitive-geometry-unverified')
  assert.equal(frame.accessibility?.suggestedTargets, undefined)
  assert.equal(frame.accessibility?.visualCandidates, undefined)
})

test('T3-15: F4 + F11/F12 (full tool sequence responses validate against PUBLIC-API.responses.schema.json)', async (t) => {
  const respDoc = await readJsonNoBom<{ definitions: Record<string, any> }>(
    join(REPO_ROOT, 'docs', 'PUBLIC-API.responses.schema.json'),
  )
  const host = await createE2EHost(t, { config: { childWindowRouting: 'family' } })

  const opened = await host.callTool('desktop_open_child_session', {})
  assert.deepEqual(validateAgainstJsonSchema(opened.parsed, respDoc.definitions.OpenChildSession, respDoc), [])

  const windows = (await host.callTool('desktop_get_windows', {})).parsed as DesktopWindow[]
  await host.callTool('desktop_select_window', { windowId: windows[0].id })

  const shot = await host.captureWindow({ source: 'window' })
  assert.deepEqual(validateAgainstJsonSchema(shot, respDoc.definitions.Screenshot, respDoc), [])

  const act = await host.callTool('desktop_execute_action', {
    frameId: shot.id,
    epoch: shot.epoch,
    action: { type: 'click', x: 740, y: 127, button: 'left', count: 1 },
  })
  assert.deepEqual(validateAgainstJsonSchema(act.parsed, respDoc.definitions.Action, respDoc), [])

  const ctrl = await host.callTool('desktop_window_control', { action: 'dismiss_dialog' })
  assert.deepEqual(validateAgainstJsonSchema(ctrl.parsed, respDoc.definitions.WindowControl, respDoc), [])

  const reset = await host.callTool('desktop_reset_child_session', {})
  assert.deepEqual(validateAgainstJsonSchema(reset.parsed, respDoc.definitions.ChildSessionReset, respDoc), [])
})

test('T3-16: F9 + F13 (built plugin mounts in Cordis reporting 1.0.0-rc.7 build identity and idle reset)', async (t) => {
  // @ts-ignore built bundle validated for rc.7
  const plugin = await import('../../lib/index.js')
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  await ctx.plugin(SystemPrompt, {})
  await ctx.plugin(ToolRuntime, {})
  await ctx.plugin(NativeToolExecutor)
  const ComputerUseRegistry = (await import('@deepseek-ai/dsh-computer-use')).default
  await ctx.plugin(ComputerUseRegistry)
  await ctx.plugin(plugin, { workerTimeoutMs: 5000 })

  const { results: diagRes } = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: 'e2e-t3-16-diag' as any, name: 'desktop_get_diagnostics', arguments: '{}' }],
    signal: AbortSignal.timeout(10_000),
  })
  const diag = JSON.parse((diagRes[0].result.content as any[]).find(b => b.type === 'text')!.text!)
  assert.equal(diag.plugin?.version, '1.0.0-rc.7')
  assert.match(diag.plugin?.buildHash ?? '', /^[0-9a-f]{12}$/)
  assert.ok(Number.isFinite(Date.parse(diag.plugin?.builtAt)))

  const { results: rstRes } = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: 'e2e-t3-16-rst' as any, name: 'desktop_reset_child_session', arguments: '{}' }],
    signal: AbortSignal.timeout(10_000),
  })
  const rst = JSON.parse((rstRes[0].result.content as any[]).find(b => b.type === 'text')!.text!)
  assert.equal(rst.state, 'idle')
  assert.deepEqual(rst.releasedPids, [])
})
