"""定时任务调度器：每日签到、token 保活与猫猫旅行。

对齐 Go 实现：workbuddy2api/internal/scheduler/scheduler.go 与 travel.go。
"""

from __future__ import annotations

import asyncio
from datetime import datetime, timedelta, timezone
import logging
import threading
from typing import TYPE_CHECKING, Any, Callable

from .upstream import ErrKind, UpstreamClient, UpstreamError, is_auth_error, supports_checkin
from .refresh import get_coordinator

if TYPE_CHECKING:
    from .config import Config
    from .models import Account

logger = logging.getLogger("wb2api.scheduler")

CST_TZ = timezone(timedelta(hours=8))


def cst_day(dt: datetime | None = None) -> str:
    """返回 dt 所属的上游自然日（CST，UTC+8），格式 YYYY-MM-DD。"""
    if dt is None:
        dt = datetime.now(timezone.utc)
    return dt.astimezone(CST_TZ).strftime("%Y-%m-%d")


def next_fire(now: datetime, hours: list[int]) -> datetime | None:
    """返回 now 之后最近的一个整点触发时间；hours 为本地小时列表（0-23）。"""
    if not hours:
        return None
    earliest: datetime | None = None
    for h in hours:
        t = now.replace(hour=h, minute=0, second=0, microsecond=0)
        if t <= now:
            t += timedelta(days=1)
        if earliest is None or t < earliest:
            earliest = t
    return earliest


