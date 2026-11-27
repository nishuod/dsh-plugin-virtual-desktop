import assert from 'node:assert/strict'
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { ChildSessionClient } from '../src/child-session-client.ts'
import { NativeSession } from '../src/native-session.ts'

const signal = () => AbortSignal.timeout(5000)
const options = { timeoutMs: 5000, frameAgeMs: 30000, maxDimension: 1280, imageBytes: 512000 }
const runtime = {
  backend: 'windows-attended', isolated: false, status: 'observing', epoch: 1, window: null, foregroundAllowed: false,
  inputMode: 'ask-each-action', lastResult: 'fixture',
  capabilities: { windowCapture: true, desktopCapture: true, regionCapture: true, clipboard: false, autonomousTask: false },
}

async function fixture(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-child-history-test-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  t.mock.method(ChildSessionClient.prototype, 'open', async () => ({ parentSessionId: 1, childSessionId: 39 }))
  t.mock.method(ChildSessionClient.prototype, 'call', async (method: string) => method === 'stop' ? { ...runtime, status: 'stopped' } : runtime)
  t.mock.method(ChildSessionClient.prototype, 'close', async () => {})
  const create = () => new NativeSession({ ...options, sessionHistoryDirectory: directory })
  return { create, directory }
}

test('a restarted host distinguishes lost and never-connected without restoring authority', async t => {
  const { create, directory } = await fixture(t)
  const first = create()
  assert.deepEqual(await first.childSessionHistory(signal()), { state: 'never-connected' })
  const active = await first.enable(signal(), 'windows-child-session')
  assert.deepEqual(await first.childSessionHistory(signal()), { state: 'connected' })
  const filenames = await readdir(directory)
  assert.equal(filenames.length, 1)
  const record = await readFile(join(directory, filenames[0]), 'utf8')
  assert.doesNotMatch(record, /"epoch"|"window"|"pid"|"auth"|"recoveryToken"|"frame"/)

  first.beginHostShutdown()
  // Disposal can stop an experimental task as part of the host shutdown.
  await first.control('stop', signal())
  await first.close()
  const restarted = create()
  const history = await restarted.childSessionHistory(signal())
  assert.equal(history.state, 'session-lost')
  if (history.state !== 'session-lost') throw Error('Missing session history')
  assert.equal(history.lastConnectionId, active.connectionId)
  assert.equal(history.lastChildSessionId, 39)
  assert.match(history.lostAt, /^\d{4}-\d\d-\d\dT.+Z$/)
  assert.equal(history.nextTool, 'desktop_open_child_session')
  assert.match(history.hint, /窗口绑定已失效.*重新打开应用/)
  const status = await restarted.status(signal())
  assert.equal(status.connectionId, undefined)
  assert.equal(status.childSessionId, undefined)
  assert.equal(status.epoch, 0)
  assert.equal(status.window, null)
  await assert.rejects(restarted.capture('window', undefined, signal()))
  const current = await restarted.enable(signal(), 'windows-child-session')
  assert.notEqual(current.connectionId, active.connectionId)
  assert.deepEqual(await restarted.childSessionHistory(signal()), { state: 'connected' })
  await restarted.control('stop', signal())
  assert.deepEqual(await create().childSessionHistory(signal()), { state: 'released' })
})

test('an abrupt restart is reported as lost; a confirmed reset of this host is released', async t => {
  const { create } = await fixture(t)
  const first = create()
  const active = await first.enable(signal(), 'windows-child-session')
  const restarted = create()
  const lost = await restarted.childSessionHistory(signal())
  assert.equal(lost.state, 'session-lost')
  if (lost.state === 'session-lost') assert.equal(lost.lastConnectionId, active.connectionId)
  assert.deepEqual(await restarted.childSessionHistory(signal()), lost)
  // Reset with no retained ownership cannot claim it released a previous host's child.
  await restarted.resetChildSession(signal())
  assert.deepEqual(await restarted.childSessionHistory(signal()), lost)
  await first.resetChildSession(signal())
  assert.deepEqual(await create().childSessionHistory(signal()), { state: 'released' })
})

test('an unreadable or invalid history record cannot enable a session', async t => {
  const { create, directory } = await fixture(t)
  await writeFile(join(directory, '999999999999999-88888888-8888-4888-8888-888888888888.json'), '{"version":1,"state":"connected","window":{"id":"untrusted"}}')
  const runtime = create()
  assert.deepEqual(await runtime.childSessionHistory(signal()), { state: 'never-connected' })
  assert.equal((await runtime.status(signal())).window, null)
})

test('R6 remembers previewPreferred across host restart without storing authority or silently resetting preference', async t => {
  const { create, directory } = await fixture(t)
  const first = create()
  const active = await first.enable(signal(), 'windows-child-session')
  assert.equal(first.consumePendingPreviewAutoRestore(active.connectionId), false)

  // User opens preview -> preference persisted on disk without sensitive/authority fields.
  await first.recordPreviewPreference(true)
  const files = await readdir(directory)
  assert.equal(files.length, 1)
  const raw = await readFile(join(directory, files[0]), 'utf8')
  assert.match(raw, /"previewPreferred":true/)
  assert.doesNotMatch(raw, /"epoch"|"window"|"pid"|"auth"|"recoveryToken"|"frame"/)

  // Simulate Harness restart (host shutdown -> session-lost).
  first.beginHostShutdown()
  await first.control('stop', signal())
  await first.close()

  const restarted = create()
  const lost = await restarted.childSessionHistory(signal())
  assert.equal(lost.state, 'session-lost')

  // Reconnecting after session-lost marks pending auto-restore once and preserves preference even if restore fails.
  const reconnected = await restarted.enable(signal(), 'windows-child-session')
  assert.equal(restarted.consumePendingPreviewAutoRestore(reconnected.connectionId), true)
  assert.equal(restarted.consumePendingPreviewAutoRestore(reconnected.connectionId), false)

  // If the second host also restarts without user hiding preview, preference is still preserved.
  const afterSecondCrash = create()
  const reconnected2 = await afterSecondCrash.enable(signal(), 'windows-child-session')
  assert.equal(afterSecondCrash.consumePendingPreviewAutoRestore(reconnected2.connectionId), true)

  // Explicit hide clears preview preference; subsequent restart does not auto-restore.
  await afterSecondCrash.recordPreviewPreference(false)
  afterSecondCrash.beginHostShutdown()
  await afterSecondCrash.close()
  const third = create()
  const reconnected3 = await third.enable(signal(), 'windows-child-session')
  assert.equal(third.consumePendingPreviewAutoRestore(reconnected3.connectionId), false)
})

