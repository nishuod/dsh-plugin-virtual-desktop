import { z } from 'zod'

export const GA_ROOT = 2
export const GA_ROOTOWNER = 3
export const GW_OWNER = 4
export const GW_ENABLEDPOPUP = 6

export const childWindowRoutingSchema = z.enum(['family', 'strict'])
export type ChildWindowRouting = z.infer<typeof childWindowRoutingSchema>
export type WindowFamilyKind = 'main' | 'owned-popup' | 'child-control' | 'independent-toplevel'

export interface WindowFamilyWindow {
  pid: number
  root: bigint
  rootOwner?: bigint
  owner?: bigint
  enabled?: boolean
  visible?: boolean
  bounds?: readonly [number, number, number, number]
  enabledPopup?: bigint
}

export interface WindowFamilyPort {
  window(hwnd: bigint): WindowFamilyWindow | undefined
  isChild?(parent: bigint, child: bigint): boolean
  enabledPopup?(hwnd: bigint): bigint
  getAncestor?(hwnd: bigint, flags: number): bigint
  getOwner?(hwnd: bigint): bigint
  familyTopLevels?(root: bigint): readonly bigint[]
  clientPoint?(hwnd: bigint, point: { x: number; y: number }): { x: number; y: number; width: number; height: number } | undefined
}

export interface WindowFamilyNode {
  hwnd: bigint
  pid: number
  root: bigint
  rootOwner: bigint
  owner: bigint
  kind: WindowFamilyKind
  window: WindowFamilyWindow
}

export class WindowFamilyRefused extends Error {
  constructor(message: string, readonly blockingPopup?: bigint) {
    super(message)
  }
}

export const validHwnd = (value: bigint): boolean =>
  value > 0n && value !== 0xffffn && value < 0xffffffffffffffffn

function resolveEffectiveRoot(
  port: WindowFamilyPort,
  hwnd: bigint,
  info: WindowFamilyWindow,
): bigint {
  if (validHwnd(info.root)) return info.root
  const ancestor = port.getAncestor?.(hwnd, GA_ROOT) ?? 0n
  return validHwnd(ancestor) ? ancestor : 0n
}

interface OwnershipResolution {
  root: bigint
  rootOwner: bigint
  ownerChain: readonly bigint[]
}

function resolveOwnership(
  port: WindowFamilyPort,
  hwnd: bigint,
  info: WindowFamilyWindow,
): OwnershipResolution {
  const root = resolveEffectiveRoot(port, hwnd, info)
  if (!validHwnd(root)) return { root: 0n, rootOwner: 0n, ownerChain: [] }

  const rootInfo = root === hwnd ? info : port.window(root)
  if (!rootInfo || rootInfo.pid !== info.pid) {
    return { root, rootOwner: 0n, ownerChain: [] }
  }

  const hasOwnerCapability =
    port.getOwner !== undefined ||
    rootInfo.owner !== undefined

  // Walk GW_OWNER hop-by-hop starting from `root` (up to 16 hops) with cycle detection
  // and strict same-PID verification at EVERY hop.
  // Handles WinForms FixedDialog without WS_POPUP (where GW_OWNER == owner while GA_ROOTOWNER == self).
  let cursor = root
  const chain: bigint[] = [root]
  const seen = new Set<bigint>([root])
  let hitCycle = false
  let hitCrossPidOrMissing = false

  for (let hop = 0; hop < 16; hop++) {
    const cursorInfo = cursor === hwnd ? info : (cursor === root ? rootInfo : port.window(cursor))
    const nextOwner = cursorInfo?.owner ?? port.getOwner?.(cursor) ?? 0n
    if (!validHwnd(nextOwner)) {
      break
    }
    if (seen.has(nextOwner)) {
      hitCycle = true
      break
    }
    const ownerInfo = port.window(nextOwner)
    if (!ownerInfo || ownerInfo.pid !== info.pid) {
      hitCrossPidOrMissing = true
      break
    }
    const ownerRoot = resolveEffectiveRoot(port, nextOwner, ownerInfo)
    if (!validHwnd(ownerRoot)) {
      hitCrossPidOrMissing = true
      break
    }
    if (ownerRoot !== nextOwner) {
      const ownerRootInfo = port.window(ownerRoot)
      if (!ownerRootInfo || ownerRootInfo.pid !== info.pid) {
        hitCrossPidOrMissing = true
        break
      }
      if (seen.has(ownerRoot)) {
        hitCycle = true
        break
      }
    }
    seen.add(nextOwner)
    seen.add(ownerRoot)
    chain.push(ownerRoot)
    cursor = ownerRoot
  }

  if (hitCycle) return { root, rootOwner: 0n, ownerChain: [] }

  // Do NOT trust rawRootOwner (GA_ROOTOWNER) to bypass an owner chain:
  // only allow rawRootOwner (still verified same-PID) when NO owner / port.getOwner
  // information was provided at all (minimal mocks setting rootOwner without owner/getOwner).
  if (!hasOwnerCapability && !hitCrossPidOrMissing && cursor === root) {
    const rawRootOwner =
      rootInfo.rootOwner ??
      info.rootOwner ??
      port.getAncestor?.(root, GA_ROOTOWNER) ??
      port.getAncestor?.(hwnd, GA_ROOTOWNER) ??
      0n
    if (validHwnd(rawRootOwner) && rawRootOwner !== root) {
      const roInfo = rawRootOwner === hwnd ? info : port.window(rawRootOwner)
      if (roInfo && roInfo.pid === info.pid) {
        const roRoot = resolveEffectiveRoot(port, rawRootOwner, roInfo)
        const roRootInfo = roRoot === rawRootOwner ? roInfo : port.window(roRoot)
        if (validHwnd(roRoot) && roRootInfo && roRootInfo.pid === info.pid) {
          return { root, rootOwner: roRoot, ownerChain: [root, roRoot] }
        }
      }
    }
  }

  return { root, rootOwner: cursor, ownerChain: chain }
}

