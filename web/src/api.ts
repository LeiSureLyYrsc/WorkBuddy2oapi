// api.ts 后端接口封装。所有请求携带 Cookie（同源）。
//
// 401 的处理约定（与后端契约一致）：
//   只有控制台会话失效（FastAPI 规范体 detail.code === 'unauthorized'）才算「需要重新登录」；
//   账号维度的上游错误即使带 401，也只是业务错误，绝不能把管理员踢出控制台。
import type {
  AccountProfile,
  AccountsResponse,
  ChatDelta,
  ChatMessage,
  ConfigResponse,
  Credits,
  DeleteAccountResult,
  LoginSession,
  ModelsResponse,
  OpResult,
  Overview,
  SessionInfo,
  StatsResponse,
  SyncResult,
  SystemInfo,
  TaskListResponse,
  TaskView,
} from './types'

/** ApiError 携带 HTTP 状态码与后端业务 code，便于调用方区分 401 / 403 / 409 / 502。 */
export class ApiError extends Error {
  status: number
  code?: string
  constructor(status: number, message: string, code?: string) {
    super(message)
    this.status = status
    this.code = code
  }
}

/** onUnauthorized 由 App 注入：收到控制台 401 时进入「会话过期」流程（不卸载路由）。 */
let onUnauthorized: (() => void) | null = null
export function setUnauthorizedHandler(fn: () => void) {
  onUnauthorized = fn
}

/**
 * notifyUnauthorized 通知上层会话失效。
 * 去重放在 App 侧（authNotice 只发一次），因为「稍后处理」后用户仍可能主动操作，
 * 那时应当再次提示，而不是被 api.ts 的永久标记吞掉。
 */
function notifyUnauthorized() {
  onUnauthorized?.()
}

/** detailCode 读取 FastAPI 规范错误体与旧版错误体里的业务 code。 */
function detailCode(payload: unknown): string {
  if (!payload || typeof payload !== 'object') return ''
  const obj = payload as Record<string, unknown>
  const detail = obj.detail
  if (detail && typeof detail === 'object') {
    const code = (detail as Record<string, unknown>).code
    if (typeof code === 'string') return code
  }
  if (typeof obj.code === 'string') return obj.code
  return ''
}

/** isConsoleUnauthorized 判断响应是否是「控制台会话失效」。 */
function isConsoleUnauthorized(status: number, payload: unknown): boolean {
  return status === 401 && detailCode(payload) === 'unauthorized'
}

/** parseError 把两种错误体（规范 detail 与旧版 error/message）统一成可读文案。 */
function parseError(status: number, payload: unknown): { message: string; code?: string } {
  const fallback = `请求失败（HTTP ${status}）`
  if (!payload || typeof payload !== 'object') {
    return { message: fallback }
  }
  const obj = payload as Record<string, unknown>
  const detail = obj.detail
  if (typeof detail === 'string' && detail) {
    return { message: detail, code: typeof obj.code === 'string' ? obj.code : undefined }
  }
  if (detail && typeof detail === 'object') {
    const d = detail as Record<string, unknown>
    const msg =
      (typeof d.error === 'string' && d.error) ||
      (typeof d.message === 'string' && d.message) ||
      (typeof d.detail === 'string' && d.detail) ||
      ''
    const code = typeof d.code === 'string' ? d.code : undefined
    if (msg) return { message: msg, code }
  }
  // 单账号操作结果（OpResult）用 message，标准错误用 error，两者都要读。
  const msg =
    (typeof obj.error === 'string' && obj.error) ||
    (typeof obj.message === 'string' && obj.message) ||
    ''
  return { message: msg || fallback, code: typeof obj.code === 'string' ? obj.code : undefined }
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  // 注意展开顺序：headers 必须在 ...init 之后合并，否则 init.headers 为 undefined 时
  // 会把 Content-Type 覆盖掉，后端收到 text/plain 而解析失败（422）。
  const headers = new Headers(init?.headers)
  if (init?.body && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json')
  }
  const res = await fetch(path, {
    credentials: 'same-origin',
    ...init,
    headers,
  })

  const text = await res.text()
  let payload: unknown = null
  if (text) {
    try {
      payload = JSON.parse(text)
    } catch {
      payload = { error: text }
    }
  }

  if (
    isConsoleUnauthorized(res.status, payload) &&
    !path.startsWith('/api/session') &&
    path !== '/api/login'
  ) {
    notifyUnauthorized()
  }

  if (!res.ok) {
    const { message, code } = parseError(res.status, payload)
    throw new ApiError(res.status, message, code)
  }
  return payload as T
}