class Scheduler:
    """定时调度器：按配置小时触发签到与保活，支持运行时配置热重载。"""

    def __init__(
        self,
        pool: Any,
        upstream: UpstreamClient,
        config_provider: Callable[[], Config],
        save_account: Callable[[Account], None] | None = None,
        *,
        store: Any = None,
        coordinator: Any = None,
    ) -> None:
        self.pool = pool
        self.upstream = upstream
        self.config_provider = config_provider
        self.save_account = save_account
        self.store = store
        self.coordinator = coordinator

        self._lock = threading.Lock()
        self._adopt_tried: dict[str, str] = {}
        self._running = False

    def _refresh_coordinator(self) -> Any:
        """取共享刷新协调器；只提供旧接口的测试替身返回 None。"""
        if self.coordinator is not None:
            return self.coordinator
        if not hasattr(self.pool, "peek_by_uid"):
            return None
        return get_coordinator(None)

    def adopt_tried_today(self, uid: str) -> bool:
        """检查该账号今日是否已尝试领养但门槛未达。"""
        with self._lock:
            return self._adopt_tried.get(uid) == cst_day()

    def mark_adopt_tried(self, uid: str) -> None:
        """标记该账号今日领养门槛未达，当日不再重试。"""
        with self._lock:
            self._adopt_tried[uid] = cst_day()

    # ------------------------------------------------------------------
    # 凭证失效处理
    # ------------------------------------------------------------------

    def _auth_locked(self, uid: str) -> bool:
        """账号是否处于「必须重新授权」锁定（跳过一切后续上游调用）。"""
        try:
            return bool(self.pool.auth_lock(uid)[0])
        except AttributeError:  # 兼容只实现旧接口的测试替身
            return False

    def _lock_on_auth_error(
        self,
        uid: str,
        err: BaseException,
        snapshot: tuple[int | None, tuple[str, str] | None] | None = None,
    ) -> bool:
        """上游明确返回凭证失效时锁定账号；返回是否已锁定。"""
        if not is_auth_error(err):
            return False
        lock = getattr(self.pool, "lock_for_reauth", None)
        if lock is None:
            return False
        code = "session_expired" if isinstance(err, UpstreamError) and err.kind == ErrKind.session_dead else (
            "upstream_403" if isinstance(err, UpstreamError) and err.status == 403 else "upstream_401"
        )
        generation, cred = snapshot or (None, None)
        return bool(lock(uid, code, generation=generation, cred=cred))

    def _snapshot(self, account: Account) -> tuple[int | None, tuple[str, str] | None]:
        """请求派发前的凭证快照（必须在 await 之前取）。"""
        gen_fn = getattr(self.pool, "credential_generation", None)
        gen = gen_fn(account.uid) if gen_fn is not None else 0
        return (gen if gen > 0 else None), (account.access_token, account.refresh_token)

    # ------------------------------------------------------------------
    # 调度循环
    # ------------------------------------------------------------------

    def next_wake(self, now: datetime) -> tuple[datetime | None, list[str]]:
        """计算下一次唤醒时刻及该时刻需执行的任务列表。"""
        cfg = self.config_provider()
        sched = cfg.schedule
        slots: list[tuple[datetime, str]] = []

        if sched.checkin_enabled and sched.checkin_hours:
            t = next_fire(now, sched.checkin_hours)
            if t is not None:
                slots.append((t, "checkin"))

        if sched.keepalive_enabled and sched.keepalive_hours:
            t = next_fire(now, sched.keepalive_hours)
            if t is not None:
                slots.append((t, "keepalive"))

        if not slots:
            return None, []

        earliest = min(sl[0] for sl in slots)
        kinds = [sl[1] for sl in slots if sl[0] == earliest]
        return earliest, kinds

    async def run(self) -> None:
        """调度主循环，阻塞直到被取消。"""
        self._running = True
        try:
            while self._running:
                now = datetime.now().astimezone()
                earliest, kinds = self.next_wake(now)
                if earliest is None:
                    try:
                        await asyncio.sleep(5.0)
                    except asyncio.CancelledError:
                        break
                    continue

                diff = (earliest - now).total_seconds()
                if diff <= 0.5:
                    for kind in kinds:
                        if kind == "checkin":
                            await self.run_checkin_now()
                        elif kind == "keepalive":
                            await self.run_keepalive_now()
                    try:
                        await asyncio.sleep(1.0)
                    except asyncio.CancelledError:
                        break
                else:
                    try:
                        # 每次至多睡 10s，以便及时响应配置热重载
                        await asyncio.sleep(min(diff, 10.0))
                    except asyncio.CancelledError:
                        break
        finally:
            self._running = False

    def stop(self) -> None:
        """停止调度主循环。"""
        self._running = False

    # ------------------------------------------------------------------
    # 派发时校验
    # ------------------------------------------------------------------

    def _dispatch_account(self, uid: str) -> tuple[Account, tuple[int, tuple[str, str] | None]] | None:
        """在**即将发请求**的时刻取当前凭证与快照；已锁定/已换号则返回 None。

        所有入口在每次 ``await`` 之后都必须重新调用本方法，不能用循环开始时
        拿到的旧 Account 对象继续发请求（等待期间账号可能被锁定或重新授权）。
        """
        if self._auth_locked(uid):
            return None
        account = self.pool.auth_by_uid(uid)
        if account is None or not account.refresh_token:
            return None
        return account, self._snapshot(account)

    async def run_checkin_now(self) -> None:
        """立即对所有可用账号执行签到 + 刷新余额 + 解冻，收尾推进猫猫旅行。"""
        accounts_status = self.pool.list()
        for st in accounts_status:
            if st.disabled:
                continue
            dispatched = self._dispatch_account(st.uid)
            if dispatched is None:
                continue
            a, snap = dispatched
            # 国际版无签到接口：跳过，避免发出必然失败的请求。
            if not supports_checkin(a):
                continue
            try:
                cr = await self.upstream.daily_checkin(a)
            except Exception as e:
                logger.warning("daily_checkin failed uid=%s: %s", st.uid, e)
                # 凭证失效：立即锁定，本轮不再继续该账号后续调用。
                if self._lock_on_auth_error(st.uid, e, snap):
                    continue
                cr = None
            # 国际版 unsupported：跳过余额查询（其 billing 路径仍需探测，见下）。
            if cr is not None and cr.unsupported:
                continue

            # 上一个 await 之后重新派发：账号可能已被锁定或换发新凭证。
            dispatched = self._dispatch_account(st.uid)
            if dispatched is None:
                continue
            a, snap = dispatched
            try:
                credits_res = await self.upstream.user_resource(a)
                remain = credits_res.remain
                self.pool.reenable_if_credits(st.uid, remain)
            except Exception as e:
                logger.warning("user_resource failed uid=%s: %s", st.uid, e)
                self._lock_on_auth_error(st.uid, e, snap)
                continue

        await self.run_travel_now()

    async def run_keepalive_now(self) -> None:
        """立即对所有可用账号刷新 token 并持久化；识别失效 session。

        真实账号池统一走进程级刷新协调器：克隆刷新（不就地改写池内对象）、
        同 UID 单飞、世代护栏（不覆盖新授权）、冷却中立（不动冷却/熔断/人工禁用）。
        """
        accounts_status = self.pool.list()
        for st in accounts_status:
            if st.disabled:
                continue
            dispatched = self._dispatch_account(st.uid)
            if dispatched is None:
                continue
            a, snap = dispatched
            coordinator = self._refresh_coordinator()
            if coordinator is None:
                # 仅旧式轻量池（无凭证世代概念）走这里，保持原有保活行为。
                await self._legacy_keepalive(a)
                continue
            try:
                fresh = await coordinator.refresh(
                    uid=a.uid,
                    pool=self.pool,
                    upstream=self.upstream,
                    store=self.store,
                    force=True,
                )
            except UpstreamError as ue:
                logger.warning("keepalive failed uid=%s: %s", st.uid, ue)
                # 真实池：凭证失效即锁定，绝不再走 note_session_dead 计数兜底，
                # 也不会用被拒凭证继续请求。
                if is_auth_error(ue):
                    continue
                if ue.kind == ErrKind.session_dead:
                    self.pool.note_session_dead(st.uid)
                continue
            except Exception as e:
                logger.warning("keepalive failed uid=%s: %s", st.uid, e)
                continue

            if fresh is None:
                # 账号已不可用（已锁定 / 文件被删）或本次结果已过期。
                continue
            self.pool.clear_session_dead(st.uid)

    async def _legacy_keepalive(self, account: Account) -> None:
        """旧式轻量池（无凭证世代/锁定语义）的保活路径，保持原行为。"""
        try:
            await self.upstream.refresh_token(account)
        except UpstreamError as ue:
            logger.warning("keepalive failed uid=%s: %s", account.uid, ue)
            if ue.kind == ErrKind.session_dead:
                self.pool.note_session_dead(account.uid)
            return
        except Exception as e:  # noqa: BLE001
            logger.warning("keepalive failed uid=%s: %s", account.uid, e)
            return
        self.pool.clear_session_dead(account.uid)
        if self.save_account:
            try:
                self.save_account(account)
            except Exception as e:  # noqa: BLE001
                logger.warning("save_account failed uid=%s: %s", account.uid, e)

    async def run_travel_now(self) -> None:
        """对所有可用账号推进一趟旅行状态机（限速 0.8s 避免风控）。"""
        accounts_status = self.pool.list()
        first = True
        for st in accounts_status:
            if st.disabled:
                continue
            # 限速等待放在派发之前；等完再检查一次，避免用旧对象发起新请求。
            if not first:
                await asyncio.sleep(0.8)
            first = False
            dispatched = self._dispatch_account(st.uid)
            if dispatched is None:
                continue
            a, snap = dispatched
            # 国际版无成长中心接口：跳过，避免发出必然失败的请求。
            if not supports_checkin(a):
                continue
            if self.adopt_tried_today(a.uid):
                continue
            try:
                res = await self.upstream.travel_once(a)
                if res.action == "skip" and "门槛" in res.message:
                    self.mark_adopt_tried(a.uid)
            except Exception as e:
                logger.warning("travel_once failed uid=%s: %s", a.uid, e)
                self._lock_on_auth_error(a.uid, e, snap)
