"""聊天转发核心：账号轮转 + 会话粘性 + 在途租约 + 错误策略 + 统计/日志。

/v1/chat/completions、/api/chat、/api/chat/stream 共用本模块，避免逻辑分叉。
"""

from __future__ import annotations

import asyncio
import json
import logging
import time
import uuid
from collections.abc import AsyncIterator, Callable
from dataclasses import dataclass, field
from typing import Any

import httpx

from .app_state import AppState
from .metrics import Delta as MetricsDelta
from .models import (
    REAUTH_REQUIRED_CODE,
    REAUTH_REQUIRED_MESSAGE,
    Account,
    split_region_prefix,
)
from .session import extract_key
from .refresh import get_coordinator
from .sse import aggregate, normalize_frame
from .upstream import ErrKind, UpstreamError, auth_envelope_code, auth_error_code, classify, is_auth_error

logger = logging.getLogger("wb2api.chat")

# 进程级请求序号（表格日志）。
_chat_seq = 0
_not_found_cooldown = 60.0  # 上游 404 固定短冷却


def lock_account(
    state: AppState,
    uid: str,
    code: str,
    *,
    generation: int | None = None,
    cred: tuple[str, str] | None = None,
) -> bool:
    """按请求派发时的凭证快照锁定账号，过期结果自动丢弃。"""
    return state.pool.lock_for_reauth(uid, code, generation=generation, cred=cred)


def is_auth_locked(state: AppState, uid: str) -> bool:
    """报告账号当前是否处于「必须重新授权」锁定。"""
    locked, _, _ = state.pool.auth_lock(uid)
    return locked


class NoHealthyAccount(Exception):
    """所有账号不可用（冷却/禁用/占满）。"""


class AccountReauthRequired(Exception):
    """账号凭证已失效，必须先重新授权（固定路由不得借用其他账号）。"""

    def __init__(self, uid: str, code: str = "") -> None:
        super().__init__(REAUTH_REQUIRED_MESSAGE)
        self.uid = uid
        self.code = code or REAUTH_REQUIRED_CODE


class ChatBadRequest(Exception):
    """客户端请求体问题（超限/畸形）。"""

    def __init__(self, message: str, status: int = 400) -> None:
        super().__init__(message)
        self.status = status


class ChatUpstreamParse(Exception):
    """上游返回了无法解析的流（对外仅暴露稳定错误码，不带原文）。"""


# ---------------------------------------------------------------------------
# 请求级统计 / 日志
# ---------------------------------------------------------------------------


@dataclass
class ChatStat:
    start: float
    model: str
    mode: str  # stream | sync
    uid: str = ""
    status: int = 0
    ttfb: float = 0.0
    toks: int = -1
    usage: dict[str, Any] | None = None
    logged: bool = False
    echo_model: str = ""

    def done(self, state: AppState) -> None:
        if self.logged:
            return
        self.logged = True
        self._record(state)
        self._log_row()

    def _record(self, state: AppState) -> None:
        if not state.cfg.server.metrics_enabled:
            return
        latency = time.time() - self.start
        u = self.usage or {}
        d = MetricsDelta(
            model=self.model,
            stream=self.mode == "stream",
            ok=200 <= self.status < 300,
            ttfb_ms=int(self.ttfb * 1000) if self.ttfb > 0 else 0,
            latency_ms=int(latency * 1000),
            has_usage=self.usage is not None,
        )
        if self.usage is not None:
            detail = parse_usage(u)
            d.prompt_tokens = detail["prompt_tokens"]
            d.completion_tokens = detail["completion_tokens"]
            d.total_tokens = detail["total_tokens"]
            d.cache_hit_tokens = detail["cache_hit_tokens"]
            d.cache_miss_tokens = detail["cache_miss_tokens"]
            d.cache_write_tokens = detail["cache_write_tokens"]
            d.cache_read_tokens = detail["cache_read_tokens"]
            d.cache_creation_tokens = detail["cache_creation_tokens"]
            d.credit = detail["credit"]
        state.metrics.record(d)

    def _log_row(self) -> None:
        global _chat_seq
        _chat_seq += 1
        model = self.model[:11]
        total = time.time() - self.start
        tok_field = "-"
        tokps = "-"
        if self.toks >= 0:
            tok_field = str(self.toks)
            tokps = f"{(self.toks / total):.1f}" if total > 0 else "0.0"
        ttfb = f"{int(self.ttfb * 1000)}ms" if self.ttfb > 0 else "-"
        uid = (self.uid[:8] if self.uid else "-") or "-"
        logger.info(
            "| #%03d | %s | %s | %s | %d | uid=%s | TTFB=%s | tok=%s | %stok/s | total=%.1fs |",
            _chat_seq,
            time.strftime("%H:%M:%S"),
            model,
            self.mode,
            self.status,
            uid,
            ttfb,
            tok_field,
            tokps,
            total,
        )