const get = <T,>(p: string) => request<T>(p)
const post = <T,>(p: string, body?: unknown, headers?: Record<string, string>) =>
  request<T>(p, {
    method: 'POST',
    body: body === undefined ? '{}' : JSON.stringify(body),
    headers: headers ? { 'Content-Type': 'application/json', ...headers } : undefined,
  })
const put = <T,>(p: string, body: unknown) =>
  request<T>(p, { method: 'PUT', body: JSON.stringify(body) })
const del = <T,>(p: string) => request<T>(p, { method: 'DELETE' })

export const api = {
  // 会话
  session: () => get<SessionInfo>('/api/session'),
  login: (username: string, password: string) =>
    post<{ token: string; username: string }>('/api/login', { username, password }),
  logout: () => post<{ ok: boolean }>('/api/logout'),
  changePassword: (current: string, next: string, newUsername?: string) =>
    post<{ ok: boolean; username: string; message: string; relogin?: boolean }>('/api/password', {
      current_password: current,
      new_password: next,
      new_username: newUsername,
    }),

  // 总览 / 账号
  overview: () => get<Overview>('/api/overview'),
  accounts: () => get<AccountsResponse>('/api/accounts'),
  account: (uid: string, silent = false) =>
    get<AccountProfile>(`/api/accounts/${encodeURIComponent(uid)}${silent ? '?silent=true' : ''}`),
  deleteAccount: (uid: string) =>
    del<DeleteAccountResult>(`/api/accounts/${encodeURIComponent(uid)}?confirm=${encodeURIComponent(uid)}`),
  importAccount: (payload: Record<string, unknown>) => post<OpResult>('/api/accounts/import', payload),
  syncAccounts: () => post<SyncResult>('/api/accounts/sync'),
  /** 对已有账号重新发起授权：复用登录会话与轮询接口，成功后会带回 target_uid。 */
  accountReauth: (uid: string) =>
    post<LoginSession>(`/api/accounts/${encodeURIComponent(uid)}/reauth`),

  accountCheckin: (uid: string) => post<OpResult>(`/api/accounts/${encodeURIComponent(uid)}/checkin`),
  accountRefresh: (uid: string) => post<OpResult>(`/api/accounts/${encodeURIComponent(uid)}/refresh`),
  accountTravel: (uid: string) => post<OpResult>(`/api/accounts/${encodeURIComponent(uid)}/travel`),
  accountCredits: (uid: string) => post<Credits>(`/api/accounts/${encodeURIComponent(uid)}/credits`),
  setAlias: (uid: string, alias: string) =>
    put<OpResult>(`/api/accounts/${encodeURIComponent(uid)}/alias`, { alias }),
  exportAccount: (uid: string) =>
    get<{ uid: string; ok: boolean; file_name: string; credential: unknown; message?: string }>(
      `/api/accounts/${encodeURIComponent(uid)}/export`,
    ),

  // 批量任务
  batchCheckin: (uids: string[]) => post<TaskView>('/api/tasks/checkin', { uids }),
  batchRefresh: (uids: string[]) => post<TaskView>('/api/tasks/refresh', { uids }),
  batchTravel: (uids: string[]) => post<TaskView>('/api/tasks/travel', { uids }),
  batchCredits: (uids: string[]) => post<TaskView>('/api/tasks/credits', { uids }),
  tasks: () => get<TaskListResponse>('/api/tasks'),
  task: (id: string) => get<TaskView>(`/api/tasks/${encodeURIComponent(id)}`),

  // 网页登录（新增账号与重新授权共用）
  loginStart: (region: 'cn' | 'global') => post<LoginSession>('/api/login/start', { region }),
  loginPoll: (id: string) => post<LoginSession>(`/api/login/${encodeURIComponent(id)}/poll`),
  loginStatus: (id: string) => get<LoginSession>(`/api/login/${encodeURIComponent(id)}`),
  loginCancel: (id: string) => post<LoginSession>(`/api/login/${encodeURIComponent(id)}/cancel`),

  // 模型 / 聊天
  models: () => get<ModelsResponse>('/api/models'),
  // 请求统计（按模型聚合 + 时间维度）+ 官方价换算
  stats: (opt?: {
    mode?: 'peak' | 'offpeak'
    range?: string
    from?: string
    to?: string
    interval?: 'hour' | 'day' | 'week'
    model?: string
  }) => {
    const q = new URLSearchParams()
    if (opt?.mode) q.set('mode', opt.mode)
    if (opt?.range) q.set('range', opt.range)
    if (opt?.from) q.set('from', opt.from)
    if (opt?.to) q.set('to', opt.to)
    if (opt?.interval) q.set('interval', opt.interval)
    if (opt?.model) q.set('model', opt.model)
    const qs = q.toString()
    return get<StatsResponse>(`/api/stats${qs ? `?${qs}` : ''}`)
  },
  resetStats: () => post<{ ok: boolean; message: string }>('/api/stats/reset'),
  // 官方价格表编辑
  savePrice: (p: {
    model: string
    cached_input: number
    miss_input: number
    output: number
    off_peak_ratio?: number
    note?: string
  }) => put<{ ok: boolean; message: string }>('/api/pricing', p),
  deletePrice: (model: string) =>
    del<{ ok: boolean; message: string }>(`/api/pricing/${encodeURIComponent(model)}`),
  chat: (payload: { model: string; messages: ChatMessage[]; extra?: Record<string, unknown>; conversationId?: string }) =>
    post<{ result: import('./types').ChatResult; elapsed_ms: number }>(
      '/api/chat',
      {
        model: payload.model,
        messages: payload.messages,
        stream: false,
        extra: payload.extra,
      },
      payload.conversationId ? { 'X-Conversation-Id': payload.conversationId } : undefined,
    ),

  // 配置
  config: () => get<ConfigResponse>('/api/config'),
  saveConfig: (doc: Record<string, unknown>) => put<{ ok: boolean; message: string }>('/api/config', doc),
  resetConfig: () => post<{ ok: boolean; message: string }>('/api/config/reset'),

  // 系统
  system: () => get<SystemInfo>('/api/system'),
  restart: () => post<{ ok: boolean; message: string }>('/api/system/restart'),
}

