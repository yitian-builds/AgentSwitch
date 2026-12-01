import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import type { GuardSessionSnapshot, PreflightReport } from '@shared/claudeSecurity'
import { ClaudeSecurityDecision, ClaudeSecurityGuardProvider, GuardDetectionDetails, LockCurrentExit } from './ClaudeSecurityGuard'

vi.mock('../state/i18n', async () => {
  const { translate } = await import('@shared/i18n')
  return { t: (key: Parameters<typeof translate>[1], vars?: Parameters<typeof translate>[2]) => translate('zh-CN', key, vars) }
})

const checks: PreflightReport['checks'] = [{
  stage: 2, id: 'exit_probe_and_region', severity: 'hard', outcome: 'fail', reasonCode: 'probe_failed',
  summary: 'Exit probe failed', durationMs: 5000,
  evidence: { attempts: [{ source: 'Cloudflare', ok: false, durationMs: 5000, errorCode: 'ETIMEDOUT' },
    { source: 'ipwho.is', ok: false, durationMs: 80, httpStatus: 429 }] }
}, {
  stage: 2, id: 'exit_baseline_match', severity: 'info', outcome: 'skipped', reasonCode: 'dependency_egress_probe_failed',
  summary: 'Skipped'
}]
const blocked: PreflightReport = {
  sessionKey: 'test', completedAt: 1, profileId: 'test', providerKind: 'official_oauth', preset: 'strict_official',
  state: 'BLOCKED', exitProfile: null, checks, canLockCurrentEgress: false, lockDisabledReason: 'no_ipv4',
  diagnostics: {
    profileId: 'test', providerKind: 'official_oauth', preset: 'strict_official', state: 'BLOCKED',
    exitProfile: null, baseline: { mode: 'same_country', locked: false }, checks,
    canLockCurrentEgress: false, lockDisabledReason: 'no_ipv4'
  }
}

describe('Claude Guard diagnostics controls', () => {
  it('keeps details collapsed by default and shows bounded, structured content when expanded', () => {
    const collapsed = renderToStaticMarkup(createElement(GuardDetectionDetails, { report: blocked }))
    expect(collapsed).toContain('aria-expanded="false"')
    expect(collapsed).not.toContain('复制诊断 JSON')
    const expanded = renderToStaticMarkup(createElement(GuardDetectionDetails, { report: blocked, initiallyExpanded: true }))
    for (const text of ['收起详情', '复制诊断 JSON', '阶段 2', '已跳过', 'Cloudflare', '超时', 'HTTP 429',
      '5000 ms', 'max-h-72', 'overflow-y-auto', 'dependency_egress_probe_failed']) {
      expect(expanded).toContain(text)
    }
  })

  it('renders neutral localized titles and pass messages without English summaries or conflict copy', () => {
    const passedChecks: PreflightReport['checks'] = [
      { stage: 0, id: 'config_dir_isolation', severity: 'hard', outcome: 'pass', reasonCode: 'ok', summary: 'Claude configuration directory is isolated' },
      { stage: 0, id: 'claude_keychain_version', severity: 'info', outcome: 'pass', reasonCode: 'ok', summary: 'Claude Code version supports directory-scoped Keychain credentials' },
      { stage: 2, id: 'ipv6_dns_leak', severity: 'info', outcome: 'pass', reasonCode: 'ipv6_blocked_safe', summary: 'IPv6 tunnel was explicitly refused' }
    ]
    const report: PreflightReport = { ...blocked, checks: passedChecks, diagnostics: { ...blocked.diagnostics, checks: passedChecks } }
    const expanded = renderToStaticMarkup(createElement(GuardDetectionDetails, { report, initiallyExpanded: true }))
    for (const expected of ['配置目录隔离', 'Claude 配置目录已隔离。', 'macOS Keychain 版本隔离',
      '当前 Claude Code 版本支持按目录隔离 Keychain 凭据。', 'IPv6 与 DNS 泄露检测', 'IPv6 隧道已被明确拒绝。']) {
      expect(expanded).toContain(expected)
    }
    for (const forbidden of ['Claude 配置目录与其他账号或系统默认目录冲突', '无法确认 macOS Keychain 隔离',
      'Claude configuration directory is isolated', 'IPv6 tunnel was explicitly refused']) {
      expect(expanded).not.toContain(forbidden)
    }
  })

  it('disables the lock control with the supplied reason and keeps compact non-wrapping label with exit tooltip', () => {
    const disabled = renderToStaticMarkup(createElement(LockCurrentExit, { report: blocked, busy: false, onLock: vi.fn() }))
    expect(disabled).toContain('disabled')
    expect(disabled).toContain('尚未确认有效的 IPv4 出口和国家代码')
    const report = { ...blocked, canLockCurrentEgress: true, lockPreviewLabel: 'US · Seattle · 8.8.8.8' }
    const enabled = renderToStaticMarkup(createElement(LockCurrentExit, { report, busy: false, onLock: vi.fn() }))
    expect(enabled).not.toContain('disabled=""')
    expect(enabled).toContain('whitespace-nowrap')
    expect(enabled).toContain('>锁定当前出口</button>')
    expect(enabled).toContain('title="锁定当前出口（US · Seattle · 8.8.8.8）"')
  })

  it('hides the lock button in ClaudeSecurityDecision when baseline mode is disabled (dynamic mode)', () => {
    const dynamicReport: PreflightReport = {
      ...blocked,
      preset: 'balanced_official',
      canLockCurrentEgress: false,
      lockDisabledReason: 'baseline_disabled',
      diagnostics: {
        ...blocked.diagnostics,
        preset: 'balanced_official',
        baseline: { mode: 'disabled', locked: false },
        canLockCurrentEgress: false,
        lockDisabledReason: 'baseline_disabled'
      }
    }
    const session: GuardSessionSnapshot = {
      sessionKey: 'dynamic-blocked',
      profileId: 'claude-1',
      profileName: 'Claude 账号 1',
      providerKind: 'official_oauth',
      preset: 'balanced_official',
      state: 'BLOCKED',
      guardPort: null,
      exitProfile: null,
      baseline: { mode: 'disabled', locked: false },
      leaseRemainingMs: null,
      tripReason: null,
      lastHeartbeatAt: null,
      lastReport: dynamicReport
    }
    const html = renderToStaticMarkup(
      createElement(ClaudeSecurityGuardProvider, {
        initialSessions: [session],
        children: createElement(ClaudeSecurityDecision)
      })
    )
    expect(html).toContain('启动已阻断')
    expect(html).toContain('重试检测')
    expect(html).not.toContain('锁定当前出口')
    expect(html).not.toContain('当前为无感护盾模式，未启用固定出口锁定')
  })
})
