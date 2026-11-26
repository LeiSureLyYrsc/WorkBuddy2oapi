// Login.tsx 面板首次登录页：只在「后端明确回答未登录」时出现。
// 连不上后端由 App 的 BootError 负责，会话过期由 SessionExpired 面板负责，三者不混用。
import { useState } from 'react'
import { api, ApiError } from '../api'
import type { SessionInfo } from '../types'
import { Alert, Spinner } from '../ui'

export default function Login({
  info,
  onSuccess,
}: {
  info: SessionInfo | null
  onSuccess: () => Promise<SessionInfo | null>
}) {
  const [username, setUsername] = useState(info?.username || 'admin')
  const [password, setPassword] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const submit = async (e: React.FormEvent) => {
    e.preventDefault()
    setError(null)
    setBusy(true)
    try {
      await api.login(username, password)
      await onSuccess()
    } catch (err) {
      setError(err instanceof ApiError ? err.message : '登录失败，请稍后重试')
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="login-wrap">
      <div className="login-card">
        <div className="login-logo" aria-hidden="true">
          WB
        </div>
        <h1>WorkBuddy 控制台</h1>
        <div className="sub">workbuddy2api 网关管理面板</div>

        {error && <Alert kind="error">{error}</Alert>}

        <form onSubmit={submit}>
          <div className="field">
            <label htmlFor="login-username">用户名</label>
            <input
              id="login-username"
              type="text"
              value={username}
              autoComplete="username"
              onChange={(e) => setUsername(e.target.value)}
              autoFocus
            />
          </div>
          <div className="field">
            <label htmlFor="login-password">密码</label>
            <input
              id="login-password"
              type="password"
              value={password}
              autoComplete="current-password"
              onChange={(e) => setPassword(e.target.value)}
            />
          </div>
          <button
            type="submit"
            className="btn btn-primary"
            style={{ width: '100%', justifyContent: 'center' }}
            disabled={busy}
          >
            {busy ? <Spinner /> : null}
            登录
          </button>
        </form>

        {info?.using_default_password && (
          <div className="alert alert-info login-hint">
            <span className="alert-icon" aria-hidden="true">
              ℹ️
            </span>
            <div className="alert-body">
              当前使用默认口令 <span className="mono">admin / workbuddy</span>。首次登录后请在服务端配置
              <span className="mono"> console.username / console.password</span>，或设置环境变量
              <span className="mono"> WBGUI_PASSWORD</span>。
            </div>
          </div>
        )}
      </div>
    </div>
  )
}
