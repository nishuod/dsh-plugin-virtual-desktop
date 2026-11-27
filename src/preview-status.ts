import { z } from 'zod'

export const previewHint =
  '预览未打开：点击 Harness 右下角「打开画中画预览」（快捷键 Alt+Shift+V）后在面板内开启，也可批准调用 desktop_open_preview；若该按钮不可见，请先收起遮挡它的面板'

export const panelUnavailableHint =
  '当前 GUI 环境不支持或未能自动打开画中画预览，请手动点击 Harness 右下角「打开画中画预览」（快捷键 Alt+Shift+V）后在面板内开启；若该按钮不可见，请先收起遮挡它的面板'

export const previewUnmountReasonSchema = z.enum([
  'no-session',
  'no-binding',
  'window-missing',
  'not-top-level',
  'owner-mismatch',
  'hidden',
  'minimized',
  'cloaked',
  'off-monitor',
  'invalid-rect',
  'dpi-error',
  'probe-error',
])
export type PreviewUnmountReason = z.infer<typeof previewUnmountReasonSchema>

const hwndSchema = z.string().regex(/^[1-9][0-9]{0,19}$/)
const rectSchema = z.strictObject({ x: z.int(), y: z.int(), width: z.int().gt(1), height: z.int().gt(1) })
export const previewNextToolSchema = z.enum(['desktop_open_preview', 'desktop_get_diagnostics'])
export const previewStatusSchema = z.discriminatedUnion('mounted', [
  z.strictObject({ mounted: z.literal(true), hwnd: hwndSchema, rect: rectSchema }),
  z.strictObject({
    mounted: z.literal(false),
    hwnd: z.null(),
    rect: z.null(),
    hint: z.literal(previewHint),
    nextTool: previewNextToolSchema,
    nextToolArgs: z.strictObject({}).optional(),
    reason: previewUnmountReasonSchema.optional(),
    droppedCount: z.int().nonnegative().optional(),
  }),
])

export type PreviewNextTool = z.infer<typeof previewNextToolSchema>
export type PreviewStatus =
  | { mounted: true; hwnd: string; rect: PreviewRect }
  | {
      mounted: false
      hwnd: null
      rect: null
      hint: typeof previewHint
      nextTool: PreviewNextTool
      nextToolArgs?: Record<string, never>
      reason?: PreviewUnmountReason
      droppedCount?: number
    }
export interface OwnedPreviewWindow { pid: number; hwnd: string }
export type PreviewRect = { x: number; y: number; width: number; height: number }

export const openPreviewResultSchema = z.strictObject({
  operationId: z.uuid(),
  connectionId: z.uuid(),
  mounted: z.literal(true),
  already: z.boolean(),
  hwnd: hwndSchema,
  rect: rectSchema,
  preview: z.strictObject({ mounted: z.literal(true), hwnd: hwndSchema, rect: rectSchema }),
  nextTool: z.enum(['desktop_get_screenshot', 'desktop_get_windows']),
})
export type OpenPreviewResult = z.infer<typeof openPreviewResultSchema>

export function closedPreview(
  nextTool: PreviewNextTool = 'desktop_get_diagnostics',
  reason?: PreviewUnmountReason,
  droppedCount?: number,
): PreviewStatus {
  return {
    mounted: false,
    hwnd: null,
    rect: null,
    hint: previewHint,
    nextTool,
    ...(nextTool === 'desktop_open_preview' ? { nextToolArgs: {} } : {}),
    ...(reason ? { reason } : {}),
    ...(droppedCount && droppedCount > 0 ? { droppedCount } : {}),
  }
}
