// Accounts.tsx 账号管理：列表 / 筛选 / 单账号操作 / 批量任务 / 详情 / 导入导出。
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Link } from 'react-router-dom'
import { api, ApiError } from '../api'
import type { Account, AccountProfile, SessionInfo } from '../types'
import {
  Alert,
  Badge,
  ConfirmDialog,
  coolKindText,
  displayName,
  Empty,
  fmtDuration,
  fmtISO,
  fmtNum,
  fmtTime,
  Modal,
  Spinner,
  statusBadge,
} from '../ui'
import TaskProgress from './TaskProgress'

type Filter = 'all' | 'healthy' | 'cooling' | 'problem' | 'expiring'

export default function Accounts({ session }: { session: SessionInfo }) {
  const [accounts, setAccounts] = useState<Account[]>([])
  const [fileIssues, setFileIssues] = useState<string[]>([])
  const [gatewayOK, setGatewayOK] = useState(true)
  const [gatewayError, setGatewayError] = useState<string | undefined>()
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<{ kind: 'ok' | 'error' | 'warn'; text: string } | null>(null)

  const [filter, setFilter] = useState<Filter>('all')
  const [query, setQuery] = useState('')
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [busyUid, setBusyUid] = useState<string | null>(null)

  const [detailUid, setDetailUid] = useState<string | null>(null)
  const [aliasTarget, setAliasTarget] = useState<Account | null>(null)
  const [aliasFromDetail, setAliasFromDetail] = useState<string | null>(null)
  const [exportTarget, setExportTarget] = useState<Account | null>(null)
  const [taskId, setTaskId] = useState<string | null>(null)
  const [showImport, setShowImport] = useState(false)
  const [syncing, setSyncing] = useState(false)
  const [deleteTarget, setDeleteTarget] = useState<Account | null>(null)
  const [deleting, setDeleting] = useState(false)

  const load = useCallback(async (silent = false) => {
    if (!silent) setLoading(true)
    try {
      const res = await api.accounts()
      setAccounts(res.accounts ?? [])
      setFileIssues(res.file_issues ?? [])
      setGatewayOK(res.gateway_ok)
      setGatewayError(res.gateway_error)
      setError(null)
    } catch (err) {
      setError(err instanceof ApiError ? err.message : '加载账号失败')
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void load()
    const timer = setInterval(() => void load(true), 20_000)
    return () => clearInterval(timer)
  }, [load])

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase()
    return accounts.filter((a) => {
      if (
        q &&
        !a.uid.toLowerCase().includes(q) &&
        !a.nickname.toLowerCase().includes(q) &&
        !(a.alias || '').toLowerCase().includes(q)
      )
        return false
      switch (filter) {
        case 'healthy':
          return a.status === 'healthy'
        case 'cooling':
          return a.status === 'cooling'
        case 'problem':
          return a.status === 'disabled' || a.status === 'token_expired' || a.status === 'missing_credential'
        case 'expiring':
          return a.expired || a.needs_refresh
        default:
          return true
      }
    })
  }, [accounts, filter, query])

  const allSelected = filtered.length > 0 && filtered.every((a) => selected.has(a.uid))
  const targetUIDs = useMemo(
    () => (selected.size > 0 ? [...selected] : []),
    [selected],
  )

  const toggleAll = () => {
    if (allSelected) {
      setSelected(new Set())
    } else {
      setSelected(new Set(filtered.map((a) => a.uid)))
    }
  }

  const toggleOne = (uid: string) => {
    setSelected((prev) => {
      const next = new Set(prev)
      if (next.has(uid)) next.delete(uid)
      else next.add(uid)
      return next
    })
  }

  /** runSingle 执行单账号操作并展示结果。 */
  const runSingle = async (a: Account, action: 'checkin' | 'refresh' | 'travel' | 'credits') => {
    setBusyUid(a.uid)
    setNotice(null)
    try {
      if (action === 'checkin' || action === 'refresh' || action === 'travel') {
        const res =
          action === 'checkin'
            ? await api.accountCheckin(a.uid)
            : action === 'refresh'
              ? await api.accountRefresh(a.uid)
              : await api.accountTravel(a.uid)
        setNotice({
          kind: res.ok ? 'ok' : 'error',
          text: `${displayName(a)}：${res.message}${res.reward ? `（+${res.reward}）` : ''}`,
        })
      } else {
        const c = await api.accountCredits(a.uid)
        setNotice({
          kind: 'ok',
          text: `${displayName(a)}：剩余 ${fmtNum(c.remain)} / 总量 ${fmtNum(c.size)}（${c.packages} 个套餐）`,
        })
      }
      await load(true)
    } catch (err) {
      setNotice({ kind: 'error', text: err instanceof ApiError ? err.message : '操作失败' })
    } finally {
      setBusyUid(null)
    }
  }

  /** runBatch 提交批量任务。 */
  const runBatch = async (kind: 'checkin' | 'refresh' | 'travel' | 'credits') => {
    setNotice(null)
    try {
      const fn =
        kind === 'checkin'
          ? api.batchCheckin
          : kind === 'refresh'
            ? api.batchRefresh
            : kind === 'travel'
              ? api.batchTravel
              : api.batchCredits
      const task = await fn(targetUIDs)
      setTaskId(task.id)
    } catch (err) {
      setNotice({ kind: 'error', text: err instanceof ApiError ? err.message : '任务提交失败' })
    }
  }

  const handleSync = async () => {
    setSyncing(true)
    setNotice(null)
    try {
      const res = await api.syncAccounts()
      let msg = res.message
      if (res.file_issues && res.file_issues.length > 0) {
        msg += `（发现 ${res.file_issues.length} 个异常文件）`
      }
      setNotice({ kind: res.ok ? 'ok' : 'warn', text: msg })
      void load()
    } catch (err) {
      setNotice({ kind: 'error', text: err instanceof ApiError ? err.message : '同步失败' })
    } finally {
      setSyncing(false)
    }
  }

  const doDelete = async () => {
    if (!deleteTarget) return
    const target = deleteTarget
    setDeleting(true)
    setNotice(null)
    try {
      const res = await api.deleteAccount(target.uid)
      setNotice({ kind: 'ok', text: res.message })
      setDeleteTarget(null)
      setSelected((prev) => {
        if (!prev.has(target.uid)) return prev
        const next = new Set(prev)
        next.delete(target.uid)
        return next
      })
      if (detailUid === target.uid) setDetailUid(null)
      await load(true)
    } catch (err) {
      setNotice({ kind: 'error', text: err instanceof ApiError ? err.message : '删除失败' })
    } finally {
      setDeleting(false)
    }
  }

  const writeDisabled = session.read_only

  /** applyAlias 本地更新列表上的别名，让保存后无需等轮询就能看到新名字。 */
  const applyAlias = (uid: string, next: string) => {
    setAccounts((prev) => prev.map((a) => (a.uid === uid ? { ...a, alias: next } : a)))
  }

  return (
    <>
      <div className="page-head">
        <div>
          <h1>账号管理</h1>
          <p>
            共 {accounts.length} 个账号
            {selected.size > 0 && <span className="text-accent"> · 已选 {selected.size} 个</span>}
          </p>
        </div>
        <div className="page-actions">
          <button className="btn" onClick={() => void load()} disabled={loading}>
            {loading ? <Spinner /> : '🔄'} 刷新
          </button>
          <button className="btn" onClick={() => void handleSync()} disabled={syncing}>
            {syncing ? <Spinner /> : '🔄'} 从磁盘同步
          </button>
          <button className="btn" onClick={() => setShowImport(true)} disabled={writeDisabled} title={writeDisabled ? '只读模式' : ''}>
            📥 导入凭证
          </button>
          <Link className="btn btn-primary" to="/login">
            ➕ 添加账号
          </Link>
        </div>
      </div>

      {writeDisabled && (
        <Alert kind="warn">
          服务端已开启只读模式，签到 / 刷新 / 别名 / 删除等写操作已禁用；搜索、查看详情和导出凭证仍然可用。
        </Alert>
      )}
      {notice && (
        <Alert kind={notice.kind} onClose={() => setNotice(null)}>
          {notice.text}
        </Alert>
      )}
      {error && <Alert kind="error">{error}</Alert>}
      {!gatewayOK && (
        <Alert kind="warn">
          网关当前不可达{gatewayError ? `：${gatewayError}` : ''}。账号状态显示的是磁盘凭证信息，运行态为未知。
        </Alert>
      )}
      {fileIssues.length > 0 && (
        <Alert kind="warn">
          <strong>凭证目录存在无法解析的文件：</strong>
          <ul style={{ margin: '5px 0 0', paddingLeft: 18 }}>
            {fileIssues.map((i) => (
              <li key={i} className="mono" style={{ fontSize: 12 }}>
                {i}
              </li>
            ))}
          </ul>
        </Alert>
      )}

      {/* 批量操作区 */}
      <div className="card">
        <div className="card-head">
          <h2>批量操作</h2>
          <span className="hint">
            {selected.size > 0 ? `作用于已选 ${selected.size} 个账号` : '未选择时作用于全部账号'}
          </span>
        </div>
        <div className="page-actions">
          <button className="btn" onClick={() => void runBatch('checkin')} disabled={writeDisabled || accounts.length === 0}>
            ✅ 批量签到
          </button>
          <button className="btn" onClick={() => void runBatch('refresh')} disabled={writeDisabled || accounts.length === 0}>
            🔑 批量刷新 Token
          </button>
          <button className="btn" onClick={() => void runBatch('travel')} disabled={writeDisabled || accounts.length === 0}>
            🐱 批量猫猫旅行
          </button>
          <button className="btn" onClick={() => void runBatch('credits')} disabled={accounts.length === 0}>
            💰 批量查积分
          </button>
          {selected.size > 0 && (
            <button className="btn btn-ghost" onClick={() => setSelected(new Set())}>
              清除选择
            </button>
          )}
        </div>
        <div className="field" style={{ marginTop: 13, marginBottom: 0 }}>
          <div className="desc">
            批量任务在后台串行执行（账号间限速，避免触发上游风控），可随时关闭进度窗口，任务会继续跑完。
          </div>
        </div>
      </div>

      {/* 账号列表 */}
      <div className="card">
        <div className="card-head">
          <h2>账号列表</h2>
          <div className="page-actions">
            <input
              type="text"
              placeholder="搜索别名 / uid / 昵称…"
              aria-label="搜索账号"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              style={{ width: 190 }}
            />
            <select
              value={filter}
              aria-label="按状态筛选"
              onChange={(e) => setFilter(e.target.value as Filter)}
              style={{ width: 150 }}
            >
              <option value="all">全部</option>
              <option value="healthy">仅正常</option>
              <option value="cooling">仅冷却中</option>
              <option value="problem">仅异常</option>
              <option value="expiring">Token 需刷新</option>
            </select>
          </div>
        </div>

        {loading && accounts.length === 0 ? (
          <Spinner label="加载中…" />
        ) : filtered.length === 0 ? (
          <Empty>
            {accounts.length === 0 ? (
              <>
                还没有任何账号。
                <div style={{ marginTop: 10 }}>
                  <Link className="btn btn-primary btn-sm" to="/login">
                    ➕ 添加第一个账号
                  </Link>
                </div>
              </>
            ) : (
              '没有符合筛选条件的账号'
            )}
          </Empty>
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th style={{ width: 34 }}>
                    <input type="checkbox" checked={allSelected} onChange={toggleAll} aria-label="全选" />
                  </th>
                  <th>账号</th>
                  <th>状态</th>
                  <th className="num">积分</th>
                  <th className="num">成功 / 失败</th>
                  <th>Token 有效期</th>
                  <th>最近活动</th>
                  <th style={{ minWidth: 300 }}>操作</th>
                </tr>
              </thead>
              <tbody>
                {filtered.map((a) => {
                  const b = statusBadge(a.status)
                  const busy = busyUid === a.uid
                  return (
                    <tr key={a.uid}>
                      <td>
                        <input
                          type="checkbox"
                          checked={selected.has(a.uid)}
                          onChange={() => toggleOne(a.uid)}
                          aria-label={`选择 ${a.uid}`}
                        />
                      </td>
                      <td>
                        <div className="acct-name">
                          <button
                            className="btn btn-ghost btn-sm acct-name-btn"
                            onClick={() => setDetailUid(a.uid)}
                            title="查看详情"
                            aria-label={`查看 ${displayName(a)} 的详情`}
                          >
                            {displayName(a)}
                          </button>
                          {a.alias && <Badge cls="badge-accent">本地别名</Badge>}
                        </div>
                        <div className="mono text-faint acct-sub">
                          {a.alias && a.nickname ? `${a.nickname} · ` : ''}
                          {a.uid.slice(0, 8)}
                          {a.in_gateway && a.in_flight > 0 && (
                            <span className="text-accent"> · 在途 {a.in_flight}</span>
                          )}
                        </div>
                      </td>
                      <td>
                        <Badge cls={b.cls}>{b.text}</Badge>
                        {a.cooling && (
                          <div className="text-faint" style={{ fontSize: 11.5, marginTop: 3 }}>
                            {coolKindText(a.cool_kind)} · 剩 {fmtDuration(a.cool_remaining_sec)}
                          </div>
                        )}
                        {a.disabled && a.reason && (
                          <div className="text-faint" style={{ fontSize: 11.5, marginTop: 3 }}>
                            {a.reason}
                          </div>
                        )}
                        {a.status === 'token_expired' && (
                          <div className="text-faint" style={{ fontSize: 11.5, marginTop: 3 }}>
                            需刷新或重新登录
                          </div>
                        )}
                      </td>
                      <td className="num">{fmtNum(a.live_credits ?? a.credits)}</td>
                      <td className="num text-dim" style={{ fontSize: 12 }}>
                        {fmtNum(a.success_count)} / {a.err_total > 0 ? <span className="text-warn">{a.err_total}</span> : '0'}
                      </td>
                      <td style={{ fontSize: 12 }}>
                        {a.expired ? (
                          <span className="text-danger">已过期</span>
                        ) : a.needs_refresh ? (
                          <span className="text-warn">即将过期</span>
                        ) : (
                          <span className="text-ok">有效</span>
                        )}
                        <div className="text-faint" style={{ fontSize: 11 }}>
                          {fmtTime(a.expires_at)}
                        </div>
                      </td>
                      <td style={{ fontSize: 12 }} className="text-dim">
                        {fmtISO(a.last_success || a.last_err)}
                      </td>
                      <td>
                        <div className="page-actions" style={{ gap: 5 }}>
                          <button
                            className="btn btn-sm"
                            disabled={busy || writeDisabled}
                            onClick={() => void runSingle(a, 'checkin')}
                            title="签到并刷新余额"
                          >
                            签到
                          </button>
                          <button
                            className="btn btn-sm"
                            disabled={busy || writeDisabled}
                            onClick={() => void runSingle(a, 'refresh')}
                            title="刷新 access token"
                          >
                            刷新
                          </button>
                          <button
                            className="btn btn-sm"
                            disabled={busy || writeDisabled}
                            onClick={() => void runSingle(a, 'travel')}
                            title="推进一趟猫猫旅行"
                          >
                            猫猫
                          </button>
                          <button className="btn btn-sm" disabled={busy} onClick={() => void runSingle(a, 'credits')} title="查询余额">
                            积分
                          </button>
                          <button
                            className="btn btn-sm"
                            disabled={writeDisabled || !a.has_file}
                            onClick={() => setAliasTarget(a)}
                            aria-label={
                              a.has_file
                                ? `修改 ${displayName(a)} 的别名`
                                : `无法修改 ${displayName(a)} 的别名：没有本地凭证文件`
                            }
                            title={
                              writeDisabled
                                ? '只读模式，无法修改别名'
                                : a.has_file
                                  ? '设置本地别名，只保存在这台机器的凭证文件里'
                                  : '该账号没有本地凭证文件，无法保存别名'
                            }
                          >
                            别名
                          </button>
                          <button
                            className="btn btn-sm"
                            disabled={!a.has_file}
                            onClick={() => setExportTarget(a)}
                            aria-label={
                              a.has_file
                                ? `导出 ${displayName(a)} 的凭证`
                                : `无法导出 ${displayName(a)} 的凭证：没有本地凭证文件`
                            }
                            title={
                              a.has_file
                                ? '导出该账号的完整凭证 JSON（含 token，可迁移到另一台机器）'
                                : '该账号没有本地凭证文件，无可导出内容'
                            }
                          >
                            导出
                          </button>
                          <button
                            className="btn btn-sm btn-danger"
                            disabled={busy || writeDisabled}
                            onClick={() => setDeleteTarget(a)}
                            title={
                              writeDisabled
                                ? '只读模式，写操作已禁用'
                                : a.has_file
                                  ? '删除该账号凭证文件（需二次确认）'
                                  : '该账号没有本地凭证文件，删除将仅把它移出账号池（需二次确认）'
                            }
                          >
                            删除
                          </button>
                          {busy && <Spinner />}
                        </div>
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {detailUid && (
        <AccountDetail
          uid={detailUid}
          writeDisabled={writeDisabled}
          onClose={() => setDetailUid(null)}
          onEditAlias={(a) => {
            setAliasFromDetail(a.uid)
            setDetailUid(null)
            setAliasTarget(a)
          }}
          onExport={(a) => {
            setDetailUid(null)
            setExportTarget(a)
          }}
        />
      )}

      {aliasTarget && (
        <AliasDialog
          target={aliasTarget}
          writeDisabled={writeDisabled}
          onClose={() => {
            setAliasTarget(null)
            // 从详情弹窗进来的，关掉别名弹窗后回到详情，标题立刻是新别名。
            if (aliasFromDetail) {
              setDetailUid(aliasFromDetail)
              setAliasFromDetail(null)
            }
          }}
          onSaved={(uid, next, msg) => {
            applyAlias(uid, next)
            setNotice({ kind: 'ok', text: msg })
          }}
        />
      )}

      {exportTarget && (
        <ExportDialog target={exportTarget} onClose={() => setExportTarget(null)} />
      )}

      {taskId && (
        <TaskProgress
          taskId={taskId}
          onClose={() => setTaskId(null)}
          onFinished={() => void load(true)}
        />
      )}

      {showImport && (
        <ImportDialog
          onClose={() => setShowImport(false)}
          onDone={(msg) => {
            setShowImport(false)
            setNotice({ kind: 'ok', text: msg })
            void load(true)
          }}
        />
      )}

      {deleteTarget && (
        <ConfirmDialog
          title="删除账号"
          danger
          confirmText="确认删除"
          busy={deleting}
          onCancel={() => {
            if (!deleting) setDeleteTarget(null)
          }}
          onConfirm={() => void doDelete()}
          message={
            <>
              <p style={{ marginTop: 0 }}>
                即将删除账号 <strong>{displayName(deleteTarget)}</strong>
                <span className="mono text-faint"> ({deleteTarget.uid.slice(0, 8)})</span>
                {deleteTarget.has_file ? (
                  <>
                    ，并移除凭证文件
                    <span className="mono"> {deleteTarget.file_name}</span>。
                  </>
                ) : (
                  <>，该账号没有本地凭证文件，将从账号池中直接移除。</>
                )}
              </p>
              <p>
                该操作<strong className="text-danger">不可从上游恢复</strong>：删除后需要重新走 OAuth
                登录才能找回该账号。删除后该账号会<strong>立即</strong>从账号池移出，无需重启。
              </p>
            </>
          }
        />
      )}
    </>
  )
}

/** AccountDetail 账号详情弹窗：首载只读本地数据，实时积分需用户手动触发。 */
function AccountDetail({
  uid,
  writeDisabled,
  onClose,
  onEditAlias,
  onExport,
}: {
  uid: string
  writeDisabled: boolean
  onClose: () => void
  onEditAlias: (a: Account) => void
  onExport: (a: Account) => void
}) {
  const [profile, setProfile] = useState<AccountProfile | null>(null)
  const [loading, setLoading] = useState(true)
  const [upstreamBusy, setUpstreamBusy] = useState(false)
  /** upstreamState 记录「是否查过上游」以及这次查询的结果，用来区分成功 / 部分成功 / 失败。 */
  const [upstreamState, setUpstreamState] = useState<'idle' | 'ok' | 'partial' | 'failed'>('idle')
  const [upstreamProblem, setUpstreamProblem] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let cancelled = false
    setLoading(true)
    setProfile(null)
    setError(null)
    setUpstreamState('idle')
    setUpstreamProblem(null)
    // 只读本地合并视图：别名/导出这类本地操作不该等上游，也不该自动打上游。
    api
      .account(uid, true)
      .then((p) => {
        if (!cancelled) setProfile(p)
      })
      .catch((err) => {
        if (!cancelled) setError(err instanceof ApiError ? err.message : '加载详情失败')
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [uid])

  /** loadUpstream 用户点「查询实时数据」时才访问上游，避免打开弹窗就打上游。 */
  const loadUpstream = async () => {
    setUpstreamBusy(true)
    setUpstreamProblem(null)
    try {
      const full = await api.account(uid)
      // 200 也可能是降级结果：token 刷新失败，或某个子接口单独失败。
      // 注意 buddy === null 是合法的「未领养」，不能当成缺失。
      if (full.upstream_error) {
        // 刷新 token 失败时保留上一次已知的积分/猫档案，只更新账号本身，并明确报错。
        setProfile((prev) => (prev ? { ...prev, account: full.account ?? prev.account } : full))
        setUpstreamState('failed')
        setUpstreamProblem(full.upstream_error)
        return
      }

      const missing: string[] = []
      if (full.credits_error || !full.credits) missing.push('积分')
      if (!full.travel_unsupported) {
        // 国际版没有成长中心接口，属正常情况，不算失败。
        if (full.buddy_error || full.buddy === undefined) missing.push('猫档案')
        if (full.travel_error || full.travel === undefined) missing.push('旅行状态')
      }

      // 用本次返回整体替换上游字段，避免上一次的 *_error 残留成假失败。
      setProfile({
        account: full.account,
        credits: full.credits,
        credits_error: full.credits_error,
        buddy: full.buddy,
        buddy_error: full.buddy_error,
        travel: full.travel,
        travel_error: full.travel_error,
        travel_unsupported: full.travel_unsupported,
        upstream_error: full.upstream_error,
      })

      if (missing.length > 0) {
        setUpstreamState('partial')
        setUpstreamProblem(`${missing.join('、')}没取到`)
        return
      }
      setUpstreamState('ok')
    } catch (err) {
      setUpstreamState('failed')
      setUpstreamProblem(err instanceof ApiError ? err.message : '网络请求失败')
    } finally {
      setUpstreamBusy(false)
    }
  }

  const a = profile?.account

  return (
    <Modal title={`账号详情 · ${a ? displayName(a) : uid.slice(0, 8)}`} onClose={onClose} wide>
      {loading && <Spinner label="正在读取本地凭证…" />}
      {error && <Alert kind="error">{error}</Alert>}
      {upstreamState === 'failed' && (
        <Alert kind="error">
          上游实时数据查询失败{upstreamProblem ? `：${upstreamProblem}` : ''}。下面的本地信息仍然可用，可以重试。
        </Alert>
      )}
      {upstreamState === 'partial' && (
        <Alert kind="warn">
          上游部分数据没取到（{upstreamProblem}）。展示的是缓存值或空状态，本地操作不受影响。
        </Alert>
      )}
      {!loading && upstreamState === 'idle' && !upstreamBusy && (
        <div className="alert alert-info upstream-prompt">
          <span>积分与猫档案来自上游实时接口，打开详情不会自动查询，下面的本地信息已经可用。</span>
          <button className="btn btn-sm" onClick={() => void loadUpstream()}>
            查询实时数据
          </button>
        </div>
      )}
      {upstreamBusy && (
        <div className="text-faint" style={{ marginBottom: 10, fontSize: 12 }}>
          <Spinner /> 正在向上游查询实时积分，本地信息已可查看。
        </div>
      )}
      {upstreamState !== 'idle' && !upstreamBusy && (
        <div className="upstream-prompt" style={{ marginBottom: 10 }}>
          {upstreamState === 'ok' && <span className="hint text-faint">实时数据已更新。</span>}
          <button className="btn btn-sm btn-ghost" onClick={() => void loadUpstream()}>
            重新查询
          </button>
        </div>
      )}

      {a && (
        <>
          <div className="grid grid-stats" style={{ marginBottom: 16 }}>
            <div className="stat">
              <div className="stat-label">剩余积分</div>
              <div className="stat-value small">
                {profile?.credits ? fmtNum(profile.credits.remain) : fmtNum(a.live_credits ?? a.credits)}
              </div>
              {profile?.credits && <div className="stat-sub">总量 {fmtNum(profile.credits.size)}</div>}
              {!profile?.credits && !profile?.credits_error && (
                <div className="stat-sub">
                  {upstreamState === 'idle' ? '列表缓存值' : upstreamState === 'failed' ? '未查询到' : '上游未返回'}
                </div>
              )}
              {profile?.credits_error && <div className="stat-sub text-danger">查询失败（显示缓存值）</div>}
            </div>
            <div className="stat">
              <div className="stat-label">累计成功</div>
              <div className="stat-value small text-ok">{fmtNum(a.success_count)}</div>
              <div className="stat-sub">失败 {fmtNum(a.err_total)}</div>
            </div>
            <div className="stat">
              <div className="stat-label">在途请求</div>
              <div className="stat-value small">{a.in_flight}</div>
              <div className="stat-sub">熔断计数 {a.breaker_fails}</div>
            </div>
            <div className="stat">
              <div className="stat-label">猫猫旅行</div>
              <div className="stat-value small" style={{ fontSize: 15 }}>
                {upstreamState === 'idle'
                  ? '未查询'
                  : profile?.travel_unsupported
                    ? '国际版不支持'
                    : profile?.buddy_error
                      ? '查询失败'
                      : profile?.buddy
                        ? profile.buddy.name || '已领养'
                        : profile?.buddy === null
                          ? '未领养'
                          : '未取到'}
              </div>
              <div className="stat-sub">
                {profile?.travel
                  ? `状态 ${profile.travel.state}${profile.travel.daily_limit_reached ? '（今日已派出）' : ''}`
                  : profile?.travel_error
                    ? '旅行状态查询失败'
                    : profile?.travel_unsupported
                      ? '无成长中心接口'
                      : upstreamState === 'idle'
                        ? '未查询'
                        : '—'}
              </div>
            </div>
          </div>

          <dl className="kv">
            <dt>UID</dt>
            <dd className="mono">{a.uid}</dd>
            <dt>别名</dt>
            <dd>
              {a.alias ? (
                <span>{a.alias}</span>
              ) : (
                <span className="text-faint">未设置（默认显示上游昵称）</span>
              )}{' '}
              <button
                className="btn btn-ghost btn-sm"
                style={{ padding: '0 4px', color: 'var(--accent)' }}
                onClick={() => onEditAlias(a)}
                disabled={writeDisabled || !a.has_file}
                title={
                  writeDisabled
                    ? '只读模式，无法修改别名'
                    : a.has_file
                      ? '编辑本地别名'
                      : '该账号没有本地凭证文件，无法保存别名'
                }
              >
                修改
              </button>
            </dd>
            <dt>昵称</dt>
            <dd>{a.nickname || '—'}</dd>
            <dt>企业 ID</dt>
            <dd className="mono">{a.enterprise_id || '—'}</dd>
            <dt>Domain</dt>
            <dd className="mono">{a.domain || '—'}</dd>
            <dt>凭证文件</dt>
            <dd className="mono">{a.file_name || '（无文件，仅网关内存）'}</dd>
            <dt>Token 过期</dt>
            <dd>{fmtTime(a.expires_at)}</dd>
            <dt>Refresh Token</dt>
            <dd>{a.has_refresh_token ? '✅ 存在' : '❌ 缺失（无法刷新，需重登）'}</dd>
            <dt>网关状态</dt>
            <dd>
              <Badge cls={statusBadge(a.status).cls}>{statusBadge(a.status).text}</Badge>
              {a.reason && <span className="text-faint"> · {a.reason}</span>}
            </dd>
            {a.cooling && (
              <>
                <dt>冷却类型</dt>
                <dd>
                  {coolKindText(a.cool_kind)} · 剩余 {fmtDuration(a.cool_remaining_sec)}
                  {a.soft_streak ? ` · 连续软限流 ${a.soft_streak} 次` : ''}
                </dd>
                <dt>冷却截止</dt>
                <dd>{fmtISO(a.breaker_until) !== '—' ? fmtISO(a.breaker_until) : fmtTime(a.expires_at)}</dd>
              </>
            )}
            <dt>最近成功</dt>
            <dd>{fmtISO(a.last_success)}</dd>
            <dt>最近失败</dt>
            <dd>{fmtISO(a.last_err)}</dd>
          </dl>
        </>
      )}

      <div className="modal-foot">
        <button
          className="btn"
          disabled={!a?.has_file}
          onClick={() => a && onExport(a)}
          title={
            a?.has_file
              ? '导出完整凭证 JSON，可在另一台用「导入凭证」恢复'
              : '该账号没有本地凭证文件，无可导出内容'
          }
        >
          导出凭证
        </button>
        <button className="btn" onClick={onClose}>
          关闭
        </button>
      </div>
    </Modal>
  )
}

/** AliasDialog 单独的别名编辑弹窗：不依赖上游，成功/失败就地反馈。 */
function AliasDialog({
  target,
  writeDisabled,
  onClose,
  onSaved,
}: {
  target: Account
  writeDisabled: boolean
  onClose: () => void
  onSaved: (uid: string, alias: string, msg: string) => void
}) {
  const [value, setValue] = useState(target.alias || '')
  const [saved, setSaved] = useState(target.alias || '')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [done, setDone] = useState<string | null>(null)
  const inputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    inputRef.current?.focus()
    inputRef.current?.select()
  }, [])

  const submit = async () => {
    setError(null)
    setDone(null)
    setBusy(true)
    try {
      const res = await api.setAlias(target.uid, value.trim())
      if (!res.ok) {
        setError(res.message || '保存别名失败')
        return
      }
      // 服务端会折叠内部空白，以返回值为准，避免列表/输入框和后端不一致。
      const serverAlias = typeof res.data?.alias === 'string' ? res.data.alias : value.trim()
      setValue(serverAlias)
      setSaved(serverAlias)
      setDone(res.message)
      onSaved(target.uid, serverAlias, res.message)
    } catch (err) {
      setError(err instanceof ApiError ? err.message : '保存别名失败')
    } finally {
      setBusy(false)
    }
  }

  const clear = async () => {
    setError(null)
    setDone(null)
    setBusy(true)
    try {
      const res = await api.setAlias(target.uid, '')
      if (!res.ok) {
        setError(res.message || '清除别名失败')
        return
      }
      setValue('')
      setSaved('')
      setDone(res.message)
      onSaved(target.uid, '', res.message)
    } catch (err) {
      setError(err instanceof ApiError ? err.message : '清除别名失败')
    } finally {
      setBusy(false)
    }
  }

  return (
    <Modal
      title="设置账号别名"
      onClose={busy ? () => {} : onClose}
      footer={
        <>
          <button className="btn" onClick={onClose} disabled={busy}>
            {done ? '完成' : '取消'}
          </button>
          <button
            className="btn btn-primary"
            onClick={() => void submit()}
            disabled={busy || writeDisabled || !value.trim() || value.trim() === saved}
            title={
              writeDisabled
                ? '只读模式'
                : !value.trim()
                  ? '别名不能为空，清空请用「清除别名」'
                  : value.trim() === saved
                    ? '和已保存的别名一样'
                    : ''
            }
          >
            {busy ? <Spinner /> : null}
            保存别名
          </button>
        </>
      }
    >
      {error && <Alert kind="error">{error}</Alert>}
      {done && !error && <Alert kind="ok">{done}</Alert>}
      {writeDisabled && <Alert kind="warn">服务端已开启只读模式，别名无法保存。</Alert>}
      <div className="field">
        <label htmlFor="alias-input">别名（最多 64 个字符）</label>
        <input
          id="alias-input"
          ref={inputRef}
          type="text"
          value={value}
          maxLength={64}
          disabled={writeDisabled || busy}
          aria-describedby="alias-hint"
          onChange={(e) => {
            setValue(e.target.value)
            setDone(null)
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && value.trim() && !busy) void submit()
          }}
          placeholder={`给 ${displayName(target)} 起个本地名字`}
        />
        <div className="desc" id="alias-hint">
          别名只写在这台机器的凭证文件里，刷新 token 不会被上游昵称覆盖；搜索框可以直接搜别名。
        </div>
      </div>
      <div className="muted-box">
        <div>UID：{target.uid}</div>
        <div>上游昵称：{target.nickname || '—'}</div>
        <div>当前别名：{saved || '（未设置）'}</div>
      </div>
      <div className="page-actions" style={{ marginTop: 12 }}>
        <button
          className="btn btn-sm"
          onClick={() => void clear()}
          disabled={busy || writeDisabled || !saved}
          title={saved ? '清除后恢复显示上游昵称' : '当前没有设置别名'}
        >
          清除别名
        </button>
        <span className="hint text-faint">清除后立即恢复显示上游昵称。</span>
      </div>
    </Modal>
  )
}

/** ExportDialog 导出确认：先说明凭证敏感性，再让用户选择下载。 */
function ExportDialog({
  target,
  onClose,
}: {
  target: Account
  onClose: () => void
}) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [done, setDone] = useState<string | null>(null)

  const download = async () => {
    setError(null)
    // 重新发起时必须清掉上一次的成功提示，否则失败后仍显示「已下载」。
    setDone(null)
    setBusy(true)
    try {
      const res = await api.exportAccount(target.uid)
      if (!res.ok) {
        setError(res.message || '导出失败')
        return
      }
      const text = JSON.stringify(res.credential, null, 2) + '\n'
      const blob = new Blob([text], { type: 'application/json' })
      const href = URL.createObjectURL(blob)
      const link = document.createElement('a')
      link.href = href
      link.download = res.file_name || `workbuddy-${target.uid}.json`
      document.body.appendChild(link)
      link.click()
      link.remove()
      // 稍后释放，避免部分浏览器在点击后立刻取不到 blob。
      setTimeout(() => URL.revokeObjectURL(href), 1000)
      setDone(res.file_name || `workbuddy-${target.uid}.json`)
    } catch (err) {
      setError(err instanceof ApiError ? err.message : '导出失败')
    } finally {
      setBusy(false)
    }
  }

  return (
    <Modal
      title="导出账号凭证"
      onClose={busy ? () => {} : onClose}
      footer={
        <>
          <button className="btn" onClick={onClose} disabled={busy}>
            {done ? '完成' : '取消'}
          </button>
          <button className="btn btn-primary" onClick={() => void download()} disabled={busy || !target.has_file}>
            {busy ? <Spinner /> : null}
            {done ? '再次下载' : '下载 JSON'}
          </button>
        </>
      }
    >
      {error && <Alert kind="error">{error}</Alert>}
      {done && <Alert kind="ok">已下载 {done}。可在另一台机器用「导入凭证」恢复。</Alert>}
      <Alert kind="warn">
        导出的文件包含可用的 <strong>accessToken / refreshToken</strong>，等同于该账号的登录凭证。
        不要发到群聊、工单或公开仓库；用完请及时删除。
      </Alert>
      <dl className="kv">
        <dt>账号</dt>
        <dd>
          {displayName(target)}
          <span className="mono text-faint"> （{target.uid.slice(0, 8)}）</span>
        </dd>
        <dt>凭证文件</dt>
        <dd className="mono">{target.file_name || '—'}</dd>
        <dt>Refresh Token</dt>
        <dd>{target.has_refresh_token ? '包含（可在新机器自动续期）' : '不含（过期后需重新登录）'}</dd>
      </dl>
      {!target.has_file && (
        <div className="desc text-danger" style={{ marginTop: 10 }}>
          该账号没有本地凭证文件，无法导出。
        </div>
      )}
    </Modal>
  )
}

/** ImportDialog 导入凭证：可直接选本地 JSON 文件，也可以粘贴。 */
function ImportDialog({
  onClose,
  onDone,
}: {
  onClose: () => void
  onDone: (msg: string) => void
}) {
  const [raw, setRaw] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [fileName, setFileName] = useState<string | null>(null)
  const [fileNote, setFileNote] = useState<string | null>(null)
  const [fromFile, setFromFile] = useState(false)
  const fileRef = useRef<HTMLInputElement>(null)

  /** pickFile 读取用户选择的本机 JSON，填入文本框，让用户可以先核对再导入。 */
  const pickFile = async (file: File | undefined) => {
    if (!file) return
    setError(null)
    setFileNote(null)
    setFileName(file.name)
    if (file.size > 256 * 1024) {
      // 选错文件时清掉上次从文件读进来的内容，避免用户误导入旧文件。
      if (fromFile) setRaw('')
      setFromFile(false)
      setError('文件太大（超过 256 KB），看起来不像单个账号的凭证文件')
      return
    }
    try {
      const text = await file.text()
      if (!text.trim()) {
        if (fromFile) setRaw('')
        setFromFile(false)
        setError('文件是空的')
        return
      }
      JSON.parse(text)
      setRaw(text)
      setFromFile(true)
      setFileNote(`已读取 ${file.name}，确认内容无误后点「导入」。`)
    } catch {
      // 读失败只清掉「之前从文件读进来的」内容，不毁掉用户手输的文本。
      if (fromFile) setRaw('')
      setFromFile(false)
      setError(`${file.name} 不是合法的 JSON，请检查文件是否完整`)
    }
  }

  const submit = async () => {
    setError(null)
    setBusy(true)
    try {
      const res = await api.importAccount({ raw_json: raw })
      if (res.ok) onDone(res.message)
      else setError(res.message)
    } catch (err) {
      setError(err instanceof ApiError ? err.message : '导入失败')
    } finally {
      setBusy(false)
    }
  }

  return (
    <Modal
      title="导入账号凭证"
      onClose={busy ? () => {} : onClose}
      wide
      footer={
        <>
          <button className="btn" onClick={onClose} disabled={busy}>
            取消
          </button>
          <button className="btn btn-primary" onClick={() => void submit()} disabled={busy || !raw.trim()}>
            {busy ? <Spinner /> : null}
            导入
          </button>
        </>
      }
    >
      {error && <Alert kind="error">{error}</Alert>}
      {fileNote && <Alert kind="ok">{fileNote}</Alert>}

      <div className="field">
        <label htmlFor="import-file">从文件导入</label>
        <input
          id="import-file"
          ref={fileRef}
          type="file"
          accept=".json,application/json"
          disabled={busy}
          onChange={(e) => {
            void pickFile(e.target.files?.[0])
            // 清空 value，方便重复选择同一个文件
            e.target.value = ''
          }}
        />
        <div className="desc">
          选择从另一台机器用「导出凭证」下载的文件，或 auths/workbuddy-*.json。读取后内容会填到下面的输入框，
          可以先核对再导入。
          {fileName && <span className="mono"> 已选：{fileName}</span>}
        </div>
      </div>

      <div className="field">
        <label htmlFor="import-json">或者粘贴凭证 JSON</label>
        <textarea
          id="import-json"
          rows={12}
          value={raw}
          onChange={(e) => {
            setRaw(e.target.value)
            setFileNote(null)
            // 手动改过内容后，就不再把它当作「来自文件」的内容。
            setFromFile(false)
          }}
          placeholder={`支持两种格式：

1) workbuddy2api / 插件的嵌套格式（推荐，直接 cat auths/workbuddy-*.json 的内容）：
{
  "account": { "uid": "...", "enterpriseId": "", "nickname": "..." },
  "auth": { "accessToken": "...", "refreshToken": "...", "expiresAt": 1794289203, "domain": "copilot.tencent.com" }
}

2) 扁平格式：
{ "accessToken": "...", "refreshToken": "...", "uid": "...", "nickname": "..." }`}
        />
      </div>
      <div className="desc">
        导入后立即写入并热加载到账号池，<strong>无需重启</strong>。若无 refreshToken，该账号在 token
        过期后必须重新登录。凭证等同登录态，导入完成后请把原文件妥善保存或删除。
      </div>
    </Modal>
  )
}
