import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import { ActionEffect } from '@trycua/cua-driver'
import sharp from 'sharp'
import { WindowsBackgroundInput } from '../../src/background-input.ts'
import type { DesktopWindow } from '../../src/native-contract.ts'
import {
  assertHistoricalReportsUntouched,
  hasRc6Archive,
  createE2EHost,
  importWindowFamilyModule,
  IS_WIN_X64,
  launchIsolatedFixture,
  readJsonNoBom,
  REPO_ROOT,
  runNodeScript,
  runNpmScript,
} from './harness.ts'

// @ts-ignore ESM build helper
import { verifyTarball } from '../../scripts/verify-package.mjs'

// ============================================================================
// Tier 4 — Real-World Application Scenarios (T4-01 .. T4-07)
// ============================================================================

test('T4-01: Main Window + Owned Confirmation Dialog Flow (family mode)', async (t) => {
  await importWindowFamilyModule()
  const host = await createE2EHost(t, { config: { childWindowRouting: 'family' } })

  // 1. Open PiP & 2. Discover windows
  const opened = await host.callTool('desktop_open_child_session', {})
  assert.equal(opened.isError, false, opened.text)
  const windows = (await host.callTool('desktop_get_windows', {})).parsed as DesktopWindow[]
  const main = windows.find(w => w.title === 'DSH Desktop Test Fixture')!
  assert.ok(main)

  // 3. Bind main form M
  const sel = await host.callTool('desktop_select_window', { windowId: main.id })
  assert.equal(sel.parsed.status, 'enabled')

  // 4. Capture & click button opening owned dialog P
  const f1 = await host.captureWindow({ source: 'window' })
  const clickBtn = await host.callTool('desktop_click_target', {
    frameId: f1.id,
    epoch: f1.epoch,
    target: { id: 'uia-0' },
  })
  assert.equal(clickBtn.parsed.outcome, 'delivered')
  host.sim.openOwnedDialog({ modal: false })

  // 5. Inspect with source="desktop" -> windowId: null and never authorizes input
  const desktopFrame = await host.captureWindow({ source: 'desktop' })
  assert.equal(desktopFrame.windowId, null)
  const badExec = await host.callTool('desktop_execute_action', {
    frameId: desktopFrame.id,
    epoch: desktopFrame.epoch,
    action: { type: 'click', x: 100, y: 100, button: 'left', count: 1 },
  })
  assert.equal(badExec.isError, true)

  // 6. Type & confirm inside owned dialog P directly via desktop_execute_action (NO 2nd select_window)
  const f2 = await host.captureWindow({ source: 'window' })
  const selCallsBefore = host.requests.filter(r => r.toolName === 'desktop_select_window').length
  const sdkCallsBefore = host.sim.sdkCalls.length
  const typed = await host.callTool('desktop_execute_action', {
    frameId: f2.id,
    epoch: f2.epoch,
    action: { type: 'type', x: 190, y: 190, text: 'confirm-ok' },
  })
  assert.equal(typed.isError, false, typed.text)
  assert.equal(typed.parsed.outcome, 'delivered')
  assert.equal(host.sim.getOwnedPopup().text, 'confirm-ok')
  assert.equal(host.sim.bgReplaceCalls.some(c => c.hwnd === host.sim.ownedPopupHwnd), true)
  assert.equal(host.sim.sdkCalls.length, sdkCallsBefore)
  assert.equal(host.requests.filter(r => r.toolName === 'desktop_select_window').length, selCallsBefore)

  // 7. Close owned dialog, verify M retains binding, and reset PiP
  host.sim.closeOwnedDialog()
  const status = await host.callTool('desktop_get_task_status', {})
  assert.equal(status.parsed.window.id, main.id)

  const reset = await host.callTool('desktop_reset_child_session', {})
  assert.equal(reset.isError, false, reset.text)
  assert.equal(reset.parsed.state, 'released')
  assert.deepEqual(reset.parsed.releasedPids, [host.sim.pid])
})

