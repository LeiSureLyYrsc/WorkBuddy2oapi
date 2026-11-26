"""凭证刷新协调器：同 UID 串行刷新、不就地改写池内对象、不覆盖新授权。

设计要点（对应此前的真实故障）：

* **串行**：同一账号的并发刷新（聊天轮转 / 保活 / 手动 / 批量）只允许一个在飞，
  其余等待后直接复用结果，避免 refresh token 轮换互相作废；
* **克隆再写**：刷新在账号副本上进行，成功且「凭证世代未变」时才落盘并
  ``install_credential`` 装回池中，绝不就地改写池内对象（否则在途请求、
  控制台快照都会读到半成品凭证）；
* **世代护栏**：刷新期间若发生重新授权（世代 +1），本次结果直接丢弃，
  不会用旧 refresh 覆盖新凭证，也不会重新锁定；
* **冷却中立**：只更新凭证与 12153 计数，不改动冷却 / 熔断 / 人工禁用原因。
"""

from __future__ import annotations

import asyncio
import dataclasses
import logging
import threading
from typing import Any

from .models import Account
from .upstream import ErrKind, UpstreamError, auth_error_code, is_auth_error

logger = logging.getLogger("wb2api.refresh")


class RefreshCoordinator:
    """进程级、按 UID 串行的凭证刷新器。"""

    def __init__(self) -> None:
        self._locks: dict[str, asyncio.Lock] = {}
        self._guard = threading.Lock()

    # ------------------------------------------------------------------
    # 内部工具
    # ------------------------------------------------------------------

    def _lock_for(self, uid: str) -> asyncio.Lock:
        with self._guard:
            lock = self._locks.get(uid)
            if lock is None:
                lock = asyncio.Lock()
                self._locks[uid] = lock
            return lock

    @staticmethod
    def _auth_code(err: UpstreamError) -> str:
        """刷新被拒统一按 refresh_rejected 落地（可读且稳定）。"""
        if err.kind == ErrKind.session_dead:
            return "refresh_rejected"
        return "refresh_rejected" if is_auth_error(err) else auth_error_code(err)

    def _lock_uid(self, pool: Any, uid: str, err: UpstreamError, generation: int, cred: tuple[str, str]) -> None:
        lock = getattr(pool, "lock_for_reauth", None)
        if lock is None:
            return
        lock(uid, self._auth_code(err), generation=generation, cred=cred)

    # ------------------------------------------------------------------
    # 主入口
    # ------------------------------------------------------------------

    async def refresh(
        self,
        *,
        uid: str,
        pool: Any,
        upstream: Any,
        store: Any = None,
        force: bool = False,
        within: float = 600,
    ) -> Account | None:
        """必要时刷新并返回**可立即用于发请求**的当前凭证。

        返回 None 表示账号已不可用（不存在 / 已锁定 / 刷新被拒 / 结果已过期）。
        非凭证类刷新失败会抛出原异常，由调用方决定是否冷却/报错。

        单飞语义：同一 UID 并发调用时，后到者等待，看到凭证已被前者换新后
        直接复用结果，不会再发一次 refresh（避免旧 refresh token 被用两次）。
        """
        observed = pool.peek_by_uid(uid)
        if observed is None:
            return None
        observed_cred = (observed.access_token, observed.refresh_token)
        gen_fn = getattr(pool, "credential_generation", None)
        observed_gen = gen_fn(uid) if gen_fn is not None else 0

        async with self._lock_for(uid):
            current = pool.peek_by_uid(uid)
            if current is None:
                return None
            auth_lock = getattr(pool, "auth_lock", None)
            if auth_lock is not None and auth_lock(uid)[0]:
                return None

            # 等待期间别人已换发凭证：直接复用，不再打上游。
            now_gen = gen_fn(uid) if gen_fn is not None else 0
            if (current.access_token, current.refresh_token) != observed_cred or now_gen != observed_gen:
                logger.info("refresh uid=%s: 复用并发刷新结果", uid)
                # 复用分支同样不得把已锁定的账号当成可用。
                if auth_lock is not None and auth_lock(uid)[0]:
                    return None
                return current

            if not force and not current.needs_refresh(within):
                return current

            generation = now_gen
            snapshot = (current.access_token, current.refresh_token)

            # 在副本上刷新：池内对象保持可用，失败也不会污染正在服务的凭证。
            clone = dataclasses.replace(current)
            try:
                await upstream.refresh_token(clone)
            except UpstreamError as err:
                if is_auth_error(err):
                    self._lock_uid(pool, uid, err, generation, snapshot)
                else:
                    pool.note_error(uid)
                raise
            except Exception:
                pool.note_error(uid)
                raise

            # 身份护栏：刷新不得改变账号归属。
            if clone.uid != current.uid or (
                clone.enterprise_id and current.enterprise_id and clone.enterprise_id != current.enterprise_id
            ):
                logger.warning("refresh uid=%s: 刷新返回的身份不匹配，拒绝写回", uid)
                self._lock_uid(
                    pool,
                    uid,
                    UpstreamError(ErrKind.session_dead, msg="刷新身份不匹配"),
                    generation,
                    snapshot,
                )
                return None

            # 期间发生了重新授权：丢弃本次结果（世代已前进）。
            if gen_fn is not None and gen_fn(uid) != generation:
                logger.info("refresh uid=%s: 凭证已被更新的授权替换，丢弃本次刷新结果", uid)
                return pool.peek_by_uid(uid)

            # 期间有同账号请求确认凭证失效并上锁：刷新成功也不能解除该锁定
            # （只有 OAuth 重新授权可以），否则会绕过重新授权继续用旧凭证身份。
            if auth_lock is not None and auth_lock(uid)[0]:
                logger.info("refresh uid=%s: 账号在刷新期间已被要求重新授权，放弃写回", uid)
                return None

            if not clone.access_token or not clone.access_token.strip():
                # 上游「成功」但没给 token：按凭证失效处理，避免用空 token 发请求。
                self._lock_uid(
                    pool,
                    uid,
                    UpstreamError(ErrKind.session_dead, msg="刷新未返回 accessToken"),
                    generation,
                    snapshot,
                )
                return None

            # 先持久化（含原文件路径/最新别名/UID 归属校验），成功后才装回内存。
            if store is not None:
                try:
                    disk = store.get(uid)
                except FileNotFoundError:
                    logger.info("refresh uid=%s: 凭证文件已被删除，放弃写回", uid)
                    return None
                # 落盘前再校验一次文件归属与磁盘当前凭证，防止覆盖其他账号/新授权。
                if disk.uid != uid:
                    logger.warning("refresh uid=%s: 凭证文件归属不符，放弃写回", uid)
                    return None
                if gen_fn is not None and gen_fn(uid) != generation:
                    logger.info("refresh uid=%s: 落盘前发现凭证已更新，放弃写回", uid)
                    return pool.peek_by_uid(uid)
                clone.alias = disk.alias
                clone.file_path = disk.file_path or clone.file_path
                store.save(clone)  # 内部校验文件归属，拒绝覆盖其他账号

            # 写回池：刷新专用入口，绝不解除 reauth 锁定 / 人工禁用。
            replace = getattr(pool, "replace_after_refresh", None)
            if replace is not None:
                if not replace(clone):
                    logger.info("refresh uid=%s: 刷新结果未被接受（已锁定或不存在）", uid)
                    return None
            elif hasattr(pool, "install_credential"):
                # 保守兜底：只提供 install 的旧实现也仅在未锁定时写回。
                if auth_lock is not None and auth_lock(uid)[0]:
                    return None
                pool.install_credential(clone)
            else:
                pool.add(clone)
            logger.info("refresh uid=%s: 凭证已刷新并写回（世代 %s）", uid, generation + 1)
            return clone


_default_coordinator = RefreshCoordinator()


def get_coordinator(state: Any = None) -> RefreshCoordinator:
    """取状态上注入的协调器；测试用的轻量 state 回退到进程级单例。"""
    injected = getattr(state, "refresh", None) if state is not None else None
    return injected if isinstance(injected, RefreshCoordinator) else _default_coordinator
