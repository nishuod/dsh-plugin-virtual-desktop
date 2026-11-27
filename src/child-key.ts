/** Exact child-session key capability; never infer extra shortcuts from modifiers. */
export interface ChildKeySpec {
  virtualKey: number
  extended: boolean
  control: boolean
  shift?: boolean
}

const unmodifiedKeys: Record<string, number> = {
  enter: 0x0d, return: 0x0d, esc: 0x1b, escape: 0x1b, tab: 0x09, backspace: 0x08,
  delete: 0x2e, insert: 0x2d,
  left: 0x25, up: 0x26, right: 0x27, down: 0x28, space: 0x20,
  home: 0x24, end: 0x23, pageup: 0x21, pagedown: 0x22,
  f1: 0x70, f2: 0x71, f3: 0x72, f4: 0x73, f5: 0x74, f6: 0x75,
  f7: 0x76, f8: 0x77, f9: 0x78, f10: 0x79, f11: 0x7a, f12: 0x7b,
}

const ctrlNavKeys: Record<string, number> = {
  enter: 0x0d, return: 0x0d, tab: 0x09, backspace: 0x08, delete: 0x2e,
  left: 0x25, up: 0x26, right: 0x27, down: 0x28, home: 0x24, end: 0x23, space: 0x20,
}

const shiftNavKeys: Record<string, number> = {
  enter: 0x0d, return: 0x0d, tab: 0x09, backspace: 0x08, delete: 0x2e, insert: 0x2d,
  left: 0x25, up: 0x26, right: 0x27, down: 0x28, home: 0x24, end: 0x23, pageup: 0x21, pagedown: 0x22,
}

const isExtended = (vk: number) => (vk >= 0x21 && vk <= 0x28) || vk === 0x2d || vk === 0x2e

export function childKey(key: string, modifiers: readonly string[]): ChildKeySpec | undefined {
  const normalized = key.toLowerCase()
  // Reject duplicate modifiers and any Alt combinations (blocks Alt+F4 / Alt+Tab / Alt+Esc).
  const unique = new Set(modifiers)
  if (unique.size !== modifiers.length || unique.has('alt')) return undefined
  const hasCtrl = unique.has('ctrl')
  const hasShift = unique.has('shift')
  if (unique.size !== (hasCtrl ? 1 : 0) + (hasShift ? 1 : 0)) return undefined

  if (!hasCtrl && !hasShift) {
    const virtualKey = unmodifiedKeys[normalized]
    return virtualKey === undefined ? undefined : { virtualKey, extended: isExtended(virtualKey), control: false }
  }
  if (hasCtrl && !hasShift) {
    if (/^[a-z0-9]$/.test(normalized)) {
      return { virtualKey: normalized.toUpperCase().charCodeAt(0), extended: false, control: true }
    }
    const virtualKey = ctrlNavKeys[normalized]
    return virtualKey === undefined ? undefined : { virtualKey, extended: isExtended(virtualKey), control: true }
  }
  if (!hasCtrl && hasShift) {
    const virtualKey = shiftNavKeys[normalized]
    return virtualKey === undefined ? undefined : { virtualKey, extended: isExtended(virtualKey), control: false, shift: true }
  }
  // Ctrl+Shift combinations: letters and navigation/selection keys only (never Esc/F-keys).
  if (hasCtrl && hasShift) {
    if (/^[a-z]$/.test(normalized)) {
      return { virtualKey: normalized.toUpperCase().charCodeAt(0), extended: false, control: true, shift: true }
    }
    const virtualKey = shiftNavKeys[normalized]
    return virtualKey === undefined ? undefined : { virtualKey, extended: isExtended(virtualKey), control: true, shift: true }
  }
  return undefined
}
