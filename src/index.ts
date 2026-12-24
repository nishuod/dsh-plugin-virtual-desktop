import type { PrivacyOptions } from './privacy.ts'
import type { VisualOptions } from './visual-targets.ts'
import { redactDiagnostics, type RedactionMode } from './redaction.ts'
import { platformSupport } from './platform.ts'
import { pluginBuild } from './build-identity.ts'
import type { Context } from '@deepseek-ai/cordis'
import Schema from '@deepseek-ai/schemastery'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { ComputerUseProviderName } from '@deepseek-ai/dsh-computer-use/types'
import type {} from '@deepseek-ai/dsh-computer-use'
import { DiagnosticWorker } from './worker-client.ts'
import { VirtualDesktopController } from './controller.ts'
import { registerNativeTools } from './native-tools.ts'
import { NativeSession } from './native-session.ts'
import { DesktopTasks } from './desktop-tasks.ts'
import { DshTaskPlanner } from './task-model.ts'
import { describeDesktopConnection, desktopGuidance, lostChildSessionFor, pipProfile } from './desktop-guidance.ts'
import { resolveChildStartPermission, sessionApprovalPolicy } from './child-start-permission.ts'
import type { VmAdapterOptions, VmInventoryEntry } from './vm-adapter.ts'
import type { ChildWindowRouting } from './window-family.ts'
export { VirtualDesktopController } from './controller.ts'
export type { DiagnosticState } from './diagnostics.ts'

export const name = 'virtual-desktop'
export const inject = ['tools', 'computerUse']
export interface Config extends Omit<VmAdapterOptions, 'vmAllowedRoots' | 'vmInventory'> {
  workerTimeoutMs: number
  nativeTimeoutMs: number
  frameAgeMs: number
  screenshotMaxDimension: number
  screenshotMaxBytes: number
  privacy?: PrivacyOptions
  visualCandidates?: VisualOptions
  experimentalTasks?: boolean
  allowLaunchArgs?: boolean
  launchAllowedRoots?: string[]
  redactionMode?: RedactionMode
  childWindowRouting?: ChildWindowRouting
  includeDeprecatedTools?: boolean
  vmAllowedRoots?: string[]
  vmInventory?: VmInventoryEntry[]
}
export const Config: Schema<Config> = Schema.object({
  workerTimeoutMs: Schema.number().min(100).max(30_000).step(1).default(5000).description('诊断 worker 响应期限（毫秒）'),
  nativeTimeoutMs: Schema.number().min(5000).max(30000).step(1).default(15000).description('本机执行器响应期限（毫秒）'),
  frameAgeMs: Schema.number().min(1000).max(120000).step(1).default(60000).description('可操作截图的最大年龄（毫秒）'),
  screenshotMaxDimension: Schema.number().min(320).max(1920).step(1).default(1280).description('截图长边上限'),
  screenshotMaxBytes: Schema.number().min(32000).max(512000).step(1).default(512000).description('JPEG 截图字节上限'),
  experimentalTasks: Schema.boolean().default(false).description('启用 experimental 视觉自主任务；默认关闭'),
  allowLaunchArgs: Schema.boolean().default(false).description('允许 desktop_launch_in_child_session 传递非 shell 参数数组 args[]；默认关闭'),
  launchAllowedRoots: Schema.array(Schema.string()).max(32).default([]).description('带参数启动允许的可信 .exe 根目录（为空时仅限制黑名单与解释器）'),
  redactionMode: Schema.union(['mask', 'fold', 'none']).default('mask').description('回执路径脱敏级别：mask（隐藏用户名）/ fold（折叠为 %USERPROFILE%）/ none（仅 danger-full-access 生效）；日志与导出 ZIP 始终为 mask'),
  childWindowRouting: Schema.union(['family', 'strict']).default('family').description('窗口族子窗口路由模式：family（默认，绑定窗口族内 owned 弹窗免二次 select_window 自动路由）/ strict（严格单 HWND，回退 1.0.0-rc.6 行为）'),
  includeDeprecatedTools: Schema.boolean().default(true).description('保留已标记 deprecated 的旧动作别名工具（desktop_click/type_text/press_key/scroll/move_mouse）；设为 false 可立即收敛工具面'),
  visualCandidates: Schema.object({
    enabled: Schema.boolean().default(true),
    maxCandidates: Schema.number().min(1).max(8).step(1).default(8),
    budgetMs: Schema.number().min(1).max(120).step(1).default(120),
    minRegionHeightPx: Schema.number().min(24).max(256).step(1).default(32).description('候选在 JPEG 中的最小高度'),
    maxRegionAspectRatio: Schema.number().min(1).max(32).default(8).description('候选在 JPEG 中的最大宽高比'),
  }).default({ enabled: true, maxCandidates: 8, budgetMs: 120, minRegionHeightPx: 32, maxRegionAspectRatio: 8 })
    .description('已授权客户区的本地视觉候选；超时丢弃，不赋予输入授权'),
  privacy: Schema.object({
    excludedRectangles: Schema.array(Schema.object({ x: Schema.number().required(), y: Schema.number().required(), width: Schema.number().min(1).required(), height: Schema.number().min(1).required() })).max(64).default([]).description('物理屏幕坐标中必须遮蔽的矩形'),
    windowTitleBlacklist: Schema.array(Schema.string()).max(64).default([]).description('窗口标题包含任一字符串时遮蔽整帧，不区分大小写'),
  }).default({ excludedRectangles: [], windowTitleBlacklist: [] }),
  vmAllowedRoots: Schema.array(Schema.string()).max(32).default([]).description('VMware 电源命令允许的本地 VMX 根目录'),
  vmInventory: Schema.array(Schema.object({ name: Schema.string().required(), vmx: Schema.string().required() })).max(128)
    .default([]).description('用户显式登记的 VMware 虚拟机名称和绝对 VMX 路径'),
  vmStartTimeoutMs: Schema.number().min(30_000).max(180_000).step(1).default(90_000).description('VMware start 总超时（毫秒）'),
  vmStopTimeoutMs: Schema.number().min(15_000).max(60_000).step(1).default(30_000).description('VMware stop 总超时（毫秒）'),
})