def parse_usage(u: dict[str, Any]) -> dict[str, Any]:
    """把上游 usage 归一化（兼容 OpenAI / Anthropic 两套缓存字段）。"""

    def as_int(key: str) -> int:
        v = u.get(key)
        if isinstance(v, bool):
            return 0
        if isinstance(v, (int, float)):
            return int(v)
        return 0

    def as_float(key: str) -> float:
        v = u.get(key)
        if isinstance(v, (int, float)) and not isinstance(v, bool):
            return float(v)
        return 0.0

    d = {
        "prompt_tokens": as_int("prompt_tokens"),
        "completion_tokens": as_int("completion_tokens"),
        "total_tokens": as_int("total_tokens"),
        "cache_hit_tokens": as_int("prompt_cache_hit_tokens"),
        "cache_miss_tokens": as_int("prompt_cache_miss_tokens"),
        "cache_write_tokens": as_int("prompt_cache_write_tokens"),
        "cache_read_tokens": as_int("cache_read_input_tokens"),
        "cache_creation_tokens": as_int("cache_creation_input_tokens"),
        "credit": as_float("credit"),
    }
    cached = as_int("cached_tokens")
    if cached > d["cache_hit_tokens"]:
        d["cache_hit_tokens"] = cached
    if d["total_tokens"] == 0:
        d["total_tokens"] = d["prompt_tokens"] + d["completion_tokens"]
    return d


def peek_model(body: bytes) -> tuple[bool, str, str, str]:
    """探测请求体中的流式标志与模型名称。

    返回 (stream, region, bare, client_model)
    """
    try:
        obj = json.loads(body)
    except (ValueError, TypeError):
        return False, "", "", ""
    if not isinstance(obj, dict):
        return False, "", "", ""
    stream = bool(obj.get("stream"))
    raw_model = obj.get("model") if isinstance(obj.get("model"), str) else ""
    client_model = raw_model or ""
    region, bare = split_region_prefix(client_model)
    return stream, region, bare, client_model


def _peek(body: bytes) -> tuple[bool, str]:
    stream, _region, bare, _client_model = peek_model(body)
    return stream, bare


# ---------------------------------------------------------------------------
# 错误策略
# ---------------------------------------------------------------------------


