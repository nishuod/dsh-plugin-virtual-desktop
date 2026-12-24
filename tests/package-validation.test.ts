import test from 'node:test'
import assert from 'node:assert/strict'
// @ts-ignore build-only ESM helper
import { validatePackageEntries } from '../scripts/verify-package.mjs'
// @ts-ignore build-only ESM helper
import { validateScenarios } from '../scripts/eval-contract.mjs'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'

const runtime = ['package.json', 'lib/index.js', 'lib/client.js', 'lib/cordis.patch.yml', 'lib/child-session-host/ChildSessionHost.exe', 'lib/types/index.d.ts',
  'docs/PUBLIC-API.md', 'docs/PUBLIC-API.schema.json', 'docs/PUBLIC-API.responses.schema.json', 'docs/PUBLIC-API.config.schema.json', 'docs/PRIVACY.md', 'docs/SECURITY.md'].map(path => ({path}))
test('release package permits declarations but rejects source, maps and private directories', () => {
  assert.deepEqual(validatePackageEntries(runtime), [])
  for (const path of ['src/index.ts', 'evidence/frame.png', 'artifacts/archive.tgz', 'docs/Artifacts/archive.tgz', 'lib/index.js.map', 'lib/source.ts', 'lib/tests/private.json', 'lib/../secret']) {
    assert.ok(validatePackageEntries([...runtime, {path}]).length > 0, path)
  }
  assert.ok(validatePackageEntries([...runtime, {path: 'lib/index.js', data: Buffer.from('//# sourceMappingURL=data:application/json;base64,e30=')}]).length > 0)
})
test('release package must resolve runtime entry points and never carry local dependencies', () => {
  assert.ok(validatePackageEntries(runtime, {main: './lib/missing.js'}).some((error: string) => error.includes('Unresolved')))
  assert.ok(validatePackageEntries(runtime, {dependencies: {bad: 'file:C:/private.tgz'}}).some((error: string) => error.includes('Local')))
  assert.ok(validatePackageEntries(runtime.filter(entry => !entry.path.endsWith('.exe'))).some((error: string) => error.includes('runtime missing')))
  assert.ok(validatePackageEntries(runtime.filter(entry => entry.path !== 'package.json')).some((error: string) => error.includes('runtime missing')))
  assert.ok(validatePackageEntries([...runtime,...runtime]).some((error: string) => error.includes('Duplicate')))
})

test('release package fails closed when a public API or privacy/security document is absent', () => {
  for (const path of ['docs/PUBLIC-API.md', 'docs/PUBLIC-API.schema.json', 'docs/PUBLIC-API.responses.schema.json', 'docs/PUBLIC-API.config.schema.json', 'docs/PRIVACY.md', 'docs/SECURITY.md']) {
    const errors = validatePackageEntries(runtime.filter(entry => entry.path !== path))
    assert.ok(errors.includes(`Required release document missing: ${path}`), path)
  }
})

test('evaluation catalog rejects missing assertions and duplicate cases', () => {
  const catalog = JSON.parse(readFileSync(new URL('../evals/scenarios.json', import.meta.url), 'utf8'))
  assert.equal(validateScenarios(catalog).length, 20)
  assert.throws(() => validateScenarios(catalog.slice(1)))
  const duplicate = structuredClone(catalog); duplicate[1].id = duplicate[0].id
  assert.throws(() => validateScenarios(duplicate))
  const noEvidence = structuredClone(catalog); noEvidence[0].expected.uiaChanged = false
  assert.throws(() => validateScenarios(noEvidence))
})

test('package manifest declares supported Harness versions without pinning dsh runtime packages in dependencies', () => {
  const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  const require = createRequire(import.meta.url)
  const semver = require('semver') as { satisfies: (v: string, r: string, opts?: { includePrerelease?: boolean }) => boolean }
  const range: string = manifest.engines?.dsh
  assert.equal(typeof range, 'string')
  for (const supported of ['0.3.0-rc.2', '0.3.0-rc.3', '0.3.0-rc.4', '0.3.0-rc.5', '0.3.0', '0.4.0-alpha.1']) {
    assert.equal(semver.satisfies(supported, range, { includePrerelease: true }), true, `expected ${range} to accept ${supported}`)
  }
  for (const unsupported of ['0.2.2-rc.5', '0.3.0-rc.1', '0.4.0-alpha.2', '0.4.0']) {
    assert.equal(semver.satisfies(unsupported, range, { includePrerelease: true }), false, `expected ${range} to reject ${unsupported}`)
  }
  const nodeRange: string = manifest.engines?.node
  assert.equal(typeof nodeRange, 'string')
  for (const supportedNode of ['24.22.1', '24.22.3', '26.13.1']) {
    assert.equal(semver.satisfies(supportedNode, nodeRange), true, `expected engines.node ${nodeRange} to accept ${supportedNode}`)
  }
  for (const unsupportedNode of ['24.22.0', '25.0.0']) {
    assert.equal(semver.satisfies(unsupportedNode, nodeRange), false, `expected engines.node ${nodeRange} to reject ${unsupportedNode}`)
  }
  const cordisRange: string = manifest.peerDependencies?.['@deepseek-ai/cordis']
  assert.equal(typeof cordisRange, 'string')
  for (const supportedCordis of ['4.2.0', '4.2.1', '4.2.2-alpha.3']) {
    assert.equal(semver.satisfies(supportedCordis, cordisRange, { includePrerelease: true }), true, `expected cordis ${cordisRange} to accept ${supportedCordis}`)
  }
  for (const unsupportedCordis of ['4.1.0', '4.3.0']) {
    assert.equal(semver.satisfies(unsupportedCordis, cordisRange, { includePrerelease: true }), false, `expected cordis ${cordisRange} to reject ${unsupportedCordis}`)
  }
  const deps = Object.keys(manifest.dependencies ?? {})
  assert.deepEqual(deps.filter(name => name === '@deepseek-ai/dsh' || name.startsWith('@deepseek-ai/dsh-')), [])
  assert.ok(typeof manifest.peerDependencies?.['@deepseek-ai/dsh-computer-use'] === 'string')
  for (const [name, peerRange] of Object.entries<string>(manifest.peerDependencies ?? {})) {
    if (name !== '@deepseek-ai/dsh' && !name.startsWith('@deepseek-ai/dsh-')) continue
    assert.equal(peerRange, range, `peer ${name}@${peerRange}`)
  }
})
