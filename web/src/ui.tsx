// ui.tsx 通用展示组件与格式化工具。
//
// 约定：这里的组件只负责「长什么样」与可访问性；业务状态到文案的映射集中在
// statusInfo / reasonText，避免每个页面各写一套判断。

import React, { useEffect, useId, useRef, useState } from 'react'

/** 把 Unix 秒格式化为本地时间字符串。 */
export function fmtTime(sec?: number): string {
  if (!sec || sec <= 0) return '—'
  const d = new Date(sec * 1000)
  const now = Date.now()
  const diff = d.getTime() - now
  const abs = Math.abs(diff)
  let rel = ''
  if (abs < 60_000) rel = diff > 0 ? '即将' : '刚刚'
  else if (abs < 3_600_000) rel = diff > 0 ? `${Math.round(abs / 60_000)} 分钟后` : `${Math.round(abs / 60_000)} 分钟前`
  else if (abs < 86_400_000) rel = diff > 0 ? `${Math.round(abs / 3_600_000)} 小时后` : `${Math.round(abs / 3_600_000)} 小时前`
  else rel = diff > 0 ? `${Math.round(abs / 86_400_000)} 天后` : `${Math.round(abs / 86_400_000)} 天前`
  return `${d.toLocaleString('zh-CN', { hour12: false })}（${rel}）`
}

/** 把 ISO 时间字符串格式化为本地时间（相对时间优先）。 */
export function fmtISO(iso?: string): string {
  if (!iso) return '—'
  const t = Date.parse(iso)
  if (!t || t <= 0) return '—'
  // Go 的零值时间（0001-01-01）按「无记录」处理。
  if (new Date(t).getFullYear() < 1980) return '—'
  const d = new Date(t)
  const diff = Date.now() - t
  if (diff < 0) return d.toLocaleString('zh-CN', { hour12: false })
  if (diff < 60_000) return '刚刚'
  if (diff < 3_600_000) return `${Math.round(diff / 60_000)} 分钟前`
  if (diff < 86_400_000) return `${Math.round(diff / 3_600_000)} 小时前`
  if (diff < 30 * 86_400_000) return `${Math.round(diff / 86_400_000)} 天前`
  return d.toLocaleString('zh-CN', { hour12: false })
}

/** 格式化秒数为「1h 23m 45s」。 */
export function fmtDuration(sec?: number): string {
  if (sec === undefined || sec === null || sec <= 0) return '—'
  const h = Math.floor(sec / 3600)
  const m = Math.floor((sec % 3600) / 60)
  const s = Math.floor(sec % 60)
  if (h > 0) return `${h}小时${m}分`
  if (m > 0) return `${m}分${s}秒`
  return `${s}秒`
}

/** 倒计时紧凑格式：h:mm:ss 或 mm:ss。 */
export function fmtCountdown(sec?: number): string {
  if (sec === undefined || sec === null || sec <= 0) return '—'
  const h = Math.floor(sec / 3600)
  const m = Math.floor((sec % 3600) / 60)
  const s = Math.floor(sec % 60)
  const p = (n: number) => String(n).padStart(2, '0')
  return h > 0 ? `${h}:${p(m)}:${p(s)}` : `${m}:${p(s)}`
}

/** 千分位数字。 */
export function fmtNum(n?: number): string {
  if (n === undefined || n === null) return '—'
  return n.toLocaleString('en-US')
}

/** uid 缩写展示。 */
export function shortUID(uid: string): string {
  return uid.length > 8 ? uid.slice(0, 8) : uid
}

/** 账号展示名：本地别名优先，其次上游昵称，最后 uid 前缀。 */
export function displayName(a: { alias?: string; nickname?: string; uid: string }): string {
  return a.alias || a.nickname || shortUID(a.uid)
}

// ── 状态模型 ───────────────────────────────────────────────────────────

export type Tone = 'ok' | 'warn' | 'danger' | 'idle' | 'dim'

export interface AccountLike {
  status: string
  reauth_required?: boolean
  cooling?: boolean
  cool_kind?: string
  cool_remaining_sec?: number
  expired?: boolean
  needs_refresh?: boolean
  disabled?: boolean
  reason?: string
}