def apply_error_policy(
    state: AppState,
    uid: str,
    kind: ErrKind,
    resp_body: str,
    model: str,
    *,
    status: int = 0,
    generation: int = 0,
    cred: tuple[str, str] | None = None,
) -> None:
    """按错误分类施加冷却/禁用/熔断（对齐旧网关 applyErrorPolicy）。

    凭证失效（auth / 首次确认的 12153）走 ``lock_account``：这是永久锁定，
    只有重新授权才能解除；其它类别保持原有冷却/熔断语义不变。
    """
    pool = state.pool
    soft = state.cfg.cooldown.soft_rate_seconds
    if kind == ErrKind.hard_credit:
        pool.cooldown_until_tomorrow_4am(uid, "余额不足")
    elif kind == ErrKind.soft_rate:
        from .upstream import parse_soft_rate_reset

        reset_at = parse_soft_rate_reset(resp_body)
        if reset_at is not None:
            pool.cooldown_soft_for_model(uid, soft, reset_at, model, "429 model rate limit")
        else:
            pool.cooldown(uid, "soft_rate", soft, "429 rate limit")
    elif kind == ErrKind.session_dead:
        # 结构化 12153 一旦确认即锁定（不再等连续 3 次）。
        lock_account(state, uid, "session_expired", generation=generation, cred=cred)
    elif kind == ErrKind.auth:
        lock_account(
            state,
            uid,
            "upstream_403" if status == 403 else "upstream_401",
            generation=generation,
            cred=cred,
        )
    elif kind == ErrKind.not_found:
        pool.cooldown(uid, "soft_rate", _not_found_cooldown, "upstream 404")
    elif kind == ErrKind.server:
        pool.note_error(uid)
    # bad_params / client / fingerprint / none：只换号不罚


async def _refresh_if_needed(state: AppState, account: Account) -> Account | None:
    """token 临近过期则刷新；返回可立即使用的当前凭证，不可用返回 None。

    统一走进程级 ``RefreshCoordinator``（同 UID 单飞 + 克隆刷新 + 世代护栏），
    因此并发聊天不会把同一个 refresh token 发两次，也不会就地改写池内对象。
    刷新被上游明确拒绝（401 / 凭证过期 403 / 无 accessToken）时立即锁定账号。
    """
    if not account.needs_refresh(600):
        return account
    coordinator = get_coordinator(state)
    try:
        return await coordinator.refresh(
            uid=account.uid,
            pool=state.pool,
            upstream=state.upstream,
            store=state.store,
        )
    except UpstreamError as e:
        if is_auth_error(e):
            return None
        logger.warning("refresh uid=%s error: %s", account.uid, e)
        return None
    except Exception as e:  # noqa: BLE001
        logger.warning("refresh uid=%s error: %s", account.uid, e)
        return None


# ---------------------------------------------------------------------------
# 轮转：为一次请求选中可用账号并打开上游流
# ---------------------------------------------------------------------------


@dataclass
class _Prepared:
    account: Account
    response: httpx.Response
    uid: str
    sticky_uid: str
    sess_key: str
    tried: set[str] = field(default_factory=set)
    # 请求派发时的凭证世代/快照：流中迟到的失效结果不得锁定新凭证。
    generation: int = 0
    cred: tuple[str, str] = ("", "")


class _Lease:
    """在途租约释放器（幂等）。"""

    def __init__(self, state: AppState, uid: str) -> None:
        self._state = state
        self._uid = uid

    def release(self) -> None:
        if self._uid:
            self._state.pool.release(self._uid)
            self._uid = ""


async def _select_account(
    state: AppState,
    tried: set[str],
    model: str,
    sticky_uid: str,
    sess_key: str,
    region: str = "",
) -> Account | None:
    """选号 + 占用租约；粘性号不可用时解绑并回落普通轮换。"""
    pool = state.pool
    acct: Account | None = None
    if sticky_uid:
        acct = pool.pick_by_uid(sticky_uid)
        if acct is not None:
            if region in ("cn", "global") and acct.is_global() != (region == "global"):
                acct = None
                if sess_key:
                    state.sticky.unbind(sess_key)
        else:
            if sess_key:
                state.sticky.unbind(sess_key)
    if acct is None:
        acct = pool.pick_excluding_for_model(tried, model, region=region)
    if acct is None:
        return None
    if not pool.acquire(acct.uid):
        if sticky_uid and acct.uid == sticky_uid and sess_key:
            state.sticky.unbind(sess_key)
        return None
    return acct


