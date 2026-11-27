import { applicationInput } from './application-catalog.ts'
import { sameApplicationScope, type ApplicationAuthorization } from './application-lifecycle.ts'
import type { Context } from '@deepseek-ai/cordis'
import { createMcpToolDefinition } from '@deepseek-ai/dsh-mcp-client'
import type { ToolExecution } from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-user-approval'
import type {} from '@deepseek-ai/dsh-llm'
import { z } from 'zod'
import { createHash, randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { pluginBuild } from './build-identity.ts'
import {
  operationSchema, actionSchema, targetSelectorSchema, windowControlActionSchema,
  clipboardOpSchema, MAX_CLIPBOARD_BYTES,
  type DesktopFrame, type DesktopRuntimeState,
} from './native-contract.ts'
import { redactText, projectToolReceipt, type RedactionMode } from './redaction.ts'
import { childDelivery } from './child-delivery.ts'
import { resolveChildStartPermission, sessionApprovalPolicy } from './child-start-permission.ts'
import { openChildSessionFromTool, selectChildWindowFromTool, launchChildFromTool } from './connection-tools.ts'
import { childExecutableSchema, childLaunchArgsSchema, findForbiddenArgReason, MAX_LAUNCH_ARGS_TOTAL } from './child-launch.ts'
import type { VirtualDesktopController } from './controller.ts'
import { taskGoalSchema } from './task-contract.ts'
import { admitFrameResult, type FrameToolResult } from './frame-attachment.ts'
import { vmCommandInputSchema } from './vm-adapter.ts'
import type { VmPowerAuthorization } from './vm-command-service.ts'
import { closedPreview, previewHint } from './preview-status.ts'
import { lostChildSessionFor } from './desktop-guidance.ts'

const empty = { type: 'object', properties: {}, additionalProperties: false }
const selectInput = z.strictObject({ windowId: z.uuid() })
const restoreInput = z.strictObject({ connectionId: z.uuid(), epoch: z.int().nonnegative(), windowId: z.uuid(), pid: z.int().positive() })
const launchInput = z.strictObject({ path: childExecutableSchema, args: z.array(z.string()).max(64).optional(), operationId: z.uuid().optional() })
const point = { x: { type: 'number' }, y: { type: 'number' } }
const frameFields = { operationId: { type: 'string', format: 'uuid' }, frameId: { type: 'string' }, epoch: { type: 'integer' }, delivery: { type: 'string', enum: ['background', 'foreground'] }, compactAfter: { type: 'boolean' } }
const openApplicationInput = z.strictObject({ appId: z.enum(['vmware-workstation']).optional(), path: childExecutableSchema.optional(), operationId: z.uuid().optional(), clearConflict: z.boolean().optional() })
const windowControlInput = z.strictObject({ action: windowControlActionSchema, windowId: z.uuid().optional(), operationId: z.uuid().optional() })
const clipboardInput = z.strictObject({
  op: clipboardOpSchema,
  text: z.string().optional(),
  operationId: z.uuid().optional(),
})
const waitInput = z.strictObject({
  mode: z.enum(['window', 'idle']),
  timeoutMs: z.int().min(500).max(30000).default(5000),
  pollMs: z.int().min(200).max(2000).default(400),
  titleContains: z.string().min(1).max(256).optional(),
  appContains: z.string().min(1).max(256).optional(),
  windowClass: z.string().min(1).max(256).optional(),
  pid: z.int().positive().optional(),
})
const executeActionToolInput = operationSchema.extend({ operationId: z.uuid().optional(), compactAfter: z.boolean().optional() })
const vmCommandToolInput = z.strictObject({
  appId: z.literal('vmware-workstation'),
  operationId: z.uuid().optional(),
  vm: z.string().trim().min(1).max(1024).optional(),
  command: z.enum(['list', 'start', 'stop', 'suspend', 'reset']),
  fallback: z.literal('ui').optional(),
})
const connectHint = '需要应用时优先调用 desktop_open_application({appId:"vmware-workstation"})，其他应用传本地绝对 .exe 路径 path。它会建立 PiP、启动并核验绑定，不需要已有窗口。needs_review 时请在面板核对；不要反复对空窗口调用 desktop_start_task。'

function requireObservation(status: DesktopRuntimeState['status'], disconnected: string): void {
  if (status === 'paused') throw new Error('桌面观察已暂停，请在面板继续，或调用 desktop_resume_task 继续非任务连接。')
  if (status === 'pausing' || status === 'stopping') throw new Error('桌面状态正在切换，请稍后重新读取 desktop_get_task_status。')
  if (status !== 'observing' && status !== 'enabled') throw new Error(disconnected)
}

function isFullAccessSession(ctx: Context, exec: ToolExecution): boolean {
  const session = exec.agent?.session
  return !!session && ctx.get('permissionPresets')?.current(session) === 'danger-full-access' &&
    ctx.get('sandboxPolicy')?.resolve({ session })?.mode === 'danger-full-access'
}

/** REQ-7: none mode is strictly restricted to verified danger-full-access sessions; otherwise fail-closed to mask. */
function effectiveRedactionMode(ctx: Context, exec: ToolExecution, service: VirtualDesktopController): RedactionMode {
  const configured = service.redactionMode ?? 'mask'
  if (configured === 'none') return isFullAccessSession(ctx, exec) ? 'none' : 'mask'
  return configured
}

/** Exact route proof before observation or input. */
async function requireVision(ctx: Context, exec: ToolExecution, requireAttachmentStore = true): Promise<{ provider: string; model: string }> {
  if (requireAttachmentStore && !ctx.get('attachments')) throw new Error('DSH 图像附件服务未挂载')
  const header = exec.agent?.session.requestHeader()?.config
  const provider = header?.provider ?? exec.agent?.options.provider
  const model = header?.model ?? exec.agent?.options.model
  const llm = ctx.get('llm')
  if (!llm || provider === undefined || model === undefined) throw new Error('无法核实当前模型路由；请使用支持图像的 DSH 模型')
  const info = await llm.resolveModelInfo(provider, model, exec.signal)
  if (!info.inputModalities?.includes('image')) throw new Error('当前模型没有声明图像输入能力；未执行桌面动作')
  return { provider, model }
}
function frameResult(frame: DesktopFrame, details: Record<string, unknown> = {}, mode: RedactionMode = 'mask'): FrameToolResult {
  const { data, ...metadata } = frame
  return { content: [{ type: 'image', mimeType: frame.mimeType, data }], structuredContent: projectToolReceipt({ ...metadata, ...details }, mode) }
}
function uiaMetadata(frame: DesktopFrame) {
  const { data, filePath, accessibility, ...metadata } = frame
  if (!accessibility) return metadata
  const { visualCandidates, suggestedTargets, ...uia } = accessibility
  const targets = suggestedTargets?.filter(target => target.basis === 'uia-bounds')
  return { ...metadata, accessibility: { ...uia, ...(targets ? { suggestedTargets: targets } : {}) } }
}
function textResult(value: unknown, mode: RedactionMode = 'mask') {
  return { content: [{ type: 'text', text: JSON.stringify(projectToolReceipt(value, mode)) }] }
}

function connectionApproval(ctx: Context, exec: ToolExecution): (reason: string) => Promise<void> {
  const approval = ctx.get('approval')
  const { agent, name, callId, signal } = exec
  if (!agent || !approval) throw new Error('需要 DSH 的单次人工批准通道')
  return async reason => {
    const decision = await approval.request({ agent, toolName: name, callId, signal, reason })
    if (decision !== 'allowed-once') throw new Error('需要用户本次批准，未开启连接或绑定窗口')
  }
}

function childAuthorization(ctx: Context, exec: ToolExecution): ApplicationAuthorization {
  return async reason => {
    const permission = resolveChildStartPermission(ctx, exec.agent)
    if (permission === 'blocked') throw new Error('当前从不询问且未核实完全权限，请在虚拟桌面工具面板完成授权')
    if (permission === 'session-grant') return () => {
      if (resolveChildStartPermission(ctx, exec.agent) !== 'session-grant') throw new Error('会话权限已变化，未派发操作')
    }
    await connectionApproval(ctx, exec)(reason)
    return () => { if (resolveChildStartPermission(ctx, exec.agent) !== 'ask') throw new Error('批准后会话策略已变化，请重新核验权限') }
  }
}

function vmPowerAuthorization(ctx: Context, exec: ToolExecution): VmPowerAuthorization {
  const eligible = () => isFullAccessSession(ctx, exec)
  return {
    eligible,
    async approve(reason) {
      if (!eligible()) return undefined
      const policy = sessionApprovalPolicy(ctx, exec.agent)
      const recheck = () => eligible() && sessionApprovalPolicy(ctx, exec.agent) === policy
      if (policy === 'never') return recheck
      const approval = ctx.get('approval')
      if (!approval || !exec.agent) return undefined
      const decision = await approval.request({ agent: exec.agent, toolName: exec.name, callId: exec.callId, signal: exec.signal, reason })
      return decision === 'allowed-once' && recheck() ? recheck : undefined
    },
  }
}
function operationIdFor(exec: ToolExecution): string {
  const hash = createHash('sha256').update(String(exec.callId ?? randomUUID())).digest('hex')
  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-5${hash.slice(13, 16)}-8${hash.slice(17, 20)}-${hash.slice(20, 32)}`
}

/** Native Cordis tools reuse DSH's durable MCP-image admission adapter, not a separate MCP server. */
export function registerNativeTools(ctx: Context, service: VirtualDesktopController): void {
  const imageHashes = new WeakMap<object, string>()
  // Zod 4 attaches non-JSON ~standard callbacks to its JSON Schema root. DSH's
  // lossless schema snapshot rejects those; admit only the serialized schema.
  const add = (name: string, description: string, inputSchema: Record<string, unknown>, call: (args: Record<string, unknown>, exec: ToolExecution) => Promise<unknown>) => {
    const checked = async (args: Record<string, unknown>, exec: ToolExecution) => {
      try { return await call(args, exec) } catch (error) {
        const mode = effectiveRedactionMode(ctx, exec, service)
        const e = error as Error & { reason?: string; nextTool?: string; nextToolArgs?: Record<string, unknown>; hint?: string; retryAfterMs?: number; association?: string }
        service.recordToolFailure?.(name, e)
        const proposed = e.nextTool ?? 'desktop_get_task_status'
        const nextTool = proposed === name ? (name === 'desktop_open_child_session' ? 'desktop_reset_child_session' : name === 'desktop_get_task_status' ? 'desktop_get_diagnostics' : 'desktop_get_task_status') : proposed
        throw new Error(JSON.stringify({
          error: redactText(e.message ?? String(error), mode),
          reason: e.reason ?? 'request-failed',
          nextTool,
          ...(e.nextToolArgs ? { nextToolArgs: e.nextToolArgs } : {}),
          ...(e.hint ? { hint: redactText(e.hint, mode) } : {}),
          ...(name === 'desktop_open_preview' ? { mounted: false } : {}),
          ...(e.association ? { association: e.association } : {}),
          ...(e.retryAfterMs === undefined ? {} : { retryAfterMs: e.retryAfterMs }),
          ...(['desktop_open_application', 'desktop_open_child_session', 'desktop_get_task_status'].includes(name) ? { preview: closedPreview() } : {}),
          ...(name === 'desktop_open_application' && pluginBuild ? { plugin: pluginBuild } : {}),
        }))
      }
    }
    const parameters = JSON.parse(JSON.stringify(inputSchema))
    const finalizeContent = (_exec: unknown, result: any) => {
      if (!result.isError) return undefined
      try {
        const text = result.content.filter((b: any) => b.type === 'text').map((b: any) => b.text).join('\n')
        const value = JSON.parse(text.slice(text.indexOf('{')))
        if (typeof value.nextTool === 'string' && typeof value.reason === 'string') return [{ type: 'text' as const, text: JSON.stringify(value) }]
      } catch {}
      return undefined
    }
    if (['desktop_get_screenshot', 'desktop_execute_action', 'desktop_click', 'desktop_click_target', 'desktop_type_text', 'desktop_press_key', 'desktop_scroll', 'desktop_move_mouse'].includes(name)) {
      ctx.tools.register({
        name, description, parameters,
        output: { schema: { type: 'object', properties: { content: { type: 'array', items: {} }, structuredContent: {} }, required: ['content'], additionalProperties: false }, render: (_args, value: any) => value.content },
        execute: async (args, exec) => {
          const mode = effectiveRedactionMode(ctx, exec, service)
          const result = await admitFrameResult(ctx, await checked(args as Record<string, unknown>, exec) as FrameToolResult, mode)
          const hash = result.structuredContent?.screenshotSha256
          if (name === 'desktop_get_screenshot' && exec.agent?.session && result.structuredContent?.imageMode === 'attachment' && typeof hash === 'string') imageHashes.set(exec.agent.session, hash)
          return result
        },
        finalizeContent,
      })
    } else ctx.tools.register({ ...createMcpToolDefinition(ctx, { name, rawName: name, description, inputSchema: parameters, call: checked }), finalizeContent })
  }
  add('desktop_reset_child_session', '幂等重置本插件拥有的 PiP/孤儿子会话。只接受可选 operationId；未连接成功返回 state=idle，完成自有清理返回 state=released 与 releasedPids。相同 operationId 返回原回执，不会关闭后来建立的连接。撤销旧帧和授权；不终止其它进程或会话，不授予新权限。', { type: 'object', properties: { operationId: { type: 'string', format: 'uuid' } }, additionalProperties: false }, async (args, exec) => {
    const input = z.strictObject({ operationId: z.uuid().optional() }).parse(args)
    return textResult(await service.resetChildSession(input.operationId ?? operationIdFor(exec), exec.signal), effectiveRedactionMode(ctx, exec, service))
  })
  add('desktop_export_diagnostics', '将当前状态、脱敏日志和最多 5 张已遮蔽的近期帧导出到本机 zip。默认不包含截图；不会上传。日志与导出内容始终采用 mask 脱敏，不含真实用户名。', { type: 'object', properties: { recentFrames: { type: 'integer', minimum: 0, maximum: 5 } }, additionalProperties: false }, async (args, exec) => {
    const input = z.strictObject({ recentFrames: z.int().min(0).max(5).default(0) }).parse(args)
    const result = await service.exportDiagnostics(input.recentFrames, exec.signal)
    return textResult(result, 'mask')
  })
  add('desktop_open_application', '优先使用：一次请求建立 PiP、在子会话启动应用、核验并绑定主窗口。VMware 使用 appId=vmware-workstation，其他应用使用绝对 exe 路径 path（两者选一）；冲突恢复后可传 clearConflict=true 显式清除旧冲突标记。operationId 可选自动生成。完全权限且从不询问遵循会话授权。ready 表示主窗口验证通过。preview.mounted=false 表示用户看不到预览，可调用 desktop_open_preview 请求打开预览，或如实转述 preview.hint（右下角「打开画中画预览」/ 快捷键 Alt+Shift+V）。needs_review 若导致暂停可按 nextTool 调用 desktop_resume_task 或在面板恢复。', z.toJSONSchema(openApplicationInput, { target: 'draft-7', io: 'input' }), async (args, exec) => {
    const mode = effectiveRedactionMode(ctx, exec, service)
    const parsed = openApplicationInput.parse(args)
    const input = applicationInput.parse({ ...parsed, operationId: parsed.operationId ?? operationIdFor(exec) })
    const result = await service.openApplicationApproved(JSON.stringify(input), childAuthorization(ctx, exec), exec.signal)
    // Opening/binding does not require a vision model; screenshots are fetched explicitly
    // through the image-admission tool, which verifies the active model route.
    const { frame, ...metadata } = result
    const preview = service.previewStatus(result.connectionId)
    const restoreNote = service.previewAutoRestoreNote?.(result.connectionId)
    const next = result.status === 'ready'
      ? (preview.mounted ? { nextTool: 'desktop_get_screenshot' } : { nextTool: 'desktop_open_preview', nextToolArgs: {} })
      : result.nextTool
        ? { nextTool: result.nextTool }
        : (!preview.mounted && result.connectionId ? { nextTool: 'desktop_open_preview', nextToolArgs: {} } : {})
    return textResult({
      ...metadata,
      preview,
      ...(restoreNote?.restored ? { previewAutoRestored: true } : {}),
      ...(restoreNote && !restoreNote.restored ? { previewAutoRestored: false, previewRestoreReason: restoreNote.reason, previewRestoreHint: restoreNote.hint } : {}),
      ...(pluginBuild ? { plugin: pluginBuild } : {}),
      ...(frame ? { filePath: frame.filePath, scale: frame.scale } : {}),
      ...next,
    }, mode)
  })
  add('desktop_vm_command', '在已绑定 VMware Workstation 的 PiP 子会话中运行固定 vmrun 命令。appId=vmware-workstation，operationId 可选自动生成。list 只读且不传 vm，确认后返回 state=listed 和 runningCount，空列表的数量为 0。start/stop/suspend/reset 要求本会话的完全权限，以及允许根目录内的可信 VM 名称或 VMX 路径。目标窗口可最小化。按证据确认状态，未知时用新请求 list 检查，勿重复电源命令。仅显式 fallback=ui 且命令确定未执行时返回新截图入口，UI 输入沿用独立授权。', z.toJSONSchema(vmCommandToolInput, { target: 'draft-7', io: 'input' }), async (args, exec) => {
    const raw = vmCommandToolInput.parse(args)
    const input = vmCommandInputSchema.parse({ ...raw, operationId: raw.operationId ?? operationIdFor(exec) })
    const authorize = input.command === 'list' ? undefined : vmPowerAuthorization(ctx, exec)
    return textResult(await service.vmCommandApproved(input, authorize, exec.signal), effectiveRedactionMode(ctx, exec, service))
  })
  add('desktop_clipboard', '仅在已核实的画中画子会话（PiP）内读写隔离的纯文本剪贴板，绝不接触主桌面剪贴板。op="read" 读取前强制执行全子会话隐私扫描（命中密码框、窗口标题黑名单或受保护进程即返回 outcome="refused" 且不读取任何内容）；op="write" 仅支持不超过 2 MiB 的纯文本，写入后可配合 desktop_execute_action 发送 Ctrl+V 粘贴。operationId 可选自动生成；遵循当前会话权限。', z.toJSONSchema(clipboardInput, { target: 'draft-7', io: 'input' }), async (args, exec) => {
    const mode = effectiveRedactionMode(ctx, exec, service)
    const input = clipboardInput.parse(args)
    if (input.op === 'write') {
      if (typeof input.text !== 'string') {
        throw Object.assign(new Error('op="write" 必须提供纯文本参数 text'), { reason: 'invalid-clipboard-args', nextTool: 'desktop_get_task_status' })
      }
      if (Buffer.byteLength(input.text, 'utf8') > MAX_CLIPBOARD_BYTES) {
        throw Object.assign(new Error('剪贴板写入内容超过 2 MiB 纯文本上限'), { reason: 'clipboard-too-large', nextTool: 'desktop_get_task_status' })
      }
    } else if (input.text !== undefined) {
      throw Object.assign(new Error('op="read" 不接受 text 参数'), { reason: 'invalid-clipboard-args', nextTool: 'desktop_get_task_status' })
    }
    const operationId = input.operationId ?? operationIdFor(exec)
    const before = await service.desktopStatus(exec.signal)
    const childReady = before.backend === 'windows-child-session' && before.isolated && Boolean(before.connectionId) &&
      ['observing', 'enabled'].includes(before.status)
    if (!childReady || !before.connectionId) {
      throw Object.assign(new Error('剪贴板读写仅支持运行中的画中画子会话，请先连接或恢复 PiP'), {
        reason: 'no-session',
        nextTool: before.status === 'paused' ? 'desktop_resume_task' : 'desktop_open_child_session',
      })
    }
    const recheck = await childAuthorization(ctx, exec)(`在画中画子会话 ${before.childSessionId} 执行剪贴板 ${input.op === 'read' ? '读取（需先通过隐私扫描）' : `写入（${Buffer.byteLength(input.text!, 'utf8')} 字节纯文本）`}。`)
    exec.signal.throwIfAborted()
    if (!sameApplicationScope(before, await service.desktopStatus(exec.signal))) throw new Error('批准期间子会话或授权已变化，请重试')
    recheck?.()
    return textResult(await service.clipboardApproved(input.op, input.text, operationId, before.connectionId, before.epoch, exec.signal), mode)
  })
  add('desktop_window_control', '在已核实的画中画子会话中执行受控窗口操作：activate（激活并置顶同会话窗口，解决同进程多顶层窗口焦点切换）、close（向指定窗口发送优雅 WM_CLOSE）、dismiss_dialog（自动查找并优雅关闭阻塞当前窗口的同进程模态弹窗/对话框，也可指定 windowId）。严禁操作主桌面或受保护/命令行进程；operationId 可选自动生成；遵循当前会话权限。', z.toJSONSchema(windowControlInput, { target: 'draft-7', io: 'input' }), async (args, exec) => {
    const input = windowControlInput.parse(args)
    const operationId = input.operationId ?? operationIdFor(exec)
    const before = await service.desktopStatus(exec.signal)
    const childReady = before.backend === 'windows-child-session' && before.isolated && Boolean(before.connectionId) &&
      ['observing', 'enabled'].includes(before.status)
    if (!childReady || !before.connectionId) {
      throw Object.assign(new Error('窗口激活/关闭仅支持运行中的画中画子会话，请先连接或恢复 PiP'), {
        reason: 'no-session',
        nextTool: before.status === 'paused' ? 'desktop_resume_task' : 'desktop_open_child_session',
      })
    }
    const recheck = await childAuthorization(ctx, exec)(`在画中画子会话 ${before.childSessionId} 执行窗口操作 ${input.action}${input.windowId ? ` (windowId=${input.windowId})` : ''}。`)
    exec.signal.throwIfAborted()
    if (!sameApplicationScope(before, await service.desktopStatus(exec.signal))) throw new Error('批准期间子会话或授权已变化，请重试')
    recheck?.()
    return textResult(await service.windowControlApproved(input.action, input.windowId, operationId, before.connectionId, before.epoch, exec.signal), effectiveRedactionMode(ctx, exec, service))
  })
  add('desktop_wait', '只读等待原语（不发送任何输入）：mode=window 轮询子会话/桌面窗口列表直到出现符合条件（titleContains/appContains/windowClass/pid）的窗口或超时；mode=idle 等待当前已绑定窗口画面与尺寸连续两次采样稳定或超时。超时上限 30 秒。', z.toJSONSchema(waitInput, { target: 'draft-7', io: 'input' }), async (args, exec) => {
    const mode = effectiveRedactionMode(ctx, exec, service)
    const input = waitInput.parse(args)
    const initial = await service.desktopStatus(exec.signal)
    requireObservation(initial.status, `执行器未连接。${connectHint}`)
    const startedAt = Date.now()
    const deadline = startedAt + input.timeoutMs
    let polls = 0
    if (input.mode === 'window') {
      while (true) {
        exec.signal.throwIfAborted()
        polls++
        const list = await service.windows(exec.signal)
        const matchedWindow = list.find(w =>
          (!input.titleContains || w.title.toLowerCase().includes(input.titleContains.toLowerCase())) &&
          (!input.appContains || w.app.toLowerCase().includes(input.appContains.toLowerCase()) || (w.imagePath?.toLowerCase().includes(input.appContains.toLowerCase()) ?? false)) &&
          (!input.windowClass || (w.windowClass?.toLowerCase() === input.windowClass.toLowerCase())) &&
          (!input.pid || w.pid === input.pid))
        if (matchedWindow) {
          return textResult({ mode: 'window', matched: true, elapsedMs: Date.now() - startedAt, polls, window: matchedWindow, windowsCount: list.length }, mode)
        }
        const remaining = deadline - Date.now()
        if (remaining <= 0) {
          return textResult({ mode: 'window', matched: false, elapsedMs: Date.now() - startedAt, polls, windowsCount: list.length }, mode)
        }
        await delay(Math.min(input.pollMs, remaining), undefined, { signal: exec.signal })
      }
    }
    // mode === 'idle': wait for bound window geometry + pixel hash stability across two samples.
    let previousSig: string | undefined
    let firstSig: string | undefined
    while (true) {
      exec.signal.throwIfAborted()
      polls++
      const current = await service.desktopStatus(exec.signal)
      requireObservation(current.status, `等待期间执行器连接已断开。${connectHint}`)
      let sig = `${current.status}|${current.epoch}|${current.window ? `${current.window.id}:${current.window.x},${current.window.y},${current.window.width},${current.window.height}:${current.window.title}` : 'none'}`
      if (current.status === 'enabled' && current.window) {
        try {
          const frame = await (service.captureWithOptions
            ? service.captureWithOptions('window', '', { includeTree: false, includeTargets: false }, exec.signal)
            : service.capture('window', '', exec.signal))
          const imgHash = createHash('sha256').update(frame.data).digest('hex').slice(0, 16)
          sig += `|${imgHash}`
        } catch {
          sig += '|capture-pending'
        }
      }
      if (firstSig === undefined) firstSig = sig
      if (previousSig !== undefined && sig === previousSig && !sig.endsWith('|capture-pending')) {
        return textResult({ mode: 'idle', stable: true, changed: sig !== firstSig, elapsedMs: Date.now() - startedAt, polls, window: current.window }, mode)
      }
      previousSig = sig
      const remaining = deadline - Date.now()
      if (remaining <= 0) {
        return textResult({ mode: 'idle', stable: false, changed: sig !== firstSig, elapsedMs: Date.now() - startedAt, polls, window: current.window }, mode)
      }
      await delay(Math.min(input.pollMs, remaining), undefined, { signal: exec.signal })
    }
  })
  add('desktop_launch_in_child_session', 'PiP 只有系统窗口、窗口列表为空时，下一步使用本工具启动应用，不要先启动任务。提供本地 .exe 绝对路径 path，operationId 可选。仅在插件配置 allowLaunchArgs=true 时支持通过 args[] 数组直传非 shell 命令行参数（不拼接命令行，禁 & | ^ < > ; ` $( 及控制字符，单项 <=512、总长 <=2048，且禁止解释器/黑名单程序并遵循 launchAllowedRoots）。无需已绑定窗口；遵循当前会话权限。', z.toJSONSchema(launchInput, { target: 'draft-7', io: 'input' }), async (args, exec) => {
    const mode = effectiveRedactionMode(ctx, exec, service)
    const input = launchInput.parse(args)
    const path = input.path
    const launchArgs = input.args && input.args.length > 0 ? input.args : undefined
    if (launchArgs) {
      if (!service.allowLaunchArgs) {
        throw Object.assign(new Error('当前配置 allowLaunchArgs=false，禁止带命令行参数启动；请在插件配置中显式开启 allowLaunchArgs 后重试'), {
          reason: 'launch-args-disabled',
          nextTool: 'desktop_get_diagnostics',
        })
      }
      let total = 0
      for (const item of launchArgs) {
        const forbidden = findForbiddenArgReason(item)
        if (forbidden) {
          throw Object.assign(new Error(forbidden), {
            reason: 'invalid-launch-args',
            nextTool: 'desktop_get_task_status',
          })
        }
        total += item.length
      }
      if (total > MAX_LAUNCH_ARGS_TOTAL) {
        throw Object.assign(new Error(`启动参数总长度 ${total} 超过 ${MAX_LAUNCH_ARGS_TOTAL} 字符上限`), {
          reason: 'invalid-launch-args',
          nextTool: 'desktop_get_task_status',
        })
      }
      childLaunchArgsSchema.parse(launchArgs)
    }
    const hash = createHash('sha256').update(String(exec.callId ?? randomUUID())).digest('hex')
    const operationId = input.operationId ?? `${hash.slice(0, 8)}-${hash.slice(8, 12)}-5${hash.slice(13, 16)}-8${hash.slice(17, 20)}-${hash.slice(20, 32)}`
    return textResult(await launchChildFromTool(service, path, operationId, async reason => {
      const permission = resolveChildStartPermission(ctx, exec.agent)
      if (permission === 'blocked') throw new Error('当前从不询问且未核实完全权限，请在面板使用「在 PiP 启动应用」')
      if (permission === 'session-grant') return () => {
        if (resolveChildStartPermission(ctx, exec.agent) !== 'session-grant') throw new Error('会话权限已变化，未启动应用')
      }
      await connectionApproval(ctx, exec)(reason)
    }, exec.signal, launchArgs), mode)
  })
  add('desktop_open_child_session', '按当前 Harness 会话权限打开 Windows 画中画并返回窗口列表。完全权限且从不询问时直接启动，需询问时请求本次批准。窗口绑定和输入另行授权。preview.mounted=false 表示用户看不到预览，可调用 desktop_open_preview 请求打开预览，或如实转述 preview.hint（右下角「打开画中画预览」/ 快捷键 Alt+Shift+V）。', empty, async (args, exec) => {
    z.strictObject({}).parse(args)
    const result = await openChildSessionFromTool(service, async reason => {
      const permission = resolveChildStartPermission(ctx, exec.agent)
      if (permission === 'blocked') {
        throw new Error('当前会话设为从不询问，且未核实完全权限。请用户在虚拟桌面工具面板打开 PiP，或调整此会话的权限。')
      }
      if (permission === 'session-grant') {
        return () => {
          if (resolveChildStartPermission(ctx, exec.agent) !== 'session-grant') {
            throw new Error('会话权限已变化，未启动 PiP。请按当前权限重试。')
          }
        }
      }
      await connectionApproval(ctx, exec)(reason)
    }, exec.signal)
    const preview = service.previewStatus(result.state.connectionId)
    const restoreNote = service.previewAutoRestoreNote?.(result.state.connectionId)
    const previewAction = !preview.mounted && !result.nextTool ? { nextTool: 'desktop_open_preview', nextToolArgs: {} } : {}
    return textResult({
      ...result,
      preview,
      ...(restoreNote?.restored ? { previewAutoRestored: true } : {}),
      ...(restoreNote && !restoreNote.restored ? { previewAutoRestored: false, previewRestoreReason: restoreNote.reason, previewRestoreHint: restoreNote.hint } : {}),
      ...previewAction,
    }, effectiveRedactionMode(ctx, exec, service))
  })
  add('desktop_open_preview', '请求挂载并显示当前已连接 Windows 画中画子会话的本地只读预览窗口。仅在已有 connectionId 时有效，不创建新会话、不切换窗口绑定、不改变状态机或输入授权，也不抢占主桌面焦点。遵循当前会话授权（非完全权限且从不询问时触发一次批准）。已挂载时幂等返回 mounted=true, already=true；未连接返回 reason=no-session；拒绝返回 reason=denied；不支持或未能挂载返回 reason=panel-unavailable。', { type: 'object', properties: { operationId: { type: 'string', format: 'uuid' } }, additionalProperties: false }, async (args, exec) => {
    const input = z.strictObject({ operationId: z.uuid().optional() }).parse(args)
    const operationId = input.operationId ?? operationIdFor(exec)
    const before = await service.desktopStatus(exec.signal)
    const childReady = before.backend === 'windows-child-session' && before.isolated && Boolean(before.connectionId) &&
      ['observing', 'enabled', 'paused'].includes(before.status)
    if (!childReady || !before.connectionId) {
      throw Object.assign(new Error('当前没有活动中的画中画子会话，请先调用 desktop_open_child_session'), {
        reason: 'no-session',
        nextTool: 'desktop_open_child_session',
        hint: '尚未连接 Windows 子会话；请先调用 desktop_open_child_session 建立连接后再打开预览。',
      })
    }
    let recheck: void | (() => void)
    try {
      recheck = await childAuthorization(ctx, exec)(`打开画中画子会话 ${before.childSessionId} 的本地只读预览窗口（仅显示画面，不改变窗口绑定或输入权限）。`)
    } catch (error) {
      throw Object.assign(new Error(error instanceof Error ? error.message : '用户拒绝或当前权限不允许打开画中画预览'), {
        reason: 'denied',
        nextTool: 'desktop_get_diagnostics',
        hint: previewHint,
      })
    }
    exec.signal.throwIfAborted()
    const afterAuth = await service.desktopStatus(exec.signal)
    if (afterAuth.connectionId !== before.connectionId || afterAuth.backend !== 'windows-child-session' || !afterAuth.isolated || !['observing', 'enabled', 'paused'].includes(afterAuth.status)) {
      throw Object.assign(new Error('批准期间子会话连接已变化，请重新检查状态'), {
        reason: 'no-session',
        nextTool: 'desktop_open_child_session',
        hint: '子会话已断开或发生变化，请重新连接后再打开预览。',
      })
    }
    try { recheck?.() } catch (error) {
      throw Object.assign(new Error(error instanceof Error ? error.message : '会话权限已变化，未打开画中画预览'), {
        reason: 'denied',
        nextTool: 'desktop_get_diagnostics',
        hint: previewHint,
      })
    }
    return textResult(await service.openPreviewApproved(before.connectionId, operationId, Boolean(afterAuth.window), exec.signal), effectiveRedactionMode(ctx, exec, service))
  })
  add('desktop_get_windows', '列出可授权应用窗口。includeDiagnostics=true 时返回 {windows,windowDiscovery}。PiP 为空时可调用 desktop_launch_in_child_session 启动应用，无需先绑定窗口。', { type: 'object', properties: { includeDiagnostics: { type: 'boolean' } }, additionalProperties: false }, async (args, exec) => {
    const mode = effectiveRedactionMode(ctx, exec, service)
    const { includeDiagnostics } = z.strictObject({ includeDiagnostics: z.boolean().default(false) }).parse(args)
    const state = await service.desktopStatus(exec.signal)
    requireObservation(state.status, `执行器未连接。${connectHint}`)
    const windows = await service.windows(exec.signal)
    return textResult(includeDiagnostics ? { windows, windowDiscovery: (await service.desktopStatus(exec.signal)).windowDiscovery ?? null } : windows, mode)
  })
  add('desktop_select_window', '将发现列表中的 windowId 绑定为 PiP 目标。完全权限且从不询问使用当前会话授权，否则请求批准；绑定后获取新截图。', z.toJSONSchema(selectInput, { target: 'draft-7', io: 'input' }), async (args, exec) => {
    const { windowId } = selectInput.parse(args)
    return textResult(await selectChildWindowFromTool(service, windowId, childAuthorization(ctx, exec), exec.signal), effectiveRedactionMode(ctx, exec, service))
  })
  add('desktop_restore_window', '恢复已授权目标窗口，不需要截图或 frameId。传入 desktop_get_task_status 的 connectionId、epoch、windowId 和 pid；独立核验当前权限与目标身份。确认稳定几何后返回 state=restored、verified=true；超过等待时限返回 state=restoring 和 retryAfterMs，不附带窗口几何。按 nextTool 调用 desktop_get_screenshot 取得新帧。', z.toJSONSchema(restoreInput, { target: 'draft-7', io: 'input' }), async (args, exec) => {
    const input = restoreInput.parse(args)
    const before = await service.desktopStatus(exec.signal)
    if (before.connectionId !== input.connectionId || before.epoch !== input.epoch || before.window?.id !== input.windowId || before.window.pid !== input.pid || before.status !== 'enabled') throw new Error('恢复目标、连接或许可已变化')
    const recheck = before.backend === 'windows-child-session'
      ? await childAuthorization(ctx, exec)(`恢复已授权窗口 ${JSON.stringify(before.window)}`)
      : await connectionApproval(ctx, exec)(`恢复已授权窗口；此本机操作可能激活目标前台窗口 ${JSON.stringify(before.window)}`)
    if (!sameApplicationScope(before, await service.desktopStatus(exec.signal))) throw new Error('批准期间恢复目标或连接已变化')
    exec.signal.throwIfAborted(); recheck?.()
    return textResult(await service.restoreWindowApproved(input.windowId, input.pid, input.connectionId, input.epoch, exec.signal), effectiveRedactionMode(ctx, exec, service))
  })
  add('desktop_get_task_status', '读取执行器、任务、画中画预览与上次子会话状态。session-lost 时按 hint 重连并重新打开应用；preview.mounted=false 时如实转述预览提示。', empty, async (_args, exec) => {
    const desktop = await service.desktopStatus(exec.signal)
    const childSessionHistory = await service.childSessionHistory(exec.signal)
    const lost = lostChildSessionFor(desktop, childSessionHistory)
    return textResult({
      ...desktop, preview: service.previewStatus(desktop.connectionId), childSessionHistory,
      ...(lost ? {
        status: lost.state, lastConnectionId: lost.lastConnectionId, lastChildSessionId: lost.lastChildSessionId,
        lostAt: lost.lostAt, hint: lost.hint, nextTool: lost.nextTool,
      } : {}),
      childInputPermission: resolveChildStartPermission(ctx, exec.agent), task: await service.taskStatus(exec.signal),
    }, effectiveRedactionMode(ctx, exec, service))
  })
  add('desktop_start_task', 'EXPERIMENTAL，默认关闭（experimentalTasks=true 才可用）。在用户已授权的单个窗口中创建任务，用图像模型逐步规划，由用户批准每步输入和验收。', z.toJSONSchema(taskGoalSchema, { target: 'draft-7', io: 'input' }), async (args, exec) => {
    const request = taskGoalSchema.parse(args)
    const route = await requireVision(ctx, exec)
    const approval = ctx.get('approval')
    if (!approval || !exec.agent) throw new Error('需要 DSH 的逐次批准通道')
    const state = await service.desktopStatus(exec.signal)
    if (state.status !== 'enabled' || !state.window) throw new Error(`缺少已授权的目标窗口。${connectHint}`)
    const decision = await approval.request({
      agent: exec.agent, toolName: exec.name, callId: exec.callId, signal: exec.signal,
      reason: `启动桌面任务：${state.window.title}。窗口截图将发送给 ${route.model}，请核对目标与验收条件。`,
    })
    if (decision !== 'allowed-once') throw new Error('启动任务需要用户本次批准')
    const task = await service.startTask(JSON.stringify({ ...request, route, windowId: state.window.id, epoch: state.epoch }), exec.signal)
    return textResult(task, effectiveRedactionMode(ctx, exec, service))
  })
  add('desktop_get_screenshot', `获取真实窗口、子会话桌面或区域截图。输入坐标以最新截图像素为准。画中画子会话支持 source="window"（可授权输入）及 source="desktop"（全子会话桌面隐私扫描通过后可见叠加弹窗/模态框，windowId 为 null，仅供观察）。可通过 includeTree=false（返回 accessibility.status="omitted"）、maxTreeChars(0..12000)、includeTargets=false 精简返回载荷。scale.width/height 是 JPEG 尺寸，rawWidth/rawHeight 是 SDK 原图（裁剪时为原图中的裁剪区域）尺寸。目标最小化时按 reason/nextTool 调用 desktop_restore_window。${connectHint}`, {
    type: 'object', additionalProperties: false, properties: {
      mode: { type: 'string', enum: ['image', 'uia', 'changed'] },
      source: { type: 'string', enum: ['window', 'desktop'] },
      crop: { type: 'object', additionalProperties: false, properties: { ...point, width: { type: 'integer' }, height: { type: 'integer' } }, required: ['x', 'y', 'width', 'height'] },
      includeTree: { type: 'boolean' },
      maxTreeChars: { type: 'integer', minimum: 0, maximum: 12000 },
      includeTargets: { type: 'boolean' },
    },
  }, async (args, exec) => {
    const mode = effectiveRedactionMode(ctx, exec, service)
    const input = z.strictObject({
      mode: z.enum(['image', 'uia', 'changed']).default('image'),
      source: z.enum(['window', 'desktop']).default('window'),
      crop: z.unknown().optional(),
      includeTree: z.boolean().optional(),
      maxTreeChars: z.int().min(0).max(12000).optional(),
      includeTargets: z.boolean().optional(),
    }).parse(args)
    const state = await service.desktopStatus(exec.signal)
    const unavailable = `当前没有可截图的已授权窗口。${connectHint}`
    requireObservation(state.status, unavailable)
    if (input.source === 'window' && !state.window) throw new Error(unavailable)
    if (input.mode !== 'uia') await requireVision(ctx, exec, false)
    const captureOpts = {
      ...(input.includeTree === undefined ? {} : { includeTree: input.includeTree }),
      ...(input.maxTreeChars === undefined ? {} : { maxTreeChars: input.maxTreeChars }),
      ...(input.includeTargets === undefined ? {} : { includeTargets: input.includeTargets }),
    }
    const cropJson = input.crop === undefined ? '' : JSON.stringify(input.crop)
    const frame = await (service.captureWithOptions
      ? service.captureWithOptions(input.source, cropJson, Object.keys(captureOpts).length ? captureOpts : undefined, exec.signal)
      : service.capture(input.source, cropJson, exec.signal))
    const hash = createHash('sha256').update(`${state.connectionId}|${frame.windowId ?? 'desktop'}|${frame.epoch}|${JSON.stringify(input.crop)}`).update(frame.data).digest('hex')
    const caller = exec.agent?.session
    const unchanged = caller ? hash === imageHashes.get(caller) : false
    if (input.mode === 'uia' || input.mode === 'changed' && unchanged) {
      const { data, filePath, ...metadata } = frame
      const value = input.mode === 'uia'
        ? { ...uiaMetadata(frame), imageMode: 'uia-only', screenshotSha256: hash,
          note: '省流模式不含自绘控件候选；点击卡片等区域请改用 mode=image' }
        : { ...metadata, imageMode: 'unchanged', screenshotSha256: hash }
      return { ...textResult(value, mode), structuredContent: projectToolReceipt(value, mode) }
    }
    return frameResult(frame, { screenshotSha256: hash }, mode)
  })
  for (const [name, command] of [['desktop_pause_task', 'pause'], ['desktop_resume_task', 'resume'], ['desktop_stop_task', 'stop']] as const) {
    add(name, `${command === 'pause' ? '暂停并排空' : command === 'resume' ? '继续（必须重新截图）' : '终止并撤销'}当前桌面执行会话。任务暂停后由面板所有者继续。`, empty, async (_args, exec) => {
      if (command === 'resume' && (await service.taskStatus(exec.signal))?.active) throw new Error('请由用户在桌面工具面板继续任务')
      return textResult(await service.control(command, exec.signal), effectiveRedactionMode(ctx, exec, service))
    })
  }
  const normalizeTargetSelectorId = (id?: string): string | undefined => {
    if (!id) return undefined
    const trimmed = id.trim()
    const bracketMatch = /^\[?\s*id\s*=\s*([^\]]+)\s*\]?$/i.exec(trimmed)
    return (bracketMatch ? bracketMatch[1].trim() : trimmed).toLowerCase()
  }
  const execute = async (operation: unknown, exec: ToolExecution, compactAfter = false, deprecatedReplacement?: string) => {
    const mode = effectiveRedactionMode(ctx, exec, service)
    const rawOp = (operation && typeof operation === 'object' ? operation : {}) as Record<string, unknown>
    const parsed = operationSchema.parse({ ...rawOp, operationId: rawOp.operationId ?? operationIdFor(exec) })
    const clickTarget = parsed.action.type === 'click' ? parsed.action.target : undefined
    const normalizedTargetId = normalizeTargetSelectorId(clickTarget?.id)
    const uiaOnly = Boolean(clickTarget && !normalizedTargetId?.startsWith('visual-') && !clickTarget.allowCoordinateFallback)
    if (!uiaOnly) await requireVision(ctx, exec)
    const state = await service.desktopStatus(exec.signal)
    if (state.status !== 'enabled' || !state.window) throw new Error(`缺少已授权的目标窗口。${connectHint}`)
    const child = state.backend === 'windows-child-session' && state.isolated && state.childSessionId !== state.parentSessionId && Boolean(state.connectionId)
    if (child) parsed.delivery = childDelivery(parsed.action)
    const reason = `${child ? '画中画子会话' : '本机桌面'} · ${state.window.app} / ${state.window.title}；动作 ${parsed.action.type}；请核对本次参数。`
    const recheck = child ? await childAuthorization(ctx, exec)(reason) : await connectionApproval(ctx, exec)(reason)
    if (!sameApplicationScope(state, await service.desktopStatus(exec.signal))) throw new Error('批准期间目标或连接已改变')
    exec.signal.throwIfAborted(); recheck?.()
    const result = await service.executeApproved(parsed, exec.signal)
    const deprecation = deprecatedReplacement ? { deprecated: true, replacement: deprecatedReplacement } : {}
    const { after: rawAfter, ...receipt } = result
    const after = rawAfter && compactAfter ? { ...rawAfter, tree: '' } : rawAfter
    if (uiaOnly) {
      const value = { ...receipt, ...deprecation, after: after ? uiaMetadata(after) : null }
      return { ...textResult(value, mode), structuredContent: projectToolReceipt(value, mode) }
    }
    return after
      ? frameResult(after, { ...receipt, ...deprecation, frameId: after.id }, mode)
      : textResult({ ...result, ...deprecation }, mode)
  }
  add('desktop_execute_action', '[推荐主动作工具] 根据最新 JPEG 截图像素执行任意授权窗口动作（click 左/右/中键单击或双击、drag、type、key、clear、scroll 四向）。operationId 可选自动生成；compactAfter=true 可省去动作后 UIA 树以节省 token。预派发拒绝（outcome=refused）返回 frameReusable=true、retryable=true，可直接用同一 frameId 修正重试；实际派发或 unknown 返回 frameReusable=false 并严格单帧单次消费。遵循当前权限并用新观察核验。', z.toJSONSchema(executeActionToolInput, { target: 'draft-7', io: 'input' }), async (args, exec) => {
    const { compactAfter, ...rest } = executeActionToolInput.parse(args)
    return execute(rest, exec, compactAfter === true)
  })
  const targetInput = z.strictObject({ operationId: z.uuid().optional(), frameId: z.uuid(), epoch: z.int().positive(), target: targetSelectorSchema, fallback: z.strictObject({ x: z.number().nonnegative().finite(), y: z.number().nonnegative().finite() }).optional(), compactAfter: z.boolean().optional() })
  add('desktop_click_target', '[推荐语义点击工具] 按当前帧的 UIA name/controlType 或 suggestedTargets.id（同时兼容树中的 [id=NNNN] 别名，找不到时给出 did you mean 建议）查找唯一目标并点击。operationId 可选自动生成。视觉区域使用 visual-N 或 visual-N.icon-M。预派发拒绝返回 frameReusable=true、retryable=true 且不消耗当前帧；仅显式提供 fallback 且 allowCoordinateFallback=true 时允许坐标回退。', z.toJSONSchema(targetInput, { target: 'draft-7', io: 'input' }), async (args, exec) => {
    const { operationId, frameId, epoch, target, fallback, compactAfter } = targetInput.parse(args)
    if (target.allowCoordinateFallback && !fallback) throw new Error('坐标回退需要显式 fallback')
    return execute({ operationId, frameId, epoch, delivery: 'background', action: { type: 'click', ...fallback ?? { x: 0, y: 0 }, target } }, exec, compactAfter === true)
  })
  if (service.includeDeprecatedTools !== false) {
    const kinds = [
      { name: 'desktop_click', type: 'click', fields: { button: { type: 'string', enum: ['left', 'right', 'middle'] }, count: { type: 'integer' } }, required: [] },
      { name: 'desktop_move_mouse', type: 'move', fields: {}, required: [] },
      { name: 'desktop_type_text', type: 'type', fields: { text: { type: 'string' } }, required: ['text'] },
      { name: 'desktop_press_key', type: 'key', fields: { key: { type: 'string' }, modifiers: { type: 'array', items: { type: 'string', enum: ['ctrl', 'shift', 'alt'] } } }, required: ['key'] },
      { name: 'desktop_scroll', type: 'scroll', fields: { direction: { type: 'string', enum: ['up', 'down', 'left', 'right'] }, amount: { type: 'integer' } }, required: ['direction'] },
    ] as const
    for (const kind of kinds) {
      add(kind.name, `[DEPRECATED — 请改用 desktop_execute_action，将于下个版本移除；回执携带 deprecated=true] 对已授权窗口执行 ${kind.type}，坐标使用 desktop_get_screenshot 的最新截图像素。operationId 可选自动生成。PiP 支持左/右/中键单击双击、拖拽、文本、清空、四向滚动及安全按键白名单（不含 Alt+F4/Alt+Tab/真实鼠标移动）。`, {
        type: 'object', additionalProperties: false, properties: { ...frameFields, ...point, ...kind.fields }, required: ['frameId', 'epoch', 'x', 'y', ...kind.required],
      }, async (args, exec) => {
        const { operationId, frameId, epoch, delivery, compactAfter, ...fields } = args
        const action = actionSchema.parse({ type: kind.type, ...fields })
        return await execute({ operationId, frameId, epoch, delivery: delivery ?? 'background', action }, exec, compactAfter === true, 'desktop_execute_action')
      })
    }
  }
}
