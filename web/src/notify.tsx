// notify.tsx 全局操作反馈：右下角轻提示（toast）+ 去重 + 最多 3 条。
//
// 设计约束（与验收要求一致）：
//   * 非模态：不接管焦点、不锁滚动；容器 pointer-events:none，只有卡片本身可交互。
//   * 固定定位：出现/消失都不参与文档流，因此不产生布局位移（CLS = 0）。
//   * 错误不自动消失（可手动关闭），成功与信息类自动收起。
//   * 同一 key 只保留一条：重复触发时替换内容并重置计时，而不是叠加。
//   * 容器 role=status + aria-live=polite：屏幕阅读器能读到，但不会打断当前输入。
//
// 实现要点（StrictMode 安全）：
//   * setItems 的 updater 保持纯函数：只复制 Map、不写 ref、不碰计时器；
//   * 计时器只在事件回调里增删（push / 关闭 / 悬停 / 失焦），不在 render 或 updater 中；
//   * 暂停条件是「鼠标悬停 或 焦点在卡片内」的并集：鼠标移开不会抢走键盘用户的停留时间；
//   * toast 的 React key 直接用去重键，不需要自增 id（重复触发时复用同一个 DOM 节点）。
import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import { createPortal } from 'react-dom'

export type ToastKind = 'ok' | 'warn' | 'error' | 'info'

export interface ToastAction {
  label: string
  onClick: () => void
}

export interface ToastOptions {
  /** 去重键。缺省用 kind + 文本，同文案的操作结果不会堆成一串。 */
  key?: string
  /** 第二行补充说明（例如文件名、原因）。 */
  detail?: string
  action?: ToastAction
  /** 毫秒；0 表示不自动消失。 */
  duration?: number
}

export interface ToastItem {
  kind: ToastKind
  text: string
  detail?: string
  action?: ToastAction
  duration: number
}

export interface NotifyApi {
  show: (kind: ToastKind, text: string, opts?: ToastOptions) => string
  ok: (text: string, opts?: ToastOptions) => string
  warn: (text: string, opts?: ToastOptions) => string
  error: (text: string, opts?: ToastOptions) => string
  info: (text: string, opts?: ToastOptions) => string
  dismiss: (key: string) => void
}

const NotifyContext = createContext<NotifyApi | null>(null)

/** useNotify 取得全局通知器；必须在 NotifyProvider 内使用。 */
export function useNotify(): NotifyApi {
  const api = useContext(NotifyContext)
  if (!api) throw new Error('useNotify 必须在 <NotifyProvider> 内使用')
  return api
}

const MAX_TOASTS = 3

function defaultDuration(kind: ToastKind): number {
  if (kind === 'error') return 0
  if (kind === 'warn') return 7000
  return 4500
}

/** makeKey 生成稳定的去重键（同时直接用作 React key）。 */
function makeKey(kind: ToastKind, text: string, opts?: ToastOptions): string {
  return opts?.key || `${kind}:${text}`
}

/** upsertToast 纯函数：插入或替换，并裁到上限；返回新 Map 与被挤掉的 key。 */
function upsertToast(
  prev: Map<string, ToastItem>,
  key: string,
  item: ToastItem,
): { next: Map<string, ToastItem>; dropped: string[] } {
  const next = new Map(prev)
  next.delete(key)
  next.set(key, item)
  const dropped: string[] = []
  while (next.size > MAX_TOASTS) {
    const oldest = next.keys().next().value
    if (oldest === undefined) break
    next.delete(oldest)
    dropped.push(oldest)
  }
  return { next, dropped }
}

