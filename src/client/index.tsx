import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-api-gateway/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type { MainPanelId } from '@deepseek-ai/dsh-client-ui-layout/client'
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
import { useEffect, useState, type CSSProperties } from 'react'
import remote from '../../lib/typert.remote-client.js'
import type { DiagnosticState } from '../diagnostics.ts'
import type { DesktopRuntimeState } from '../native-contract.ts'
import type { PreviewStatus } from '../preview-status.ts'
import { NativePanel } from './NativePanel.tsx'

export const name = 'virtual-desktop-client'
export const inject = ['remote', 'slots', 'layout']
const PANEL = 'virtual-desktop' as MainPanelId
const surface: CSSProperties = {
  background: '#10131d', color: '#ecedf8', height: '100%', maxHeight: 'calc(100dvh - 40px)',
  overflowY: 'auto', padding: '28px 28px 110px', fontFamily: 'system-ui, sans-serif', boxSizing: 'border-box',
}
const card: CSSProperties = { background: '#1a2030', border: '1px solid #35415d', borderRadius: 14, padding: 24, marginTop: 20 }
const button: CSSProperties = { background: '#b9bcff', color: '#141529', border: 0, padding: '10px 18px', borderRadius: 8, cursor: 'pointer', fontWeight: 600 }

interface RuntimeShortcutsService {
  register(definition: {
    id: string
    label: () => string
    aliases?: string[]
    defaults?: Record<string, { code: string; modifiers: string[] }>
    regions?: string[]
    modals?: string[]
    resolve: (ctx: { modal: string | null }) => { status: 'pass' } | { status: 'handled'; run: () => void }
  }): () => void
}

type DockBadge = { label: string; dot: string; border: string }

function hasVerifiedChild(state?: DesktopRuntimeState): boolean {
  if (!state) return false
  return state.backend === 'windows-child-session' && state.isolated &&
    typeof state.connectionId === 'string' &&
    typeof state.parentSessionId === 'number' && typeof state.childSessionId === 'number' &&
    state.parentSessionId > 0 && state.childSessionId > 0 && state.parentSessionId !== state.childSessionId &&
    ['observing', 'enabled', 'paused'].includes(state.status)
}

function badgeFor(state?: DesktopRuntimeState, preview?: PreviewStatus): DockBadge {
  if (!hasVerifiedChild(state)) {
    return { label: '未连接', dot: '#8b95b3', border: '#3e4a69' }
  }
  if (preview?.mounted) {
    return { label: '已连接·预览中', dot: '#4ade80', border: '#2f855a' }
  }
  return { label: '已连接·预览关闭', dot: '#f5b942', border: '#d69e2e' }
}