export interface StatusView {
  tone: Tone
  /** 视图上的短标签（状态列、徽章）。 */
  label: string
  /** 补充说明，只有存在时才展示（倒计时、原因、下一步）。 */
  hint?: string
  /** 主操作：需要用户处理时给出。 */
  action?: 'reauth' | 'refresh' | 'import'
}

/** 把后端内部原因翻成用户能看懂的话；未知原因不编造细节。 */
export function reasonText(reason?: string): string {
  const r = (reason || '').trim()
  if (!r) return ''
  const low = r.toLowerCase()
  if (low.includes('12153') || low.includes('session dead') || low.includes('offline user session')) {
    return '登录会话已失效，上游拒绝继续调用'
  }
  if (low.includes('refresh session dead') || low.includes('refresh token')) {
    return '登录凭证已过期，无法自动续期'
  }
  if (low.includes('balance') || low.includes('credit') || r.includes('余额')) {
    return '账号积分不足'
  }
  // 其余内部英文常量不直接抛给用户；保留原始信息到 title 属性。
  if (/^[a-z0-9 _.:-]+$/i.test(r) && /[a-z]/i.test(r)) return '账号已被暂停调用，可尝试重新授权'
  return r
}

/** 状态 → 颜色/文案/下一步动作。数据来源只有后端字段，不推断额外状态。 */
export function statusInfo(a: AccountLike): StatusView {
  // 只有后端明确标记 reauth_required 才给「重新授权」。
  // 普通的 disabled（可能是管理员停用、余额、风控等）不在前端承诺能靠重新授权恢复；
  // 缺失凭证应引导去导入/重新添加，而不是发起针对该 uid 的定向授权。
  if (a.status === 'reauth_required' || a.reauth_required) {
    return {
      tone: 'danger',
      label: '待重新授权',
      hint: reasonText(a.reason) || '上游已停止该账号的调用',
      action: 'reauth',
    }
  }
  switch (a.status) {
    case 'healthy':
      return { tone: 'ok', label: '正常' }
    case 'cooling': {
      const hard = a.cool_kind === 'hard_credit'
      return {
        tone: 'warn',
        label: hard ? '余额不足' : '冷却中',
        hint: a.cool_remaining_sec
          ? `${hard ? '次日 04:00 恢复' : '限流退避'} · 剩 ${fmtCountdown(a.cool_remaining_sec)}`
          : undefined,
      }
    }
    case 'disabled':
      return {
        tone: 'danger',
        label: '已停用',
        hint: reasonText(a.reason) || '账号已被暂停调用',
      }
    case 'token_expired':
      return { tone: 'danger', label: '令牌已过期', hint: '刷新令牌或重新授权', action: 'refresh' }
    case 'gateway_unreachable':
      return { tone: 'dim', label: '网关不可达', hint: '运行态未知，仅显示磁盘凭证' }
    case 'missing_credential':
      return { tone: 'warn', label: '凭证缺失', hint: '没有本地凭证文件，需要导入或重新添加', action: 'import' }
    default:
      return { tone: 'dim', label: '未加载', hint: '不在网关账号池中' }
  }
}

/** 冷却原因的中文说明。 */
export function coolKindText(kind?: string): string {
  switch (kind) {
    case 'hard_credit':
      return '余额不足'
    case 'soft_rate':
      return '被限流'
    default:
      return '冷却'
  }
}

/** 账号主状态分组，用于健康条与筛选。 */
export type AccountGroup = 'healthy' | 'cooling' | 'blocked' | 'other'

export function accountGroup(a: AccountLike): AccountGroup {
  if (a.status === 'reauth_required' || a.reauth_required) return 'blocked'
  if (a.status === 'healthy') return 'healthy'
  if (a.status === 'cooling') return 'cooling'
  return 'other'
}

// ── 基础组件 ───────────────────────────────────────────────────────────

export function Badge({
  cls,
  tone,
  children,
  title,
}: {
  cls?: string
  tone?: Tone
  children: React.ReactNode
  title?: string
}) {
  const klass = tone ? `badge badge-${tone}` : `badge ${cls || 'badge-dim'}`
  return (
    <span className={klass} title={title}>
      <span className="badge-dot" aria-hidden="true" />
      {children}
    </span>
  )
}

