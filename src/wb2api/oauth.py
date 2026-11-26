"""网页版 OAuth 设备授权登录会话管理。

对齐 Go 实现：workbuddy2api-gui/internal/ops/login.go 与 loginflow.go。
"""

from __future__ import annotations

import dataclasses
import secrets
import threading
import time
from typing import TYPE_CHECKING

from .models import Account, LoginSession, now_iso

if TYPE_CHECKING:
    from .upstream import UpstreamClient


def normalize_region(s: str) -> str:
    """规范化区域字符串（大小写/空白容错），合法值为 'cn' 或 'global'。"""
    cleaned = (s or "").strip().lower()
    if cleaned in ("", "cn"):
        return "cn"
    if cleaned == "global":
        return "global"
    raise ValueError(f"未知区域 {s!r}（可选 cn | global）")


def sanitize_login_error(err: BaseException, fallback: str) -> str:
    """把登录链路异常折叠成可对外的稳定人话（绝不回传上游原文）。

    只有明确属于凭证/会话失效的上游错误才给出专用提示；其余统一 fallback，
    避免把 requestId、上游响应体或网络细节带到浏览器。
    """
    try:
        from .upstream import ErrKind, UpstreamError

        if isinstance(err, UpstreamError):
            if err.kind == ErrKind.session_dead:
                return "授权凭证已失效，请重新发起登录"
            if err.kind == ErrKind.fingerprint:
                return "请求被上游指纹校验拒绝，请稍后重试"
            if err.status == 401 or err.status == 403:
                return "授权被上游拒绝，请重新发起登录"
    except Exception:  # noqa: BLE001 - 脱敏路径本身绝不能抛错
        pass
    return fallback