export function NotifyProvider({ children }: { children: React.ReactNode }) {
  /** items 用 Map 保持插入顺序：key 即身份，重复 key 直接替换内容。 */
  const [items, setItems] = useState<Map<string, ToastItem>>(() => new Map())
  /** 最新列表的镜像：在每次写入时同步，供 push / 计时器读取（render 期间不写 ref）。 */
  const itemsRef = useRef<Map<string, ToastItem>>(items)

  /** commit 是唯一的状态写入口：先更新镜像再 setState，保证后续读取到最新值。 */
  const commit = useCallback((next: Map<string, ToastItem>) => {
    itemsRef.current = next
    setItems(next)
  }, [])

  const timers = useRef(new Map<string, number>())
  /** 当前被悬停或聚焦的 key：计时暂停。 */
  const paused = useRef(new Set<string>())
  const [mounted, setMounted] = useState(false)

  const clearTimer = useCallback((key: string) => {
    const h = timers.current.get(key)
    if (h !== undefined) {
      window.clearTimeout(h)
      timers.current.delete(key)
    }
  }, [])

  const clearAllTimers = useCallback(() => {
    for (const h of timers.current.values()) window.clearTimeout(h)
    timers.current.clear()
  }, [])

  /** arm 为某个 key 安排自动收起；duration<=0 或处于暂停态时不动。 */
  const arm = useCallback(
    (key: string, duration: number) => {
      clearTimer(key)
      if (duration <= 0 || paused.current.has(key)) return
      const handle = window.setTimeout(() => {
        timers.current.delete(key)
        paused.current.delete(key)
        if (!itemsRef.current.has(key)) return
        const next = new Map(itemsRef.current)
        next.delete(key)
        commit(next)
      }, duration)
      timers.current.set(key, handle)
    },
    [clearTimer, commit],
  )

  const dismiss = useCallback(
    (key: string) => {
      clearTimer(key)
      paused.current.delete(key)
      if (!itemsRef.current.has(key)) return
      const next = new Map(itemsRef.current)
      next.delete(key)
      commit(next)
    },
    [clearTimer, commit],
  )

  /** pause 在鼠标进入或焦点落入卡片时调用：停掉这一条的计时。 */
  const pause = useCallback(
    (key: string) => {
      paused.current.add(key)
      clearTimer(key)
    },
    [clearTimer],
  )

  /** resume 只在「鼠标与焦点都离开」后调用，恢复完整停留时长。 */
  const resume = useCallback(
    (key: string, duration: number) => {
      paused.current.delete(key)
      arm(key, duration)
    },
    [arm],
  )

  const push = useCallback(
    (kind: ToastKind, text: string, opts?: ToastOptions) => {
      const key = makeKey(kind, text, opts)
      const duration = opts?.duration ?? defaultDuration(kind)
      const item: ToastItem = {
        kind,
        text,
        detail: opts?.detail,
        action: opts?.action,
        duration,
      }
      // 先算好新列表与被挤出的 key，再分别处理状态与计时器，副作用都在 updater 之外。
      const { next, dropped } = upsertToast(itemsRef.current, key, item)
      for (const k of dropped) {
        clearTimer(k)
        paused.current.delete(k)
      }
      paused.current.delete(key)
      commit(next)
      arm(key, duration)
      return key
    },
    [arm, clearTimer],
  )

  // 卸载时清空全部计时器。
  useEffect(() => {
    setMounted(true)
    return () => {
      clearAllTimers()
      paused.current.clear()
    }
  }, [clearAllTimers])

  const api = useMemo<NotifyApi>(
    () => ({
      show: push,
      ok: (text, opts) => push('ok', text, opts),
      warn: (text, opts) => push('warn', text, opts),
      error: (text, opts) => push('error', text, { duration: 0, ...opts }),
      info: (text, opts) => push('info', text, opts),
      dismiss,
    }),
    [push, dismiss],
  )

  /**
   * releaseCard 在鼠标移开 / 焦点离开时调用：
   * 卡片仍被悬停或仍包含焦点时不恢复计时，避免鼠标与键盘互相打断。
   */
  const releaseCard = useCallback(
    (key: string, node: HTMLElement | null, duration: number) => {
      const stillHovered = node ? node.matches(':hover') : false
      const focused = node ? node.contains(document.activeElement) : false
      if (stillHovered || focused) return
      resume(key, duration)
    },
    [resume],
  )

  const stack = mounted
    ? createPortal(
        <div className="toast-stack" role="status" aria-live="polite" aria-label="操作通知">
          {[...items.entries()].map(([key, t]) => (
            <ToastCard
              key={key}
              toastKey={key}
              item={t}
              onDismiss={() => dismiss(key)}
              onHold={() => pause(key)}
              onRelease={(node) => releaseCard(key, node, t.duration)}
            />
          ))}
        </div>,
        document.body,
      )
    : null

  return (
    <NotifyContext.Provider value={api}>
      {children}
      {stack}
    </NotifyContext.Provider>
  )
}

const KIND_LABEL: Record<ToastKind, string> = {
  ok: '成功',
  warn: '注意',
  error: '失败',
  info: '提示',
}

function ToastCard({
  toastKey: key,
  item,
  onDismiss,
  onHold,
  onRelease,
}: {
  toastKey: string
  item: ToastItem
  onDismiss: () => void
  onHold: () => void
  onRelease: (node: HTMLElement | null) => void
}) {
  const ref = useRef<HTMLDivElement>(null)
  return (
    <div
      ref={ref}
      className={`toast toast-${item.kind}`}
      data-toast-key={key}
      onMouseEnter={onHold}
      onMouseLeave={() => onRelease(ref.current)}
      onFocusCapture={onHold}
      onBlurCapture={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) onRelease(ref.current)
      }}
    >
      <span className="toast-mark" aria-hidden="true" />
      <div className="toast-body">
        <div className="toast-text">
          <span className="sr-only">{KIND_LABEL[item.kind]}：</span>
          {item.text}
        </div>
        {item.detail && <div className="toast-detail">{item.detail}</div>}
      </div>
      {item.action && (
        <button
          type="button"
          className="toast-action"
          onClick={() => {
            item.action?.onClick()
            onDismiss()
          }}
        >
          {item.action.label}
        </button>
      )}
      <button type="button" className="toast-close" aria-label="关闭这条通知" onClick={onDismiss}>
        ✕
      </button>
    </div>
  )
}