/** StatusBadge 账号状态徽章：统一走 statusInfo，避免页面各写一套。 */
export function StatusBadge({ account, showHint }: { account: AccountLike & { reason?: string }; showHint?: boolean }) {
  const s = statusInfo(account)
  return (
    <span className="status-cell">
      <Badge tone={s.tone} title={account.reason || undefined}>
        {s.label}
      </Badge>
      {showHint && s.hint && <span className="status-hint">{s.hint}</span>}
    </span>
  )
}

export function Alert({
  kind,
  children,
  onClose,
  title,
}: {
  kind: 'error' | 'warn' | 'ok' | 'info'
  children: React.ReactNode
  onClose?: () => void
  title?: string
}) {
  const icon = { error: '⛔', warn: '⚠️', ok: '✅', info: 'ℹ️' }[kind]
  return (
    <div className={`alert alert-${kind}`} role={kind === 'error' ? 'alert' : undefined}>
      <span className="alert-icon" aria-hidden="true">
        {icon}
      </span>
      <div className="alert-body">
        {title && <div className="alert-title">{title}</div>}
        {children}
      </div>
      {onClose && (
        <button type="button" className="btn btn-ghost btn-sm" onClick={onClose} aria-label="关闭提示">
          ✕
        </button>
      )}
    </div>
  )
}

/* 焦点陷阱栈：同一时刻只让最上层对话框响应键盘与滚动锁。
 *
 * 为什么要栈：会话过期面板会盖在账号弹窗之上。若两层都监听 keydown，
 * Esc 会被处理两次、Tab 能在两层之间乱跳、body overflow 也会被来回改写。
 */
const trapStack: string[] = []
let trapSeq = 0
let scrollLocks = 0
let savedOverflow = ''

function lockScroll() {
  if (scrollLocks === 0) {
    savedOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
  }
  scrollLocks += 1
}

function unlockScroll() {
  scrollLocks = Math.max(0, scrollLocks - 1)
  if (scrollLocks === 0) document.body.style.overflow = savedOverflow
}

/** useFocusTrap 把 Tab 键限制在容器内，并在关闭时把焦点还给触发元素。 */
export function useFocusTrap(active: boolean, onClose: () => void) {
  const ref = useRef<HTMLDivElement>(null)
  const restoreRef = useRef<HTMLElement | null>(null)
  const idRef = useRef<string>('')
  if (!idRef.current) idRef.current = `trap-${++trapSeq}`

  // 关闭回调每次渲染都是新函数（例如 AliasDialog 依赖 busy/value）：
  // 存进 ref，effect 只依赖 active，避免打字时反复重设焦点与滚动锁。
  const closeRef = useRef(onClose)
  closeRef.current = onClose

  useEffect(() => {
    if (!active) return
    const id = idRef.current
    trapStack.push(id)
    lockScroll()
    restoreRef.current = document.activeElement as HTMLElement | null
    const node = ref.current

    const focusables = () =>
      Array.from(
        node?.querySelectorAll<HTMLElement>(
          'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
        ) ?? [],
      ).filter((el) => el.offsetParent !== null || el === document.activeElement)

    const first = focusables()[0]
    ;(first || node)?.focus()

    const onKey = (e: KeyboardEvent) => {
      // 只有栈顶对话框处理键盘；下层的弹窗保持挂载但被挂起。
      if (trapStack[trapStack.length - 1] !== id) return
      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopPropagation()
        closeRef.current()
        return
      }
      if (e.key !== 'Tab') return
      const list = focusables()
      if (list.length === 0) {
        e.preventDefault()
        node?.focus()
        return
      }
      // 全量接管 Tab：既不跑出本弹窗，也不会落进下层对话框。
      e.preventDefault()
      const idx = list.indexOf(document.activeElement as HTMLElement)
      const next = e.shiftKey
        ? idx <= 0
          ? list.length - 1
          : idx - 1
        : idx === -1 || idx === list.length - 1
          ? 0
          : idx + 1
      list[next]?.focus()
    }

    document.addEventListener('keydown', onKey, true)
    return () => {
      document.removeEventListener('keydown', onKey, true)
      const i = trapStack.lastIndexOf(id)
      if (i >= 0) trapStack.splice(i, 1)
      unlockScroll()
      restoreRef.current?.focus?.()
    }
  }, [active])

  return ref
}

