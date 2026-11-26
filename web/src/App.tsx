// App.tsx 应用外壳：会话门禁 + 侧边导航（桌面）/底部标签栏（移动）+ 路由。
//
// 会话模型（这是本次改版的关键行为）：
//   checking  首屏正在询问 /api/session
//   offline   从未成功连上后端 —— 显示「无法连接」，绝不是登录框
//   signedout 后端明确回答「未登录」
//   ok        已登录，正常使用
//   expired   曾经登录、现在会话失效：Shell 保持挂载、路由与草稿都不动，
//             只叠加一个可关闭的重新登录面板；关闭面板时仍保留「重新登录」入口。
import { useCallback, useEffect, useRef, useState } from 'react'
import {
  NavLink,
  Navigate,
  Route,
  Routes,
  useLocation,
  useNavigate,
} from 'react-router-dom'
import { api, ApiError, setUnauthorizedHandler } from './api'
import type { SessionInfo } from './types'
import { Badge, Menu, Spinner, useFocusTrap } from './ui'
import { useNotify } from './notify'
import { SessionGateContext } from './session'
import Login from './pages/Login'
import Dashboard from './pages/Dashboard'
import StatsPage from './pages/StatsPage'
import Accounts from './pages/Accounts'
import LoginWizard from './pages/LoginWizard'
import Playground from './pages/Playground'
import ConfigPage from './pages/ConfigPage'
import System from './pages/System'

interface NavItem {
  to: string
  label: string
  icon: string
  end?: boolean
  /** 桌面侧栏分组。 */
  group: 'monitor' | 'account' | 'settings'
  /** 出现在移动端底部标签栏。 */
  primary?: boolean
}

const NAV: NavItem[] = [
  { to: '/', label: '仪表盘', icon: '◉', end: true, group: 'monitor', primary: true },
  { to: '/accounts', label: '账号', icon: '◎', group: 'account', primary: true },
  { to: '/stats', label: '统计', icon: '▤', group: 'monitor', primary: true },
  { to: '/login', label: '添加账号', icon: '＋', group: 'account' },
  { to: '/playground', label: '聊天测试', icon: '▷', group: 'monitor' },
  { to: '/config', label: '网关配置', icon: '⚙', group: 'settings', primary: true },
  { to: '/system', label: '系统', icon: '⛭', group: 'settings' },
]

const GROUPS: { key: NavItem['group']; label: string }[] = [
  { key: 'monitor', label: '监控' },
  { key: 'account', label: '账号' },
  { key: 'settings', label: '设置' },
]

type Gate = 'checking' | 'offline' | 'signedout' | 'ok' | 'expired'

const EMPTY_SESSION: SessionInfo = {
  authenticated: false,
  username: '',
  read_only: false,
  dangerous_ops: false,
  using_default_password: false,
  gateway_url: '',
}