async def open_stream(
    state: AppState,
    body: bytes,
    *,
    max_rotate: int = 3,
    pinned_uid: str = "",
) -> _Prepared:
    """轮转选中账号并打开上游 SSE 流。

    成功返回 _Prepared（调用方负责遍历 response.aiter_lines() 并在结束时 release）。
    失败抛 NoHealthyAccount；固定路由的上游凭证失效抛 AccountReauthRequired。
    """
    _stream, region, bare, _client_model = peek_model(body)
    pool = state.pool

    conversation_id = extract_key(body)
    sess_key = ""
    sticky_uid = pinned_uid
    if not sticky_uid and state.cfg.session_sticky.enabled:
        sess_key = conversation_id
        if sess_key:
            resolved = state.sticky.resolve(sess_key)
            sticky_uid = resolved or ""

    # 固定路由：账号已锁定凭证失效时直接拒绝，绝不借用同区域其他账号。
    if pinned_uid:
        locked, code, _at = pool.auth_lock(pinned_uid)
        if locked:
            raise AccountReauthRequired(pinned_uid, code)

    tried: set[str] = set()
    seen_errors: list[UpstreamError] = []
    turn_id = uuid.uuid4().hex
    conversation_id = conversation_id or uuid.uuid4().hex

    for _ in range(max_rotate):
        acct = await _select_account(state, tried, bare, sticky_uid, sess_key, region=region)
        if acct is None:
            break
        tried.add(acct.uid)
        lease = _Lease(state, acct.uid)
        try:
            refreshed = await _refresh_if_needed(state, acct)
            if refreshed is None:
                lease.release()
                if sticky_uid and acct.uid == sticky_uid:
                    if sess_key:
                        state.sticky.unbind(sess_key)
                    sticky_uid = ""
                if pinned_uid and acct.uid == pinned_uid:
                    locked, code, _at = pool.auth_lock(acct.uid)
                    if locked:
                        raise AccountReauthRequired(acct.uid, code)
                continue
            acct = refreshed

            # 请求派发前的凭证快照（刷新之后取）：过期结果（含同 token 字符串的
            # 旧请求）不得锁定已经更新的凭证。
            generation, at, rt = pool.peek_credential_snapshot(acct.uid)
            cred_snapshot = (
                (acct.access_token, acct.refresh_token) if (acct.access_token or acct.refresh_token) else (at, rt)
            )

            try:
                resp, status, raw = await state.upstream.chat_stream(
                    acct, body, conversation_id=sess_key if acct.is_global() else conversation_id, turn_id=turn_id
                )
            except UpstreamError as e:
                lease.release()
                seen_errors.append(e)
                if is_auth_error(e):
                    lock_account(state, acct.uid, auth_error_code(e), generation=generation, cred=cred_snapshot)
                if sticky_uid and acct.uid == sticky_uid:
                    if sess_key:
                        state.sticky.unbind(sess_key)
                    sticky_uid = ""
                if pinned_uid and acct.uid == pinned_uid and is_auth_locked(state, acct.uid):
                    raise AccountReauthRequired(acct.uid) from e
                continue

            if status >= 400 or resp is None:
                resp_body = raw.decode("utf-8", errors="replace")
                cn = not acct.is_global()
                kind = classify(status, resp_body, cn_chat=cn)
                if cn and kind == ErrKind.bad_params:
                    raise ChatBadRequest(resp_body[:500] or "上游拒绝聊天参数")
                seen_errors.append(UpstreamError(kind=kind, status=status, msg=resp_body))
                apply_error_policy(
                    state,
                    acct.uid,
                    kind,
                    resp_body,
                    bare,
                    status=status,
                    generation=generation,
                    cred=cred_snapshot,
                )
                lease.release()
                if sticky_uid and acct.uid == sticky_uid:
                    if sess_key:
                        state.sticky.unbind(sess_key)
                    sticky_uid = ""
                if pinned_uid and acct.uid == pinned_uid and is_auth_locked(state, acct.uid):
                    raise AccountReauthRequired(acct.uid)
                continue

            pool.note_success(acct.uid)
            if sess_key:
                state.sticky.bind(sess_key, acct.uid)
            return _Prepared(
                account=acct,
                response=resp,
                uid=acct.uid,
                sticky_uid=sticky_uid,
                sess_key=sess_key,
                tried=tried,
                generation=generation,
                cred=cred_snapshot,
            )
        except Exception:
            lease.release()
            raise

    # 对外只暴露稳定分类，绝不把上游原文（可能含请求/账号上下文）拼进错误。
    kinds = sorted({e.kind.value for e in seen_errors}) if seen_errors else []
    detail = f" ({', '.join(kinds)})" if kinds else ""
    raise NoHealthyAccount("all accounts unavailable (cooling/disabled)" + detail)


