import { execFileSync } from 'node:child_process'
import { join, resolve } from 'node:path'

if (process.platform === 'win32' && process.arch === 'x64') {
  const fixture = resolve('tests', 'fixtures')
  const compiler = join(process.env.SystemRoot ?? 'C:\\Windows', 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe')
  execFileSync(compiler, [
    '/nologo', '/target:winexe', '/platform:x64',
    '/reference:System.Windows.Forms.dll', '/reference:System.Drawing.dll',
    `/win32manifest:${join(fixture, 'fixture.manifest')}`,
    `/out:${join(fixture, 'dsh-desktop-fixture.exe')}`,
    join(fixture, 'DesktopFixture.cs'),
  ], { stdio: 'inherit', windowsHide: true })
  execFileSync(process.execPath, ['scripts/bench.mjs'], { stdio: 'inherit' })
}
