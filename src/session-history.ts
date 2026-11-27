import { randomUUID } from 'node:crypto'
import { mkdir, open, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod'

const recoveryHint = '上次的窗口绑定已失效，需要重新打开子会话，然后重新打开应用。'
export const childSessionHistorySchema = z.discriminatedUnion('state', [
  z.strictObject({ state: z.literal('never-connected') }),
  z.strictObject({ state: z.literal('connected') }),
  z.strictObject({ state: z.literal('released') }),
  z.strictObject({
    state: z.literal('session-lost'),
    lastConnectionId: z.uuid(),
    lastChildSessionId: z.int().positive(),
    lostAt: z.iso.datetime(),
    hint: z.string(),
    nextTool: z.literal('desktop_open_child_session'),
  }),
])
export type ChildSessionHistory = z.infer<typeof childSessionHistorySchema>

const checkpoint = z.strictObject({
  version: z.literal(1),
  connectionId: z.uuid(),
  childSessionId: z.int().positive(),
  openedAt: z.int().nonnegative(),
  previewPreferred: z.boolean().optional(),
})
const stored = z.discriminatedUnion('state', [
  checkpoint.extend({ state: z.literal('connected') }),
  checkpoint.extend({ state: z.literal('released') }),
  checkpoint.extend({ state: z.literal('session-lost'), lostAt: z.iso.datetime() }),
])
type SessionCheckpoint = z.infer<typeof stored>

const retained = 8
const maxBytes = 512
const checkpointName = /^\d{15}-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.json$/

async function localHistoryDirectory(): Promise<string | undefined> {
  if (process.platform !== 'win32' || process.arch !== 'x64') return undefined
  const { default: koffi } = await import('koffi')
  const kernel = koffi.load('kernel32.dll')
  try {
    const processSession = kernel.func('int __stdcall ProcessIdToSessionId(uint32_t pid, _Out_ uint32_t* session)')
    const session = [0]
    if (!processSession(process.pid, session) || session[0] <= 0) return undefined
    const localData = process.env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local')
    return join(localData, 'dsh-virtual-desktop', 'child-session-history', String(session[0]))
  } finally { kernel.unload() }
}

function filename(record: SessionCheckpoint): string {
  return String(record.openedAt).padStart(15, '0') + '-' + record.connectionId + '.json'
}

/** History is advisory. The journal cannot restore a Windows association, input lease, or binding. */
export class SessionHistory {
  private owned?: SessionCheckpoint
  private detectedLoss?: { id: string; at: string }
  private directory?: Promise<string | undefined>
  private pending: Promise<void> = Promise.resolve()

  constructor(private readonly overrideDirectory?: string) {}

  private path(): Promise<string | undefined> {
    return this.directory ??= this.overrideDirectory ? Promise.resolve(this.overrideDirectory)
      : localHistoryDirectory().catch(() => undefined)
  }

  connected(connectionId: string, childSessionId: number, previewPreferred?: boolean): Promise<void> {
    const record = checkpoint.parse({
      version: 1,
      connectionId,
      childSessionId,
      openedAt: Date.now(),
      ...(previewPreferred === undefined ? {} : { previewPreferred }),
    })
    return this.commit({ ...record, state: 'connected' })
  }

  setPreviewPreferred(preferred: boolean): Promise<void> {
    if (this.owned?.state !== 'connected') return this.pending
    return this.commit({ ...this.owned, previewPreferred: preferred })
  }

  async shouldAutoRestorePreview(signal: AbortSignal): Promise<boolean> {
    signal.throwIfAborted()
    const disk = await this.latest()
    signal.throwIfAborted()
    const record = this.owned && (!disk || filename(this.owned) >= filename(disk)) ? this.owned : disk
    if (!record || record.state === 'released') return false
    return record.previewPreferred === true
  }

  lost(): Promise<void> {
    if (this.owned?.state !== 'connected') return this.pending
    return this.commit({ ...this.owned, state: 'session-lost', lostAt: new Date().toISOString() })
  }

  released(): Promise<void> {
    const record = this.owned
    if (!record || record.state === 'released') return this.pending
    const { version, connectionId, childSessionId, openedAt, previewPreferred } = record
    return this.commit({
      version,
      connectionId,
      childSessionId,
      openedAt,
      ...(previewPreferred === undefined ? {} : { previewPreferred }),
      state: 'released',
    })
  }

  private commit(record: SessionCheckpoint): Promise<void> {
    this.owned = record
    this.pending = this.pending.then(async () => {
      const directory = await this.path()
      if (!directory) return
      await mkdir(directory, { recursive: true })
      const destination = join(directory, filename(record))
      const pending = destination + '.' + randomUUID() + '.tmp'
      try {
        await writeFile(pending, JSON.stringify(record), { flag: 'wx', mode: 0o600, flush: true })
        await rename(pending, destination)
      } finally { await rm(pending, { force: true }).catch(() => {}) }
      // A late teardown can only update its own checkpoint, never overwrite a newer connection.
      const files = (await readdir(directory)).filter(file => checkpointName.test(file)).sort().reverse()
      await Promise.all(files.slice(retained).map(file => rm(join(directory, file), { force: true }).catch(() => {})))
    }).catch(() => {
      // The current Host still reports the in-memory transition when local storage is unavailable.
    })
    return this.pending
  }

  private async latest(): Promise<SessionCheckpoint | undefined> {
    const directory = await this.path()
    if (!directory) return undefined
    const names = await readdir(directory).catch(() => [])
    for (const name of names.filter(value => checkpointName.test(value)).sort().reverse().slice(0, retained)) {
      try {
        const file = await open(join(directory, name), 'r')
        try {
          if (!(await file.stat()).isFile()) continue
          const buffer = Buffer.alloc(maxBytes + 1)
          const { bytesRead } = await file.read(buffer)
          if (bytesRead > maxBytes) continue
          const record = stored.parse(JSON.parse(buffer.toString('utf8', 0, bytesRead)))
          if (filename(record) === name) return record
        } finally { await file.close() }
      } catch { /* A malformed checkpoint never establishes a live connection. */ }
    }
    return undefined
  }

  async status(connected: () => boolean, signal: AbortSignal): Promise<ChildSessionHistory> {
    signal.throwIfAborted()
    if (connected()) return { state: 'connected' }
    const disk = await this.latest()
    signal.throwIfAborted()
    if (connected()) return { state: 'connected' }
    const record = this.owned && (!disk || filename(this.owned) >= filename(disk)) ? this.owned : disk
    if (!record) return { state: 'never-connected' }
    if (record.state === 'released') return { state: 'released' }
    // A crash may leave a connected checkpoint. The first read in this Host dates the detection.
    if (this.detectedLoss?.id !== record.connectionId) this.detectedLoss = { id: record.connectionId, at: new Date().toISOString() }
    return {
      state: 'session-lost',
      lastConnectionId: record.connectionId,
      lastChildSessionId: record.childSessionId,
      lostAt: record.state === 'session-lost' ? record.lostAt : this.detectedLoss.at,
      hint: recoveryHint,
      nextTool: 'desktop_open_child_session',
    }
  }
}