# ---------------------------------------------------------------------------
# 非流式聚合
# ---------------------------------------------------------------------------


async def chat_non_stream(
    state: AppState,
    body: bytes,
    *,
    max_rotate: int = 3,
    pinned_uid: str = "",
) -> tuple[int, dict[str, Any], ChatStat]:
    """非流式：轮转打开上游流并本地聚合为单个响应。

    聚合过程中若遇到结构化凭证失效信封，立即锁定账号并返回 OpenAI 错误体，
    绝不把「空 content 的 200」当成正常补全。
    """
    _stream, region, bare, client_model = peek_model(body)
    st = ChatStat(start=time.time(), model=bare or "-", mode="sync", echo_model=client_model)
    prepared = await open_stream(state, body, max_rotate=max_rotate, pinned_uid=pinned_uid)
    st.uid = prepared.uid
    lease = _Lease(state, prepared.uid)
    stream = prepared.response
    auth_code = ""

    try:

        async def _lines() -> AsyncIterator[str]:
            nonlocal auth_code
            if stream is None:
                return
            async for line in _iter_lines(state, stream):
                auth_code = auth_code or _auth_code_from_sse_line(line)
                yield line

        try:
            resp = await aggregate(_lines(), echo_model=st.echo_model, cn=not prepared.account.is_global())
        except ValueError as e:
            if auth_code:
                lock_account(
                    state,
                    prepared.uid,
                    auth_code,
                    generation=prepared.generation,
                    cred=prepared.cred,
                )
                st.status = 503
                return 503, _auth_error_body(), st
            st.status = 502
            raise ChatUpstreamParse(str(e)) from e

        if auth_code:
            lock_account(
                state,
                prepared.uid,
                auth_code,
                generation=prepared.generation,
                cred=prepared.cred,
            )
            st.status = 503
            return 503, _auth_error_body(), st

        usage = resp.get("usage")
        if isinstance(usage, dict):
            st.usage = usage
            st.toks = parse_usage(usage)["completion_tokens"]
        st.status = 200
        return 200, resp, st
    finally:
        try:
            await prepared.response.aclose()
        except Exception:  # noqa: BLE001
            pass
        lease.release()
        st.done(state)


def _auth_code_from_sse_line(line: str) -> str:
    """从单行 SSE 数据里提取结构化凭证失效码（只认 JSON 字段，不认正文文字）。"""
    trimmed = line.strip()
    if trimmed.startswith("data:"):
        trimmed = trimmed[5:].strip()
    if not trimmed or trimmed == "[DONE]" or not trimmed.startswith("{"):
        return ""
    try:
        obj = json.loads(trimmed)
    except ValueError:
        return ""
    return auth_envelope_code(obj)


def _auth_error_body() -> dict[str, Any]:
    """凭证失效的统一错误体（可对外的稳定 code，不含上游原文）。"""
    return {
        "error": {
            "message": REAUTH_REQUIRED_MESSAGE,
            "type": "api_error",
            "code": REAUTH_REQUIRED_CODE,
        }
    }


