// Accounts.tsx 账号管理：状态优先的列表（桌面表格 / 移动卡片）+ 就地恢复 + 批量任务。
//
// 设计原则：
//   * 一行只留一个主操作（需要处理时是「重新授权」，正常时是「详情」），其余收进「⋯」菜单。
//   * 批量操作必须显式区分「已选 N 个」与「全部 N 个」，后者要二次确认。
//   * 别名 / 导入 / 导出 / 详情这些既有能力全部保留，键盘可达。
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Link, useNavigate, useSearchParams } from 'react-router-dom'
import { api, ApiError } from '../api'
import type { Account, AccountProfile, SessionInfo } from '../types'
import {
  Alert,
  Badge,
  ConfirmDialog,
  Empty,
  Menu,
  Modal,
  Segmented,
  Spinner,
  StatusBadge,
  accountGroup,
  displayName,
  fmtCountdown,
  fmtISO,
  fmtNum,
  fmtTime,
  statusInfo,
  type AccountGroup,
} from '../ui'
import { useNotify } from '../notify'
import { useSessionGate } from '../session'
import TaskProgress from './TaskProgress'

type Filter = 'all' | 'healthy' | 'cooling' | 'blocked' | 'expiring'

type BatchKind = 'checkin' | 'refresh' | 'travel' | 'credits'
type BatchScope = 'selected' | 'all'

const FILTER_LABEL: Record<Filter, string> = {
  all: '全部',
  healthy: '正常',
  cooling: '冷却中',
  blocked: '待重新授权',
  expiring: '待续期',
}

