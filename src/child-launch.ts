import { realpath, stat } from 'node:fs/promises'
import { win32 } from 'node:path'
import { z } from 'zod'
import type { ChildLaunchReceipt } from './native-contract.ts'
import { callAppBroker } from './app-broker-client.ts'
export type { ChildLaunchReceipt } from './native-contract.ts'

export const MAX_LAUNCH_ARG_LENGTH = 512
export const MAX_LAUNCH_ARGS_TOTAL = 2048
export const MAX_LAUNCH_ARGS_COUNT = 64

// Shell/script/LOLBin executables are never permitted with caller-supplied arguments.
export const blockedLaunchArgsExecutables = /^(?:cmd|powershell|pwsh|wscript|cscript|mshta|rundll32|regsvr32|certutil|bitsadmin|conhost|windowsterminal|childsessionhost|deepseek harness|codex|chatgpt|credentialuibroker|logonui|lockapp|consent|keepass(?:xc)?|1password|bitwarden)\.exe$/i

const forbiddenArgChars = /[&|^<>;`\x00-\x1f\x7f]/

export function findForbiddenArgReason(arg: string): string | undefined {
  if (arg.length > MAX_LAUNCH_ARG_LENGTH) {
    return `单个启动参数长度超过 ${MAX_LAUNCH_ARG_LENGTH} 字符上限`
  }
  const match = forbiddenArgChars.exec(arg)
  if (match) {
    const ch = match[0]
    const label = ch.charCodeAt(0) < 0x20 || ch.charCodeAt(0) === 0x7f
      ? `控制字符 0x${ch.charCodeAt(0).toString(16).padStart(2, '0')}`
      : `'${ch}'`
    return `启动参数包含禁止的 shell 元字符 ${label}（禁止 & | ^ < > ; \` 及控制字符）`
  }
  if (arg.includes('$(')) {
    return `启动参数包含禁止的命令替换序列 '$('`
  }
  return undefined
}

export const childLaunchArgSchema = z.string().max(MAX_LAUNCH_ARG_LENGTH).superRefine((value, ctx) => {
  const reason = findForbiddenArgReason(value)
  if (reason) ctx.addIssue({ code: 'custom', message: reason })
})

export const childLaunchArgsSchema = z.array(childLaunchArgSchema).max(MAX_LAUNCH_ARGS_COUNT).superRefine((items, ctx) => {
  const total = items.reduce((sum, item) => sum + item.length, 0)
  if (total > MAX_LAUNCH_ARGS_TOTAL) {
    ctx.addIssue({ code: 'custom', message: `启动参数总长度 ${total} 超过 ${MAX_LAUNCH_ARGS_TOTAL} 字符上限` })
  }
})

export function isWithinAllowedRoots(resolvedPath: string, roots: readonly string[]): boolean {
  const normalizedTarget = win32.resolve(resolvedPath).toLowerCase()
  return roots.some(root => {
    if (!root || !win32.isAbsolute(root)) return false
    const normalizedRoot = win32.resolve(root).replace(/[\\/]+$/, '').toLowerCase()
    return normalizedTarget === normalizedRoot || normalizedTarget.startsWith(`${normalizedRoot}\\`)
  })
}

// No shell, URI, shortcut, elevation, or parent-session fallback.
export const childExecutableSchema = z.string().min(4).max(1024).refine(
  path => /^[a-z]:[\\/]/i.test(path) && !/[\x00-\x1f"<>|?*]/.test(path) &&
    !path.slice(2).includes(':') && win32.extname(path).toLowerCase() === '.exe',
  '请提供本地应用的绝对 .exe 路径，不支持命令、参数或快捷方式',
)
export const childLaunchSchema = z.strictObject({
  path: childExecutableSchema,
  operationId: z.uuid(),
  expectedEpoch: z.int().nonnegative(),
  args: childLaunchArgsSchema.optional(),
})
export const childLaunchReceiptSchema: z.ZodType<ChildLaunchReceipt> = z.strictObject({
  operationId: z.uuid(),
  path: z.string(),
  pid: z.int().positive(),
  outcome: z.literal('started'),
  message: z.string(),
  args: childLaunchArgsSchema.optional(),
})
export type ChildLauncher = (
  path: string,
  beforeSpawn: () => void,
  verifyPid: (pid: number) => void,
  args?: readonly string[],
) => Promise<{ path: string; pid: number; args?: string[] }>

export const launchChildExecutable: ChildLauncher = async (input, beforeSpawn, verifyPid, rawArgs) => {
  const path = childExecutableSchema.parse(await realpath(childExecutableSchema.parse(input)))
  if (!(await stat(path)).isFile()) throw new Error('启动目标不是应用文件')
  const args = rawArgs && rawArgs.length > 0 ? childLaunchArgsSchema.parse([...rawArgs]) : undefined
  if (args && blockedLaunchArgsExecutables.test(win32.basename(path))) {
    throw new Error(`禁止带命令行参数启动受保护或脚本解释器可执行文件：${win32.basename(path)}`)
  }
  const value = await callAppBroker({ path, ...(args ? { args } : {}) }, {
    timeoutMs: 14000, maxReplyBytes: 16384, beforeSend: beforeSpawn, verifyPid,
  })
  const reply = z.strictObject({
    path: z.literal(path),
    pid: z.int().positive(),
    sessionId: z.int().positive(),
    backend: z.literal('native-shell'),
    args: childLaunchArgsSchema.optional(),
  }).parse(value)
  verifyPid(reply.pid)
  return { path, pid: reply.pid, ...(args ? { args } : {}) }
}
