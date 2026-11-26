// session.tsx 会话状态上下文：把「控制台会话是否过期」广播给页面。
//
// 页面用它做两件事：
//   * 会话过期期间暂停后台轮询，避免用户点了「稍后处理」又被自动 401 拉回弹窗；
//   * 在需要时主动重新打开重新登录面板（reopen）。
import { createContext, useContext } from 'react'

export interface SessionGate {
  /** 控制台会话已失效，等待重新登录。 */
  suspended: boolean
  /** 重新打开重新登录面板。 */
  reopen: () => void
}

const noop = () => undefined

export const SessionGateContext = createContext<SessionGate>({ suspended: false, reopen: noop })

/** useSessionGate 读取当前会话门禁状态；Provider 之外返回「未过期」。 */
export function useSessionGate(): SessionGate {
  return useContext(SessionGateContext)
}