/**
 * Modal 对话框。variant='drawer' 在桌面是右侧抽屉、移动端是全屏 sheet；
 * 默认在移动端变成底部 sheet。标题通过 aria-labelledby 成为可访问名称。
 */
export function Modal({
  title,
  onClose,
  children,
  wide,
  footer,
  variant,
  dismissable = true,
}: {
  title: string
  onClose: () => void
  children: React.ReactNode
  wide?: boolean
  footer?: React.ReactNode
  variant?: 'drawer'
  dismissable?: boolean
}) {
  const titleId = useId()
  const ref = useFocusTrap(true, dismissable ? onClose : () => undefined)

  return (
    <div
      className={`modal-backdrop ${variant === 'drawer' ? 'is-drawer' : ''}`}
      onMouseDown={(e) => {
        // 只有点击遮罩本身才关闭，避免拖选文本误触。
        if (dismissable && e.target === e.currentTarget) onClose()
      }}
    >
      <div
        className={`modal ${wide ? 'modal-wide' : ''}`}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        ref={ref}
        tabIndex={-1}
      >
        <div className="modal-head">
          <h2 id={titleId}>{title}</h2>
          {dismissable && (
            <button type="button" className="btn btn-ghost btn-sm" onClick={onClose} aria-label="关闭对话框">
              ✕
            </button>
          )}
        </div>
        <div className="modal-body">{children}</div>
        {footer && <div className="modal-foot">{footer}</div>}
      </div>
    </div>
  )
}

export function Spinner({ label }: { label?: string }) {
  return (
    <span className="spinner-wrap">
      <span className="spinner" aria-hidden="true" />
      {label && <span className="text-dim">{label}</span>}
      <span className="sr-only">{label || '加载中'}</span>
    </span>
  )
}

export function Empty({ children, action }: { children: React.ReactNode; action?: React.ReactNode }) {
  return (
    <div className="empty">
      <div>{children}</div>
      {action && <div className="empty-action">{action}</div>}
    </div>
  )
}

/** ConfirmDialog 危险操作二次确认。 */
export function ConfirmDialog({
  title,
  message,
  confirmText = '确认',
  danger,
  onConfirm,
  onCancel,
  busy,
}: {
  title: string
  message: React.ReactNode
  confirmText?: string
  danger?: boolean
  onConfirm: () => void
  onCancel: () => void
  busy?: boolean
}) {
  return (
    <Modal
      title={title}
      onClose={onCancel}
      footer={
        <>
          <button type="button" className="btn" onClick={onCancel} disabled={busy}>
            取消
          </button>
          <button
            type="button"
            className={`btn ${danger ? 'btn-danger' : 'btn-primary'}`}
            onClick={onConfirm}
            disabled={busy}
          >
            {busy ? <Spinner /> : null}
            {confirmText}
          </button>
        </>
      }
    >
      <div className="confirm-text">{message}</div>
    </Modal>
  )
}

// ── 菜单 ───────────────────────────────────────────────────────────────

export interface MenuItem {
  key: string
  label: string
  onSelect: () => void
  danger?: boolean
  disabled?: boolean
  /** 覆盖可访问名称（默认用 label）。 */
  ariaLabel?: string
  title?: string
  /** 菜单项右侧的补充说明。 */
  hint?: string
}

/**
 * Menu 触发按钮 + 弹出菜单。键盘：Enter/Space 打开，↑↓ 移动，Esc 关闭，Tab 正常离开。
 * 关闭后焦点回到触发按钮，保证键盘用户不丢位置。
 */