export default function Accounts({ session }: { session: SessionInfo }) {
  const notify = useNotify()
  const navigate = useNavigate()
  const [params, setParams] = useSearchParams()
  const gate = useSessionGate()

  const [accounts, setAccounts] = useState<Account[]>([])
  const [fileIssues, setFileIssues] = useState<string[]>([])
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<string | null>(null)

  const [filter, setFilter] = useState<Filter>('all')
  const [query, setQuery] = useState('')
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [busyUid, setBusyUid] = useState<string | null>(null)
  const [syncing, setSyncing] = useState(false)

  const [detailUid, setDetailUid] = useState<string | null>(null)
  const [aliasTarget, setAliasTarget] = useState<Account | null>(null)
  const [aliasFromDetail, setAliasFromDetail] = useState<string | null>(null)
  const [exportTarget, setExportTarget] = useState<Account | null>(null)
  const [deleteTarget, setDeleteTarget] = useState<Account | null>(null)
  const [deleting, setDeleting] = useState(false)
  const [taskId, setTaskId] = useState<string | null>(null)
  const [showImport, setShowImport] = useState(false)
  const [batchPending, setBatchPending] = useState<{ kind: BatchKind; scope: BatchScope; uids: string[] } | null>(null)
  const [focusUid, setFocusUid] = useState<string | null>(params.get('focus'))
  const [issuesOpen, setIssuesOpen] = useState(false)
  /** 已经滚动定位过的 uid：轮询刷新时不能重复滚动，抢走用户视线。 */
  const scrolledFocusRef = useRef<string | null>(null)
  const rowRefs = useRef(new Map<string, HTMLLIElement>())

  const writeDisabled = session.read_only

  const load = useCallback(async (silent = false) => {
    if (!silent) setLoading(true)
    try {
      const res = await api.accounts()
      setAccounts(res.accounts ?? [])
      setFileIssues(res.file_issues ?? [])
      setLoadError(null)
    } catch (err) {
      setLoadError(err instanceof ApiError ? err.message : '加载账号失败')
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void load()
    // 会话过期期间暂停轮询：否则用户点了「稍后处理」也会被后台 401 反复拉回面板。
    const timer = window.setInterval(() => {
      if (!gate.suspended) void load(true)
    }, 30_000)
    return () => window.clearInterval(timer)
  }, [load, gate.suspended])

  // 从仪表盘/深链进入时读取筛选；focus 用于定位刚恢复的账号。
  // focus 被移除时同步清空，避免残留高亮让人以为还在定位。
  useEffect(() => {
    const f = params.get('filter') as Filter | null
    if (f && f in FILTER_LABEL) setFilter(f)
    const focus = params.get('focus')
    setFocusUid(focus)
    if (!focus) scrolledFocusRef.current = null
  }, [params])

  const counts = useMemo(() => {
    const c: Record<AccountGroup, number> = { healthy: 0, cooling: 0, blocked: 0, other: 0 }
    let expiring = 0
    for (const a of accounts) {
      c[accountGroup(a)] += 1
      if (a.expired || a.needs_refresh) expiring += 1
    }
    return { ...c, expiring }
  }, [accounts])

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase()
    return accounts.filter((a) => {
      if (
        q &&
        !a.uid.toLowerCase().includes(q) &&
        !(a.nickname || '').toLowerCase().includes(q) &&
        !(a.alias || '').toLowerCase().includes(q)
      ) {
        return false
      }
      switch (filter) {
        case 'healthy':
          return accountGroup(a) === 'healthy'
        case 'cooling':
          return accountGroup(a) === 'cooling'
        case 'blocked':
          return accountGroup(a) === 'blocked'
        case 'expiring':
          return Boolean(a.expired || a.needs_refresh)
        default:
          return true
      }
    })
  }, [accounts, filter, query])

  const maxCredits = useMemo(
    () => filtered.reduce((m, a) => Math.max(m, a.live_credits ?? a.credits ?? 0), 0),
    [filtered],
  )

  const allSelected = filtered.length > 0 && filtered.every((a) => selected.has(a.uid))
  const selectedInView = filtered.filter((a) => selected.has(a.uid)).length

  // 首次拿到账号数据后把目标行滚进视野（仅一次；轮询刷新不重复触发）。
  // 目标被当前筛选/搜索藏起来时，先放宽到「全部」并清空搜索，否则用户看不到自己点的那一行。
  useEffect(() => {
    if (!focusUid) return
    if (scrolledFocusRef.current === focusUid) return
    const target = rowRefs.current.get(focusUid)
    if (!target) {
      if (accounts.some((a) => a.uid === focusUid) && !filtered.some((a) => a.uid === focusUid)) {
        if (filter !== 'all') setFilter('all')
        if (query) setQuery('')
      }
      return
    }
    scrolledFocusRef.current = focusUid
    const reduce = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
    target.scrollIntoView({ block: 'center', behavior: reduce ? 'auto' : 'smooth' })
    // 把键盘焦点放到账号名按钮上（稳定的身份入口，也是打开详情的控件）。
    // 不用行内主操作：恢复后主操作会随状态变化（签到/重新授权），焦点跟着变会令人困惑。
    const control =
      target.querySelector<HTMLElement>('.acct-name') ||
      target.querySelector<HTMLElement>('.acct-actions button')
    control?.focus({ preventScroll: true })
  }, [focusUid, accounts, filtered, filter, query])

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

  const clearFocus = () => {
    if (!params.get('focus')) return
    const next = new URLSearchParams(params)
    next.delete('focus')
    setParams(next, { replace: true })
    setFocusUid(null)
  }

  /**
   * goReauth 进入重新授权向导。
   * URL 里只放 uid（别名是用户数据，不写进地址栏/历史记录）；
   * 展示名通过 router state 传递，刷新丢失时由向导回查本地账号补齐。
   */
  const goReauth = (a: Account) => {
    const q = new URLSearchParams({ reauth: a.uid })
    navigate(`/login?${q.toString()}`, {
      state: { reauthName: displayName(a) },
    })
  }

  /** runSingle 执行单账号操作：结果走全局 toast，页面不插入横幅。 */
  const runSingle = async (a: Account, action: 'checkin' | 'refresh' | 'travel' | 'credits') => {
    setBusyUid(a.uid)
    try {
      if (action === 'credits') {
        const c = await api.accountCredits(a.uid)
        notify.ok(`${displayName(a)}：剩余 ${fmtNum(c.remain)} / 总量 ${fmtNum(c.size)}`, {
          key: `credits:${a.uid}`,
          detail: `${c.packages} 个套餐`,
        })
      } else {
        const res =
          action === 'checkin'
            ? await api.accountCheckin(a.uid)
            : action === 'refresh'
              ? await api.accountRefresh(a.uid)
              : await api.accountTravel(a.uid)
        const text = `${displayName(a)}：${res.message}${res.reward ? `（+${res.reward}）` : ''}`
        if (res.ok) notify.ok(text, { key: `${action}:${a.uid}` })
        else notify.warn(text, { key: `${action}:${a.uid}` })
      }
      await load(true)
    } catch (err) {
      const locked = err instanceof ApiError && err.code === 'account_reauth_required'
      if (locked) {
        // 后端刚刚判定该账号需要重新授权：立刻刷新，让列表出现主操作按钮，
        // 而不是让用户对着一个已失效的「签到」反复点。
        notify.warn(`${displayName(a)} 已停止调用：需要重新授权`, {
          key: `reauth:${a.uid}`,
          detail: '列表已更新，点该行的「重新授权」恢复',
        })
        await load(true)
      } else {
        const msg = err instanceof ApiError ? err.message : '操作失败'
        notify.error(msg, {
          key: `${action}:${a.uid}`,
          detail: `${displayName(a)} · ${actionLabel(action)}`,
        })
      }
    } finally {
      setBusyUid(null)
    }
  }

  /** runBatch 提交批量任务：uids 永远是调用方给出的明确快照（选择或全部）。 */
  const runBatch = async (kind: BatchKind, scope: BatchScope, uids: string[]) => {
    try {
      const fn =
        kind === 'checkin'
          ? api.batchCheckin
          : kind === 'refresh'
            ? api.batchRefresh
            : kind === 'travel'
              ? api.batchTravel
              : api.batchCredits
      const task = await fn(uids)
      setTaskId(task.id)
      notify.info(`已提交：${actionLabel(kind)}`, {
        key: `batch:${kind}`,
        detail:
          scope === 'all'
            ? `作用于全部 ${uids.length} 个账号`
            : `作用于已选 ${uids.length} 个账号`,
      })
    } catch (err) {
      notify.error(err instanceof ApiError ? err.message : '任务提交失败', { key: `batch:${kind}` })
    }
  }

  /** askSelectedConfirm 已选范围：确认后按快照提交，避免执行期间列表变化改到别人。 */
  const askSelectedConfirm = (kind: BatchKind) => {
    const snapshot = [...selected]
    if (snapshot.length === 0) return
    setBatchPending({ kind, scope: 'selected', uids: snapshot })
  }

  /** askAllBatch 全部范围：先记录按 uid 的快照，确认后按快照提交，不发送空列表。 */
  const askAllBatch = (kind: BatchKind) => {
    const snapshot = accounts.map((a) => a.uid)
    if (snapshot.length === 0) return
    setBatchPending({ kind, scope: 'all', uids: snapshot })
  }

  const handleSync = async () => {
    setSyncing(true)
    try {
      const res = await api.syncAccounts()
      const extra = res.file_issues && res.file_issues.length > 0 ? `（${res.file_issues.length} 个异常文件）` : ''
      if (res.ok) notify.ok(res.message + extra, { key: 'sync' })
      else notify.warn(res.message + extra, { key: 'sync' })
      await load(true)
    } catch (err) {
      notify.error(err instanceof ApiError ? err.message : '同步失败', { key: 'sync' })
    } finally {
      setSyncing(false)
    }
  }

  const doDelete = async () => {
    if (!deleteTarget) return
    const target = deleteTarget
    setDeleting(true)
    try {
      const res = await api.deleteAccount(target.uid)
      notify.ok(res.message, { key: `delete:${target.uid}` })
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
      notify.error(err instanceof ApiError ? err.message : '删除失败', { key: `delete:${target.uid}` })
    } finally {
      setDeleting(false)
    }
  }

  const applyAlias = (uid: string, next: string) => {
    setAccounts((prev) => prev.map((a) => (a.uid === uid ? { ...a, alias: next } : a)))
  }

  const total = accounts.length
  const filterOptions: { value: Filter; label: string; count: number; tone?: 'ok' | 'warn' | 'danger' | 'dim' }[] = [
    { value: 'all', label: FILTER_LABEL.all, count: total },
    { value: 'healthy', label: FILTER_LABEL.healthy, count: counts.healthy, tone: 'ok' },
    { value: 'cooling', label: FILTER_LABEL.cooling, count: counts.cooling, tone: 'warn' },
    { value: 'blocked', label: FILTER_LABEL.blocked, count: counts.blocked, tone: 'danger' },
    { value: 'expiring', label: FILTER_LABEL.expiring, count: counts.expiring, tone: 'warn' },
  ]

  return (
    <div className="page-accounts">
      <div className="page-head">
        <div>
          <h1>账号管理</h1>
          <p>
            共 {total} 个账号
            {selected.size > 0 && <span className="text-accent"> · 已选 {selected.size} 个</span>}
            {counts.blocked > 0 && <span className="text-danger"> · {counts.blocked} 个待重新授权</span>}
          </p>
        </div>
        <div className="page-actions">
          <button type="button" className="btn" onClick={() => void load()} disabled={loading}>
            {loading ? <Spinner /> : null} 刷新
          </button>
          <button type="button" className="btn" onClick={() => void handleSync()} disabled={syncing}>
            {syncing ? <Spinner /> : null} 从磁盘同步
          </button>
          <button
            type="button"
            className="btn"
            onClick={() => setShowImport(true)}
            disabled={writeDisabled}
            title={writeDisabled ? '只读模式，无法导入凭证' : '粘贴或选择 JSON 凭证文件导入'}
          >
            导入凭证
          </button>
          <Link className="btn btn-primary" to="/login">
            添加账号
          </Link>
        </div>
      </div>

      {/* 只读状态由外壳统一提示一次；这里不再重复横幅，
          具体哪些按钮被禁用由各自 title / 菜单 hint 就地说明。 */}
      {loadError && (
        <Alert kind="error" title="账号列表加载失败">
          {loadError}
          <div className="desc-inline">
            <button type="button" className="btn btn-sm" onClick={() => void load()}>
              重试
            </button>
          </div>
        </Alert>
      )}
      {fileIssues.length > 0 && (
        <div className="banner banner-warn" role="status">
          <button type="button" className="banner-toggle" aria-expanded={issuesOpen} onClick={() => setIssuesOpen((v) => !v)}>
            <strong>凭证目录有 {fileIssues.length} 个无法解析的文件</strong>
            <span>{issuesOpen ? '收起' : '查看'}</span>
          </button>
          {issuesOpen && (
            <ul className="list-tight mono">
              {fileIssues.map((i) => (
                <li key={i}>{i}</li>
              ))}
            </ul>
          )}
        </div>
      )}

      {total > 0 && (
        <div className="health-strip" aria-label="账号池健康度">
          {(['healthy', 'cooling', 'blocked', 'other'] as AccountGroup[]).map((g) => {
            const n = counts[g]
            if (n === 0) return null
            return (
              <span
                key={g}
                className={`health-seg health-${g}`}
                style={{ flexGrow: n }}
                title={`${GROUP_LABEL[g]} ${n} 个`}
              >
                {n}
              </span>
            )
          })}
        </div>
      )}

      <div className="toolbar">
        <Segmented
          ariaLabel="按状态筛选账号"
          value={filter}
          options={filterOptions}
          onChange={(v) => {
            setFilter(v)
            clearFocus()
          }}
        />
        <div className="toolbar-right">
          <input
            type="search"
            className="search-input"
            placeholder="搜索别名 / 昵称 / uid"
            aria-label="搜索账号"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        </div>
      </div>

      {/* 批量条：只有勾选后才出现，明确写出作用范围 */}
      {selected.size > 0 && (
        <div className="selection-bar" role="region" aria-label="批量操作">
          <div className="selection-count">
            已选 <strong>{selected.size}</strong> 个
            {selectedInView !== selected.size && <span className="text-faint">（当前筛选内 {selectedInView} 个）</span>}
          </div>
          <div className="selection-actions">
            <button
              type="button"
              className="btn btn-sm"
              disabled={writeDisabled}
              onClick={() => askSelectedConfirm('checkin')}
            >
              批量签到
            </button>
            <button
              type="button"
              className="btn btn-sm"
              disabled={writeDisabled}
              onClick={() => askSelectedConfirm('refresh')}
            >
              批量刷新
            </button>
            <button
              type="button"
              className="btn btn-sm"
              disabled={writeDisabled}
              onClick={() => askSelectedConfirm('travel')}
            >
              批量猫猫
            </button>
            <button type="button" className="btn btn-sm" onClick={() => askSelectedConfirm('credits')}>
              批量查积分
            </button>
            <button type="button" className="btn btn-sm btn-ghost" onClick={() => setSelected(new Set())}>
              清除选择
            </button>
          </div>
        </div>
      )}

      <div className="card card-list">
        <div className="card-head">
          <h2>
            {FILTER_LABEL[filter]} · {filtered.length}
          </h2>
          <div className="page-actions">
            <button
              type="button"
              className="btn btn-sm"
              onClick={toggleAll}
              disabled={filtered.length === 0}
              aria-pressed={allSelected}
            >
              {allSelected ? '取消全选' : '全选当前筛选'}
            </button>
            <Menu
              label="批量"
              ariaLabel="全部账号批量操作菜单"
              title="这些操作作用于全部账号，会先请你确认"
              items={[
                { key: 'checkin', label: '全部账号签到', onSelect: () => askAllBatch('checkin'), disabled: writeDisabled },
                { key: 'refresh', label: '全部账号刷新 Token', onSelect: () => askAllBatch('refresh'), disabled: writeDisabled },
                { key: 'travel', label: '全部账号猫猫旅行', onSelect: () => askAllBatch('travel'), disabled: writeDisabled },
                { key: 'credits', label: '全部账号查积分', onSelect: () => askAllBatch('credits') },
              ]}
            />
          </div>
        </div>

        {loading && accounts.length === 0 ? (
          <div className="list-loading">
            <Spinner label="加载账号中…" />
          </div>
        ) : filtered.length === 0 ? (
          <Empty
            action={
              accounts.length === 0 ? (
                <Link className="btn btn-primary btn-sm" to="/login">
                  添加第一个账号
                </Link>
              ) : (
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() => {
                    setFilter('all')
                    setQuery('')
                  }}
                >
                  清除筛选
                </button>
              )
            }
          >
            {accounts.length === 0 ? '还没有任何账号。' : '没有符合筛选条件的账号。'}
          </Empty>
        ) : (
          <>
            <div className="acct-headline" aria-hidden="true">
              <span />
              <span>账号</span>
              <span>状态</span>
              <span className="num">积分</span>
              <span className="num">成功 / 失败</span>
              <span>令牌</span>
              <span>最近活动</span>
              <span />
            </div>
            <ul className="acct-list">
              {filtered.map((a) => {
                const s = statusInfo(a)
                const busy = busyUid === a.uid
                const focused = focusUid === a.uid
                const credits = a.live_credits ?? a.credits ?? 0
                const pct = maxCredits > 0 ? Math.max(2, Math.round((credits / maxCredits) * 100)) : 0
                // 被上游锁定的账号（等待重新授权）会被后端以 409 拒绝一切调用类操作；
                // 这里提前禁用，并把原因写进 title，免得用户点了才看到报错。
                const locked = Boolean(a.reauth_required || a.status === 'reauth_required')
                const upstreamLocked = locked || writeDisabled
                const lockedHint = locked ? '需先重新授权，账号已停止调用' : '只读模式，写操作已禁用'
                return (
                  <li
                    key={a.uid}
                    ref={(node) => {
                      if (node) rowRefs.current.set(a.uid, node)
                      else rowRefs.current.delete(a.uid)
                    }}
                    className={`acct-row tone-${s.tone} ${focused ? 'is-focused' : ''}`}
                    aria-label={`账号 ${displayName(a)}`}
                  >
                    <div className="acct-pick">
                      <input
                        type="checkbox"
                        checked={selected.has(a.uid)}
                        onChange={() => toggleOne(a.uid)}
                        aria-label={`选择账号 ${displayName(a)}`}
                      />
                    </div>

                    <div className="acct-identity">
                      <button
                        type="button"
                        className="acct-name"
                        onClick={() => setDetailUid(a.uid)}
                        aria-label={`查看 ${displayName(a)} 的详情`}
                      >
                        {displayName(a)}
                      </button>
                      <div className="acct-sub">
                        {a.alias && <Badge tone="idle">本地别名</Badge>}
                        {a.alias && a.nickname && <span className="text-faint">{a.nickname}</span>}
                        <span className="mono text-faint">{a.uid.slice(0, 8)}</span>
                        {a.in_flight > 0 && <span className="text-accent">在途 {a.in_flight}</span>}
                        {a.soft_streak ? <span className="text-warn">连续限流 {a.soft_streak}</span> : null}
                      </div>
                    </div>

                    <div className="acct-status">
                      <StatusBadge account={a} showHint />
                    </div>

                    <div className="acct-credits">
                      <div className="meter" aria-hidden="true">
                        <span style={{ width: `${pct}%` }} />
                      </div>
                      <span className="num">{fmtNum(credits)}</span>
                      <span className="text-faint acct-credits-src">
                        {a.live_credits !== undefined ? fmtISO(a.credits_at) : '缓存值'}
                      </span>
                    </div>

                    <div className="acct-ratio num">
                      <span className="text-ok">{fmtNum(a.success_count)}</span>
                      <span className="text-faint"> / </span>
                      {a.err_total > 0 ? <span className="text-warn">{fmtNum(a.err_total)}</span> : <span className="text-faint">0</span>}
                    </div>

                    <div className="acct-token">
                      {a.expired ? (
                        <span className="text-danger">已过期</span>
                      ) : a.needs_refresh ? (
                        <span className="text-warn">即将过期</span>
                      ) : (
                        <span className="text-ok">有效</span>
                      )}
                      <span className="acct-token-time">{fmtTime(a.expires_at)}</span>
                    </div>

                    <div className="acct-activity text-dim">{fmtISO(a.last_success || a.last_err)}</div>

                    <div className="acct-actions">
                      {busy && <Spinner />}
                      {s.action === 'reauth' && (
                        <button
                          type="button"
                          className="btn btn-sm btn-primary"
                          onClick={() => goReauth(a)}
                          disabled={writeDisabled}
                          title={writeDisabled ? '只读模式，无法重新授权' : '用同一账号重新完成 OAuth 授权'}
                          aria-label={`重新授权 ${displayName(a)}`}
                        >
                          重新授权
                        </button>
                      )}
                      {s.action === 'refresh' && (
                        <button
                          type="button"
                          className="btn btn-sm btn-primary"
                          onClick={() => void runSingle(a, 'refresh')}
                          disabled={busy || writeDisabled || locked}
                          title={locked ? lockedHint : '刷新 access token'}
                          aria-label={`刷新 ${displayName(a)} 的令牌`}
                        >
                          刷新令牌
                        </button>
                      )}
                      {s.action === 'import' && (
                        <button
                          type="button"
                          className="btn btn-sm btn-primary"
                          onClick={() => setShowImport(true)}
                          disabled={writeDisabled}
                          aria-label={`导入 ${displayName(a)} 的凭证`}
                        >
                          导入凭证
                        </button>
                      )}
                      {!s.action && (
                        <button
                          type="button"
                          className="btn btn-sm"
                          onClick={() => void runSingle(a, 'checkin')}
                          disabled={busy || upstreamLocked}
                          title={locked ? lockedHint : '签到并刷新余额'}
                          aria-label={`${displayName(a)} 签到`}
                        >
                          签到
                        </button>
                      )}
                      <Menu
                        label="⋯"
                        ariaLabel={`${displayName(a)} 的更多操作`}
                        title="更多操作"
                        items={[
                          {
                            key: 'detail',
                            label: '查看详情',
                            onSelect: () => setDetailUid(a.uid),
                          },
                          {
                            key: 'checkin',
                            label: '签到',
                            onSelect: () => void runSingle(a, 'checkin'),
                            disabled: busy || upstreamLocked,
                            hint: busy ? '操作进行中' : locked ? lockedHint : writeDisabled ? '只读模式' : undefined,
                          },
                          {
                            key: 'refresh',
                            label: '刷新 Token',
                            onSelect: () => void runSingle(a, 'refresh'),
                            disabled: busy || upstreamLocked,
                            hint: busy ? '操作进行中' : locked ? lockedHint : writeDisabled ? '只读模式' : undefined,
                          },
                          {
                            key: 'travel',
                            label: '猫猫旅行',
                            onSelect: () => void runSingle(a, 'travel'),
                            disabled: busy || upstreamLocked,
                            hint: busy
                              ? '操作进行中'
                              : locked
                                ? lockedHint
                                : writeDisabled
                                  ? '只读模式'
                                  : '仅国内版',
                          },
                          {
                            key: 'credits',
                            label: '查询积分',
                            onSelect: () => void runSingle(a, 'credits'),
                            disabled: busy || locked,
                            hint: busy ? '操作进行中' : locked ? lockedHint : undefined,
                          },
                          // 本地操作（别名 / 导出 / 删除）不受上游锁定影响，只受只读模式与文件存在性约束。
                          {
                            key: 'alias',
                            label: '设置别名',
                            onSelect: () => setAliasTarget(a),
                            disabled: writeDisabled || !a.has_file,
                            hint: writeDisabled ? '只读模式' : a.has_file ? '本地操作，不打上游' : '无本地凭证文件',
                          },
                          {
                            key: 'export',
                            label: '导出凭证',
                            onSelect: () => setExportTarget(a),
                            disabled: !a.has_file,
                            hint: a.has_file ? '本地操作，不打上游' : '无本地凭证文件',
                          },
                          {
                            key: 'reauth',
                            label: '重新授权',
                            onSelect: () => goReauth(a),
                            disabled: writeDisabled,
                            hint: writeDisabled ? '只读模式' : locked ? '恢复该账号的调用' : undefined,
                          },
                          {
                            key: 'delete',
                            label: '删除账号',
                            onSelect: () => setDeleteTarget(a),
                            danger: true,
                            disabled: busy || writeDisabled,
                            hint: '本地操作，需二次确认',
                          },
                        ]}
                      />
                    </div>
                  </li>
                )
              })}
            </ul>
          </>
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
          onReauth={(a) => {
            setDetailUid(null)
            goReauth(a)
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
            notify.ok(msg, { key: `alias:${uid}` })
          }}
        />
      )}

      {exportTarget && <ExportDialog target={exportTarget} onClose={() => setExportTarget(null)} />}

      {taskId && (
        <TaskProgress
          taskId={taskId}
          onClose={() => setTaskId(null)}
          onFinished={(t) => {
            void load(true)
            if (t.failed > 0) notify.warn(`任务完成，${t.failed} 个账号失败`, { key: `task:${t.id}` })
            else notify.ok('批量任务已完成', { key: `task:${t.id}` })
          }}
        />
      )}

      {showImport && (
        <ImportDialog
          onClose={() => setShowImport(false)}
          onDone={(msg) => {
            setShowImport(false)
            notify.ok(msg, { key: 'import' })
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
              <p>
                即将删除账号 <strong>{displayName(deleteTarget)}</strong>
                <span className="mono text-faint"> ({deleteTarget.uid.slice(0, 8)})</span>
                {deleteTarget.has_file ? (
                  <>
                    ，并移除凭证文件 <span className="mono">{deleteTarget.file_name}</span>。
                  </>
                ) : (
                  <>，该账号没有本地凭证文件，将从账号池中直接移除。</>
                )}
              </p>
              <p>
                该操作<strong className="text-danger">不可从上游恢复</strong>：删除后需要重新走 OAuth 登录才能找回该账号。
              </p>
            </>
          }
        />
      )}

      {batchPending && (
        <ConfirmDialog
          title={
            batchPending.scope === 'all'
              ? `确认${actionLabel(batchPending.kind)} · 全部账号`
              : `确认${actionLabel(batchPending.kind)} · 已选账号`
          }
          confirmText={
            batchPending.scope === 'all'
              ? `对全部 ${batchPending.uids.length} 个账号执行`
              : `对已选 ${batchPending.uids.length} 个账号执行`
          }
          busy={false}
          onCancel={() => setBatchPending(null)}
          onConfirm={() => {
            const job = batchPending
            setBatchPending(null)
            void runBatch(job.kind, job.scope, job.uids)
          }}
          message={
            batchPending.scope === 'all' ? (
              <p>
                将对<strong>全部 {batchPending.uids.length} 个账号</strong>依次执行
                {actionLabel(batchPending.kind)}，账号之间会限速，可能持续较长时间。
                <br />
                这份名单是点击菜单时的快照；如果只想处理部分账号，请取消后先勾选它们。
              </p>
            ) : (
              <p>
                将对已选的 <strong>{batchPending.uids.length} 个账号</strong>依次执行
                {actionLabel(batchPending.kind)}。
              </p>
            )
          }
        />
      )}
    </div>
  )
}