/** streamChat 流式聊天：逐帧回调，返回一个中止函数。 */
export function streamChat(
  payload: { model: string; messages: ChatMessage[]; extra?: Record<string, unknown>; conversationId?: string },
  onDelta: (d: ChatDelta) => void,
  onError: (msg: string) => void,
  onClose: () => void,
): () => void {
  const controller = new AbortController()

  fetch('/api/chat/stream', {
    method: 'POST',
    credentials: 'same-origin',
    headers: {
      'Content-Type': 'application/json',
      ...(payload.conversationId ? { 'X-Conversation-Id': payload.conversationId } : {}),
    },
    body: JSON.stringify({
      model: payload.model,
      messages: payload.messages,
      stream: true,
      extra: payload.extra,
    }),
    signal: controller.signal,
  })
    .then(async (res) => {
      if (!res.ok) {
        const text = await res.text()
        let payloadObj: unknown = null
        try {
          payloadObj = JSON.parse(text)
        } catch {
          payloadObj = { error: text }
        }
        const { message } = parseError(res.status, payloadObj)
        if (isConsoleUnauthorized(res.status, payloadObj)) notifyUnauthorized()
        onError(message)
        onClose()
        return
      }
      const reader = res.body?.getReader()
      if (!reader) {
        onError('服务器未返回流式响应')
        onClose()
        return
      }
      const decoder = new TextDecoder()
      let buffer = ''
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        buffer += decoder.decode(value, { stream: true })
        // SSE 以空行分隔事件；逐事件解析，避免半截 JSON。
        const parts = buffer.split('\n\n')
        buffer = parts.pop() ?? ''
        for (const part of parts) {
          const line = part.split('\n').find((l) => l.startsWith('data: '))
          if (!line) continue
          try {
            const delta = JSON.parse(line.slice(6)) as ChatDelta
            onDelta(delta)
          } catch {
            /* 忽略无法解析的帧 */
          }
        }
      }
      onClose()
    })
    .catch((err: unknown) => {
      if ((err as { name?: string })?.name === 'AbortError') {
        onClose()
        return
      }
      onError(err instanceof Error ? err.message : String(err))
      onClose()
    })

  return () => controller.abort()
}