export function Menu({
  label,
  ariaLabel,
  items,
  align = 'end',
  variant = 'ghost',
  title,
}: {
  label: React.ReactNode
  ariaLabel?: string
  items: MenuItem[]
  align?: 'start' | 'end'
  variant?: 'ghost' | 'button'
  title?: string
}) {
  const [open, setOpen] = useState(false)
  const btnRef = useRef<HTMLButtonElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)
  const [activeIndex, setActiveIndex] = useState(0)
  const id = useId()

  const enabled = items.filter((i) => !i.disabled)

  useEffect(() => {
    if (!open) return
    const onDown = (e: MouseEvent) => {
      if (!menuRef.current?.contains(e.target as Node) && !btnRef.current?.contains(e.target as Node)) {
        setOpen(false)
      }
    }
    document.addEventListener('mousedown', onDown)
    const first = menuRef.current?.querySelector<HTMLElement>('[role="menuitem"]:not([aria-disabled="true"])')
    first?.focus()
    return () => document.removeEventListener('mousedown', onDown)
  }, [open])

  const close = (focusBack = true) => {
    setOpen(false)
    if (focusBack) btnRef.current?.focus()
  }

  const move = (dir: 1 | -1) => {
    if (enabled.length === 0) return
    const next = (activeIndex + dir + enabled.length) % enabled.length
    setActiveIndex(next)
    const nodes = menuRef.current?.querySelectorAll<HTMLElement>('[role="menuitem"]:not([aria-disabled="true"])')
    nodes?.[next]?.focus()
  }

  return (
    <div className="menu">
      <button
        ref={btnRef}
        type="button"
        className={`btn btn-sm ${variant === 'ghost' ? 'btn-ghost' : ''} menu-trigger`}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        aria-label={ariaLabel}
        title={title}
        onClick={() => setOpen((v) => !v)}
      >
        {label}
      </button>
      {open && (
        <div
          className={`menu-pop ${align === 'start' ? 'menu-start' : ''}`}
          role="menu"
          id={id}
          aria-label={ariaLabel || '更多操作'}
          ref={menuRef}
          onKeyDown={(e) => {
            if (e.key === 'Escape') {
              e.preventDefault()
              close()
            } else if (e.key === 'ArrowDown') {
              e.preventDefault()
              move(1)
            } else if (e.key === 'ArrowUp') {
              e.preventDefault()
              move(-1)
            } else if (e.key === 'Home') {
              e.preventDefault()
              setActiveIndex(0)
              menuRef.current?.querySelector<HTMLElement>('[role="menuitem"]')?.focus()
            } else if (e.key === 'End') {
              e.preventDefault()
              const idx = enabled.length - 1
              setActiveIndex(idx)
              menuRef.current?.querySelectorAll<HTMLElement>('[role="menuitem"]:not([aria-disabled="true"])')[idx]?.focus()
            } else if (e.key === 'Tab') {
              close(false)
            }
          }}
        >
          {items.map((it) => (
            <button
              key={it.key}
              type="button"
              role="menuitem"
              className={`menu-item ${it.danger ? 'is-danger' : ''}`}
              aria-disabled={it.disabled || undefined}
              aria-label={it.ariaLabel || it.label}
              title={it.title || it.hint}
              disabled={it.disabled}
              onClick={() => {
                if (it.disabled) return
                close()
                it.onSelect()
              }}
            >
              <span className="menu-item-label">{it.label}</span>
              {it.hint && <span className="menu-item-hint">{it.hint}</span>}
            </button>
          ))}
        </div>
      )}
    </div>
  )
}

/** Segmented 分段筛选：用按钮而不是 select，移动端也能横滑。 */
export function Segmented<T extends string>({
  value,
  options,
  onChange,
  ariaLabel,
}: {
  value: T
  options: { value: T; label: string; count?: number; tone?: Tone }[]
  onChange: (v: T) => void
  ariaLabel: string
}) {
  return (
    <div className="segmented" role="group" aria-label={ariaLabel}>
      {options.map((o) => (
        <button
          key={o.value}
          type="button"
          className={`seg ${value === o.value ? 'active' : ''} ${o.tone ? `seg-${o.tone}` : ''}`}
          aria-pressed={value === o.value}
          onClick={() => onChange(o.value)}
        >
          {o.label}
          {o.count !== undefined && <span className="seg-count">{o.count}</span>}
        </button>
      ))}
    </div>
  )
}