async def _iter_lines(state: AppState, response: httpx.Response) -> AsyncIterator[str]:
    """带流中空闲超时的行迭代（对齐 Go monitorBody）。"""
    idle = state.cfg.upstream.idle_timeout
    if idle <= 0:
        async for line in response.aiter_lines():
            yield line
        return
    iterator = response.aiter_lines()
    while True:
        try:
            line = await asyncio.wait_for(iterator.__anext__(), timeout=idle)
        except StopAsyncIteration:
            return
        except asyncio.TimeoutError as e:
            raise UpstreamError(kind=ErrKind.server, msg="stream idle timeout") from e
        yield line


# ---------------------------------------------------------------------------
# 流式透传
# ---------------------------------------------------------------------------


@dataclass
class StreamSession:
    """已打开的上游流，供调用方逐帧透传。"""

    stat: ChatStat
    prepared: _Prepared
    lease: _Lease
    app_state: AppState
    closed: bool = False

    async def frames(self) -> AsyncIterator[str]:
        """产出规范化后的 SSE payload 字符串（不含 "data: " 前缀）。

        流内若出现结构化凭证失效信封（如 ``{"error":{"code":12153}}``），
        立即锁定该账号并按既有 SSE 错误帧语义透出，不再继续转发同一凭证。
        """
        state = self.app_state
        cn = not self.prepared.account.is_global()
        valid = 0
        try:
            async for line in _iter_lines(state, self.prepared.response):
                trimmed = line.rstrip("\r\n")
                if not cn and trimmed.startswith("data: [DONE]"):
                    break
                if trimmed.startswith("data:" if cn else "data: "):
                    payload = trimmed[5:].strip() if cn else trimmed[6:]
                    if cn and payload == "[DONE]":
                        break
                    if self.stat.ttfb == 0.0:
                        self.stat.ttfb = time.time() - self.stat.start
                    try:
                        obj = json.loads(payload)
                    except ValueError:
                        yield payload
                        continue
                    if isinstance(obj, dict):
                        code = auth_envelope_code(obj)
                        if code:
                            lock_account(
                                state,
                                self.prepared.uid,
                                code,
                                generation=self.prepared.generation,
                                cred=self.prepared.cred,
                            )
                            yield '{"error":{"message":"account_reauth_required","type":"upstream_error"}}'
                            valid += 1  # 已产出明确错误帧，不再补「空流」提示
                            break
                        usage = obj.get("usage")
                        if isinstance(usage, dict):
                            self.stat.usage = usage
                            self.stat.toks = parse_usage(usage)["completion_tokens"]
                        payload = json.dumps(
                            normalize_frame(obj, echo_model=self.stat.echo_model, cn=cn),
                            ensure_ascii=False,
                        )
                    valid += 1
                    yield payload
                elif trimmed:
                    yield line
            if valid == 0:
                yield '{"error":{"message":"empty upstream stream","type":"upstream_error"}}'
            yield "[DONE]"
        finally:
            await self.close()

    _state: AppState = None  # type: ignore[assignment]

    async def close(self) -> None:
        if self.closed:
            return
        self.closed = True
        try:
            await self.prepared.response.aclose()
        except Exception:  # noqa: BLE001
            pass
        self.lease.release()
        self.stat.done(self.app_state)


async def open_stream_session(
    state: AppState,
    body: bytes,
    *,
    max_rotate: int = 3,
    pinned_uid: str = "",
) -> StreamSession:
    """打开流式会话（轮转在返回前完成，便于调用方先发 200 头）。"""
    _stream, region, bare, client_model = peek_model(body)
    st = ChatStat(start=time.time(), model=bare or "-", mode="stream", echo_model=client_model)
    prepared = await open_stream(state, body, max_rotate=max_rotate, pinned_uid=pinned_uid)
    st.uid = prepared.uid
    st.status = 200
    sess = StreamSession(stat=st, prepared=prepared, lease=_Lease(state, prepared.uid), app_state=state)
    return sess