class LoginManager:
    """设备授权登录会话管理器（线程安全）。"""

    def __init__(self, upstream: UpstreamClient, ttl_seconds: float = 900) -> None:
        self.upstream = upstream
        self.ttl_seconds = ttl_seconds
        self._lock = threading.RLock()
        self._sessions: dict[str, LoginSession] = {}
        self._accounts: dict[str, Account] = {}
        self._cn_tokens: dict[str, Account] = {}  # 已换票、尚未拿到账号资料的会话
        self._polling_cn: set[str] = set()
        self._states: dict[str, str] = {}
        self._created_times: dict[str, float] = {}
        self._updated_times: dict[str, float] = {}
        self._active_id: str = ""

    async def start(self, region: str, *, target_uid: str = "") -> LoginSession:
        """发起一次登录：申请 state 与授权 URL，创建并激活会话。

        ``target_uid`` 非空表示这是对既有账号的「重新授权」：会话绑定该账号，
        提交时必须校验 UID 与区域身份，成功后才替换原凭证。
        失败时只抛出脱敏后的稳定提示，绝不把上游原文带给浏览器。
        """
        norm_region = normalize_region(region)
        try:
            state, auth_url = await self.upstream.start_login(norm_region)
        except Exception as e:  # noqa: BLE001
            raise ValueError(sanitize_login_error(e, "发起登录失败，请稍后重试")) from e

        session_id = secrets.token_hex(16)
        now_f = time.time()
        now_str = now_iso()

        sess = LoginSession(
            id=session_id,
            region=norm_region,
            auth_url=auth_url,
            status="pending",
            message="请在浏览器中打开授权链接并完成登录，然后点击「我已完成登录」",
            created_at=now_str,
            updated_at=now_str,
            target_uid=target_uid,
        )

        with self._lock:
            self._gc_locked(now_f)
            self._sessions[session_id] = sess
            self._states[session_id] = state
            self._created_times[session_id] = now_f
            self._updated_times[session_id] = now_f
            self._active_id = session_id
            return dataclasses.replace(sess)

    async def poll(self, id: str) -> LoginSession:
        """轮询一次登录状态。"""
        with self._lock:
            sess = self._sessions.get(id)
            if not sess:
                raise ValueError("登录会话不存在或已过期")
            self._expire_locked(sess, time.time())
            if sess.status != "pending" or id in self._polling_cn:
                return dataclasses.replace(sess)

            state = self._states[id]
            region = sess.region
            token = self._cn_tokens.get(id)
            if region == "cn":
                self._polling_cn.add(id)

        # 会话是否绑定既有账号：绑定会话的失败信息必须脱敏（不回传上游原文）。
        targeted = bool(sess.target_uid)

        try:
            if region == "cn":
                if token is None:
                    token = await self.upstream.poll_login_token(region, state)
                    if token is not None:
                        with self._lock:
                            self._expire_locked(sess, time.time())
                            if sess.status != "pending":
                                return dataclasses.replace(sess)
                            self._cn_tokens[id] = token
                acct = await self.upstream.finish_login(token) if token is not None else None
            else:
                acct = await self.upstream.poll_login(region, state)

            with self._lock:
                self._expire_locked(sess, time.time())
                if sess.status != "pending":
                    return dataclasses.replace(sess)
                sess.updated_at = now_iso()
                self._updated_times[id] = time.time()
                if acct is None:
                    sess.message = "已授权，等待账号信息…" if token else "等待授权完成…（请在浏览器中完成登录）"
                    return dataclasses.replace(sess)

                sess.uid = acct.uid
                sess.nickname = acct.nickname
                sess.status = "success"
                sess.message = "登录成功，正在保存凭证…"
                self._cn_tokens.pop(id, None)
                self._accounts[id] = acct
                return dataclasses.replace(sess)
        except Exception as e:
            with self._lock:
                self._expire_locked(sess, time.time())
                if sess.status == "pending":
                    sess.status = "error"
                    # 重新授权会话：只给稳定人话，避免泄露上游原文/凭证细节。
                    sess.message = (
                        sanitize_login_error(e, "授权未完成，请重新发起登录")
                        if targeted
                        else str(e)
                    )
                    sess.updated_at = now_iso()
                    self._updated_times[id] = time.time()
                self._cn_tokens.pop(id, None)
                return dataclasses.replace(sess)
        finally:
            if region == "cn":
                with self._lock:
                    self._polling_cn.discard(id)

    def take_account(self, id: str) -> Account | None:
        """取出并清除暂存的凭证（保证凭证仅被落盘一次）。"""
        with self._lock:
            return self._accounts.pop(id, None)

    def get(self, id: str) -> LoginSession:
        """获取指定会话的当前状态快照（支持惰性超时翻转）。"""
        with self._lock:
            sess = self._sessions.get(id)
            if not sess:
                raise ValueError("登录会话不存在或已过期")

            self._expire_locked(sess, time.time())
            return dataclasses.replace(sess)

    def cancel(self, id: str) -> LoginSession:
        """取消指定登录会话。"""
        with self._lock:
            sess = self._sessions.get(id)
            if not sess:
                raise ValueError("登录会话不存在或已过期")

            if sess.status == "pending":
                sess.status = "cancelled"
                sess.message = "已取消登录"
                sess.updated_at = now_iso()
                self._updated_times[id] = time.time()
                self._cn_tokens.pop(id, None)

            if self._active_id == id:
                self._active_id = ""

            return dataclasses.replace(sess)

    def current(self) -> LoginSession | None:
        """返回当前进行中的活跃会话（没有或非 pending 返回 None）。"""
        with self._lock:
            if not self._active_id:
                return None
            sess = self._sessions.get(self._active_id)
            if not sess:
                return None
            self._expire_locked(sess, time.time())
            return dataclasses.replace(sess) if sess.status == "pending" else None

    def mark_saved(self, id: str, file: str, restart: str) -> None:
        """标记凭证已成功落盘与服务重启结果。"""
        with self._lock:
            sess = self._sessions.get(id)
            if sess:
                sess.saved = True
                sess.file = file
                sess.restart = restart
                sess.updated_at = now_iso()
                self._updated_times[id] = time.time()
            if self._active_id == id:
                self._active_id = ""

    def fail(self, id: str, message: str = "") -> None:
        """把会话翻转为失败：``saved`` 恒为 false，消息必须是已脱敏的人话。"""
        with self._lock:
            sess = self._sessions.get(id)
            if sess is None:
                return
            sess.status = "error"
            sess.saved = False
            sess.file = ""
            sess.message = message or "操作失败，请重试"
            sess.updated_at = now_iso()
            self._updated_times[id] = time.time()
            self._cn_tokens.pop(id, None)
            self._accounts.pop(id, None)
            if self._active_id == id:
                self._active_id = ""

    def _expire_locked(self, sess: LoginSession, now: float) -> None:
        if sess.status == "pending" and now - self._created_times[sess.id] > self.ttl_seconds:
            sess.status = "expired"
            sess.message = "登录会话已超时，请重新发起登录"
            sess.updated_at = now_iso()
            self._updated_times[sess.id] = now
            self._cn_tokens.pop(sess.id, None)

    def _gc_locked(self, now: float) -> None:
        """清理已终结且超时超过 TTL 的老会话（必须持锁调用）。"""
        to_delete: list[str] = []
        for sid, sess in self._sessions.items():
            self._expire_locked(sess, now)
            if sess.status == "pending":
                continue
            updated_t = self._updated_times.get(sid, 0.0)
            if now - updated_t > self.ttl_seconds:
                to_delete.append(sid)

        for sid in to_delete:
            self._sessions.pop(sid, None)
            self._accounts.pop(sid, None)
            self._states.pop(sid, None)
            self._created_times.pop(sid, None)
            self._updated_times.pop(sid, None)
