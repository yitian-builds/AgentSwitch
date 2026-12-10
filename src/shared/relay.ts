import type { ProfileKind } from './types'

export interface RelayPacket {
  version: 1
  id: string
  from: { profileId: string; kind: ProfileKind; actualModel: string | null }
  to: { profileId: string; kind: ProfileKind; reason: 'cross-model' | 'worktree' | 'cache-reset' | 'manual' | 'context-doctor' }
  generatedBy: 'deterministic' | 'ai-assisted'
  goal: string
  changes: {
    files: Array<{ path: string; status: 'A' | 'M' | 'D'; diffStat?: string }>
    conflictDir?: string
  }
  verification: {
    status: 'passed' | 'failed' | 'untested'
    commands: Array<{ cmd: string; exitCode: number | null }>
    sentinelStatus?: 'verified' | 'unverified' | 'contradicted'
  }
  openRisks: string[]
  nextInstruction: string
  createdAt: number
}

export interface RelayRef {
  packetPath: string
  summary: string
  edited?: boolean
}

export type RelayReason = RelayPacket['to']['reason']
export const RELAY_REF_MAX_BYTES = 300

/** File metadata stays with the packet instead of expanding the chat message. */
export interface RelayDocument extends RelayPacket {
  sourceOutput?: string
  excerpts?: Array<{ role: 'user' | 'assistant'; text: string }>
  edited?: boolean
}

export interface RelayPatch {
  goal?: string
  nextInstruction?: string
  openRisks?: string[]
  changes?: { files: Array<{ path: string }> }
}

export interface ThreadRelayResult { path: string; ref: RelayRef }

export const relayRiskKey = (risk: string): risk is import('./i18n').MsgKey & `sentinel.reason.${string}` =>
  /^sentinel\.reason\.(?:expected(?:Failed)?|(?:missing|failed)\.(?:tests-passed|build-passed|lint-passed|committed)|missing\.files-updated)$/.test(risk)
