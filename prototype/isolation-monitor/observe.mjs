import { lstat, readFile, writeFile } from 'node:fs/promises'
import { basename, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { parseArgs } from 'node:util'
import koffi from 'koffi'

const sampleIntervalMs = 15
const maximumSampleGapMs = 150
const stableBaselineMs = 400
const fixtureCounters = ['clicks', 'doubles', 'rights', 'wheels', 'drags']

function windowsSampler() {
  if (process.platform !== 'win32') throw new Error('The isolation monitor requires Windows')
  const user = koffi.load('user32.dll')
  const kernel = koffi.load('kernel32.dll')
  const wts = koffi.load('wtsapi32.dll')
  const getCursor = user.func('int __stdcall GetPhysicalCursorPos(_Out_ int32_t* point)')
  const getForeground = user.func('uintptr_t __stdcall GetForegroundWindow()')
  const getWindowOwner = user.func('uint32_t __stdcall GetWindowThreadProcessId(uintptr_t window, _Out_ uint32_t* pid)')
  const getSession = kernel.func('int __stdcall ProcessIdToSessionId(uint32_t pid, _Out_ uint32_t* session)')
  const getChildSession = wts.func('int __stdcall WTSGetChildSessionId(_Out_ uint32_t* session)')
  const queryId = (call, ...args) => {
    const id = [0]
    return call(...args, id) && id[0] > 0 && id[0] !== 0xffffffff ? id[0] : null
  }
  const coordinates = [0, 0]
  return {
    sessionOf: pid => queryId(getSession, pid),
    childSession: () => queryId(getChildSession),
    desktop: () => {
      const foreground = getForeground()
      if (!foreground || !getCursor(coordinates)) return null
      return { foreground, x: coordinates[0], y: coordinates[1] }
    },
    owner: window => queryId(getWindowOwner, window),
  }
}

async function statIfPresent(path) {
  try {
    return await lstat(path)
  } catch (error) {
    if (error.code === 'ENOENT') return null
    throw error
  }
}

async function readFixture(path) {
  const before = await lstat(path)
  if (!before.isFile() || before.size > 64 * 1024) throw new Error('Invalid host fixture state file')
  const fixture = JSON.parse(await readFile(path, 'utf8'))
  const after = await lstat(path)
  if (!after.isFile() || before.ino !== after.ino || before.mtimeMs !== after.mtimeMs || before.size !== after.size) {
    throw new Error('Host fixture was being updated during the read')
  }
  if (!Number.isSafeInteger(fixture.pid) || fixture.pid <= 0 || typeof fixture.text !== 'string'
    || !fixtureCounters.every(key => Number.isSafeInteger(fixture[key]) && fixture[key] >= 0)) {
    throw new Error('Host fixture state is missing its PID, text, or counters')
  }
  return { fixture, stamp: fileStamp(after) }
}

function fileStamp(stats) {
  return `${stats.ino}:${stats.mtimeMs}:${stats.size}`
}

function fixtureMatches(before, after) {
  return before.pid === after.pid && before.text === after.text
    && fixtureCounters.every(key => before[key] === after[key])
}

async function observe(paths, timeoutMs) {
  const result = {
    schemaVersion: 1, passed: false, hostSessionId: null, childSessionId: null,
    startedAt: null, endedAt: null, termination: 'failed-before-ready', samples: 0, maxSampleGapMs: 0,
    cursorChanges: 0, cursorChangedAt: [], foregroundChanges: 0, invalidSamples: 0,
    fixtureWrites: 0, fixtureUnchanged: false, failures: [],
  }
  try {
    const sampler = windowsSampler()
    result.hostSessionId = sampler.sessionOf(process.pid)
    result.childSessionId = sampler.childSession()
    if (!result.hostSessionId || !result.childSessionId || result.childSessionId === result.hostSessionId) {
      throw new Error('Windows did not report a distinct, active child session')
    }
    const baseline = await readFixture(paths.fixture)
    let initial = sampler.desktop()
    const focusDeadline = performance.now() + 25000
    while ((!initial || sampler.owner(initial.foreground) !== baseline.fixture.pid) &&
        performance.now() < focusDeadline) {
      await delay(100)
      initial = sampler.desktop()
    }
    if (!initial || sampler.owner(initial.foreground) !== baseline.fixture.pid
      || sampler.sessionOf(baseline.fixture.pid) !== result.hostSessionId) {
      throw new Error('The controlled host fixture must own foreground in the monitor session')
    }
    let previous = initial
    let previousStamp = baseline.stamp
    let previousTime = performance.now()
    const begin = previousTime
    result.startedAt = Date.now()
    result.samples = 1

    const sample = async () => {
      const current = sampler.desktop()
      const sampleTime = performance.now()
      result.maxSampleGapMs = Math.max(result.maxSampleGapMs, Math.ceil(sampleTime - previousTime))
      previousTime = sampleTime
      result.samples++
      if (!current) {
        result.invalidSamples++
      } else {
        if (current.x !== previous.x || current.y !== previous.y) {
          result.cursorChanges++
          if (result.cursorChangedAt.length < 30) result.cursorChangedAt.push(Date.now())
        }
        if (current.foreground !== previous.foreground) result.foregroundChanges++
        previous = current
      }
      const stats = await statIfPresent(paths.fixture)
      const stamp = stats?.isFile() ? fileStamp(stats) : null
      if (stamp !== previousStamp) result.fixtureWrites++
      previousStamp = stamp
    }

    while (performance.now() - begin < stableBaselineMs) {
      await delay(sampleIntervalMs)
      await sample()
    }
    if (result.cursorChanges || result.foregroundChanges || result.invalidSamples || result.fixtureWrites
      || result.maxSampleGapMs > maximumSampleGapMs) {
      throw new Error('The host baseline was unstable before the monitor became ready')
    }
    const { schemaVersion, hostSessionId, childSessionId, startedAt } = result
    await writeFile(paths.ready, JSON.stringify({ schemaVersion, hostSessionId, childSessionId, startedAt }), { flag: 'wx' })
    result.termination = 'observer-error'
    const deadline = performance.now() + timeoutMs
    for (;;) {
      await delay(sampleIntervalMs)
      await sample()
      const stop = await statIfPresent(paths.stop)
      if (stop) {
        if (!stop.isFile()) throw new Error('The monitor stop path must be a regular file')
        result.termination = 'stop-file'
        break
      }
      if (performance.now() >= deadline) {
        result.termination = 'timeout'
        result.failures.push('The run did not signal completion before the monitor timed out')
        break
      }
    }
    const final = await readFixture(paths.fixture)
    await sample()
    result.fixtureUnchanged = final.stamp === baseline.stamp && fixtureMatches(baseline.fixture, final.fixture)
      && sampler.owner(previous.foreground) === baseline.fixture.pid
      && sampler.sessionOf(baseline.fixture.pid) === result.hostSessionId
    if (!result.fixtureUnchanged || result.fixtureWrites) result.failures.push('The controlled host fixture changed or lost its identity')
    if (result.cursorChanges || result.foregroundChanges) result.failures.push('The host cursor or foreground changed')
    if (result.invalidSamples || result.maxSampleGapMs > maximumSampleGapMs) result.failures.push('The monitor had a gap in desktop sampling')
    if (sampler.childSession() !== result.childSessionId) result.failures.push('The observed child session changed during the run')
    result.passed = result.termination === 'stop-file' && result.failures.length === 0
  } catch (error) {
    result.failures.push(error instanceof SyntaxError ? 'The host fixture state was not valid JSON' : error.message)
  } finally {
    result.endedAt = Date.now()
    await writeFile(paths.output, `${JSON.stringify(result, null, 2)}\n`, { flag: 'wx' })
  }
  return result.passed
}

async function main() {
  const { values } = parseArgs({ options: {
    'host-fixture': { type: 'string' },
    'ready-file': { type: 'string' },
    'stop-file': { type: 'string' },
    output: { type: 'string' },
    'timeout-ms': { type: 'string', default: '120000' },
  } })
  const keys = ['host-fixture', 'ready-file', 'stop-file', 'output']
  if (keys.some(key => !values[key])) throw new Error('Supply --host-fixture, --ready-file, --stop-file and --output')
  const [fixture, ready, stop, output] = keys.map(key => resolve(values[key]))
  if (basename(fixture).toLowerCase() !== 'fixture-state.json') throw new Error('Use the controlled fixture-state.json')
  if (new Set([fixture, ready, stop, output].map(path => path.toLowerCase())).size !== 4) {
    throw new Error('Fixture, ready, stop and output paths must be distinct')
  }
  if ((await Promise.all([ready, stop, output].map(statIfPresent))).some(Boolean)) {
    throw new Error('Choose fresh paths for ready, stop and output files')
  }
  const timeoutMs = Number(values['timeout-ms'])
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 600000) {
    throw new Error('--timeout-ms must be an integer between 1000 and 600000')
  }
  process.exitCode = await observe({ fixture, ready, stop, output }, timeoutMs) ? 0 : 1
}

await main().catch(error => {
  process.stderr.write(`${error.message}\n`)
  process.exitCode = 1
})
