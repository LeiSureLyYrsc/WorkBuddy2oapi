// LoginWizard.tsx 网页版 OAuth 设备授权登录：新增账号与「重新授权」共用一条流程。
//
// 两种模式：
//   /login                         新增账号（默认）
//   /login?reauth=<uid>            为已有账号重新授权
//
// URL 里只放 uid：别名属于用户数据，不写进地址栏或浏览器历史。
// 展示名优先取路由 state（账号页点击时带入），刷新后回退到本地账号查询。
//
// 轮询是单飞的：同一时刻只有一个 setTimeout 在跑，卸载/取消/成功后都会清理。
// 成功判据严格按后端契约：status === 'success' && saved === true；成功后回读账号状态，
// 不把「凭证已写入」误报成「已恢复调度」——独立的风控冷却可能仍在生效。
import { useCallback, useEffect, useRef, useState } from 'react'
import { Link, useLocation, useSearchParams } from 'react-router-dom'
import { api, ApiError } from '../api'
import type { LoginSession, SessionInfo } from '../types'
import { Alert, Spinner } from '../ui'
import { useNotify } from '../notify'

const STEPS = ['发起授权', '浏览器登录', '保存凭证'] as const

/** Recovery 重新授权后的回读结果，用来决定文案口径。 */
type Recovery =
  | { kind: 'unknown' }
  | { kind: 'revoked' } // 已解除授权停用，但可能仍受冷却/额度影响
  | { kind: 'healthy' } // 回读确认正常
  | { kind: 'still_blocked'; hint: string } // 仍待重新授权（例如登错了账号）

/** RecoveryNote 把回读结果翻成一句准确的话：不把「写入凭证」说成「已恢复调度」。 */
function RecoveryNote({
  recovery,
  reauthName,
  reauthUID,
}: {
  recovery: Recovery
  reauthName: string
  reauthUID: string
}) {
  if (!reauthUID) return null
  if (recovery.kind === 'unknown') {
    return (
      <div className="alert alert-info" role="status">
        <span className="alert-icon" aria-hidden="true">
          ℹ️
        </span>
        <div className="alert-body">
          凭证已更新。账号状态正在刷新，可在列表里确认是否已解除停用。
        </div>
      </div>
    )
  }
  if (recovery.kind === 'still_blocked') {
    return (
      <div className="alert alert-error" role="status">
        <span className="alert-icon" aria-hidden="true">
          ⛔
        </span>
        <div className="alert-body">
          <strong>账号仍在等待重新授权。</strong>
          {recovery.hint}
          <div className="desc-inline">
            请确认浏览器里登录的是「{reauthName || reauthUID.slice(0, 8)}」这个账号，然后重新发起。
          </div>
        </div>
      </div>
    )
  }
  if (recovery.kind === 'healthy') {
    return (
      <div className="alert alert-ok" role="status">
        <span className="alert-icon" aria-hidden="true">
          ✅
        </span>
        <div className="alert-body">
          <strong>已解除授权停用，账号已恢复调度。</strong>
          <div className="desc-inline">账号池已重新接纳它，后续请求可能再次轮询到它。</div>
        </div>
      </div>
    )
  }
  return (
    <div className="alert alert-info" role="status">
      <span className="alert-icon" aria-hidden="true">
        ℹ️
      </span>
      <div className="alert-body">
        <strong>已解除授权停用。</strong>
        <div className="desc-inline">
          账号不再被标记为待授权；若它仍在冷却或额度不足，那属于另一条限制，会按原有规则自动恢复。
        </div>
      </div>
    </div>
  )
}

