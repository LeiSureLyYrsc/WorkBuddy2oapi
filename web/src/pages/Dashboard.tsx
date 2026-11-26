// Dashboard.tsx 仪表盘：账号池健康度、需要处理的账号、积分总览。
//
// 状态优先：第一屏回答「现在有没有问题、点哪里处理」，而不是罗列所有指标。
// 需要重新授权的账号在这里就有直达链接，落到账号页的对应筛选并高亮该行。
import { useCallback, useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { api, ApiError } from '../api'
import type { Account, Overview } from '../types'
import {
  Alert,
  Badge,
  Empty,
  StatusBadge,
  accountGroup,
  displayName,
  fmtCountdown,
  fmtISO,
  fmtNum,
  Spinner,
  statusInfo,
} from '../ui'
import { useSessionGate } from '../session'

export default function Dashboard() {
  const [ov, setOv] = useState<Overview | null>(null)
  const [accounts, setAccounts] = useState<Account[]>([])
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [refreshedAt, setRefreshedAt] = useState<Date | null>(null)
  const gate = useSessionGate()

  const load = useCallback(async (silent = false) => {
    if (!silent) setLoading(true)
    try {
      const [o, a] = await Promise.all([api.overview(), api.accounts()])
      setOv(o)
      setAccounts(a.accounts ?? [])
      setError(null)
      setRefreshedAt(new Date())
    } catch (err) {
      setError(err instanceof ApiError ? err.message : '加载失败')
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void load()
    // 会话过期期间暂停自动刷新：避免后台 401 反复顶出重新登录面板。
    const timer = window.setInterval(() => {
      if (!gate.suspended) void load(true)
    }, 15_000)
    return () => window.clearInterval(timer)
  }, [load, gate.suspended])

  if (loading && !ov) return <Spinner label="正在加载仪表盘…" />

  const reauthAccounts = accounts.filter((a) => a.reauth_required || a.status === 'reauth_required')
  const coolingAccounts = accounts.filter((a) => accountGroup(a) === 'cooling')
  const problemAccounts = [...reauthAccounts, ...accounts.filter((a) => a.status === 'disabled' && !a.reauth_required)]
  const topAccounts = [...accounts]
    .sort((a, b) => (b.live_credits ?? b.credits) - (a.live_credits ?? a.credits))
    .slice(0, 6)
  const reauthCount = ov?.reauth_required ?? reauthAccounts.length

  return (
    <>
      <div className="page-head">
        <div>
          <h1>仪表盘</h1>
          <p>
            账号池实时健康度与积分总览
            {refreshedAt && (
              <span className="text-faint">
                {' '}
                · 更新于 {refreshedAt.toLocaleTimeString('zh-CN', { hour12: false })}
              </span>
            )}
            <span className="text-faint"> · 每 15 秒自动刷新</span>
          </p>
        </div>
        <div className="page-actions">
          <button type="button" className="btn" onClick={() => void load()} disabled={loading}>
            {loading ? <Spinner /> : null} 立即刷新
          </button>
        </div>
      </div>

      {error && (
        <Alert kind="error" title="刷新失败">
          {error}
          <div className="desc-inline">
            <button type="button" className="btn btn-sm" onClick={() => void load()}>
              重试
            </button>
          </div>
        </Alert>
      )}

      {/* 需要立刻处理的事情放在最前，且给出直达入口 */}
      {reauthCount > 0 && (
        <div className="banner banner-danger" role="status">
          <span>
            <strong>{reauthCount} 个账号待重新授权</strong>，网关已停止调用它们。
          </span>
          <Link className="btn btn-sm btn-primary banner-action" to="/accounts?filter=blocked">
            去处理
          </Link>
        </div>
      )}

      {ov && ov.disabled > reauthCount && (
        <div className="banner banner-warn" role="status">
          <span>
            另有 <strong>{ov.disabled - reauthCount}</strong> 个账号被停用（非授权原因，例如管理员停用或额度耗尽）。
          </span>
          <Link className="btn btn-sm banner-action" to="/accounts?filter=blocked">
            查看
          </Link>
        </div>
      )}

      {ov && (ov.expired > 0 || ov.expiring > 0) && (
        <div className="banner banner-warn" role="status">
          <span>
            {ov.expired} 个账号令牌已过期、{ov.expiring} 个即将过期。
          </span>
          <Link className="btn btn-sm banner-action" to="/accounts?filter=expiring">
            去续期
          </Link>
        </div>
      )}

      {ov?.warnings?.map((w) => (
        <div className="banner banner-warn" key={w} role="status">
          <span>{w}</span>
          <Link className="btn btn-sm banner-action" to="/accounts">
            去账号管理
          </Link>
        </div>
      ))}

      {ov && ov.file_issues && ov.file_issues.length > 0 && (
        <details className="banner banner-warn">
          <summary>凭证目录有 {ov.file_issues.length} 个问题文件</summary>
          <ul className="list-tight mono">
            {ov.file_issues.map((i) => (
              <li key={i}>{i}</li>
            ))}
          </ul>
        </details>
      )}

      {ov && (
        <>
          <div className="stat-grid">
            <Stat
              label="可用账号"
              value={`${ov.healthy}/${ov.total}`}
              sub={ov.total === 0 ? '尚未添加任何账号' : '可用 / 总数'}
              tone={ov.healthy === 0 ? 'danger' : ov.healthy < ov.total ? 'warn' : 'ok'}
            />
            <Stat
              label="待重新授权"
              value={String(reauthCount)}
              sub="上游已停止调用"
              tone={reauthCount > 0 ? 'danger' : undefined}
              to="/accounts?filter=blocked"
            />
            <Stat
              label="冷却中"
              value={String(ov.cooling)}
              sub="限流 / 熔断退避"
              tone={ov.cooling > 0 ? 'warn' : undefined}
              to="/accounts?filter=cooling"
            />
            <Stat
              label="剩余积分"
              value={fmtNum(ov.credits.remain)}
              sub={ov.credits.size > 0 ? `总量 ${fmtNum(ov.credits.size)}` : '未查询到配额'}
            />
            <Stat label="在途请求" value={String(ov.in_flight)} sub={`满载账号 ${ov.in_flight_full} 个`} />
            <Stat
              label="凭证文件"
              value={String(ov.file_count)}
              sub={ov.expired > 0 ? `${ov.expired} 个已过期` : '全部有效'}
              tone={ov.expired > 0 ? 'warn' : undefined}
              to="/accounts?filter=expiring"
            />
          </div>

          <div className="dash-columns">
            <section className="card">
              <div className="card-head">
                <h2>待处理</h2>
                <span className="hint">{problemAccounts.length + coolingAccounts.length} 个</span>
              </div>
              {problemAccounts.length === 0 && coolingAccounts.length === 0 ? (
                <Empty>所有账号状态正常。</Empty>
              ) : (
                <ul className="mini-list">
                  {problemAccounts.map((a) => (
                    <li key={a.uid} className="mini-row">
                      <div className="mini-main">
                        <span className="mini-name">{displayName(a)}</span>
                        <StatusBadge account={a} />
                        <span className="mini-hint">{statusInfo(a).hint}</span>
                      </div>
                      <div className="mini-actions">
                        {(a.reauth_required || a.status === 'reauth_required') && (
                          <Link
                            className="btn btn-sm btn-primary"
                            to={`/login?reauth=${encodeURIComponent(a.uid)}`}
                            state={{ reauthName: displayName(a) }}
                          >
                            重新授权
                          </Link>
                        )}
                        <Link className="btn btn-sm" to={`/accounts?focus=${encodeURIComponent(a.uid)}`}>
                          详情
                        </Link>
                      </div>
                    </li>
                  ))}
                  {coolingAccounts.slice(0, 4).map((a) => (
                    <li key={a.uid} className="mini-row">
                      <div className="mini-main">
                        <span className="mini-name">{displayName(a)}</span>
                        <Badge tone="warn">冷却中</Badge>
                        <span className="mini-hint">
                          {a.cool_remaining_sec ? `剩 ${fmtCountdown(a.cool_remaining_sec)}` : '限流退避'}
                        </span>
                      </div>
                      <div className="mini-actions">
                        <Link className="btn btn-sm btn-ghost" to="/accounts?filter=cooling">
                          查看
                        </Link>
                      </div>
                    </li>
                  ))}
                </ul>
              )}
            </section>

            <section className="card">
              <div className="card-head">
                <h2>积分最高的账号</h2>
                <Link to="/accounts" className="hint">
                  查看全部 →
                </Link>
              </div>
              {topAccounts.length === 0 ? (
                <Empty
                  action={
                    <Link className="btn btn-primary btn-sm" to="/login">
                      添加第一个账号
                    </Link>
                  }
                >
                  还没有账号。
                </Empty>
              ) : (
                <ul className="mini-list">
                  {topAccounts.map((a) => (
                    <li key={a.uid} className="mini-row">
                      <div className="mini-main">
                        <span className="mini-name">{displayName(a)}</span>
                        <span className="mono text-faint">{a.uid.slice(0, 8)}</span>
                      </div>
                      <div className="mini-actions">
                        <span className="num">{fmtNum(a.live_credits ?? a.credits)}</span>
                        <StatusBadge account={a} />
                      </div>
                    </li>
                  ))}
                </ul>
              )}
            </section>
          </div>

          <details className="card runtime-card">
            <summary>运行信息</summary>
            <dl className="kv">
              <dt>网关地址</dt>
              <dd className="mono">{ov.gateway_url}</dd>
              <dt>身份标识</dt>
              <dd>
                {ov.health?.service === 'workbuddy2api' ? (
                  <Badge tone="ok">workbuddy2api 已确认</Badge>
                ) : (
                  <Badge tone="warn">未确认</Badge>
                )}
              </dd>
              <dt>凭证目录计数</dt>
              <dd>{ov.file_count} 个文件</dd>
              <dt>服务端时间</dt>
              <dd>{fmtISO(ov.server_time)}</dd>
            </dl>
          </details>
        </>
      )}
    </>
  )
}

function Stat({
  label,
  value,
  sub,
  tone,
  to,
}: {
  label: string
  value: string
  sub?: string
  tone?: 'ok' | 'warn' | 'danger'
  to?: string
}) {
  const cls = tone === 'ok' ? 'text-ok' : tone === 'warn' ? 'text-warn' : tone === 'danger' ? 'text-danger' : ''
  const body = (
    <>
      <div className="micro-label">{label}</div>
      <div className={`stat-value ${cls}`}>{value}</div>
      {sub && <div className="stat-sub">{sub}</div>}
    </>
  )
  if (to) {
    return (
      <Link className="stat stat-link" to={to} aria-label={`${label}：${value}，查看明细`}>
        {body}
      </Link>
    )
  }
  return <div className="stat">{body}</div>
}