/** Mount generated Remote contracts before a child consumes the namespace. */
export async function apply(ctx: Context): Promise<void> {
  const unmount = await ctx.remote.$mount(remote)
  ctx.effect(() => unmount)
  ctx.plugin({ name: 'virtual-desktop-panel', inject: ['remote', 'remote.virtualDesktop', 'slots', 'layout'], apply(inner: Context) {
    const togglePanel = () => {
      const current = inner.layout.panelInfo.getSnapshot().activePanelId
      inner.layout.selectPanel(current === PANEL ? null : PANEL)
    }

    const toggleNativePreview = async () => {
      try {
        const statusRes = await inner.remote.virtualDesktop.desktopStatus(AbortSignal.timeout(3000))
        if (!statusRes.ok || !hasVerifiedChild(statusRes.value) || !statusRes.value.connectionId) {
          inner.layout.selectPanel(PANEL)
          return
        }
        const connectionId = statusRes.value.connectionId
        const previewRes = await inner.remote.virtualDesktop.getPreviewStatus(connectionId, AbortSignal.timeout(3000))
        const mounted = previewRes.ok && previewRes.value.mounted
        await inner.remote.virtualDesktop.setPreviewVisible(connectionId, !mounted, AbortSignal.timeout(5000))
      } catch {
        inner.layout.selectPanel(PANEL)
      }
    }

    inner.slots.inject('main', () => inner.slots.register({ name: 'main', key: PANEL }, Panel))
    inner.slots.inject('shell.overlay', () => inner.slots.register({ name: 'shell.overlay', id: 'virtual-desktop-launcher' }, OverlayDock))

    // Register into Harness shortcuts / command palette when available; fall back to keydown otherwise.
    inner.effect(() => {
      const shortcuts = (inner as unknown as { get?: (key: string) => unknown }).get?.('shortcuts') as RuntimeShortcutsService | undefined
      if (shortcuts && typeof shortcuts.register === 'function') {
        const disposePanel = shortcuts.register({
          id: 'virtual-desktop.panel.toggle',
          label: () => '打开画中画预览（虚拟桌面面板）',
          aliases: ['画中画', '画中画预览', '虚拟桌面', 'pip', 'preview', 'virtual desktop'],
          defaults: {
            'desktop:windows': { code: 'KeyV', modifiers: ['alt', 'shift'] },
            'desktop:macos': { code: 'KeyV', modifiers: ['alt', 'shift'] },
            'desktop:linux': { code: 'KeyV', modifiers: ['alt', 'shift'] },
            'web:windows': { code: 'KeyV', modifiers: ['alt', 'shift'] },
            'web:macos': { code: 'KeyV', modifiers: ['alt', 'shift'] },
          },
          regions: ['page', 'editable'],
          modals: [],
          resolve: ({ modal }) => modal !== null ? { status: 'pass' } : { status: 'handled', run: togglePanel },
        })
        const disposePreview = shortcuts.register({
          id: 'virtual-desktop.preview.toggle',
          label: () => '切换画中画预览窗口显示',
          aliases: ['画中画窗口', '预览窗口', 'toggle preview', 'pip window'],
          defaults: {
            'desktop:windows': { code: 'KeyP', modifiers: ['alt', 'shift'] },
            'desktop:macos': { code: 'KeyP', modifiers: ['alt', 'shift'] },
            'desktop:linux': { code: 'KeyP', modifiers: ['alt', 'shift'] },
            'web:windows': { code: 'KeyP', modifiers: ['alt', 'shift'] },
            'web:macos': { code: 'KeyP', modifiers: ['alt', 'shift'] },
          },
          regions: ['page', 'editable'],
          modals: [],
          resolve: ({ modal }) => modal !== null ? { status: 'pass' } : { status: 'handled', run: () => { void toggleNativePreview() } },
        })
        return () => { disposePanel(); disposePreview() }
      }
      if (typeof window === 'undefined') return () => {}
      const onKeyDown = (event: KeyboardEvent) => {
        if (event.altKey && event.shiftKey && !event.ctrlKey && !event.metaKey) {
          if (event.code === 'KeyV') {
            event.preventDefault()
            togglePanel()
          } else if (event.code === 'KeyP') {
            event.preventDefault()
            void toggleNativePreview()
          }
        }
      }
      window.addEventListener('keydown', onKeyDown)
      return () => window.removeEventListener('keydown', onKeyDown)
    })

    function OverlayDock() {
      const [desktop, setDesktop] = useState<DesktopRuntimeState>()
      const [preview, setPreview] = useState<PreviewStatus>()
      const [toggling, setToggling] = useState(false)

      useEffect(() => {
        const abort = new AbortController()
        let active = false
        const poll = async () => {
          if (active || abort.signal.aborted) return
          if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
          active = true
          try {
            const statusRes = await inner.remote.virtualDesktop.desktopStatus(AbortSignal.any([abort.signal, AbortSignal.timeout(3000)]))
            if (abort.signal.aborted || !statusRes.ok) return
            setDesktop(statusRes.value)
            if (hasVerifiedChild(statusRes.value) && statusRes.value.connectionId) {
              const prevRes = await inner.remote.virtualDesktop.getPreviewStatus(
                statusRes.value.connectionId,
                AbortSignal.any([abort.signal, AbortSignal.timeout(3000)]),
              )
              if (!abort.signal.aborted && prevRes.ok) setPreview(prevRes.value)
            } else {
              setPreview(undefined)
            }
          } catch {
            // Keep last known badge; never disrupt main Harness UI.
          } finally {
            active = false
          }
        }
        void poll()
        const timer = setInterval(() => { void poll() }, 2000)
        return () => { clearInterval(timer); abort.abort() }
      }, [])

      const connectedChild = hasVerifiedChild(desktop)
      const connectionId = connectedChild ? desktop?.connectionId : undefined
      const canQuickToggle = Boolean(connectionId && desktop && (desktop.status === 'observing' || desktop.status === 'enabled'))
      const badge = badgeFor(desktop, preview)
      const activeRuntime = Boolean(desktop && !['disabled', 'stopped', 'failed'].includes(desktop.status))

      async function quickPreview() {
        if (!connectionId || toggling) return
        setToggling(true)
        try {
          const next = !preview?.mounted
          const res = await inner.remote.virtualDesktop.setPreviewVisible(connectionId, next, AbortSignal.timeout(5000))
          if (res.ok) setPreview(res.value)
        } finally {
          setToggling(false)
        }
      }

      return (
        <div
          aria-label="画中画预览常驻入口"
          style={{
            pointerEvents: 'auto',
            position: 'fixed',
            right: 16,
            bottom: 16,
            zIndex: 9999,
            display: 'flex',
            flexWrap: 'wrap',
            justifyContent: 'flex-end',
            alignItems: 'center',
            gap: 8,
            maxWidth: 'calc(100vw - 32px)',
            fontFamily: 'system-ui, sans-serif',
          }}
        >
          {activeRuntime && (
            <button
              type="button"
              title="立即停止并撤销当前桌面输入"
              style={{
                ...button,
                padding: '8px 12px',
                fontSize: 12,
                background: '#f3a9b9',
                color: '#2b0b12',
                boxShadow: '0 4px 18px #0006',
              }}
              onClick={() => void inner.remote.virtualDesktop.control('stop')}
            >
              停止桌面输入
            </button>
          )}
          {canQuickToggle && (
            <button
              type="button"
              disabled={toggling}
              title="快捷键 Alt+Shift+P 切换画中画预览窗口"
              style={{
                ...button,
                padding: '8px 12px',
                fontSize: 12,
                background: preview?.mounted ? '#2a3650' : '#f5b942',
                color: preview?.mounted ? '#e6ecff' : '#1b1404',
                border: '1px solid #ffffff22',
                boxShadow: '0 4px 18px #0006',
              }}
              onClick={() => void quickPreview()}
            >
              {toggling ? '切换中…' : preview?.mounted ? '隐藏预览窗口' : '显示预览窗口'}
            </button>
          )}
          <button
            type="button"
            title="打开画中画预览与虚拟桌面控制面板（快捷键 Alt+Shift+V，命令面板可搜「画中画」）"
            style={{
              ...button,
              display: 'inline-flex',
              alignItems: 'center',
              gap: 8,
              padding: '9px 14px',
              fontSize: 13,
              background: '#1c2336',
              color: '#eef1ff',
              border: `1.5px solid ${badge.border}`,
              boxShadow: '0 6px 24px #0009',
            }}
            onClick={togglePanel}
          >
            <span
              aria-hidden="true"
              style={{
                width: 8,
                height: 8,
                borderRadius: '50%',
                background: badge.dot,
                display: 'inline-block',
                flexShrink: 0,
              }}
            />
            <span>打开画中画预览</span>
            <span
              style={{
                fontSize: 11,
                fontWeight: 600,
                padding: '2px 7px',
                borderRadius: 999,
                background: '#ffffff14',
                color: badge.dot === '#8b95b3' ? '#c7cee3' : badge.dot,
              }}
            >
              {badge.label}
            </span>
          </button>
        </div>
      )
    }

    function Panel() {
      const [state, setState] = useState<DiagnosticState>()
      const [error, setError] = useState('')
      const [busy, setBusy] = useState(false)
      useEffect(() => {
        const abort = new AbortController()
        void inner.remote.virtualDesktop.status(abort.signal).then(result => {
          if (abort.signal.aborted) return
          if (result.ok) setState(result.value)
          else setError(`${result.error.code}: ${result.error.message}`)
        })
        return () => abort.abort()
      }, [])
      async function probe() {
        setBusy(true); setError('')
        try {
          const result = await inner.remote.virtualDesktop.probe()
          if (result.ok) setState(result.value)
          else setError(`${result.error.code}: ${result.error.message}`)
        } finally { setBusy(false) }
      }
      return <section aria-label="画中画预览与桌面工具" style={surface}>
        <div style={{ color: '#acb8ef', fontSize: 12, letterSpacing: 2 }}>WINDOWS · 虚拟桌面工具 · 快捷键 Alt+Shift+V / Alt+Shift+P</div>
        <h1 style={{ fontSize: 28, marginBottom: 8 }}>画中画预览与桌面工具</h1>
        <p style={{ color: '#aeb9d5', marginTop: 0 }}>选择 Windows 子会话并打开独立的画中画预览窗口；预览只影响显示，不影响任务或授权边界。</p>
        <NativePanel ctx={inner}/>
        <details style={card}><summary>插件通信诊断</summary>
          <strong style={{ color: state?.status === 'ready' ? '#9de6cb' : '#d2d7ed' }}>Host 状态：{state?.status ?? '连接中'}</strong>
          <p>独立通信诊断。实际桌面会话和窗口授权显示在上方面板。</p>
          <p style={{ color: '#aeb9d5' }}>协议 v{state?.protocolVersion ?? '—'}　进程 {state?.workerPid ?? '—'}　诊断次数 {state?.probes ?? 0}</p>
          <button style={button} disabled={busy} onClick={() => void probe()}>{busy ? '等待真实反馈…' : '检查执行器通信'}</button>
          <p aria-live="polite">{state?.lastFeedback}</p>
          {error && <p role="alert" style={{ color: '#ffb8c3' }}>{error}</p>}
        </details>
        <div style={card}>
          <h2 style={{ fontSize: 18, marginTop: 0 }}>任务循环契约</h2>
          <p>观察反馈 → 整理任务与上下文 → 公开操作说明及动作 → 校验并执行 → 再次观察</p>
          <p style={{ color: '#aeb9d5' }}>finished 进入外部完成检查；只有检查通过才能完成任务。公开说明不代表完整内部计算；当前上下文整理不等同于论文中的全部记忆机制。</p>
        </div>
        <button style={{ ...button, marginTop: 24, background: '#303b56', color: '#e1e5fb' }} onClick={() => inner.layout.selectPanel(null)}>返回对话</button>
      </section>
    }
  } })
}
