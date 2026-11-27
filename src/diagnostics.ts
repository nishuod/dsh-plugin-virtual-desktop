/** Client-safe status vocabulary. It never represents a native desktop session. */
export const DIAGNOSTIC_CONTRACT_VERSION = 1 as const
export type {DesktopWindow,DesktopFrame,DesktopRuntimeState,DesktopReceipt,WindowDiscovery,WindowControlResult} from './native-contract.ts'
export type { TaskRoute, TaskSnapshot, TaskReview, TaskLogEntry } from './task-contract.ts'
export interface DiagnosticState {
  readonly stage: 'phase2'
  readonly role?: 'ipc-health-only'
  readonly note?: string
  readonly status: 'starting' | 'ready' | 'failed' | 'stopping' | 'stopped'
  readonly backend: 'diagnostic-only'
  readonly nativeDesktop: false
  readonly inputEnabled: false
  readonly isolated: false
  readonly protocolVersion: number
  readonly workerPid: number | null
  readonly probes: number
  readonly lastFeedback: string
  readonly completionPolicy: 'external-evaluator-required'
}
export type { ChildLaunchReceipt } from './native-contract.ts'
export type { SdkSelection } from './native-contract.ts'

export type { ApplicationResult } from './native-contract.ts'
export type { ChildSessionResetResult } from './reset-contract.ts'
export type { PreviewStatus, PreviewRect, PreviewUnmountReason } from './preview-status.ts'
