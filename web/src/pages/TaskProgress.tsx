// TaskProgress.tsx 批量任务进度：非模态浮层，不遮挡页面、不抢焦点。
//
// 为什么改成浮层：批量任务可能跑几十秒，用模态框会把整个账号页锁住；
// 这里固定在左下角（移动端贴在底部导航上方），可以边看别处边等它跑完。
// 明细里显示的失败原因完全来自后端 item.message，前端不额外推断统计。
import { useEffect, useRef, useState } from 'react'
import { api } from '../api'
import type { TaskView } from '../types'
import { Spinner } from '../ui'

export default function TaskProgress({
  taskId,
  onClose,
  onFinished,
}: {
  taskId: string
  onClose: () => void
  /** 任务结束时回调，供调用方刷新账号列表。 */
  onFinished?: (task: TaskView) => void
}) {
  const [task, setTask] = useState<TaskView | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [expanded, setExpanded] = useState(false)
  const finishedRef = useRef(false)
  const cardRef = useRef<HTMLDivElement>(null)
  const onFinishedRef = useRef(onFinished)
  onFinishedRef.current = onFinished

  // 把浮层真实高度写进 :root 的自定义属性。
  // toast 栈在 portal 里（body 下），与这里的 DOM 子树无关，无法用选择器互相避让；
  // 让两者共享同一个 CSS 变量是唯一不靠猜高度的办法。移动端用它把 toast 抬到浮层上方。
  useEffect(() => {
    const root = document.documentElement
    const node = cardRef.current
    if (!node) return
    const sync = () => {
      root.style.setProperty('--task-card-h', `${Math.round(node.getBoundingClientRect().height)}px`)
    }
    sync()
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(sync) : null
    ro?.observe(node)
    window.addEventListener('resize', sync)
    return () => {
      ro?.disconnect()
      window.removeEventListener('resize', sync)
      root.style.removeProperty('--task-card-h')
    }
  }, [])

  useEffect(() => {
    let cancelled = false
    let timer: number | undefined

    const poll = async () => {
      try {
        const t = await api.task(taskId)
        if (cancelled) return
        setTask(t)
        setError(null)
        if (!t.running) {
          if (!finishedRef.current) {
            finishedRef.current = true
            onFinishedRef.current?.(t)
          }
          return // 完成即停止轮询
        }
      } catch (err) {
        if (cancelled) return
        setError(err instanceof Error ? err.message : '查询任务失败')
        return
      }
      timer = window.setTimeout(poll, 1000)
    }

    void poll()
    return () => {
      cancelled = true
      if (timer) window.clearTimeout(timer)
    }
  }, [taskId])

  const pct = task && task.total > 0 ? Math.round((task.done / task.total) * 100) : 0
  // 只展示后端确实给出的明细：失败与跳过都算「异常」，文案完全沿用 item.message。
  const issueItems = (task?.items ?? []).filter((i) => !i.ok)

  return (
    <div className="task-card" role="region" aria-label="批量任务进度" ref={cardRef}>
      <div className="task-head">
        <div className="task-title">{task?.title || '批量任务执行中'}</div>
        <button
          type="button"
          className="btn btn-ghost btn-sm task-close"
          onClick={onClose}
          aria-label="收起任务进度"
          title={task?.running ? '收起进度窗口，任务会在后台继续' : '关闭'}
        >
          ✕
        </button>
      </div>

      {error && <div className="task-error">{error}</div>}
      {!task && (
        <div className="text-faint task-loading">
          <Spinner /> 正在获取任务状态…
        </div>
      )}

      {task && (
        <>
          <div className="task-meta">
            <span>
              {task.running ? <Spinner label="执行中" /> : <span className="text-ok">已完成</span>}
            </span>
            <span className="text-dim">
              {task.done} / {task.total} · 成功 {task.ok} · 失败 {task.failed}
            </span>
          </div>
          <div className="progress" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct} aria-label="任务进度">
            <div
              className="progress-bar"
              style={{ width: `${pct}%`, background: task.failed > 0 ? 'var(--signal-warn)' : undefined }}
            />
          </div>
          {task.error && <div className="task-error">{task.error}</div>}

          {issueItems.length > 0 && (
            <button
              type="button"
              className="task-toggle"
              aria-expanded={expanded}
              onClick={() => setExpanded((v) => !v)}
            >
              {expanded ? '收起明细' : `查看 ${issueItems.length} 条异常明细`}
            </button>
          )}

          {expanded && issueItems.length > 0 && (
            <ul className="task-items">
              {issueItems.map((it, i) => (
                <li key={`${it.uid}-${i}`}>
                  <span className="task-item-name">
                    {it.nickname || it.uid.slice(0, 8)}
                    {it.skipped && <span className="task-item-tag">已跳过</span>}
                  </span>
                  <span className="task-item-msg">{it.message || '未成功'}</span>
                </li>
              ))}
            </ul>
          )}
        </>
      )}
    </div>
  )
}