export default function LoginWizard({
  session,
  onDone,
}: {
  session: SessionInfo
  onDone: () => Promise<SessionInfo | null>
}) {
  const [params] = useSearchParams()
  const location = useLocation()
  const reauthUID = (params.get('reauth') || '').trim()
  const stateName =
    (location.state as { reauthName?: string } | null)?.reauthName?.trim() || ''
  const notify = useNotify()

  const [sess, setSess] = useState<LoginSession | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [copied, setCopied] = useState(false)
  const [region, setRegion] = useState<'cn' | 'global'>('cn')
  const [localName, setLocalName] = useState('')
  const [recovery, setRecovery] = useState<Recovery>({ kind: 'unknown' })
  const pollTimer = useRef<number | null>(null)
  const pollInFlight = useRef(false)
  const alive = useRef(true)

  const stopPolling = useCallback(() => {
    if (pollTimer.current) {
      window.clearTimeout(pollTimer.current)
      pollTimer.current = null
    }
  }, [])

  // 卸载时清掉定时器，避免离开页面后继续打接口。
  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
      stopPolling()
    }
  }, [stopPolling])

  // 重新授权时补齐展示名与区域：刷新页面后仍能说清「正在为哪个账号授权」。
  useEffect(() => {
    if (!reauthUID) return
    let cancelled = false
    api
      .account(reauthUID, true)
      .then((p) => {
        if (cancelled) return
        const a = p.account
        setLocalName(a.alias || a.nickname || '')
        setRegion((a.domain || '').includes('workbuddy.ai') ? 'global' : 'cn')
      })
      .catch(() => {
        /* 账号可能刚被删除：保持 uid 展示即可 */
      })
    return () => {
      cancelled = true
    }
  }, [reauthUID])

  const reauthName = localName || stateName

  const readBack = useCallback(async (): Promise<Recovery> => {
    if (!reauthUID) return { kind: 'unknown' }
    try {
      const p = await api.account(reauthUID, true)
      const a = p.account
      if (!alive.current) return { kind: 'unknown' }
      if (a.reauth_required || a.status === 'reauth_required') {
        const r: Recovery = {
          kind: 'still_blocked',
          hint: '上游仍判定该账号需要重新授权，可能登录了另一个账号。',
        }
        setRecovery(r)
        return r
      }
      if (a.status === 'healthy') {
        const r: Recovery = { kind: 'healthy' }
        setRecovery(r)
        return r
      }
      const r: Recovery = { kind: 'revoked' }
      setRecovery(r)
      return r
    } catch {
      const r: Recovery = { kind: 'unknown' }
      setRecovery(r)
      return r
    }
  }, [reauthUID])

  const poll = useCallback(
    async (id: string) => {
      if (pollInFlight.current) return
      pollInFlight.current = true
      try {
        const s = await api.loginPoll(id)
        if (!alive.current) return
        setSess(s)
        if (s.status === 'pending') {
          stopPolling()
          pollTimer.current = window.setTimeout(() => void poll(id), 2500)
          return
        }
        // 终态：不再轮询。
        stopPolling()
        if (s.status === 'success' && s.saved) {
          void onDone()
          if (reauthUID) {
            // 先回读状态，再决定 toast 口径：凭证写入 ≠ 一定已恢复调度。
            const r = await readBack()
            if (r.kind === 'still_blocked') {
              notify.warn('凭证已更新，但账号仍在等待重新授权', {
                key: `login-done:${s.uid || id}`,
                detail: '请确认浏览器里登录的是同一个账号',
              })
            } else if (r.kind === 'healthy') {
              notify.ok('重新授权完成，账号已恢复调度', { key: `login-done:${s.uid || id}` })
            } else if (r.kind === 'revoked') {
              notify.ok('重新授权完成，已解除授权停用', {
                key: `login-done:${s.uid || id}`,
                detail: '如仍在冷却或额度不足，会按原有规则自动恢复',
              })
            } else {
              notify.ok('重新授权完成，凭证已写入', {
                key: `login-done:${s.uid || id}`,
                detail: '账号状态正在刷新',
              })
            }
          } else {
            notify.ok('账号已添加', {
              key: `login-done:${s.uid || id}`,
              detail: s.nickname ? `账号：${s.nickname}` : undefined,
            })
          }
        }
      } catch (err) {
        if (!alive.current) return
        const msg = err instanceof ApiError ? err.message : '轮询登录状态失败'
        setError(msg)
        stopPolling()
        // 控制台会话失效（401）重试也不会成功：停止轮询，等用户重新登录后手动继续。
        if (err instanceof ApiError && err.status === 401) return
        // 其它错误（网络抖动 / 上游暂不可用）：保留一次延迟重试。
        pollTimer.current = window.setTimeout(() => void poll(id), 4000)
      } finally {
        pollInFlight.current = false
      }
    },
    [notify, onDone, readBack, reauthUID, stopPolling],
  )

  const start = useCallback(async () => {
    setError(null)
    setRecovery({ kind: 'unknown' })
    setBusy(true)
    stopPolling()
    try {
      const s = reauthUID ? await api.accountReauth(reauthUID) : await api.loginStart(region)
      if (!alive.current) return
      setSess(s)
      pollTimer.current = window.setTimeout(() => void poll(s.id), 1200)
    } catch (err) {
      setError(err instanceof ApiError ? err.message : reauthUID ? '发起重新授权失败' : '发起登录失败')
    } finally {
      if (alive.current) setBusy(false)
    }
  }, [poll, reauthUID, region, stopPolling])

  const cancel = async () => {
    if (!sess) return
    stopPolling()
    try {
      setSess(await api.loginCancel(sess.id))
    } catch {
      setError('取消失败，可以稍后重新发起')
    }
  }

  const copyURL = async () => {
    if (!sess) return
    try {
      await navigator.clipboard.writeText(sess.auth_url)
      setCopied(true)
      window.setTimeout(() => setCopied(false), 2000)
    } catch {
      setError('浏览器拒绝了剪贴板访问，请手动选中链接复制')
    }
  }

  const writeDisabled = session.read_only
  const done = sess?.status === 'success' && sess.saved
  const stepIndex = done ? 3 : sess ? 1 : 0
  const backTo = reauthUID ? '/accounts?focus=' + encodeURIComponent(reauthUID) : '/accounts'
  const title = reauthUID ? '重新授权账号' : '添加账号'

  return (
    <>
      <div className="page-head">
        <div>
          <h1>{title}</h1>
          <p>
            {reauthUID
              ? '为已有账号重新完成 OAuth 授权。别名与本地设置会保留；成功后自动解除授权停用。'
              : '通过 WorkBuddy OAuth 设备授权登录（支持国内版 / 国际版），把账号加入账号池'}
          </p>
        </div>
        <div className="page-actions">
          <Link className="btn" to={backTo}>
            ← 返回账号列表
          </Link>
        </div>
      </div>

      {reauthUID && (
        <div className="card reauth-target">
          <div>
            <div className="micro-label">目标账号</div>
            <div className="reauth-target-name">{reauthName || reauthUID.slice(0, 8)}</div>
            <div className="mono text-faint">{reauthUID}</div>
            {reauthName && <div className="text-faint reauth-target-alias">显示名为本地别名或上游昵称</div>}
          </div>
          <div className="reauth-target-note">
            请用<strong>同一个账号</strong>完成授权。若登录了其他账号，凭证不会覆盖本账号，账号仍保持停止调用。
          </div>
        </div>
      )}

      {writeDisabled && <Alert kind="warn">服务端已开启只读模式，无法发起授权。</Alert>}
      {error && (
        <Alert kind="error" onClose={() => setError(null)}>
          {error}
        </Alert>
      )}

      <div className="card">
        <div className="card-head">
          <h2>登录进度</h2>
        </div>
        <ol className="steps" aria-label="登录步骤">
          {STEPS.map((label, i) => {
            const isDone = i < stepIndex
            const active = i === stepIndex
            return (
              <li key={label} className={`step ${isDone ? 'is-done' : ''} ${active ? 'is-active' : ''}`}>
                <span className="step-index" aria-hidden="true">
                  {isDone ? '✓' : i + 1}
                </span>
                <span className="step-label">{label}</span>
              </li>
            )
          })}
        </ol>
      </div>

      {!sess && (
        <div className="card">
          <div className="card-head">
            <h2>第 1 步 · 发起设备授权</h2>
          </div>
          {!reauthUID && (
            <div className="field">
              <label htmlFor="login-region">账号区域</label>
              <select
                id="login-region"
                value={region}
                onChange={(e) => setRegion(e.target.value as 'cn' | 'global')}
              >
                <option value="cn">国内版（copilot.tencent.com / codebuddy.cn）</option>
                <option value="global">国际版（workbuddy.ai）</option>
              </select>
              <div className="desc">
                国内版走腾讯 CodeBuddy，国际版走 WorkBuddy Global。请选择与你账号匹配的区域。
              </div>
            </div>
          )}
          {reauthUID && (
            <div className="field">
              <span className="field-label">账号区域</span>
              <div className="readonly-value">
                {region === 'global' ? '国际版（workbuddy.ai）' : '国内版（copilot.tencent.com）'}
                <span className="text-faint"> · 由该账号的现有凭证推断</span>
              </div>
            </div>
          )}
          <p className="text-dim prose">
            点击下方按钮后，控制台会向对应区域申请一个一次性授权链接（有效期约 15 分钟）。在浏览器中打开并完成登录即可，
            无需在服务器上执行任何命令。
          </p>
          <Alert kind="info" title="前置条件">
            <ul className="list-tight">
              <li>这台服务器需要能访问上游（国内版 copilot.tencent.com，国际版 workbuddy.ai）</li>
              <li>准备一个已注册的 WorkBuddy 账号用于授权</li>
              <li>多账号：重复本流程即可，每次会生成独立的授权链接</li>
            </ul>
          </Alert>
          <button type="button" className="btn btn-primary" onClick={() => void start()} disabled={busy || writeDisabled}>
            {busy ? <Spinner /> : null}
            {reauthUID ? '发起重新授权' : `发起授权（${region === 'global' ? '国际版' : '国内版'}）`}
          </button>
        </div>
      )}

      {sess && sess.status === 'pending' && (
        <div className="card">
          <div className="card-head">
            <h2>第 2 步 · 在浏览器中完成登录</h2>
            <Spinner label="等待授权中…" />
          </div>
          <p className="text-dim prose">
            打开下面的链接并完成登录授权。本页面会自动检测结果，成功后无需手动操作。
          </p>
          <div className="url-box">{sess.auth_url}</div>
          <div className="page-actions">
            <a className="btn btn-primary" href={sess.auth_url} target="_blank" rel="noopener noreferrer">
              打开授权页面
            </a>
            <button type="button" className="btn" onClick={() => void copyURL()}>
              {copied ? '已复制' : '复制链接'}
            </button>
            <button type="button" className="btn" onClick={() => void poll(sess.id)}>
              立即检查
            </button>
            <button type="button" className="btn btn-ghost" onClick={() => void cancel()}>
              取消
            </button>
          </div>
          <div className="desc">
            若浏览器已登录过 CodeBuddy，链接会直接跳到授权确认页；链接过期就重新发起。状态每 2.5 秒自动检查一次。
          </div>
        </div>
      )}

      {done && sess && (
        <div className="card">
          <div className="card-head">
            <h2>第 3 步 · 凭证已保存</h2>
          </div>
          <Alert kind="ok">
            {reauthUID ? '已重新授权，凭证已写入。' : '登录成功，凭证已保存。'}
            <div className="result-account">
              账号：<strong>{sess.nickname || sess.uid?.slice(0, 8)}</strong>
              {sess.uid && <span className="mono text-faint"> {sess.uid}</span>}
            </div>
          </Alert>
          <RecoveryNote recovery={recovery} reauthName={reauthName} reauthUID={reauthUID} />

          {sess.file && (
            <dl className="kv">
              <dt>凭证文件</dt>
              <dd className="mono">{sess.file}</dd>
              <dt>加载状态</dt>
              <dd>{sess.restart || '—'}</dd>
            </dl>
          )}

          {reauthUID ? (
            <div className="page-actions">
              <Link className="btn btn-primary" to={backTo}>
                返回账号列表并定位该账号
              </Link>
              <Link className="btn" to="/accounts">
                查看全部账号
              </Link>
            </div>
          ) : (
            <div className="page-actions">
              <Link className="btn btn-primary" to={backTo}>
                去账号列表
              </Link>
              <button
                type="button"
                className="btn"
                onClick={() => {
                  stopPolling()
                  setSess(null)
                  setRecovery({ kind: 'unknown' })
                  void start()
                }}
              >
                再添加一个账号
              </button>
            </div>
          )}
        </div>
      )}

      {/* 有结果但没落盘 / 出错 / 过期 / 取消：都必须说清「账号仍然停止调用」 */}
      {sess && sess.status !== 'pending' && !done && (
        <div className="card">
          <div className="card-head">
            <h2>授权未完成</h2>
          </div>
          <Alert kind={sess.status === 'cancelled' ? 'info' : 'error'}>
            {sess.message || (sess.status === 'expired' ? '授权链接已过期' : '授权未完成')}
            {reauthUID && (
              <div className="desc-inline">
                该账号仍然处于停止调用状态，需要成功完成授权才会恢复。
              </div>
            )}
          </Alert>
          {reauthUID && error && <div className="desc">{error}</div>}
          <div className="page-actions">
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => {
                stopPolling()
                setSess(null)
                setRecovery({ kind: 'unknown' })
                void start()
              }}
            >
              重新发起
            </button>
            <Link className="btn" to={backTo}>
              返回账号列表
            </Link>
          </div>
        </div>
      )}

      <div className="card">
        <div className="card-head">
          <h2>其他添加方式</h2>
        </div>
        <p className="text-dim prose">
          如果服务器无法直连上游，仍可在网关目录执行登录脚本，然后回到「账号管理 → 导入凭证」粘贴生成的
          <span className="mono"> auths/workbuddy-*.json </span>内容。
        </p>
        <div className="muted-box">
          {`# 在网关目录执行
cd /root/workbuddy2api && ./login.sh

# 然后把凭证内容复制出来
cat auths/workbuddy-<uid>.json`}
        </div>
      </div>
    </>
  )
}