/** Native input stays disabled until the owner explicitly enables and selects a target. */
export async function apply(ctx: Context, config: Config): Promise<void> {
  const worker = new DiagnosticWorker(config.workerTimeoutMs)
  const native = new NativeSession({
    timeoutMs: config.nativeTimeoutMs, frameAgeMs: config.frameAgeMs,
    maxDimension: config.screenshotMaxDimension, imageBytes: config.screenshotMaxBytes,
    privacy: config.privacy, visualCandidates: config.visualCandidates,
    redactionMode: config.redactionMode ?? 'mask',
    childWindowRouting: config.childWindowRouting ?? 'family',
  }, () => tasks.disconnect())
  const tasks = new DesktopTasks(native, new DshTaskPlanner(ctx))
  const service = new VirtualDesktopController(ctx, worker, native, tasks, config)
  const lifetime = new AbortController()
  ctx.on('internal/plugin', fiber => {
    if (fiber === ctx.fiber && fiber.uid === null) lifetime.abort()
  }, { global: true })
  let ready: Promise<void> = Promise.resolve()
  const dispose = ctx.effect(function* () {
    yield ctx.computerUse.register('dsh-virtual-desktop-phase2' as ComputerUseProviderName)
    yield async () => { lifetime.abort(); await ready.catch(() => {}); await service.close() }
    const child = ctx.plugin({ name: 'virtual-desktop-runtime', inject: ['tools'], apply: mount })
    yield child.dispose
    ready = Promise.resolve(child).then(() => {})
  }, 'virtual-desktop.runtime')
  try { await ready } catch (error) { await dispose(); throw error }

  async function mount(inner: Context): Promise<void> {
    await service.initialize(lifetime.signal)
    registerNativeTools(inner, service)
    inner.tools.register(defineTool({
      name: 'desktop_get_diagnostics',
      description: '读取真实桌面连接、启动权限、画中画预览和下一步指引。desktop 是权威的实时桌面后端状态（desktop.activeBackend 为当前已连接后端，未连接为 null；desktop.capabilities 报告当前可用能力）；diagnosticChannel（role=ipc-health-only）仅反映独立 IPC 健康检查进程，不代表桌面后端。plugin 标识当前包版本、构建哈希和构建时间。未连接也能调用。',
      parameters: {},
      output: {
        schema: { type: 'object', properties: {
          plugin: { type: 'object', properties: {
            version: { type: 'string', required: true },
            buildHash: { type: 'string', required: true },
            builtAt: { type: 'string', required: true },
          }, additionalProperties: false },
          diagnosticChannel: { type: 'object', additionalProperties: true },
          platform: { type: 'object', additionalProperties: true },
          desktop: { type: 'object', properties: {
            activeBackend: { oneOf: [{ type: 'string', enum: ['windows-attended', 'windows-child-session'] }, { type: 'null' }], required: true },
          }, additionalProperties: true },
          pipProfile: { type: 'object', properties: {
            backend: { type: 'string', const: 'windows-child-session', required: true },
            isolated: { type: 'boolean', const: true, required: true },
            capabilities: { type: 'object', required: true, additionalProperties: true },
          }, additionalProperties: false },
          childStartPermission: { type: 'string', enum: ['ask', 'session-grant', 'blocked'] },
          preview: { type: 'object', additionalProperties: true },
          childSessionHistory: { type: 'object', additionalProperties: true },
          nextTool: { oneOf: [{ type: 'string' }, { type: 'null' }] },
          guidance: { type: 'string' }, completionPolicy: { type: 'string' },
        }, additionalProperties: false },
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
      },
      async execute(_args, exec) {
        exec.signal.throwIfAborted()
        const desktop = await service.desktopStatus(exec.signal)
        const childSessionHistory = await service.childSessionHistory(exec.signal)
        const lost = lostChildSessionFor(desktop, childSessionHistory)
        const { window, windowDiscovery, ...connection } = describeDesktopConnection(desktop)
        const childStartPermission = resolveChildStartPermission(inner, exec.agent)
        return redactDiagnostics({ ...(pluginBuild ? { plugin: pluginBuild } : {}), platform: { ...platformSupport() }, diagnosticChannel: { ...service.snapshot() }, desktop: {
          ...connection,
          window: window ? { ...window } : null,
          ...(windowDiscovery ? { windowDiscovery: { ...windowDiscovery, filtered: { ...windowDiscovery.filtered } } } : {}),
        },
          pipProfile, childStartPermission, preview: service.previewStatus(desktop.connectionId), childSessionHistory,
          ...desktopGuidance(desktop, childStartPermission, sessionApprovalPolicy(inner, exec.agent) === 'never'),
          ...(lost ? { nextTool: lost.nextTool, guidance: lost.hint } : {}),
          completionPolicy: 'external-evaluator-required' })
      },
    }))
  }
}
