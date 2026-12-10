import type { Message } from './chat'
import type { ProfileId, ProfileKind } from './types'

export interface VaultBlobRef { blobId: string; bytes: number; preview?: string }
export interface VaultSnapshotMeta {
  id: string
  threadId: string
  createdAt: number
  messageCount: number
  reason: 'auto-turn' | 'pre-recovery' | 'manual'
  sha256: string
  bytes: number
}
export interface VaultReconcileSource {
  profileId: ProfileId
  kind: ProfileKind
  sessionId: string
  sourcePath: string | null
  status: 'ok' | 'unsupported' | 'missing' | 'error'
  uiTurnCount: number
  engineTurnCount: number
  missingTurns: Array<{ role: 'user' | 'assistant'; timestamp?: string; text: string; engineSessionId: string }>
}
export interface VaultReconcileDiff {
  threadId: string
  checkedAt: number
  sources: VaultReconcileSource[]
  totalMissingTurns: number
}
export interface VaultThreadStats {
  mainBytes: number
  blobBytes: number
  blobCount: number
  snapshots: VaultSnapshotMeta[]
}
export interface VaultRecoveryPlan { snapshotId: string; messages: Message[] }
export interface VaultRecoveryNotice { threadId: string; snapshotId: string }