test('T4-02: Same-PID Multi-Toplevel Isolation & Explicit Switch Flow', async (t) => {
  await importWindowFamilyModule()
  const host = await createE2EHost(t, { config: { childWindowRouting: 'family' } })
  const { state: sM } = await host.openAndSelectMain()
  host.sim.openUnownedToplevel({ overlapMain: true })
  host.sim.focusedHwnd.set(101, host.sim.unownedToplevelHwnd)

  // 2-3. Direct action targeting unowned T2 is refused pre-dispatch with frameReusable=true
  const f1 = await host.captureWindow({ source: 'window' })
  const refused = await host.callTool('desktop_execute_action', {
    frameId: f1.id,
    epoch: f1.epoch,
    action: { type: 'key', x: 490, y: 190, key: 'enter', modifiers: [] },
  })
  assert.equal(refused.isError, false, refused.text)
  assert.equal(refused.parsed.outcome, 'refused')
  assert.equal(refused.parsed.frameReusable, true)
  assert.equal(host.sim.getMain().text, '')
  assert.equal(host.sim.getUnownedToplevel().text, '')
  assert.equal(host.sim.bgSendCalls.length, 0)
  assert.equal(host.sim.sdkCalls.length, 0)

  // 4. Re-use same frameId to click M (clicks++)
  const reuseM = await host.callTool('desktop_execute_action', {
    frameId: f1.id,
    epoch: f1.epoch,
    action: { type: 'click', x: 740, y: 127, button: 'left', count: 1 },
  })
  assert.equal(reuseM.parsed.outcome, 'delivered')
  assert.equal(host.sim.getMain().clicks, 1)

  // 5. Explicit activate + select_window(T2.id)
  const windows = (await host.callTool('desktop_get_windows', {})).parsed as DesktopWindow[]
  const t2 = windows.find(w => w.title === 'DSH Second Window Fixture')!
  const act = await host.callTool('desktop_window_control', { action: 'activate', windowId: t2.id })
  assert.equal(act.parsed.outcome, 'activated')
  const sel2 = await host.callTool('desktop_select_window', { windowId: t2.id })
  assert.equal(sel2.parsed.epoch, sM.epoch + 1)
  assert.equal(sel2.parsed.window.id, t2.id)

  // 6. Capture T2 and type/click inside T2
  const f2 = await host.captureWindow({ source: 'window' })
  const deliverT2 = await host.callTool('desktop_execute_action', {
    frameId: f2.id,
    epoch: f2.epoch,
    action: { type: 'type', x: 100, y: 80, text: 't2-ok' },
  })
  assert.equal(deliverT2.parsed.outcome, 'delivered')
  assert.equal(host.sim.getUnownedToplevel().text, 't2-ok')
})

test('T4-03: Modal-Blocking Fault Recovery & Clipboard Paste with Privacy Gate', { skip: !IS_WIN_X64 }, async (t) => {
  await importWindowFamilyModule()
  const fx = await launchIsolatedFixture(t, { mode: 'modal-blocking', dialogPassword: true })
  await fx.waitForState(
    s => s.fixtureMode === 'modal-blocking' && s.ownedDialogOpen && s.ownedDialogHasPassword && !s.mainEnabled,
    'fixture modal-blocking with password',
  )

  const host = await createE2EHost(t, { config: { childWindowRouting: 'family' } })
  await host.openAndSelectMain()
  host.sim.openOwnedDialog({ modal: true, password: false })
  const f1 = await host.captureWindow({ source: 'window' })
  assert.equal(f1.width, 280)
  assert.equal(f1.height, 240)

  // Out-of-modal main-form coordinate on modal frame -> refused with frameReusable=true, zero OS/SDK input
  const refused = await host.callTool('desktop_execute_action', {
    frameId: f1.id,
    epoch: f1.epoch,
    action: { type: 'click', x: 600, y: 295, button: 'right', count: 1 },
  })
  assert.equal(refused.isError, false, refused.text)
  assert.equal(refused.parsed.outcome, 'refused')
  assert.equal(refused.parsed.frameReusable, true)
  assert.equal(refused.parsed.retryable, true)
  assert.equal(host.sim.bgSendCalls.length, 0)
  assert.equal(host.sim.sdkCalls.length, 0)

  // Main-form background input while modal blocks M refuses citing blocking popup HWND and dismiss_dialog
  const bg = new WindowsBackgroundInput(host.sim.createBackgroundInputPort(), 'family')
  assert.throws(
    () => bg.click(host.sim.mainHwnd.toString(), host.sim.pid, 950, 220, 'right', 1),
    (err: unknown) => err instanceof Error &&
      new RegExp(host.sim.ownedPopupHwnd.toString()).test(err.message) &&
      /dismiss_dialog|activate/.test(err.message),
  )

  // Activate password field in owned dialog -> clipboard write succeeds; clipboard read is refused
  host.sim.getOwnedPopup().passwordRegions = [{ x: 320, y: 290, width: 120, height: 24 }]
  const writeRes = await host.callTool('desktop_clipboard', { op: 'write', text: 'audit-token-ok' })
  assert.equal(writeRes.parsed.outcome, 'ok')
  const blockedRead = await host.callTool('desktop_clipboard', { op: 'read' })
  assert.equal(blockedRead.parsed.outcome, 'refused')
  assert.equal(host.sim.clipboardReadCalls, 0)

  // Dismiss modal -> clipboard read succeeds & M returns to 900x680 accepting Ctrl+V
  const dismiss = await host.callTool('desktop_window_control', { action: 'dismiss_dialog' })
  assert.equal(dismiss.isError, false, dismiss.text)
  assert.equal(host.sim.ownedPopupOpen, false)

  const fxCloseTok = await fx.sendCommand('close-owned-dialog')
  await fx.waitForState(s => s.commandToken === fxCloseTok && !s.ownedDialogOpen && s.mainEnabled, 'fixture unblocked')

  const cleanRead = await host.callTool('desktop_clipboard', { op: 'read' })
  assert.equal(cleanRead.parsed.outcome, 'ok')
  assert.equal(cleanRead.parsed.text, 'audit-token-ok')

  const f2 = await host.captureWindow({ source: 'window' })
  assert.equal(f2.width, 900)
  assert.equal(f2.height, 680)
  const paste = await host.callTool('desktop_execute_action', {
    frameId: f2.id,
    epoch: f2.epoch,
    action: { type: 'key', x: 400, y: 120, key: 'v', modifiers: ['ctrl'] },
  })
  assert.equal(paste.parsed.outcome, 'delivered')
})

