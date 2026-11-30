import { execFileSync } from 'node:child_process'
import { readFileSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { hasInteractiveWindowsDesktop } from './windows-desktop-tests.mjs'

function safeMtimeMs(filePath) {
  try {
    return statSync(filePath).mtimeMs
  } catch {
    return null
  }
}

function shouldCompileFixture() {
  if (!hasInteractiveWindowsDesktop) return false
  if (process.env.DSH_FORCE_FIXTURE_BUILD === '1') return true
  const fixtureDir = resolve('tests', 'fixtures')
  const exeMtime = safeMtimeMs(join(fixtureDir, 'dsh-desktop-fixture.exe'))
  if (exeMtime === null) return true
  const srcMtime = safeMtimeMs(join(fixtureDir, 'DesktopFixture.cs')) ?? 0
  const manifestMtime = safeMtimeMs(join(fixtureDir, 'fixture.manifest')) ?? 0
  return exeMtime < Math.max(srcMtime, manifestMtime)
}

function shouldRunBenchmark() {
  if (process.env.DSH_FORCE_BENCH === '1') return true
  const latestPath = resolve('artifacts', 'bench', 'latest.json')
  try {
    const raw = readFileSync(latestPath)
    const hasBom = raw.length >= 3 && raw[0] === 0xef && raw[1] === 0xbb && raw[2] === 0xbf
    if (hasBom) return true
    const report = JSON.parse(raw.toString('utf8'))
    if (report?.environment?.platform !== process.platform) return true
    if (!Array.isArray(report?.measurements) || report.measurements.length < 2) return true
    if (hasInteractiveWindowsDesktop) {
      return !(report.benchmarks?.preInputFamilyHitTest && report.benchmarks?.getWindows)
    }
    return report.kind !== 'synthetic-local-encoding-microbenchmark' || report.benchmarks !== undefined
  } catch {
    return true
  }
}

if (shouldCompileFixture()) {
  const fixture = resolve('tests', 'fixtures')
  const compiler = join(process.env.SystemRoot ?? 'C:\\Windows', 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe')
  execFileSync(compiler, [
    '/nologo', '/target:winexe', '/platform:x64',
    '/reference:System.Windows.Forms.dll', '/reference:System.Drawing.dll',
    `/win32manifest:${join(fixture, 'fixture.manifest')}`,
    `/out:${join(fixture, 'dsh-desktop-fixture.exe')}`,
    join(fixture, 'DesktopFixture.cs'),
  ], { stdio: 'inherit', windowsHide: true })
}

if (shouldRunBenchmark()) {
  execFileSync(process.execPath, ['scripts/bench.mjs'], { stdio: 'inherit' })
}
