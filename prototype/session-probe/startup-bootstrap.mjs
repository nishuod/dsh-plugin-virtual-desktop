import { spawn } from 'node:child_process'
import { readFile, writeFile } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import koffi from 'koffi'

// Explorer starts this through a short-lived shortcut during the test logon.
// It cannot start the probe from the original session or an unrelated session.
const [parentText, evidence] = process.argv.slice(2)
const parentId = Number(parentText)
if (!Number.isInteger(parentId) || parentId <= 0 || !evidence || !isAbsolute(evidence)) process.exit(2)

const kernel = koffi.load('kernel32.dll')
const sessionOf = kernel.func('int __stdcall ProcessIdToSessionId(uint32_t pid, _Out_ uint32_t* session)')
const observed = [0]
if (!sessionOf(process.pid, observed) || !observed[0] || observed[0] === parentId) process.exit(1)

const deadline = Date.now() + 35_000
while (Date.now() < deadline) {
  const binding = await readFile(join(evidence, 'viewer-connected.json'), 'utf8').then(JSON.parse).catch(() => null)
  if (binding?.state === 'logged_in' && binding.parentSessionId === parentId &&
      binding.childSessionId === observed[0] && Date.now() - Date.parse(binding.updatedAt) < 45_000) {
    const probe = fileURLToPath(new URL('./probe.mjs', import.meta.url))
    const options = JSON.parse(await readFile(join(evidence, 'probe-options.json'), 'utf8'))
    if (!['foreground', 'background', 'mixed'].includes(options.delivery)) process.exit(2)
    const worker = spawn(process.execPath, [
      probe, '--host-session', String(parentId), '--child-session', String(observed[0]), '--evidence', evidence,
      '--delivery', options.delivery,
      '--ready-file', join(evidence, 'child-ready.json'), '--start-file', join(evidence, 'child-start.json'),
    ], { windowsHide: true, stdio: 'ignore' })
    worker.on('error', error => {
      void writeFile(join(evidence, 'bootstrap-error.json'), JSON.stringify({ error: error.code }), { flag: 'wx' })
        .catch(() => {})
      process.exitCode = 1
    })
    worker.on('exit', code => { process.exitCode = code ?? 1 })
    break
  }
  await delay(150)
}