test('T4-04: Resize + Minimize + Restore Geometry Recovery Workflow', { skip: !IS_WIN_X64 }, async (t) => {
  const fx = await launchIsolatedFixture(t, { mode: 'resize' })
  await fx.waitForState(s => s.resized && s.resizeCount >= 1, 'fixture resized')

  const host = await createE2EHost(t)
  const { state, main } = await host.openAndSelectMain()
  const f1 = await host.captureWindow({ source: 'window' })

  // Resize invalidates f1
  host.sim.getMain().bounds = [250, 100, 1210, 820]
  const staleExec = await host.callTool('desktop_execute_action', {
    frameId: f1.id,
    epoch: f1.epoch,
    action: { type: 'click', x: 740, y: 127, button: 'left', count: 1 },
  })
  assert.equal(staleExec.isError, true)

  // Minimize & restore
  host.sim.setMainMinimized(true, 1)
  const minShot = await host.callTool('desktop_get_screenshot', { source: 'window' })
  assert.equal(minShot.isError, true)
  assert.equal(minShot.parsed.reason, 'minimized')

  const restored = await host.callTool('desktop_restore_window', {
    connectionId: state.connectionId!,
    epoch: state.epoch,
    windowId: main.id,
    pid: main.pid,
  })
  assert.equal(restored.isError, false, restored.text)
  assert.equal(restored.parsed.state, 'restored')
  assert.equal(restored.parsed.verified, true)

  // Capture fresh frame and click updated target
  const f2 = await host.captureWindow({ source: 'window' })
  const targets = f2.accessibility?.suggestedTargets ?? []
  assert.ok(targets.length >= 1)
  for (const tgt of targets) {
    assert.equal(tgt.stable, true)
    assert.ok(tgt.bbox.x >= 0 && tgt.bbox.y >= 0 && tgt.bbox.x + tgt.bbox.width <= f2.width && tgt.bbox.y + tgt.bbox.height <= f2.height)
  }
  const clickOk = await host.callTool('desktop_click_target', {
    frameId: f2.id,
    epoch: f2.epoch,
    target: { id: 'uia-0' },
  })
  assert.equal(clickOk.parsed.outcome, 'delivered')
})

