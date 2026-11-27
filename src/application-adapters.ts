import type { DesktopFrame, DesktopWindow } from './native-contract.ts'

/** Trusted in-process adapters describe evidence only. They cannot run commands. */
export interface ApplicationAdapter {
  readonly id: string
  readonly actions: readonly string[]
  readonly commands: readonly string[]
  matchesExecutable(path: string): boolean
  mainWindow(window: DesktopWindow): boolean
  readyEvidence(frame: DesktopFrame): boolean
}

const auxiliaryTitle = /(?:^|\b)(?:recovery|recover|updater|update available|software update|check for updates|splash|welcome|tip of the day|about|license|registration|activation|crash reporter|setup wizard|installer)(?:\b|$)|自动恢复|文档恢复|检查更新|更新提示|软件更新|启动画面|每日提示|欢迎使用|关于|注册|激活|许可证/i
const auxiliaryClass = /^(?:#32770|tooltips_class32|.*splash.*|.*tooltip.*|.*popup.*)$/i

export function isAuxiliaryPopupWindow(window: DesktopWindow): boolean {
  if (window.hasOwner === true || window.isToolWindow === true) return true
  if (window.windowClass && auxiliaryClass.test(window.windowClass)) return true
  if (auxiliaryTitle.test(window.title)) return true
  return false
}

const actions = Object.freeze(['click', 'type', 'key', 'scroll'])
export class ApplicationAdapterRegistry {
  private readonly entries = new Map<string, ApplicationAdapter>()
  register(adapter: ApplicationAdapter): void {
    if (!/^[a-z][a-z0-9-]{0,63}$/.test(adapter.id) || this.entries.has(adapter.id)) throw new Error('Invalid or duplicate adapter ID')
    // This registry never broadens the executor whitelist, even for trusted extensions.
    if (adapter.actions.some(action => !actions.includes(action)) ||
      adapter.commands.some(command => adapter.id !== 'vmware' || !['list','start','stop','suspend','reset'].includes(command)))
      throw new Error('Adapter capability exceeds the executor whitelist')
    this.entries.set(adapter.id, Object.freeze({...adapter, actions:Object.freeze([...adapter.actions]), commands:Object.freeze([...adapter.commands])}))
  }
  get(id: string): ApplicationAdapter {
    const adapter = this.entries.get(id)
    if (!adapter) throw new Error('Unknown application adapter')
    return adapter
  }
  resolve(path: string): ApplicationAdapter {
    return [...this.entries.values()].find(adapter => adapter.id !== 'generic' && adapter.matchesExecutable(path)) ?? this.get('generic')
  }
}
export const applicationAdapters = new ApplicationAdapterRegistry()
applicationAdapters.register({
  id:'vmware', actions, commands:['list','start','stop','suspend','reset'],
  matchesExecutable:path => /(?:^|[\\/])vmware\.exe$/i.test(path),
  mainWindow:window => /^VMUIFrame$/i.test(window.windowClass ?? '') && /VMware Workstation/i.test(window.title),
  readyEvidence:frame => /\bFile\b|文件/.test(frame.tree) && /\bVM\b|虚拟机/.test(frame.tree) && /\bHelp\b|帮助/.test(frame.tree),
})
applicationAdapters.register({
  id:'generic', actions, commands:[], matchesExecutable:() => true,
  // VD-04: Exclude owned popups, tool windows, and recovery/updater/splash dialogs from main-window classification.
  mainWindow:window => Boolean(window.responsive && window.windowClass && window.title.trim() && !isAuxiliaryPopupWindow(window)),
  // VD-11: Accept real large apps whose UIA tree was truncated at 12000 chars when privacy is clear and named interactive targets exist.
  readyEvidence:frame => {
    if (!frame.accessibility) return false
    const hasInteractiveTree = /\b(button|edit|menuitem|menu item|document|textbox|tabitem|listitem|combobox|datagrid|table|treeitem)\b|按钮|编辑|菜单项|文档|选项卡|列表项/i.test(frame.tree)
    if (!hasInteractiveTree) return false
    const hasNamedTargets = frame.accessibility.suggestedTargets?.some(target =>
      target.basis === 'uia-bounds' && target.name.trim() && /^(Button|Edit|MenuItem|ComboBox|TabItem|ListItem)$/i.test(target.controlType)) === true
    if (!frame.accessibility.treeTruncated && frame.accessibility.status === 'available') return true
    if (frame.privacy?.status === 'clear' && hasNamedTargets && (frame.accessibility.status === 'available' || frame.accessibility.status === 'limited')) return true
    return false
  },
})