export default function App() {
  const [session, setSession] = useState<SessionInfo | null>(null)
  const [gate, setGate] = useState<Gate>('checking')
  const [bootError, setBootError] = useState<string | null>(null)
  const [connError, setConnError] = useState<string | null>(null)
  const [promptOpen, setPromptOpen] = useState(false)
  /** 曾经成功进入过控制台：用来区分「没登录」与「登录过期」。 */
  const enteredRef = useRef(false)
  const gateRef = useRef<Gate>('checking')
  gateRef.current = gate
  const navigate = useNavigate()
  const notify = useNotify()

  /** applySession 把 /api/session 的结果落到状态机。 */
  const applySession = useCallback((s: SessionInfo, opts?: { openPrompt?: boolean }) => {
    setSession(s)
    if (s.authenticated) {
      enteredRef.current = true
      setGate('ok')
      setPromptOpen(false)
      return
    }
    if (enteredRef.current) {
      // 会话失效：保持 Shell 与当前路由，只叠加面板。
      setGate('expired')
      if (opts?.openPrompt !== false) setPromptOpen(true)
      return
    }
    setGate('signedout')
  }, [])

  const checkSession = useCallback(
    async (opts?: { openPrompt?: boolean }) => {
      try {
        const s = await api.session()
        setBootError(null)
        setConnError(null)
        applySession(s, opts)
        return s
      } catch (err) {
        const msg = err instanceof ApiError ? err.message : '无法连接到控制台服务'
        setConnError(msg)
        // 关键：已经在控制台里时，一次会话校验失败不能把用户踢回「无法连接」整页，
        // 否则草稿与表单会随着 Shell 卸载一起消失。这里只挂一条可重试的横幅。
        if (!enteredRef.current) {
          setBootError(msg)
          setGate('offline')
        }
        return null
      }
    },
    [applySession],
  )

  useEffect(() => {
    void checkSession()
  }, [checkSession])

  // 任何控制台接口返回规范化 401 时进入「会话过期」：保留当前路由与表单内容。
  useEffect(() => {
    setUnauthorizedHandler(() => {
      enteredRef.current = true
      setSession((prev) => (prev ? { ...prev, authenticated: false } : prev))
      setGate((prev) => (prev === 'signedout' || prev === 'offline' ? prev : 'expired'))
      setPromptOpen(true)
    })
  }, [])

  const handleLoggedOut = useCallback(async () => {
    await api.logout().catch(() => undefined)
    enteredRef.current = false
    setGate('signedout')
    setPromptOpen(false)
    setConnError(null)
    setSession((s) => (s ? { ...s, authenticated: false, username: '' } : s))
    notify.info('已退出登录')
    navigate('/')
  }, [navigate, notify])

  /**
   * handleRelogin 在「会话过期」面板里重新登录。
   * 失败时只把错误抛给面板，绝不卸载 Shell；成功后再确认一次 /api/session。
   */
  const handleRelogin = useCallback(
    async (username: string, password: string) => {
      await api.login(username, password)
      const s = await checkSession({ openPrompt: false })
      if (!s) {
        // 登录已提交，但会话校验没拿到响应：很可能是网络/反向代理问题。
        // 不卸载 Shell，也不谎报成功。
        throw new ApiError(0, '登录已提交，但无法确认会话状态（网络或反向代理异常），请重试')
      }
      if (!s.authenticated) {
        throw new ApiError(401, '登录接口返回成功，但会话仍未生效（请检查反向代理是否透传 Cookie）')
      }
      setConnError(null)
      notify.ok('已重新登录，仍停留在当前页面', { key: 'relogin' })
      return s
    },
    [checkSession, notify],
  )

  if (gate === 'checking') {
    return (
      <div className="boot-screen">
        <Spinner label="正在连接控制台服务…" />
      </div>
    )
  }

  if (gate === 'offline') {
    return (
      <BootError
        detail={bootError}
        onRetry={() => {
          setGate('checking')
          void checkSession()
        }}
      />
    )
  }

  if (gate === 'signedout') {
    return (
      <Login
        info={session}
        onSuccess={async () => {
          const s = await checkSession({ openPrompt: false })
          if (!s?.authenticated) {
            throw new ApiError(401, '登录接口返回成功，但会话仍未生效（请检查反向代理是否透传 Cookie）')
          }
          return s
        }}
      />
    )
  }

  const shellSession = session ?? EMPTY_SESSION
  const suspended = gate === 'expired'

  return (
    <SessionGateContext.Provider value={{ suspended, reopen: () => setPromptOpen(true) }}>
      <Shell
        session={shellSession}
        onLogout={handleLoggedOut}
        onSessionRefresh={() => checkSession({ openPrompt: false })}
        suspended={suspended}
        connError={connError}
        onRetryConnection={() => void checkSession({ openPrompt: false })}
        onReopenLogin={() => setPromptOpen(true)}
      />
      {suspended && promptOpen && (
        <SessionExpired
          onRelogin={handleRelogin}
          onClose={() => {
            // 「稍后处理」只关闭面板：路由、草稿、已加载的数据全部保留。
            // 页面顶部的过期横幅仍在，并提供「重新登录」入口。
            setPromptOpen(false)
            notify.info('已暂时关闭重新登录面板', {
              key: 'session-postponed',
              detail: '当前页面内容仍在；提交操作会失败，可从顶部横幅重新登录',
            })
          }}
        />
      )}
    </SessionGateContext.Provider>
  )
}

/** BootError 连不上服务时的界面：给出重试与可自查的线索，而不是空白登录框。 */
function BootError({ detail, onRetry }: { detail: string | null; onRetry: () => void }) {
  const [busy, setBusy] = useState(false)
  return (
    <div className="boot-screen">
      <div className="boot-card" role="alert">
        <div className="boot-mark" aria-hidden="true">
          !
        </div>
        <h1>无法连接控制台服务</h1>
        <p className="text-dim">
          请求 <span className="mono">/api/session</span> 失败。这通常意味着后端进程没有启动、端口不对，
          或者反向代理没有把请求转发过来 —— 与「未登录」不是同一件事。
        </p>
        {detail && <div className="muted-box">{detail}</div>}
        <div className="page-actions">
          <button
            type="button"
            className="btn btn-primary"
            disabled={busy}
            onClick={() => {
              setBusy(true)
              onRetry()
              window.setTimeout(() => setBusy(false), 1200)
            }}
          >
            {busy ? <Spinner /> : null} 重新连接
          </button>
          <button type="button" className="btn" onClick={() => window.location.reload()}>
            刷新页面
          </button>
        </div>
      </div>
    </div>
  )
}