test('T4-05: Privacy-Compliant Diagnostics Export Under Tiered Redaction', async (t) => {
  const host = await createE2EHost(t, {
    config: { childWindowRouting: 'family', redactionMode: 'none' },
    sandboxMode: 'workspace-write',
    permissionPreset: 'workspace-write',
    onSdkCall: () => ({
      isError: false,
      action: { effect: ActionEffect.Refused },
      text: 'path C:\\Users\\SecretUser\\doc.txt token=abc123',
      rawJson: '{}',
      images: [],
      degraded: false,
    }),
  })
  await host.openAndSelectMain()
  const f1 = await host.captureWindow({ source: 'window' })
  const act = await host.callTool('desktop_execute_action', {
    frameId: f1.id,
    epoch: f1.epoch,
    action: { type: 'click', x: 740, y: 127, button: 'left', count: 1 },
  })
  assert.match(act.parsed.message, /C:\\Users\\\[redacted\]\\doc\.txt/)
  assert.match(act.parsed.message, /token=\[redacted\]/)
  assert.doesNotMatch(act.parsed.message, /SecretUser|abc123/)

  // Trigger owned password dialog -> whole frame blacked out
  host.sim.openOwnedDialog({ modal: false, password: true })
  host.sim.focusedHwnd.set(101, host.sim.childPanelHwnd)
  const fPwd = await host.captureWindow({ source: 'window' })
  assert.equal(fPwd.privacy.status, 'blocked')
  assert.equal(fPwd.tree, '')
  const savedBuf = [...host.attachmentsSaved.values()].at(-1)!
  const { data } = await sharp(savedBuf).removeAlpha().raw().toBuffer({ resolveWithObject: true })
  for (let i = 0; i < data.length; i++) {
    assert.ok(data[i] <= 12)
  }

  // Export diagnostics -> ZIP sha256 matches and masks all user/secret strings
  const exp = await host.callTool('desktop_export_diagnostics', { recentFrames: 2 })
  assert.equal(exp.isError, false, exp.text)
  assert.equal(exp.parsed.frames, 2)
  assert.doesNotMatch(exp.parsed.filePathDisplay, /SecretUser/)
  const zipBytes = await readFile(exp.parsed.filePath)
  assert.equal(createHash('sha256').update(zipBytes).digest('hex'), exp.parsed.sha256)
  assert.equal(zipBytes.includes(Buffer.from('SecretUser')), false)
  assert.equal(zipBytes.includes(Buffer.from('abc123')), false)
})

test('T4-06: Strict-Mode (1.0.0-rc.6 Rollback Parity) Workflow', async (t) => {
  await importWindowFamilyModule()
  const host = await createE2EHost(t, { config: { childWindowRouting: 'strict' } })
  await host.openAndSelectMain()

  // Child Panel succeeds in strict mode
  const f1 = await host.captureWindow({ source: 'window' })
  const panelRes = await host.callTool('desktop_execute_action', {
    frameId: f1.id,
    epoch: f1.epoch,
    action: { type: 'click', x: 600, y: 295, button: 'right', count: 1 },
  })
  assert.equal(panelRes.parsed.outcome, 'delivered')

  // Open owned popup P -> action refused in strict mode
  host.sim.openOwnedDialog({ modal: false, overlapMain: true })
  const f2 = await host.captureWindow({ source: 'window' })
  const refusedP = await host.callTool('desktop_execute_action', {
    frameId: f2.id,
    epoch: f2.epoch,
    action: { type: 'key', x: 190, y: 190, key: 'enter', modifiers: [] },
  })
  assert.equal(refusedP.parsed.outcome, 'refused')
  assert.equal(refusedP.parsed.frameReusable, true)

  // Desktop observation returns windowId: null
  const desktopFrame = await host.captureWindow({ source: 'desktop' })
  assert.equal(desktopFrame.windowId, null)

  // Explicit select_window(P.id) -> action succeeds -> close P -> reconcileDeadSelection returns to observing
  const windows = (await host.callTool('desktop_get_windows', {})).parsed as DesktopWindow[]
  const popup = windows.find(w => w.title === 'DSH Owned Dialog Fixture')!
  await host.callTool('desktop_select_window', { windowId: popup.id })
  const f3 = await host.captureWindow({ source: 'window' })
  const okP = await host.callTool('desktop_execute_action', {
    frameId: f3.id,
    epoch: f3.epoch,
    action: { type: 'key', x: 100, y: 100, key: 'enter', modifiers: [] },
  })
  assert.equal(okP.parsed.outcome, 'delivered')

  const closed = await host.callTool('desktop_window_control', { action: 'close', windowId: popup.id })
  assert.equal(closed.parsed.outcome, 'closed')
  assert.equal(closed.parsed.state.window, null)
  assert.equal(closed.parsed.state.status, 'observing')
})

