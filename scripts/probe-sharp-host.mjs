import { spawnSync } from 'node:child_process'
import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { basename, resolve, dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const [mode, pluginEntry, jpegPath, executable] = process.argv.slice(2)
if (!['host-only', 'plugin-first'].includes(mode) || !pluginEntry || !jpegPath) {
  throw new Error('Usage: node scripts/probe-sharp-host.mjs <host-only|plugin-first> <plugin entry> <JPEG> [DeepSeek Harness.exe] (or set DSH_HARNESS_EXE)')
}

const rawExecutable = executable ?? process.env.DSH_HARNESS_EXE
if (!rawExecutable) {
  throw new Error('Pass the path to DeepSeek Harness.exe as the 4th argument or set DSH_HARNESS_EXE')
}
const hostExecutable = resolve(rawExecutable)
const hostModules = join(dirname(hostExecutable), 'resources', 'app.asar', 'dsh', 'node_modules')

async function probeReadImage(path) {
  const load = name => import(pathToFileURL(join(hostModules, '@deepseek-ai', name, 'lib', 'index.js')).href)
  const [{ Context }, { LocalFileSystem }, { LocalAttachmentStore }, toolFs] = await Promise.all([
    load('cordis'), load('dsh-fs-local'), load('dsh-attachment-local'), load('dsh-tool-fs'),
  ])
  const tempRoot = await realpath(tmpdir())
  const dshHome = await mkdtemp(join(tempRoot, 'dsh-read-image-probe-'))
  try {
    const context = new Context()
    const fs = new LocalFileSystem(context, { cwd: dirname(path), diffBasisMaxBytes: 1_048_576 })
    const attachments = new LocalAttachmentStore(context, { dshHome })
    const llm = { resolveModelInfo: async () => ({ inputModalities: ['image'] }) }
    let readImage
    const registration = {
      fs, tools: { register(tool) { readImage = tool } },
      get: name => ({ attachments, llm })[name],
      workingDirectory: { ensure: async () => dirname(path) },
      inject: (_services, apply) => apply(registration),
      emit() {},
    }
    toolFs.apply(registration, {
      readImage: true, read: false, write: false, edit: false, applyPatch: false,
      readLimit: 1, readMaxLineLength: 1, readMaxBytes: 1, readStreamMinSize: 1,
    })
    if (readImage?.name !== 'read_image') throw new Error('DSH did not register read_image')
    const args = { file_path: path }
    const value = await readImage.execute(args, {
      signal: AbortSignal.timeout(10_000),
      agent: { session: { requestHeader() {} }, options: { provider: 'probe', model: 'probe' } },
    })
    const content = readImage.output.render(args, value)
    const image = content.find(block => block.type === 'image')
    if (!image) throw new Error('read_image did not emit an attachment')
    const stored = await attachments.readImage(image.attachment)
    return { scope: 'isolated official tool; simulated image-capable route', image: value.image, verifiedBytes: stored.data.length }
  } finally {
    const target = await realpath(dshHome)
    if (dirname(target) !== tempRoot || !basename(target).startsWith('dsh-read-image-probe-')) {
      throw new Error('Unexpected read_image probe directory')
    }
    await rm(target, { recursive: true, force: true })
  }
}

if (!process.versions.electron) {
  const child = spawnSync(hostExecutable, [
    fileURLToPath(import.meta.url), mode, resolve(pluginEntry), resolve(jpegPath), hostExecutable,
  ], { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, stdio: 'inherit', timeout: 20000, windowsHide: true })
  if (child.error) throw child.error
  process.exitCode = child.status ?? 1
} else {
  const require = createRequire(import.meta.url)
  const report = { mode, electron: process.versions.electron, node: process.versions.node, napi: process.versions.napi }
  try {
    if (mode === 'plugin-first') await import(pathToFileURL(resolve(pluginEntry)).href)
    report.nativeSharpAfterPluginImport = Object.keys(require.cache).filter(name => /sharp[^\\/]*\.node$/i.test(name))
    report.readImage = await probeReadImage(resolve(jpegPath))
    const sharp = require(join(hostModules, 'sharp'))
    const metadata = await sharp(resolve(jpegPath)).metadata()
    const { data, info } = await sharp(resolve(jpegPath)).raw().toBuffer({ resolveWithObject: true })
    report.decoded = { format: metadata.format, width: info.width, height: info.height, bytes: data.length }
    report.versions = { sharp: sharp.versions.sharp, vips: sharp.versions.vips }
    if (report.nativeSharpAfterPluginImport.length || metadata.format !== 'jpeg' || !data.length) process.exitCode = 1
  } catch (error) {
    report.error = { code: error.code, message: error.message }
    process.exitCode = 1
  }
  console.log(JSON.stringify(report))
}