/** SessionExpired 会话过期面板：覆盖在仍挂载的页面之上，关闭不会丢失已填内容。 */
function SessionExpired({
  onRelogin,
  onClose,
}: {
  onRelogin: (username: string, password: string) => Promise<SessionInfo | null>
  onClose: () => void
}) {
  const [username, setUsername] = useState('admin')
  const [password, setPassword] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const ref = useFocusTrap(true, () => undefined)

  const submit = async (e: React.FormEvent) => {
    e.preventDefault()
    setError(null)
    setBusy(true)
    try {
      await onRelogin(username, password)
    } catch (err) {
      // 校验失败（口令错、网络抖动、代理没透传 Cookie）都留在面板里，页面草稿不动。
      setError(err instanceof ApiError ? err.message : '登录失败，请稍后重试')
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="modal-backdrop session-overlay">
      <div
        className="modal session-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="session-expired-title"
        ref={ref}
        tabIndex={-1}
      >
        <div className="modal-head">
          <h2 id="session-expired-title">会话已过期</h2>
        </div>
        <div className="modal-body">
          <p className="text-dim session-copy">
            你的登录状态已失效。重新登录后会停在当前页面，已填写的表单内容不会丢失。
          </p>
          {error && <div className="alert alert-error">{error}</div>}
          <form onSubmit={submit}>
            <div className="field">
              <label htmlFor="relogin-user">用户名</label>
              <input
                id="relogin-user"
                type="text"
                value={username}
                autoComplete="username"
                onChange={(e) => setUsername(e.target.value)}
              />
            </div>
            <div className="field">
              <label htmlFor="relogin-pass">密码</label>
              <input
                id="relogin-pass"
                type="password"
                value={password}
                autoComplete="current-password"
                autoFocus
                onChange={(e) => setPassword(e.target.value)}
              />
            </div>
            <div className="page-actions">
              <button type="submit" className="btn btn-primary" disabled={busy}>
                {busy ? <Spinner /> : null} 重新登录
              </button>
              <button type="button" className="btn btn-ghost" onClick={onClose} disabled={busy}>
                稍后处理
              </button>
            </div>
          </form>
        </div>
      </div>
    </div>
  )
}

function Shell({
  session,
  onLogout,
  onSessionRefresh,
  suspended,
  connError,
  onRetryConnection,
  onReopenLogin,
}: {
  session: SessionInfo
  onLogout: () => void
  onSessionRefresh: () => Promise<SessionInfo | null>
  suspended?: boolean
  connError?: string | null
  onRetryConnection?: () => void
  onReopenLogin?: () => void
}) {
  const location = useLocation()
  const navigate = useNavigate()
  const notify = useNotify()
  const warnings: string[] = []
  if (session.using_default_password) {
    warnings.push('面板正在使用默认口令（admin / workbuddy），建议在服务端配置中修改 ui.password')
  }
  if (session.read_only) {
    warnings.push('服务端处于只读模式：登录、签到、改配置等写操作全部禁用')
  }

  const moreNav = NAV.filter((n) => !n.primary)
  const primaryNav = NAV.filter((n) => n.primary)
  const pageTitle = NAV.find((n) =>
    n.end ? location.pathname === n.to : location.pathname.startsWith(n.to),
  )?.label

  return (
    <div className="app">
      <a className="skip-link" href="#main-content">
        跳到主要内容
      </a>

      <aside className="sidebar" aria-label="主导航">
        <div className="brand">
          <div className="brand-dot" aria-hidden="true">
            WB
          </div>
          <div className="brand-text">
            <strong>WorkBuddy 控制台</strong>
            <span>workbuddy2api 网关</span>
          </div>
        </div>
        <nav className="nav">
          {GROUPS.map((g) => {
            const items = NAV.filter((n) => n.group === g.key)
            if (items.length === 0) return null
            return (
              <div className="nav-group" key={g.key}>
                <div className="nav-group-label">{g.label}</div>
                {items.map((item) => (
                  <NavLink
                    key={item.to}
                    to={item.to}
                    end={item.end}
                    className={({ isActive }) => `nav-item ${isActive ? 'active' : ''}`}
                  >
                    <span className="nav-icon" aria-hidden="true">
                      {item.icon}
                    </span>
                    {item.label}
                  </NavLink>
                ))}
              </div>
            )
          })}
        </nav>
        <div className="nav-spacer" />
        <div className="nav-foot">
          <div className="nav-meta">
            <span className="text-faint">网关</span>
            <span className="mono">{session.gateway_url || '—'}</span>
          </div>
          <div className="nav-meta">
            <span className="text-faint">登录身份</span>
            <span>
              {session.username || '—'}
              {session.read_only && (
                <Badge tone="warn">
                  只读
                </Badge>
              )}
            </span>
          </div>
          <button type="button" className="btn btn-sm btn-block" onClick={onLogout}>
            退出登录
          </button>
        </div>
      </aside>

      {/* 移动端顶部上下文条：身份、只读、更多入口都在这里，不再依赖被隐藏的侧栏。 */}
      <header className="mobile-bar">
        <div className="mobile-title">
          <span className="brand-dot brand-dot-sm" aria-hidden="true">
            WB
          </span>
          <span>{pageTitle || '控制台'}</span>
          {session.read_only && (
            <Badge tone="warn">
              只读
            </Badge>
          )}
        </div>
        <Menu
          label="⋯"
          ariaLabel="更多菜单"
          title="更多"
          align="end"
          items={[
            ...moreNav.map((n) => ({
              key: n.to,
              label: n.label,
              onSelect: () => navigate(n.to),
            })),
            {
              key: 'logout',
              label: '退出登录',
              danger: true,
              onSelect: onLogout,
            },
          ]}
        />
      </header>

      <main className="main" id="main-content" tabIndex={-1}>
        {suspended && (
          <div className="banner banner-danger" role="status">
            <span>
              登录已过期，当前页面内容仍保留。提交操作会失败。
              {onReopenLogin && (
                <button type="button" className="btn btn-sm btn-primary banner-action" onClick={onReopenLogin}>
                  重新登录
                </button>
              )}
            </span>
          </div>
        )}
        {connError && !suspended && (
          <div className="banner banner-warn" role="status">
            <span>与服务的连接中断：{connError}</span>
            {onRetryConnection && (
              <button type="button" className="btn btn-sm banner-action" onClick={onRetryConnection}>
                重试连接
              </button>
            )}
          </div>
        )}
        {warnings.map((w) => (
          <div className="banner banner-warn" key={w} role="status">
            <span>{w}</span>
            {w.includes('默认口令') && (
              <button
                type="button"
                className="btn btn-sm btn-ghost banner-action"
                onClick={() => notify.info('在「系统 → 修改密码」里可以更换口令（需服务端配置 credentials_file）')}
              >
                如何处理
              </button>
            )}
          </div>
        ))}
        <Routes>
          <Route path="/" element={<Dashboard />} />
          <Route path="/accounts" element={<Accounts session={session} />} />
          <Route path="/stats" element={<StatsPage session={session} />} />
          <Route path="/login" element={<LoginWizard session={session} onDone={onSessionRefresh} />} />
          <Route path="/playground" element={<Playground />} />
          <Route path="/config" element={<ConfigPage session={session} />} />
          <Route path="/system" element={<System session={session} onSessionRefresh={onSessionRefresh} />} />
          <Route path="*" element={<Navigate to="/" replace />} />
        </Routes>
      </main>

      <nav className="tabbar" aria-label="底部导航">
        {primaryNav.map((item) => (
          <NavLink
            key={item.to}
            to={item.to}
            end={item.end}
            className={({ isActive }) => `tab ${isActive ? 'active' : ''}`}
          >
            <span className="tab-icon" aria-hidden="true">
              {item.icon}
            </span>
            <span className="tab-label">{item.label}</span>
          </NavLink>
        ))}
        <Menu
          label={
            <span className="tab-inner">
              <span className="tab-icon" aria-hidden="true">
                ⋯
              </span>
              <span className="tab-label">更多</span>
            </span>
          }
          ariaLabel="更多页面"
          title="更多"
          align="end"
          variant="button"
          items={[
            ...moreNav.map((n) => ({
              key: n.to,
              label: n.label,
              onSelect: () => navigate(n.to),
            })),
            { key: 'logout', label: '退出登录', danger: true, onSelect: onLogout },
          ]}
        />
      </nav>
    </div>
  )
}
