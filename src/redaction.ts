import { z } from 'zod'

export const redactionModeSchema = z.enum(['mask', 'fold', 'none'])
export type RedactionMode = z.infer<typeof redactionModeSchema>

/** Diagnostic copies only: never change values used for authorization or execution. */
export function redactText(value: string, mode: RedactionMode = 'mask'): string {
  let out = value
  if (mode === 'mask') {
    out = out.replace(/([A-Za-z]:[\\/]Users[\\/])([^\\/"'\r\n]+)/gi, '$1[redacted]')
    out = out.replace(/(\/(?:home|Users)\/)[^/"'\r\n]+/g, '$1[redacted]')
  } else if (mode === 'fold') {
    out = out.replace(/[A-Za-z]:[\\/]Users[\\/][^\\/"'\r\n]+/gi, '%USERPROFILE%')
    out = out.replace(/\/(?:home|Users)\/[^/"'\r\n]+/g, '$HOME')
  }
  // Credentials and secrets are ALWAYS masked in every mode, including fold and none.
  return out
    .replace(/((?:-g[up]|--?(?:password|passwd|token|secret|api[-_]?key))\s*(?:=|\s)\s*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;]+)/gi, '$1[redacted]')
    .replace(/((?:password|passwd|token|secret|api[-_]?key)\s*[=:]\s*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;]+)/gi, '$1[redacted]')
}

export interface DriverErrorInnerInfo {
  tag?: string
  tool?: string
  errorCode?: string
  message?: string
  reason?: string
}

/** Extract structured fields from @trycua/cua-driver UniFFI DriverError.*.inner objects. */
export function extractDriverErrorInner(error: unknown): DriverErrorInnerInfo | undefined {
  if (!error || typeof error !== 'object') return undefined
  const record = error as { tag?: unknown; inner?: unknown }
  const inner = record.inner
  if (!inner || typeof inner !== 'object') return undefined
  const obj = inner as Record<string, unknown>
  const pick = (key: string) => (typeof obj[key] === 'string' && obj[key].trim() ? obj[key].trim() : undefined)
  const info: DriverErrorInnerInfo = {
    ...(typeof record.tag === 'string' && record.tag.trim() ? { tag: record.tag.trim() } : {}),
    ...(pick('tool') ? { tool: pick('tool') } : {}),
    ...(pick('errorCode') ? { errorCode: pick('errorCode') } : {}),
    ...(pick('message') ? { message: pick('message') } : {}),
    ...(pick('reason') ? { reason: pick('reason') } : {}),
  }
  return info.tool || info.errorCode || info.message || info.reason ? info : undefined
}

/** Expand Error / DriverError.*.inner into a concise, redacted message without swallowing SDK details. */
export function formatNativeError(error: unknown, fallback: string, mode: RedactionMode = 'mask'): string {
  const inner = extractDriverErrorInner(error)
  const rawBase = error instanceof Error
    ? error.message.trim()
    : (error && typeof error === 'object' && 'message' in error && typeof (error as { message?: unknown }).message === 'string')
      ? (error as { message: string }).message.trim()
      : ''
  const base = rawBase || (inner?.tag ? `DriverError.${inner.tag}` : fallback)
  if (!inner) return redactText(base, mode)
  const parts: string[] = []
  if (inner.tool) parts.push(`tool=${inner.tool}`)
  if (inner.errorCode) parts.push(`errorCode=${inner.errorCode}`)
  if (inner.message && inner.message !== base) parts.push(inner.message)
  if (inner.reason && inner.reason !== base && inner.reason !== inner.message) parts.push(inner.reason)
  const combined = parts.length > 0 ? `${base} (${parts.join('; ')})` : base
  return redactText(combined.replace(/\\\\\.\\pipe\\[^\s"';)]+/gi, '<pipe>'), mode)
}

/** Logs and exported diagnostics ALWAYS enforce strict mask redaction regardless of redactionMode. */
export function redactDiagnostics<T>(value: T): T {
  return scrub(value, false, 'mask')
}

/** Public operational receipts retain file handles and apply the caller's authorized redactionMode. */
export function projectToolReceipt<T>(value: T, mode: RedactionMode = 'mask'): T {
  return scrub(value, true, mode)
}

function scrub<T>(value: T, operational: boolean, mode: RedactionMode): T {
  if (typeof value === 'string') return redactText(value, mode) as T
  if (Array.isArray(value)) return value.map(item => scrub(item, operational, mode)) as T
  if (!value || typeof value !== 'object') return value
  const result = Object.fromEntries(Object.entries(value).map(([key, item]) => {
    if (/^(?:password|passwd|token|secret|api[-_]?key|nonce|authorization)$/i.test(key)) return [key, '[redacted]']
    if (operational && key === 'filePath' && typeof item === 'string') return [key, item]
    if (key === 'argv' && Array.isArray(item)) {
      let secret = false
      return [key, item.map(arg => {
        const s = String(arg)
        if (secret) { secret = false; return '[redacted]' }
        secret = /^(?:-g[up]|--?(?:password|passwd|token|secret|api[-_]?key))$/i.test(s)
        return redactText(s, mode)
      })]
    }
    return [key, scrub(item, operational, mode)]
  }))
  const original = value as Record<string, unknown>
  if (operational && typeof original.filePath === 'string') {
    result.filePathDisplay = redactText(original.filePath, mode)
    // The attachment fallback is the same operational handle, not a diagnostic path.
    if (original.nextTool === 'read_image' && original.nextToolArgs && typeof original.nextToolArgs === 'object' &&
      (original.nextToolArgs as Record<string, unknown>).file_path === original.filePath) {
      result.nextToolArgs = { ...result.nextToolArgs, file_path: original.filePath }
    }
  }
  return result as T
}