const GROUP_LABEL: Record<AccountGroup, string> = {
  healthy: '正常',
  cooling: '冷却中',
  blocked: '待重新授权',
  other: '其他',
}

function actionLabel(kind: 'checkin' | 'refresh' | 'travel' | 'credits'): string {
  switch (kind) {
    case 'checkin':
      return '签到'
    case 'refresh':
      return '刷新 Token'
    case 'travel':
      return '猫猫旅行'
    default:
      return '查询积分'
  }
}

/** AccountDetail 账号详情抽屉：首载只读本地数据，实时积分需用户手动触发。 */
function AccountDetail({
  uid,
  writeDisabled,
  onClose,
  onEditAlias,
  onExport,
  onReauth,
}: {
  uid: string
  writeDisabled: boolean
  onClose: () => void
  onEditAlias: (a: Account) => void
  onExport: (a: Account) => void
  onReauth: (a: Account) => void
}) {
  const [profile, setProfile] = useState<AccountProfile | null>(null)
  const [loading, setLoading] = useState(true)
  const [upstreamBusy, setUpstreamBusy] = useState(false)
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

  const loadUpstream = async () => {
    setUpstreamBusy(true)
    setUpstreamProblem(null)
    try {
      const full = await api.account(uid)
      if (full.upstream_error) {
        setProfile((prev) => (prev ? { ...prev, account: full.account ?? prev.account } : full))
        setUpstreamState('failed')
        setUpstreamProblem(full.upstream_error)
        return
      }

      const missing: string[] = []
      if (full.credits_error || !full.credits) missing.push('积分')
      if (!full.travel_unsupported) {
        if (full.buddy_error || full.buddy === undefined) missing.push('猫档案')
        if (full.travel_error || full.travel === undefined) missing.push('旅行状态')
      }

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
  const s = a ? statusInfo(a) : null
  const locked = Boolean(a && (a.reauth_required || a.status === 'reauth_required')) || s?.action === 'reauth'

  return (
    <Modal
      title={`账号详情 · ${a ? displayName(a) : uid.slice(0, 8)}`}
      onClose={onClose}
      wide
      variant="drawer"
      footer={
        <>
          <button
            type="button"
            className="btn"
            disabled={!a?.has_file}
            onClick={() => a && onExport(a)}
            title={a?.has_file ? '导出完整凭证 JSON，可在另一台用「导入凭证」恢复' : '该账号没有本地凭证文件，无可导出内容'}
          >
            导出凭证
          </button>
          <button type="button" className="btn" onClick={onClose}>
            关闭
          </button>
        </>
      }
    >
      {loading && <Spinner label="正在读取本地凭证…" />}
      {error && <Alert kind="error">{error}</Alert>}
      {s?.action === 'reauth' && a && (
        <Alert kind="error" title="该账号已停止调用">
          {s.hint || '上游已拒绝该账号的登录会话。'}
          <div className="desc-inline">
            <button
              type="button"
              className="btn btn-sm btn-primary"
              onClick={() => onReauth(a)}
              disabled={writeDisabled}
            >
              用同一账号重新授权
            </button>
            <span className="text-faint"> 别名与本地设置会保留。</span>
          </div>
        </Alert>
      )}
      {upstreamState === 'failed' && (
        <Alert kind="error">
          上游实时数据查询失败{upstreamProblem ? `：${upstreamProblem}` : ''}。下面的本地信息仍然可用。
        </Alert>
      )}
      {upstreamState === 'partial' && (
        <Alert kind="warn">
          上游部分数据没取到（{upstreamProblem}）。展示的是缓存值或空状态，本地操作不受影响。
        </Alert>
      )}
      {locked ? (
        // 被上游锁定时查实时数据必然失败：不展示「查询/重新查询」入口，只保留本地信息与恢复动作。
        <div className="alert alert-info upstream-prompt">
          <span>该账号正在等待重新授权，上游接口会拒绝查询。下面展示的是本地凭证与缓存数据。</span>
        </div>
      ) : (
        <>
          {!loading && upstreamState === 'idle' && !upstreamBusy && (
            <div className="alert alert-info upstream-prompt">
              <span>积分与猫档案来自上游实时接口，打开详情不会自动查询，下面的本地信息已经可用。</span>
              <button type="button" className="btn btn-sm" onClick={() => void loadUpstream()}>
                查询实时数据
              </button>
            </div>
          )}
          {upstreamBusy && (
            <div className="text-faint detail-loading">
              <Spinner /> 正在向上游查询实时积分，本地信息已可查看。
            </div>
          )}
          {upstreamState !== 'idle' && !upstreamBusy && (
            <div className="upstream-prompt detail-retry">
              {upstreamState === 'ok' && <span className="hint text-faint">实时数据已更新。</span>}
              <button type="button" className="btn btn-sm btn-ghost" onClick={() => void loadUpstream()}>
                重新查询
              </button>
            </div>
          )}
        </>
      )}

      {a && (
        <>
          <div className="detail-stats">
            <div className="detail-stat">
              <div className="micro-label">剩余积分</div>
              <div className="detail-value">
                {profile?.credits ? fmtNum(profile.credits.remain) : fmtNum(a.live_credits ?? a.credits)}
              </div>
              <div className="detail-sub">
                {profile?.credits
                  ? `总量 ${fmtNum(profile.credits.size)}`
                  : profile?.credits_error
                    ? '查询失败（显示缓存值）'
                    : upstreamState === 'idle'
                      ? '列表缓存值'
                      : '未查询到'}
              </div>
            </div>
            <div className="detail-stat">
              <div className="micro-label">累计成功</div>
              <div className="detail-value text-ok">{fmtNum(a.success_count)}</div>
              <div className="detail-sub">失败 {fmtNum(a.err_total)}</div>
            </div>
            <div className="detail-stat">
              <div className="micro-label">在途请求</div>
              <div className="detail-value">{a.in_flight}</div>
              <div className="detail-sub">熔断计数 {a.breaker_fails}</div>
            </div>
            <div className="detail-stat">
              <div className="micro-label">猫猫旅行</div>
              <div className="detail-value detail-value-sm">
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
              <div className="detail-sub">
                {profile?.travel
                  ? `状态 ${profile.travel.state}${profile.travel.daily_limit_reached ? '（今日已派出）' : ''}`
                  : profile?.travel_unsupported
                    ? '无成长中心接口'
                    : '—'}
              </div>
            </div>
          </div>

          <dl className="kv">
            <dt>UID</dt>
            <dd className="mono">{a.uid}</dd>
            <dt>别名</dt>
            <dd>
              {a.alias ? <span>{a.alias}</span> : <span className="text-faint">未设置（显示上游昵称）</span>}{' '}
              <button
                type="button"
                className="btn btn-ghost btn-sm inline-action"
                onClick={() => onEditAlias(a)}
                disabled={writeDisabled || !a.has_file}
                title={
                  writeDisabled ? '只读模式，无法修改别名' : a.has_file ? '编辑本地别名' : '该账号没有本地凭证文件，无法保存别名'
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
            <dd>{a.has_refresh_token ? '存在' : '缺失（无法自动续期，需重新授权）'}</dd>
            <dt>网关状态</dt>
            <dd>
              <StatusBadge account={a} />
              {a.reason && <span className="text-faint"> · {s?.hint || a.reason}</span>}
            </dd>
            {a.reauth_required && (
              <>
                <dt>授权失效</dt>
                <dd>
                  {a.auth_error_code ? <span className="mono">错误码 {a.auth_error_code}</span> : '上游拒绝会话'}
                  {a.auth_error_at && <span className="text-faint"> · {fmtISO(a.auth_error_at)}</span>}
                </dd>
              </>
            )}
            {a.cooling && (
              <>
                <dt>冷却剩余</dt>
                <dd>{a.cool_remaining_sec ? fmtCountdown(a.cool_remaining_sec) : '—'}</dd>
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
      onClose={onClose}
      dismissable={!busy}
      footer={
        <>
          <button type="button" className="btn" onClick={onClose} disabled={busy}>
            {done ? '完成' : '取消'}
          </button>
          <button
            type="button"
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
          别名只写在这台机器的凭证文件里，刷新 token 与重新授权都不会被上游昵称覆盖；搜索框可以直接搜别名。
        </div>
      </div>
      <div className="muted-box">
        <div>UID：{target.uid}</div>
        <div>上游昵称：{target.nickname || '—'}</div>
        <div>当前别名：{saved || '（未设置）'}</div>
      </div>
      <div className="page-actions alias-footer">
        <button
          type="button"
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
function ExportDialog({ target, onClose }: { target: Account; onClose: () => void }) {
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
      window.setTimeout(() => URL.revokeObjectURL(href), 1000)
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
      onClose={onClose}
      dismissable={!busy}
      footer={
        <>
          <button type="button" className="btn" onClick={onClose} disabled={busy}>
            {done ? '完成' : '取消'}
          </button>
          <button
            type="button"
            className="btn btn-primary"
            onClick={() => void download()}
            disabled={busy || !target.has_file}
          >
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
      {!target.has_file && <div className="desc text-danger">该账号没有本地凭证文件，无法导出。</div>}
    </Modal>
  )
}

/** ImportDialog 导入凭证：可直接选本地 JSON 文件，也可以粘贴。 */
function ImportDialog({ onClose, onDone }: { onClose: () => void; onDone: (msg: string) => void }) {
  const [raw, setRaw] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [fileName, setFileName] = useState<string | null>(null)
  const [fileNote, setFileNote] = useState<string | null>(null)
  const [fromFile, setFromFile] = useState(false)
  const fileRef = useRef<HTMLInputElement>(null)

  const pickFile = async (file: File | undefined) => {
    if (!file) return
    setError(null)
    setFileNote(null)
    setFileName(file.name)
    if (file.size > 256 * 1024) {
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
      onClose={onClose}
      wide
      dismissable={!busy}
      footer={
        <>
          <button type="button" className="btn" onClick={onClose} disabled={busy}>
            取消
          </button>
          <button type="button" className="btn btn-primary" onClick={() => void submit()} disabled={busy || !raw.trim()}>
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
            e.target.value = ''
          }}
        />
        <div className="desc">
          选择从另一台机器用「导出凭证」下载的文件，或 auths/workbuddy-*.json。读取后内容会填到下面的输入框，可以先核对再导入。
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
            setFromFile(false)
          }}
          placeholder={`支持两种格式：

1) workbuddy2api / 插件的嵌套格式（推荐）：
{
  "account": { "uid": "...", "enterpriseId": "", "nickname": "..." },
  "auth": { "accessToken": "...", "refreshToken": "...", "expiresAt": 1794289203, "domain": "copilot.tencent.com" }
}

2) 扁平格式：
{ "accessToken": "...", "refreshToken": "...", "uid": "...", "nickname": "..." }`}
        />
      </div>
      <div className="desc">
        导入后立即写入并热加载到账号池，<strong>无需重启</strong>。若无 refreshToken，该账号在 token 过期后必须重新登录。
      </div>
    </Modal>
  )
}
