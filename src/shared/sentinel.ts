import type { ProfileId } from './types'

export interface SentinelProcessEntry {
  pid: number
  pgid: number
  threadId: string
  stepId?: string
  cwd: string
  command: string
  startedAt: number
  isExternalVolume: boolean
  status: 'running' | 'stalled' | 'orphan' | 'exited'
}

export interface ExecutionVerification {
  stepId: string
  claims: Array<'tests-passed' | 'build-passed' | 'lint-passed' | 'committed' | 'files-updated'>
  evidence: {
    commands: Array<{ cmd: string; exitCode: number | null; kind: 'test' | 'build' | 'lint' | 'git' | 'other' }>
    modifiedFilesCount: number
  }
  status: 'verified' | 'unverified' | 'contradicted'
  mismatchReasons: string[]
}

export interface RoutineTaskSpec {
  id: string
  name: string
  projectDir: string
  profileId: ProfileId
  model?: string | null
  prompt: string
  schedule: { kind: 'manual' | 'interval' | 'daily'; intervalMinutes?: number; timeHHMM?: string }
  expectedChecks?: string[]
  enabled: boolean
  lastRunAt?: number
}

export interface RoutineExecutionReceipt {
  runId: string
  routineId: string
  threadId: string
  startedAt: number
  finishedAt: number
  outcome: 'confirmed-success' | 'unverified-success' | 'failed' | 'stalled-aborted' | 'missed'
  verification: ExecutionVerification
  orphanCleanedCount: number
  summary: string
}

export interface StallState {
  threadId: string
  turnId: string
  stepId: string
  silentMs: number
  activeTool: string | null
  since: number
  aborted?: true
}
