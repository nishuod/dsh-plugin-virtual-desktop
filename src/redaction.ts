import { z } from 'zod'

export const redactionModeSchema = z.enum(['mask', 'fold', 'none'])
export type RedactionMode = z.infer<typeof redactionModeSchema>

/** Diagnostic copies only: never change values used for authorization or execution. */
export function redactText(value: string, mode: RedactionMode = 'mask'): string {
  let out = value
  if (mode === 'mask') {
    out = out.replace(/([A-Za-z]:[\\/]Users[\\/])([^\\/"'\r\n]+)/gi, '$1[redacted]')
  } else if (mode === 'fold') {
    out = out.replace(/[A-Za-z]:[\\/]Users[\\/][^\\/"'\r\n]+/gi, '%USERPROFILE%')
  }
  // Credentials and secrets are ALWAYS masked in every mode, including fold and none.
  return out
    .replace(/((?:-g[up]|--?(?:password|passwd|token|secret|api[-_]?key))\s*(?:=|\s)\s*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;]+)/gi, '$1[redacted]')
    .replace(/((?:password|passwd|token|secret|api[-_]?key)\s*[=:]\s*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;]+)/gi, '$1[redacted]')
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