test('T4-07: End-to-End Release Verification & Isolated Install Probe', async t => {
  // 1. Public schema check
  const { stdout: apiOut } = await runNodeScript(join(REPO_ROOT, 'scripts', 'export-public-api.mjs'), ['--check'])
  assert.match(apiOut, /Verified 27 desktop tool schemas/)

  // 2. Version & UTF-8 no-BOM JSON checks
  const pkg = await readJsonNoBom<Record<string, any>>(join(REPO_ROOT, 'package.json'))
  const lock = await readJsonNoBom<Record<string, any>>(join(REPO_ROOT, 'package-lock.json'))
  assert.equal(pkg.version, '1.0.0-rc.9')
  assert.equal(lock.version, '1.0.0-rc.9')
  assert.equal(pkg.engines?.dsh, '^0.3.0-rc.2 || 0.4.0-alpha.1')

  // 3. Docs sync & historical TEST_REPORT untouched
  const [designDoc, apiDoc, changelogDoc, limDoc, platDoc] = await Promise.all([
    readFile(join(REPO_ROOT, 'docs', 'CHILD-WINDOW-DESIGN.md'), 'utf8'),
    readFile(join(REPO_ROOT, 'docs', 'PUBLIC-API.md'), 'utf8'),
    readFile(join(REPO_ROOT, 'docs', 'CHANGELOG.md'), 'utf8'),
    readFile(join(REPO_ROOT, 'docs', 'KNOWN-LIMITATIONS.md'), 'utf8'),
    readFile(join(REPO_ROOT, 'docs', 'SUPPORTED-PLATFORMS.md'), 'utf8'),
  ])
  assert.match(designDoc, /UI-TARS-2|2509\.02544/)
  assert.match(apiDoc, /1\.0\.0-rc\.9/)
  assert.match(apiDoc, /1\.0\.0-rc\.8/)
  assert.match(apiDoc, /1\.0\.0-rc\.7/)
  assert.match(changelogDoc, /1\.0\.0-rc\.9/)
  assert.match(changelogDoc, /1\.0\.0-rc\.8/)
  assert.match(changelogDoc, /1\.0\.0-rc\.7/)
  assert.match(limDoc, /1\.0\.0-rc\.9/)
  assert.match(limDoc, /1\.0\.0-rc\.8/)
  assert.match(limDoc, /childWindowRouting|1\.0\.0-rc\.7/)
  assert.match(platDoc, /1\.0\.0-rc\.7|childWindowRouting|window-family|窗口族/)
  await assertHistoricalReportsUntouched()

  // 4. verify:package
  const { stdout: packOut } = await runNpmScript(['run', 'verify:package'])
  assert.match(packOut, /"status":\s*"passed"/)

  // 5. rc.9 tarball + install smoke
  const rc9Tgz = join(REPO_ROOT, 'artifacts', 'releases', '1.0.0-rc.9', 'dsh-plugin-virtual-desktop-1.0.0-rc.9.tgz')
  const verified = await verifyTarball(rc9Tgz)
  assert.equal(verified.version, '1.0.0-rc.9')
  const smoke = await readJsonNoBom<Record<string, any>>(join(REPO_ROOT, 'artifacts', 'install-smoke', 'latest.json'))
  assert.equal(smoke.status, 'passed')
  assert.equal(smoke.probe?.plugin?.version, '1.0.0-rc.9')

  // 6. rc.6, rc.7 & rc.8 rollback retention
  await t.test('rc.6 rollback retained by local rc.7', async t => {
    if (!await hasRc6Archive()) return t.skip('Published rc.7 has no rc.6 rollback')
    const rc6Tgz = await readFile(join(REPO_ROOT, 'artifacts', 'releases', '1.0.0-rc.6', 'dsh-plugin-virtual-desktop-1.0.0-rc.6.tgz'))
    const rc6Rollback = await readFile(join(REPO_ROOT, 'artifacts', 'releases', '1.0.0-rc.7', 'rollback', 'dsh-plugin-virtual-desktop-1.0.0-rc.6.tgz'))
    assert.equal(
      createHash('sha256').update(rc6Tgz).digest('hex'),
      createHash('sha256').update(rc6Rollback).digest('hex'),
    )
  })
  const rc7Tgz = await readFile(join(REPO_ROOT, 'artifacts', 'releases', '1.0.0-rc.7', 'dsh-plugin-virtual-desktop-1.0.0-rc.7.tgz'))
  const rc7Rollback = await readFile(join(REPO_ROOT, 'artifacts', 'releases', '1.0.0-rc.8', 'rollback', 'dsh-plugin-virtual-desktop-1.0.0-rc.7.tgz'))
  assert.equal(
    createHash('sha256').update(rc7Tgz).digest('hex'),
    createHash('sha256').update(rc7Rollback).digest('hex'),
  )
  const rc8Tgz = await readFile(join(REPO_ROOT, 'artifacts', 'releases', '1.0.0-rc.8', 'dsh-plugin-virtual-desktop-1.0.0-rc.8.tgz'))
  const rc8Rollback = await readFile(join(REPO_ROOT, 'artifacts', 'releases', '1.0.0-rc.9', 'rollback', 'dsh-plugin-virtual-desktop-1.0.0-rc.8.tgz'))
  assert.equal(
    createHash('sha256').update(rc8Tgz).digest('hex'),
    createHash('sha256').update(rc8Rollback).digest('hex'),
  )
})