export function resolveWindowFamily(
  port: WindowFamilyPort,
  hwnd: bigint,
  boundRootHwnd?: bigint,
  cachedInfo?: WindowFamilyWindow,
): WindowFamilyNode | undefined {
  if (!validHwnd(hwnd)) return undefined
  const info = cachedInfo ?? port.window(hwnd)
  if (!info || !Number.isInteger(info.pid) || info.pid <= 0) return undefined
  const ownership = resolveOwnership(port, hwnd, info)
  const { root, rootOwner } = ownership
  if (!validHwnd(root)) return undefined

  const owner = info.owner ?? port.getOwner?.(root) ?? 0n

  let kind: WindowFamilyKind
  if (boundRootHwnd === undefined) {
    if (hwnd !== root || port.isChild?.(root, hwnd) === true) kind = 'child-control'
    else if (validHwnd(rootOwner) && rootOwner !== root) kind = 'owned-popup'
    else kind = 'main'
  } else {
    const boundInfo = hwnd === boundRootHwnd ? info : port.window(boundRootHwnd)
    const boundRoot = boundInfo ? resolveEffectiveRoot(port, boundRootHwnd, boundInfo) : 0n
    if (!boundInfo || boundInfo.pid !== info.pid || !validHwnd(boundRoot)) {
      kind = 'independent-toplevel'
    } else if (hwnd === boundRootHwnd) {
      if (boundRoot === boundRootHwnd || port.window(boundRoot)?.pid === info.pid) kind = 'main'
      else kind = 'independent-toplevel'
    } else if (boundRootHwnd !== boundRoot) {
      // VD-03 sub-frame binding: boundRootHwnd is itself a child/sub-frame inside boundRoot.
      if (root === boundRoot && port.window(boundRoot)?.pid === info.pid && port.isChild?.(boundRootHwnd, hwnd) === true) {
        kind = 'child-control'
      } else {
        kind = 'independent-toplevel'
      }
    } else if (root === boundRootHwnd || (port.isChild?.(boundRootHwnd, hwnd) === true && root === boundRoot)) {
      kind = 'child-control'
    } else {
      // Directional ownership: target (or its root) must be owned directly or transitively by boundRootHwnd,
      // and must not itself be an unowned top-level window (root === rootOwner).
      if (
        validHwnd(rootOwner) &&
        rootOwner !== root &&
        ownership.ownerChain.includes(boundRootHwnd)
      ) {
        kind = 'owned-popup'
      } else {
        kind = 'independent-toplevel'
      }
    }
  }

  return {
    hwnd,
    pid: info.pid,
    root,
    rootOwner,
    owner,
    kind,
    window: info,
  }
}

/**
 * Single-source Win32 window-family membership predicate (C-2).
 * Zero same-PID shortcut: unowned sibling top-level windows always return false.
 */
export function isWindowInFamily(
  port: WindowFamilyPort,
  boundRootHwnd: bigint,
  boundPid: number,
  targetHwnd: bigint,
  mode: ChildWindowRouting = 'family',
  cachedTarget?: WindowFamilyWindow,
): boolean {
  if (!validHwnd(boundRootHwnd) || !validHwnd(targetHwnd) || !Number.isInteger(boundPid) || boundPid <= 0) {
    return false
  }
  const node = resolveWindowFamily(port, targetHwnd, boundRootHwnd, cachedTarget)
  if (!node || node.pid !== boundPid) return false
  if (node.kind === 'main' || node.kind === 'child-control') return true
  if (node.kind === 'owned-popup') return mode === 'family'
  return false
}

