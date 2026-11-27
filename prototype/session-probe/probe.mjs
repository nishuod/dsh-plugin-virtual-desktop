import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { copyFile, mkdir, mkdtemp, open, readFile, stat, writeFile } from 'node:fs/promises'
import { isAbsolute, join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

const fixtureTitle = 'DSH Desktop Test Fixture'
const sampleText = '观察 → 执行 → 验证：中文输入 ✓'
const limits = { frameAgeMs: 60000, maxDimension: 1280, imageBytes: 512000 }
const usage = 'node prototype/session-probe/probe.mjs --host-session <id> --child-session <id> --evidence <absolute dir> [--delivery foreground|background|mixed] [--ready-file <absolute path> --start-file <absolute path>]'

function sessionNumber(value, label) {
  assert.match(value ?? '', /^[1-9]\d{0,9}$/, `A positive ${label} session ID is required`)
  const id = Number(value)
  assert.ok(id < 0xffffffff, `Invalid ${label} session ID`)
  return id
}

async function readWin32() {
  assert.equal(process.platform, 'win32', 'Windows is required')
  const { default: koffi } = await import('koffi')
  const kernel = koffi.load('kernel32.dll')
  const wts = koffi.load('wtsapi32.dll')
  const user = koffi.load('user32.dll')
  const processSession = kernel.func('int __stdcall ProcessIdToSessionId(uint32_t pid, _Out_ uint32_t* session)')
  const activeConsole = kernel.func('uint32_t __stdcall WTSGetActiveConsoleSessionId()')
  const query = wts.func('int __stdcall WTSQuerySessionInformationW(void* server, uint32_t session, int field, _Out_ void** value, _Out_ uint32_t* size)')
  const free = wts.func('void __stdcall WTSFreeMemory(void* value)')
  const openDesktop = user.func('void* __stdcall OpenInputDesktop(uint32_t flags, int inherit, uint32_t access)')
  const getDesktopInfo = user.func('int __stdcall GetUserObjectInformationW(void* object, int index, _Out_ void* value, uint32_t size, _Out_ uint32_t* required)')
  const closeDesktop = user.func('int __stdcall CloseDesktop(void* desktop)')
  const getForeground = user.func('uintptr_t __stdcall GetForegroundWindow()')
  const getWindowPid = user.func('uint32_t __stdcall GetWindowThreadProcessId(uintptr_t window, _Out_ uint32_t* pid)')
  const findWindow = user.func('uintptr_t __stdcall FindWindowExW(uintptr_t parent, uintptr_t after, const str16 className, const str16 title)')
  const isVisible = user.func('int __stdcall IsWindowVisible(uintptr_t window)')
  const isMinimized = user.func('int __stdcall IsIconic(uintptr_t window)')
  const setForeground = user.func('int __stdcall SetForegroundWindow(uintptr_t window)')

  function sessionId(pid) {
    assert.ok(Number.isInteger(pid) && pid > 0, 'Expected a live owned process ID')
    const output = [0]
    assert.ok(processSession(pid, output), `Cannot read session of process ${pid}`)
    return output[0]
  }

  function sessionValue(id, field, bytes, type) {
    const output = [null]
    const length = [0]
    assert.ok(query(null, id, field, output, length), `Cannot read WTS field ${field} for session ${id}`)
    try {
      assert.ok(output[0] && length[0] >= bytes, `WTS field ${field} has invalid size`)
      return koffi.decode(output[0], type)
    } finally {
      if (output[0]) free(output[0])
    }
  }

  function desktopName() {
    const desktop = openDesktop(0, 0, 1) // DESKTOP_READOBJECTS
    assert.ok(desktop, 'Cannot open the interactive input desktop')
    try {
      const output = Buffer.alloc(512)
      const length = [0]
      assert.ok(getDesktopInfo(desktop, 2, output, output.length, length), 'Cannot identify the input desktop') // UOI_NAME
      assert.ok(length[0] >= 2 && length[0] <= output.length, 'Invalid input desktop name length')
      return output.subarray(0, length[0] - 2).toString('utf16le')
    } finally {
      closeDesktop(desktop)
    }
  }

  function windowPid(window) {
    const output = [0]
    return window && getWindowPid(window, output) ? output[0] : 0
  }

  function fixtureWindow(pid) {
    let window = 0
    for (let i = 0; i < 32; i++) {
      window = findWindow(0, window, null, fixtureTitle)
      if (!window) return 0
      if (windowPid(window) === pid && isVisible(window) && !isMinimized(window)) return window
    }
    return 0
  }

  function requestFixtureForeground(window, pid) {
    assert.equal(windowPid(window), pid, 'Refusing to activate a window outside the owned fixture PID')
    assert.ok(isVisible(window) && !isMinimized(window), 'Refusing to activate a hidden or minimized fixture')
    return Boolean(setForeground(window))
  }

  return { activeConsole, desktopName, fixtureWindow, getForeground, requestFixtureForeground, sessionId, sessionValue, windowPid }
}

function fixtureStateSnapshot(state) {
  return { pid: state.pid, text: state.text, clicks: state.clicks, wheels: state.wheels }
}

async function waitForFixtureState(path, fixture, signal, accepts) {
  const deadline = Date.now() + 4000
  do {
    signal.throwIfAborted()
    assert.ok(fixture.exitCode === null && fixture.signalCode === null, 'The owned fixture exited')
    let state
    try {
      state = JSON.parse(await readFile(path, 'utf8'))
    } catch (error) {
      // The WinForms fixture can have its state file open during the write.
      if (!(error instanceof SyntaxError) && !['ENOENT', 'EBUSY', 'EPERM', 'EACCES'].includes(error.code)) throw error
    }
    if (state) {
      assert.equal(state.pid, fixture.pid, 'Saved state belongs to a different process')
      assert.equal(typeof state.text, 'string', 'Invalid saved fixture text')
      for (const key of ['clicks', 'wheels']) {
        assert.ok(Number.isSafeInteger(state[key]) && state[key] >= 0, `Invalid saved fixture ${key}`)
      }
      if (accepts(state)) return state
    }
    await delay(100, undefined, { signal })
  } while (Date.now() < deadline)
  throw new Error('The fixture did not report the expected saved state')
}

function validateFrame(frame, windowId) {
  assert.equal(frame?.source, 'window', 'The capture must be limited to the fixture window')
  assert.equal(frame.windowId, windowId, 'Capture belongs to a different window')
  assert.equal(frame.mimeType, 'image/jpeg', 'Expected a JPEG screenshot')
  assert.ok(frame.width > 0 && frame.height > 0 && frame.width <= limits.maxDimension && frame.height <= limits.maxDimension)
  assert.ok(typeof frame.data === 'string' && frame.data.length <= Math.ceil(limits.imageBytes / 3) * 4)
}

async function saveScreenshot(evidence, filename, frame) {
  const { default: sharp } = await import('sharp')
  const jpeg = Buffer.from(frame.data, 'base64')
  assert.ok(jpeg.length > 0 && jpeg.length <= limits.imageBytes)
  const image = sharp(jpeg, { limitInputPixels: limits.maxDimension ** 2 })
  const metadata = await image.metadata()
  assert.equal(metadata.format, 'jpeg')
  assert.equal(metadata.width, frame.width)
  assert.equal(metadata.height, frame.height)
  const stats = await image.stats()
  assert.ok(stats.channels.some(channel => channel.stdev > 5), 'Screenshot appears blank')
  await writeFile(join(evidence, filename), jpeg, { flag: 'wx' })
  return { file: filename, frameId: frame.id, width: frame.width, height: frame.height, bytes: jpeg.length, sha256: createHash('sha256').update(jpeg).digest('hex') }
}

function actionPoint(state, control, window, frame) {
  const x = (state[`${control}X`] - window.x) * frame.width / window.width
  const y = (state[`${control}Y`] - window.y) * frame.height / window.height
  assert.ok(x >= 0 && x < frame.width && y >= 0 && y < frame.height, 'Fixture control is outside the captured window')
  return { x, y }
}

async function markerExists(path) {
  try {
    assert.ok((await stat(path)).isFile(), 'The start marker must be a file')
    return true
  } catch (error) {
    if (error.code === 'ENOENT') return false
    throw error
  }
}

async function awaitStartMarker(options, report) {
  assert.ok(!(await markerExists(options.startFile)), 'The start marker already exists')
  await writeFile(options.readyFile, `${JSON.stringify({
    schemaVersion: 1, pid: process.pid, hostSessionId: report.hostSessionId,
    expectedChildSessionId: report.expectedChildSessionId, observedSessionId: report.observedSessionId,
    fixturePid: report.fixturePid, fixtureSessionId: report.fixtureSessionId, foregroundPid: report.foregroundPid,
    readyAt: Date.now(),
  })}\n`, { flag: 'wx' })
  const deadline = Date.now() + 60000
  do {
    if (await markerExists(options.startFile)) return
    await delay(100)
  } while (Date.now() < deadline)
  throw new Error('Timed out waiting for the host start marker')
}

async function runProbe(options, report) {
  const { hostSessionId, expectedChildSessionId } = report
  const { evidence } = options
  let signal = AbortSignal.timeout(85000)
  const windows = await readWin32()

  function requireInteractiveChild() {
    signal.throwIfAborted()
    report.observedSessionId = windows.sessionId(process.pid)
    assert.equal(report.observedSessionId, expectedChildSessionId, 'Probe was not launched in the expected child session')
    assert.notEqual(report.observedSessionId, hostSessionId, 'The declared host session is forbidden')
    assert.notEqual(report.observedSessionId, windows.activeConsole(), 'The active console session is forbidden')
    assert.equal(windows.sessionValue(expectedChildSessionId, 8, 4, 'int32_t'), 0, 'Child session must be WTSActive')
    assert.equal(windows.sessionValue(expectedChildSessionId, 16, 2, 'uint16_t'), 2, 'Child session must use the RDP protocol')
    assert.equal(windows.desktopName(), 'Default', 'The child must have its Default input desktop')
  }

  let fixtureWindow = 0

  function requireOwnedFixture() {
    requireInteractiveChild()
    report.fixtureSessionId = windows.sessionId(report.fixturePid)
    assert.equal(report.fixtureSessionId, expectedChildSessionId, 'Fixture is outside the child session')
  }

  function readForeground() {
    const foreground = windows.getForeground()
    report.foregroundPid = windows.windowPid(foreground)
    return foreground
  }

  async function activateFixture(phase) {
    const activation = { phase, requested: false, requestAccepted: null, foregroundPid: null }
    report.activations.push(activation)
    const waitForPreviewFocus = phase === 'prepare' && options.startFile
    const deadline = Date.now() + (waitForPreviewFocus ? 60000 : 8000)
    do {
      requireOwnedFixture()
      const owned = windows.fixtureWindow(report.fixturePid)
      const foreground = readForeground()
      activation.foregroundPid = report.foregroundPid
      if (fixtureWindow) assert.equal(owned, fixtureWindow, 'The owned fixture window changed')
      if (owned) {
        if (!fixtureWindow && waitForPreviewFocus) {
          await writeFile(join(evidence, 'child-visible.json'), JSON.stringify({
            childSessionId: expectedChildSessionId, fixturePid: report.fixturePid,
          }), { flag: 'wx' })
        }
        fixtureWindow = owned
        if (foreground === fixtureWindow) return
        if (!activation.requested) {
          activation.requested = true
          activation.requestAccepted = windows.requestFixtureForeground(fixtureWindow, report.fixturePid)
        }
      }
      await delay(100, undefined, { signal })
    } while (Date.now() < deadline)
    if (!fixtureWindow) throw new Error(`Owned fixture window was not visible during ${phase}`)
    throw new Error(`Owned fixture did not obtain child foreground during ${phase} (foreground PID ${activation.foregroundPid}, fixture PID ${report.fixturePid})`)
  }

  function requireOwnedProcesses() {
    requireOwnedFixture()
    report.workerSessionId = windows.sessionId(report.workerPid)
    assert.equal(report.workerSessionId, expectedChildSessionId, 'Native worker is outside the child session')
    const foreground = readForeground()
    assert.ok(foreground === fixtureWindow && report.foregroundPid === report.fixturePid,
      `Owned fixture lost child foreground (foreground PID ${report.foregroundPid}, fixture PID ${report.fixturePid})`)
  }

  requireInteractiveChild()
  const { NativeClient } = await import('../../lib/native-client.js')
  const fixtureDir = await mkdtemp(join(evidence, 'child-fixture-'))
  const executable = join(fixtureDir, 'dsh-desktop-fixture.exe')
  const statePath = join(fixtureDir, 'fixture-state.json')
  await copyFile(fileURLToPath(new URL('../../tests/fixtures/dsh-desktop-fixture.exe', import.meta.url)), executable)
  report.fixtureStateFile = `${fixtureDir.split(/[\\/]/).at(-1)}/fixture-state.json`

  let fixture
  let client
  let enabled = false
  try {
    requireInteractiveChild()
    fixture = spawn(executable, [], { cwd: fixtureDir, stdio: 'ignore' })
    await once(fixture, 'spawn', { signal })
    report.fixturePid = fixture.pid
    requireOwnedFixture()
    const state = (accepts = () => true) => waitForFixtureState(statePath, fixture, signal, accepts)
    const initial = await state()
    assert.deepEqual(fixtureStateSnapshot(initial), { pid: fixture.pid, text: '', clicks: 0, wheels: 0 }, 'Expected a fresh, unused fixture')
    report.initialState = fixtureStateSnapshot(initial)
    await activateFixture('prepare')

    if (options.startFile) {
      await awaitStartMarker(options, report)
      signal = AbortSignal.timeout(85000)
      report.startedAt = Date.now()
      requireOwnedFixture()
      assert.deepEqual(fixtureStateSnapshot(await state()), report.initialState, 'The fixture state changed before the host started observation')
      await activateFixture('host-start')
    }

    requireInteractiveChild()
    client = new NativeClient(15000)
    await client.call('enable', limits, signal)
    enabled = true
    // NativeClient is private to this project. Fail closed if its compiled child handle changes.
    report.workerPid = client.child?.pid ?? null
    requireOwnedProcesses()

    async function findOwnedWindow() {
      const listed = await client.call('windows', null, signal)
      const owned = listed.filter(window => window.pid === fixture.pid && window.title === fixtureTitle)
      assert.equal(owned.length, 1, 'Expected exactly one window for the owned fixture PID')
      return owned[0]
    }

    const selected = await findOwnedWindow()
    requireOwnedProcesses()
    await client.call('select', { windowId: selected.id, foreground: options.delivery !== 'background' }, signal)

    async function capture() {
      requireOwnedProcesses()
      const frame = await client.call('capture', { source: 'window' }, signal)
      validateFrame(frame, selected.id)
      return frame
    }

    report.screenshots.before = await saveScreenshot(evidence, 'child-before.jpg', await capture())

    async function act(type, control, extra, accepts) {
      const delivery = options.delivery === 'mixed' ? (type === 'scroll' ? 'foreground' : 'background') : options.delivery
      const action = { type, delivery, startedAt: Date.now(), endedAt: null, outcome: 'not-issued', verified: false }
      report.actions.push(action)
      try {
        const window = await findOwnedWindow()
        assert.equal(window.id, selected.id, 'The selected fixture window changed')
        const frame = await capture()
        const before = await state()
        action.before = fixtureStateSnapshot(before)
        const point = actionPoint(before, control, window, frame)
        requireOwnedProcesses()
        action.outcome = 'unconfirmed'
        const result = await client.call('execute', {
          operationId: randomUUID(), frameId: frame.id, epoch: frame.epoch,
          delivery, action: { type, ...point, ...extra },
        }, signal)
        action.outcome = result.outcome
        action.frameBefore = frame.id
        action.frameAfter = result.after?.id ?? null
        assert.equal(result.outcome, 'delivered', result.message)
        validateFrame(result.after, selected.id)
        assert.notEqual(result.after.id, frame.id, 'Native worker returned a stale post-action frame')
        requireOwnedProcesses()
        const after = await state(current => accepts(before, current))
        action.after = fixtureStateSnapshot(after)
        action.verified = true
      } finally {
        action.endedAt = Date.now()
      }
    }

    await act('click', 'button', { button: 'left', count: 1 }, (before, after) => after.clicks === before.clicks + 1)
    await act('type', 'text', { text: sampleText }, (_before, after) => after.text === sampleText)
    await act('scroll', 'scroll', { direction: 'down', amount: 3 }, (before, after) => after.wheels > before.wheels)

    report.finalState = fixtureStateSnapshot(await state())
    assert.equal(report.finalState.clicks, report.initialState.clicks + 1)
    assert.equal(report.finalState.text, sampleText)
    assert.ok(report.finalState.wheels > report.initialState.wheels)
    report.screenshots.after = await saveScreenshot(evidence, 'child-after.jpg', await capture())
    assert.notEqual(report.screenshots.before.sha256, report.screenshots.after.sha256, 'Fixture screenshots did not change')
  } finally {
    if (enabled) {
      try {
        const stopped = await client.call('stop', null, AbortSignal.timeout(6000))
        assert.equal(stopped.status, 'stopped')
      } catch (error) {
        report.cleanupErrors.push(`Native worker stop: ${error.message}`)
      }
    }
    if (client) {
      try {
        await client.close()
      } catch (error) {
        report.cleanupErrors.push(`Native worker close: ${error.message}`)
      }
    }
    if (fixture?.pid && fixture.exitCode === null && fixture.signalCode === null) {
      try {
        const exited = once(fixture, 'exit', { signal: AbortSignal.timeout(5000) })
        fixture.kill()
        await exited
      } catch (error) {
        report.cleanupErrors.push(`Fixture exit: ${error.message}`)
      }
    }
  }
}

async function main() {
  const { values } = parseArgs({ options: {
    'host-session': { type: 'string' }, 'child-session': { type: 'string' },
    'start-file': { type: 'string' }, 'ready-file': { type: 'string' },
    evidence: { type: 'string' }, delivery: { type: 'string', default: 'foreground' }, help: { type: 'boolean' },
  } })
  if (values.help) {
    console.log(usage)
    return
  }
  const hostSessionId = sessionNumber(values['host-session'], 'host')
  const expectedChildSessionId = sessionNumber(values['child-session'], 'child')
  assert.ok(['foreground', 'background', 'mixed'].includes(values.delivery), 'Unsupported delivery mode')
  assert.notEqual(hostSessionId, expectedChildSessionId, 'Host and child session IDs must differ')
  assert.ok(values.evidence && isAbsolute(values.evidence), 'An absolute --evidence directory is required')
  const startFile = values['start-file']
  const readyFile = values['ready-file']
  assert.equal(startFile === undefined, readyFile === undefined, '--start-file and --ready-file must be provided together')
  const receiptPath = join(values.evidence, 'session-probe.json')
  if (startFile !== undefined) {
    assert.ok(isAbsolute(startFile) && isAbsolute(readyFile), 'The marker paths must be absolute')
    const paths = [startFile, readyFile, receiptPath].map(path => resolve(path).toLowerCase())
    assert.equal(new Set(paths).size, paths.length, 'Marker and receipt paths must differ')
  }
  await mkdir(values.evidence, { recursive: true })
  // Reserve this run once so an orchestrator never reads a prior run's receipt.
  const receipt = await open(receiptPath, 'wx')
  const report = {
    schemaVersion: 1, passed: false, startedAt: Date.now(), endedAt: null,
    hostSessionId, expectedChildSessionId, observedSessionId: null, delivery: values.delivery,
    fixturePid: null, fixtureSessionId: null, workerPid: null, workerSessionId: null,
    foregroundPid: null, activations: [], actions: [], initialState: null, finalState: null, screenshots: {}, cleanupErrors: [], error: null,
  }
  try {
    await runProbe({ evidence: values.evidence, startFile, readyFile, delivery: values.delivery }, report)
    assert.equal(report.cleanupErrors.length, 0, 'One or more owned child processes did not clean up cleanly')
    report.passed = true
  } catch (error) {
    report.error = error.message
  } finally {
    report.endedAt = Date.now()
    try {
      await receipt.writeFile(`${JSON.stringify(report, null, 2)}\n`, 'utf8')
    } finally {
      await receipt.close()
    }
  }
  console.log(JSON.stringify({ passed: report.passed, observedSessionId: report.observedSessionId, actions: report.actions.length, error: report.error }))
  if (!report.passed) process.exitCode = 1
}

main().catch(error => {
  console.error(error.message)
  process.exitCode = 1
})
