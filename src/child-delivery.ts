import type { DesktopAction, DesktopOperation } from './native-contract.ts'
import { childKey } from './child-key.ts'

export function childDelivery(action: DesktopAction): DesktopOperation['delivery'] {
  if (action.type === 'type' || action.type === 'clear' || action.type === 'drag') return 'background'
  if (action.type === 'click' && (action.button === 'left' || action.button === 'right' || action.button === 'middle') && (action.count === 1 || action.count === 2)) return 'background'
  if (action.type === 'key' && childKey(action.key, action.modifiers)) return 'background'
  if (action.type === 'scroll' && ['up', 'down', 'left', 'right'].includes(action.direction)) return 'background'
  throw new Error('子会话支持左/右/中键单击或双击、拖拽、文本输入、清空、四向滚动及安全后台按键白名单（不含 Alt+F4/Alt+Tab/真实鼠标移动）；该组合未发送')
}