export function isFamilyWindowEnabled(
  port: Pick<WindowFamilyPort, 'window'>,
  root: bigint,
  window: WindowFamilyWindow,
  target: WindowFamilyWindow | undefined,
): boolean {
  if (!target || target.enabled === false) return false
  const rootWin = port.window(root)
  if (target.root === root) {
    return window.enabled !== false && !!rootWin && rootWin.enabled !== false
  }
  const targetRootWin = port.window(target.root)
  if (validHwnd(window.root) && target.root === window.root) {
    return window.enabled !== false && !!rootWin && rootWin.enabled !== false && !!targetRootWin && targetRootWin.enabled !== false
  }
  return !!targetRootWin && targetRootWin.enabled !== false
}

function pointInBounds(
  bounds: readonly [number, number, number, number] | undefined,
  point: { x: number; y: number },
): boolean {
  return !!bounds &&
    point.x >= bounds[0] && point.x < bounds[2] &&
    point.y >= bounds[1] && point.y < bounds[3]
}

function pointHitsWindow(
  port: WindowFamilyPort,
  hwnd: bigint,
  info: WindowFamilyWindow,
  point: { x: number; y: number },
): boolean {
  const client = port.clientPoint?.(hwnd, point)
  if (client) {
    return client.x >= 0 && client.y >= 0 && client.x < client.width && client.y < client.height
  }
  return pointInBounds(info.bounds, point)
}

export function collectEnabledPopupChain(
  port: WindowFamilyPort,
  root: bigint,
  cachedRootWin?: WindowFamilyWindow,
): bigint[] {
  const chain: bigint[] = []
  const seen = new Set<bigint>([root])
  let cursor = root
  for (let hop = 0; hop < 16; hop++) {
    const cursorWin = cursor === root ? (cachedRootWin ?? port.window(cursor)) : port.window(cursor)
    const next = cursorWin?.enabledPopup ?? port.enabledPopup?.(cursor) ?? 0n
    if (!validHwnd(next) || seen.has(next)) break
    seen.add(next)
    chain.push(next)
    cursor = next
  }
  return chain
}

export function resolveFamilyInputRoot(
  port: WindowFamilyPort,
  boundRootHwnd: bigint,
  boundPid: number,
  point: { x: number; y: number },
  mode: ChildWindowRouting = 'family',
  cachedBoundWin?: WindowFamilyWindow,
): bigint {
  const boundWin = cachedBoundWin ?? port.window(boundRootHwnd)
  if (!boundWin || !isWindowInFamily(port, boundRootHwnd, boundPid, boundRootHwnd, mode, boundWin)) {
    throw new WindowFamilyRefused('目标不在当前子会话的授权窗口族；未发送输入')
  }

  if (mode === 'family') {
    const popupChain = collectEnabledPopupChain(port, boundRootHwnd, boundWin)
    const candidates: bigint[] = []
    const seen = new Set<bigint>([boundRootHwnd])
    for (const popup of popupChain) {
      if (!seen.has(popup)) {
        seen.add(popup)
        candidates.push(popup)
      }
    }
    const ignoreBelowBound = boundWin.enabled !== false &&
      (pointInBounds(boundWin.bounds, point) || pointHitsWindow(port, boundRootHwnd, boundWin, point))
    for (const h of port.familyTopLevels?.(boundRootHwnd) ?? []) {
      if (h === boundRootHwnd) {
        if (ignoreBelowBound) break
        continue
      }
      if (validHwnd(h) && !seen.has(h)) {
        seen.add(h)
        candidates.push(h)
      }
    }

    for (const cand of candidates) {
      const cw = port.window(cand)
      if (!cw || cw.enabled === false) continue
      if (!isWindowInFamily(port, boundRootHwnd, boundPid, cand, 'family', cw)) continue
      if (pointHitsWindow(port, cand, cw, point)) {
        return cand
      }
    }
  }

  if (boundWin.enabled === false) {
    const popupChain = collectEnabledPopupChain(port, boundRootHwnd, boundWin)
    const blocking = popupChain.findLast(p => port.window(p)?.enabled !== false) ?? popupChain[0] ?? 0n
    throw new WindowFamilyRefused(
      '目标窗口当前已被模态弹窗禁用',
      validHwnd(blocking) && blocking !== boundRootHwnd ? blocking : undefined,
    )
  }

  return boundRootHwnd
}
