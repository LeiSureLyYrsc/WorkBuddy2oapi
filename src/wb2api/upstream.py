"""CodeBuddy / WorkBuddy 的聊天、模型、计费与登录客户端。"""

from __future__ import annotations

import asyncio
from collections.abc import AsyncIterator
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from enum import Enum
from http import HTTPStatus
import json
import logging
import re
import time
from typing import Any

import httpx

from .cn_catalog import CN_CLI_MODELS
from .headers import (
    CLI_VERSION,
    GLOBAL_CLIENT_UA,
    anonymous_headers,
    billing_headers,
    chat_headers,
    cn_model_headers,
    refresh_headers,
)
from .models import Account, normalize_token_expiry
from .payload import PromptGuard, prepare_body

logger = logging.getLogger("wb2api.upstream")

# 凭证派发守卫所需的账号池钩子（由 AppState 注入，避免 upstream 反向依赖 pool）。
# 只对「已绑定账号」的子请求生效；匿名 OAuth / 身份校验（仅 access token）不套用。
PoolGuard = Any


# ---------------------------------------------------------------------------
# 上游基址与常量
# ---------------------------------------------------------------------------

CHAT_BASE_CN = "https://copilot.tencent.com"
BILLING_BASE_CN = "https://www.codebuddy.cn"
CHAT_BASE_GLOBAL = "https://www.workbuddy.ai"
BILLING_BASE_GLOBAL = "https://www.workbuddy.ai"

# 两阶段登录轮询：浏览器尚未完成 / 换票后账号资料尚未就绪。
LOGIN_TOKEN_PENDING_CODE = 11217
LOGIN_ACCOUNT_PENDING_CODE = 12151

# product.json authentication.attributes.prefixPath。CLI 拼的是 ``/v2${prefixPath}/auth/...``，
# 国内与国际版都是 ``/plugin``；去掉这段会打到不存在的 ``/v2/auth/state``（404 Route Not Found）。
AUTH_PREFIX = "/plugin"

_CN_CORE_HOSTS = frozenset({"copilot.tencent.com", "www.workbuddy.cn", "wb.tencentbuddy.com"})

_CST_TZ = timezone(timedelta(hours=8))
_MODEL_RATE_LIMIT_RE = re.compile(r'"code"\s*:\s*"?6004"?')
_SOFT_RATE_RESET_RE = re.compile(r"将在 (.+?) 重置")

# ---------------------------------------------------------------------------
# 错误分类
# ---------------------------------------------------------------------------


class ErrKind(str, Enum):
    """上游错误类别枚举。"""

    none = "none"
    hard_credit = "hard_credit"
    soft_rate = "soft_rate"
    session_dead = "session_dead"
    not_found = "not_found"
    server = "server"
    bad_params = "bad_params"
    client = "client"
    # fingerprint：网关客户端指纹拦截（业务 code 10085「请求不合法」）。
    # 与普通 client 错误区分开：它由请求指纹（User-Agent / Origin 等）触发，
    # 不是账号问题，也不应触发路径回退或换号。
    fingerprint = "fingerprint"
    # auth：上游明确判定「该账号凭证不可用」（普通 401、明确的 403 凭证过期）。
    # 与 client（请求本身有问题）区分：只有它会锁定账号并要求重新授权。
    auth = "auth"


class UpstreamError(Exception):
    """带分类与状态码的上游错误。"""

    def __init__(self, kind: ErrKind | str, status: int = 0, msg: str = "", code: int = 0) -> None:
        if isinstance(kind, str):
            try:
                self.kind = ErrKind(kind)
            except ValueError:
                self.kind = ErrKind.client
        else:
            self.kind = kind
        self.status = status
        self.msg = msg
        self.code = code
        super().__init__(f"upstream {self.kind.value} (http {self.status}): {self.msg}")


class CredentialSuperseded(UpstreamError):
    """账号在子请求派发前已被锁定或换发新凭证：必须立刻停止本次链路。

    继承 ``UpstreamError`` 以便现有 ``except UpstreamError`` 全覆盖；分类保持
    ``client``，绝不触发换号/冷却/锁定（这不是上游返回的错误）。
    """

    def __init__(self, uid: str, reason: str = "credential superseded") -> None:
        super().__init__(ErrKind.client, msg=reason)
        self.uid = uid


HARD_MARKERS = [
    "insufficient credit",
    "no credit",
    "credit exhausted",
    "out of credit",
    "quota exceeded",
    "quota exhaust",
    "payment required",
    "credit not enough",
    "not enough credit",
    "积分不足",
    "额度不足",
    "余额不足",
    "积分用完",
    "额度用尽",
    "没有积分",
]

SESSION_DEAD_MARKERS = [
    "Offline user session not found",
]

# 业务码 12153 的精确识别：
# * 结构化业务字段 ``"code":12153`` / ``"code":"12153"``（任意 JSON 嵌套）；
# * 旧版纯文本错误「以 12153 开头」（如 "12153 rate limit too many requests"）。
# 绝不做「正文里出现 12153 子串」这种匹配：requestId / 时间戳里出现的数字
# （如 ``{"requestId":"r-12153-907"}``）不代表凭证问题。
_SESSION_DEAD_FIELD_RE = re.compile(r'"code"\s*:\s*"?12153"?(?![0-9])')
_SESSION_DEAD_LEADING_RE = re.compile(r"^\s*(?:code\s*[=:]\s*)?[\"']?12153\b(?![0-9])")

SOFT_RATE_MARKERS = [
    "rate limit",
    "rate-limiting",
    "rate-limited",
    "too many requests",
    "too many",
    "usage limit",
    "请求过于频繁",
    "限流",
]

BAD_PARAMS_MARKER_MSG = "Unmarshal chat params failed"
BAD_PARAMS_MARKER_CODE = '"code":11101'

# 网关客户端指纹拦截：业务 code 10085「请求不合法，如有疑问请联系客服」。
# 由请求指纹（User-Agent / Origin / Referer 等）触发，非账号问题。
FINGERPRINT_CODE = 10085
FINGERPRINT_MARKERS = ("10085", "请求不合法")

# 业务码 12153：上游会话/凭证已失效（结构化错误信封）。
SESSION_DEAD_CODE = 12153

# 403 明确指向凭证问题才算账号失效；模型无权限、通用 forbidden 一律不算。
# 关键词必须自带「失效/无效」语义：只说 "access token" 不够
# （"This access token has no access to the selected model" 是模型权限问题）。
AUTH_403_MARKERS = (
    "invalid access token",
    "access token invalid",
    "access token expired",
    "access token has expired",
    "access token is expired",
    "access token not found",
    "expired access token",
    "invalid token",
    "token expired",
    "token has expired",
    "token is expired",
    "expired token",
    "invalid credential",
    "invalid credentials",
    "credential expired",
    "credentials expired",
    "not authenticated",
    "unauthenticated",
    # 「authorization failed」保持删除：通用 403 也可能这样写
    # （如 "authorization failed: selected model not permitted"），属模型权限问题。
    "authentication failed",
    "login required",
    "登录已过期",
    "登录过期",
    "凭证过期",
    "凭证已失效",
    "令牌过期",
    "令牌无效",
    "未认证",
    "鉴权失败",
)


def _looks_like_auth_403(body: str) -> bool:
    """403 是否明确表达「凭证过期/无效」而不是模型权限或通用禁止。"""
    lower = body.lower()
    return any(m in lower or m in body for m in AUTH_403_MARKERS)


def is_session_dead_text(body: str) -> bool:
    """报告纯文本响应是否明确指向 12153 会话失效（精确匹配，非子串）。

    - ``code`` 业务字段严格等于 12153（``"code":12153`` / ``"code":"12153"``）；
    - 或响应以 12153 开头（旧版纯文本错误）。
    """
    return bool(_SESSION_DEAD_FIELD_RE.search(body) or _SESSION_DEAD_LEADING_RE.match(body))


def is_fingerprint_rejected(body: str) -> bool:
    """报告响应是否指向网关客户端指纹拦截（code 10085「请求不合法」）。

    参考实现（workbuddy-switch）明确：401/403 是鉴权问题、10085 是网关客户端
    指纹拦截。它必须原样暴露，不能被当成「路径不存在」而回退或换号。
    """
    return any(m in body for m in FINGERPRINT_MARKERS)


def is_auth_error(err: BaseException) -> bool:
    """报告异常是否属于「账号凭证确定失效」。"""
    return isinstance(err, UpstreamError) and err.kind in (ErrKind.auth, ErrKind.session_dead)


def auth_error_code(err: UpstreamError) -> str:
    """把上游错误映射成稳定的、可对外的凭证失效错误码。"""
    if err.kind == ErrKind.session_dead:
        return "session_expired"
    if err.status == 403:
        return "upstream_403"
    return "upstream_401"


_CN_QUOTA_CODES = frozenset({14001, 14012, 14013, 14014, 14018, 14019, 14022, 14023, 14024})


def _business_code(value: Any) -> int:
    if type(value) is int:
        return value
    if isinstance(value, str) and re.fullmatch(r"[0-9]{1,8}", value):
        return int(value)
    return 0


def auth_envelope_code(obj: Any) -> str:
    """从结构化 JSON/SSE 对象里识别凭证失效（只认结构化字段，不认正文文本）。

    兼容 ``{"error":{"code":12153}}``、``{"error":{"data":{"code":12153}}}``
    与 ``{"code":12153}`` 三种信封；返回稳定错误码，非凭证错误返回空串。
    """
    if not isinstance(obj, dict):
        return ""
    error = obj.get("error")
    if isinstance(error, dict):
        data = error.get("data")
        nested = _business_code(data.get("code")) if isinstance(data, dict) else 0
        code = nested or _business_code(error.get("code"))
        if code == SESSION_DEAD_CODE:
            return "session_expired"
        for part in (error.get("message"), data.get("message") if isinstance(data, dict) else ""):
            if isinstance(part, str) and "Offline user session not found" in part:
                return "session_expired"
    if _business_code(obj.get("code")) == SESSION_DEAD_CODE:
        return "session_expired"
    return ""


def _cn_chat_error_code(body: str) -> int:
    try:
        obj = json.loads(body)
    except ValueError:
        return 0
    if not isinstance(obj, dict):
        return 0
    error = obj.get("error")
    if isinstance(error, dict):
        data = error.get("data")
        nested = _business_code(data.get("code")) if isinstance(data, dict) else 0
        code = nested or _business_code(error.get("code"))
        if code:
            return code
    return _business_code(obj.get("code"))


def classify(status: int, body: str, *, cn_chat: bool = False) -> ErrKind:
    """按 HTTP 状态码 + body 判定错误类别（判定顺序：自严到宽）。"""
    if status == 402:
        return ErrKind.hard_credit

    if cn_chat:
        code = _cn_chat_error_code(body)
        if code == 11115:
            return ErrKind.bad_params
        if code in _CN_QUOTA_CODES:
            return ErrKind.hard_credit
        if (6000 <= code <= 6008 or code == 14003) and not is_fingerprint_rejected(body):
            return ErrKind.soft_rate

    lower = body.lower()
    for m in HARD_MARKERS:
        if m.lower() in lower or m in body:
            return ErrKind.hard_credit

    for m in SESSION_DEAD_MARKERS:
        if m in body:
            return ErrKind.session_dead

    # 12153 只按结构化 code 字段或「以 12153 开头」的纯文本识别；
    # requestId 等任意位置出现该数字不算凭证问题。
    if is_session_dead_text(body):
        return ErrKind.session_dead

    # 指纹拦截优先于限流/404 兜底：它是明确的客户端问题，必须原样暴露。
    if is_fingerprint_rejected(body):
        return ErrKind.fingerprint

    for m in SOFT_RATE_MARKERS:
        if m.lower() in lower or m in body:
            return ErrKind.soft_rate

    if status == 429:
        return ErrKind.soft_rate

    if status == 404:
        return ErrKind.not_found

    # 凭证失效：普通 401、以及明确表达「凭证过期/无效」的 403。
    # 前面的配额/限流/指纹/参数判定优先，所以这些已知非凭证问题不会被误锁。
    if status == 401:
        return ErrKind.auth
    if status == 403 and _looks_like_auth_403(body):
        return ErrKind.auth

    if status >= 500:
        return ErrKind.server

    if status >= 400:
        if status == 400 and (BAD_PARAMS_MARKER_MSG in body or BAD_PARAMS_MARKER_CODE in body):
            return ErrKind.bad_params
        return ErrKind.client

    return ErrKind.none


Classify = classify


def is_model_rate_limit(body: str) -> bool:
    """报告 body 是否明确指向模型级限流（业务 code 6004）。"""
    return bool(_MODEL_RATE_LIMIT_RE.search(body))


def parse_soft_rate_reset(body: str) -> float | None:
    """从 429 body 解析「将在 … 重置」时间（UTC+8）。成功返回 epoch 秒，失败返回 None。"""
    if not is_model_rate_limit(body):
        return None
    m = _SOFT_RATE_RESET_RE.search(body)
    if not m:
        return None
    ts = m.group(1).strip()
    if ts.endswith(" UTC+8"):
        ts = ts[:-6].strip()
    try:
        dt = datetime.strptime(ts, "%Y-%m-%d %H:%M:%S").replace(tzinfo=_CST_TZ)
        return dt.timestamp()
    except Exception:
        return None


def is_already_checked_in(err: Exception | str) -> bool:
    """判定签到接口返回的是否为「今日已签到」等幂等提示。"""
    s = str(err).lower()
    for m in ("已签到", "already", "checkin", "code=10001", "签到过"):
        if m in s:
            return True
    return False


def is_buddy_task_incomplete(err: Exception) -> bool:
    """判定领养门槛未达标（HTTP 400 + first_buddy task not completed yet）。"""
    if isinstance(err, UpstreamError):
        return err.status == 400 and "first_buddy task not completed yet" in err.msg.lower()
    s = str(err).lower()
    return "400" in s and "first_buddy task not completed yet" in s


def supports_checkin(account: Account) -> bool:
    """该账号档位是否支持签到 / 成长中心（猫猫旅行）。

    实测：签到与成长中心接口为**国内版专有**，国际版（workbuddy.ai）没有对应实现。
    对国际版账号直接跳过，避免发出必然失败的请求（参考实现同此语义）。
    """
    return not account.is_global()


# billing 域路径前缀：国内版固定 /v2/billing/meter；国际版先试 /billing/meter，
# 仅在 404（路径不存在）时回退到 /v2/billing/meter。
BILLING_PREFIX_CN = "/v2/billing/meter"
BILLING_PREFIX_WEB = "/billing/meter"


def billing_path_candidates(account: Account, suffix: str) -> list[str]:
    """返回 billing 路径候选（suffix 形如 "/get-user-resource"）。

    国内版只有一种写法；国际版先网页写法，再回退旧写法。
    """
    if account.is_global():
        primary = f"{BILLING_PREFIX_WEB}{suffix}"
        fallback = f"{BILLING_PREFIX_CN}{suffix}"
        return [primary, fallback]
    return [f"{BILLING_PREFIX_CN}{suffix}"]


# ---------------------------------------------------------------------------
# 数据模型
# ---------------------------------------------------------------------------


@dataclass
class ModelInfo:
    """动态模型信息。"""

    id: str
    name: str
    context_window: int = 0
    max_tokens: int = 0
    efforts: list[str] = field(default_factory=list)


def _token_expiry(data: dict[str, Any], *, cn: bool) -> int:
    if cn:
        expires_at = normalize_token_expiry(data.get("expiresAt"))
        if expires_at > 0:
            return expires_at
    expires_in = int(data.get("expiresIn") or 0)
    return int(time.time() + expires_in) if expires_in > 0 else 0


def _model_token_limit(value: Any) -> int:
    try:
        return max(0, int(value or 0))
    except (ValueError, TypeError, OverflowError):
        return 0


def _cn_catalog_models(product: dict[str, Any], enterprise: list[Any]) -> list[ModelInfo]:
    """以包内列表为默认，云端 CLI 分组可覆盖，企业目录补充带 chat 标签的模型。"""
    by_id: dict[str, dict[str, Any]] = {
        mid: {"maxInputTokens": ctx, "maxOutputTokens": out, "reasoning": {"supportedEfforts": efforts}}
        for mid, ctx, out, efforts in CN_CLI_MODELS
    }
    selected = list(by_id)
    agents = product.get("agents")
    if isinstance(agents, list):
        for agent in agents:
            if isinstance(agent, dict) and agent.get("name") == "cli" and isinstance(agent.get("models"), list):
                selected = [mid for mid in agent["models"] if isinstance(mid, str) and mid]
                break

    models = product.get("models")
    for rows, add_chat_tags in ((models, False), (enterprise, True)):
        if not isinstance(rows, list):
            continue
        for row in rows:
            if not isinstance(row, dict) or not isinstance(mid := row.get("id"), str) or not mid:
                continue
            by_id[mid] = {**by_id.get(mid, {}), **row}
            tags = row.get("tags")
            if add_chat_tags and isinstance(tags, list) and "chat" in tags and mid not in selected:
                selected.insert(0, mid)

    result = []
    for mid in dict.fromkeys(selected):
        model = by_id.get(mid)
        if model is None or model.get("disabled"):
            continue
        reasoning = model.get("reasoning")
        efforts = reasoning.get("supportedEfforts") if isinstance(reasoning, dict) else None
        result.append(ModelInfo(
            id=mid,
            name=str(model.get("name") or mid),
            context_window=_model_token_limit(model.get("maxInputTokens")),
            max_tokens=_model_token_limit(model.get("maxOutputTokens")),
            efforts=[v for v in efforts if isinstance(v, str)] if isinstance(efforts, (list, tuple)) else [],
        ))
    return result


@dataclass
class Credits:
    """账号积分余额。"""

    remain: int = 0
    used: int = 0
    size: int = 0
    packages: int = 0


@dataclass
class ResourcePackage:
    """单个计费套餐包详情。"""

    package_name: str
    cycle_capacity_size: int = 0
    cycle_capacity_used: int = 0
    cycle_capacity_remain: int = 0
    cycle_end_time: str = ""
    recurring: bool = False


@dataclass
class CheckinResult:
    """签到结果。"""

    already: bool
    message: str
    raw: str = ""
    # unsupported：该档位（国际版）无签到接口，未发起请求。
    unsupported: bool = False


@dataclass
class Buddy:
    """猫档案。"""

    id: int
    name: str


@dataclass
class TravelState:
    """猫猫旅行状态。"""

    state: str
    daily_limit_reached: bool = False
    record_id: int = 0
    reward_credit: int = 0


@dataclass
class TravelResult:
    """单账号单趟旅行巡检结果。"""

    uid: str
    action: str
    message: str
    reward: int = 0
    buddy: str = ""


# ---------------------------------------------------------------------------
# 计费包容量聚合辅助函数
# ---------------------------------------------------------------------------


def package_remain_used(p: dict[str, Any]) -> tuple[int, int, int]:
    """按 Cycle* 优先口径计算单个套餐包的 (remain, used, size)。"""
    cycle_size = int(p.get("CycleCapacitySize") or 0)
    cycle_remain = int(p.get("CycleCapacityRemain") or 0)
    cycle_used = int(p.get("CycleCapacityUsed") or 0)
    cap_size = int(p.get("CapacitySize") or 0)
    cap_remain = int(p.get("CapacityRemain") or 0)
    cap_used = int(p.get("CapacityUsed") or 0)

    if cycle_size > 0:
        remain = cycle_remain
        size = cycle_size
        if remain < 0:
            remain = 0
        if remain > size:
            remain = size
        used = size - remain
        if cycle_used > used:
            used = cycle_used
            if size >= used:
                remain = size - used
        return remain, used, size

    remain = cap_remain
    used = cap_used
    size = cap_size
    if used == 0 and size > remain:
        used = size - remain
    return remain, used, size


# ---------------------------------------------------------------------------
# SSE 流式行迭代与空闲监控
# ---------------------------------------------------------------------------


async def iter_lines_with_idle(
    response: httpx.Response,
    idle_timeout: float = 0.0,
) -> AsyncIterator[str]:
    """遍历 SSE 行流，单行读取超时（静默超时）时自动关闭响应并抛出 UpstreamError。"""
    aiter = response.aiter_lines()
    try:
        while True:
            if idle_timeout > 0:
                try:
                    line = await asyncio.wait_for(aiter.__anext__(), timeout=idle_timeout)
                except asyncio.TimeoutError as e:
                    await response.aclose()
                    raise UpstreamError(kind=ErrKind.server, msg="stream idle timeout") from e
                except StopAsyncIteration:
                    break
            else:
                try:
                    line = await aiter.__anext__()
                except StopAsyncIteration:
                    break
            yield line
    finally:
        await response.aclose()


# ---------------------------------------------------------------------------
# 客户端主体
# ---------------------------------------------------------------------------


class UpstreamClient:
    """CodeBuddy / WorkBuddy 统一异步客户端。"""

    def __init__(
        self,
        timeout_seconds: float = 120,
        header_timeout_seconds: float = 0,
        idle_timeout_seconds: float = 0,
        sanitize: bool = True,
        *,
        prompt_guard: Any = None,
        chat_base_cn: str = CHAT_BASE_CN,
        billing_base_cn: str = BILLING_BASE_CN,
        chat_base_global: str = CHAT_BASE_GLOBAL,
        billing_base_global: str = BILLING_BASE_GLOBAL,
        transport: httpx.AsyncBaseTransport | None = None,
    ) -> None:
        self.sanitize = sanitize
        self.prompt_guard = PromptGuard.from_config(prompt_guard)
        self.idle_timeout_seconds = idle_timeout_seconds
        self.efforts: dict[str, list[str]] = {}
        self._cn_default_efforts = {mid: list(efforts) for mid, _, _, efforts in CN_CLI_MODELS if efforts}
        self._cn_efforts: dict[tuple[str, str], dict[str, list[str]]] = {}

        self.chat_base_cn = chat_base_cn
        self.billing_base_cn = billing_base_cn
        self.chat_base_global = chat_base_global
        self.billing_base_global = billing_base_global

        # 账号派发守卫钩子（由 AppState 注入）。默认 None = 不校验（单元测试/裸客户端）。
        # 期望接口（由 AccountPool 提供，鸭子类型）：
        #   auth_lock(uid) -> (locked, code, at)
        #   peek_credential_snapshot(uid) -> (generation, access_token, refresh_token)
        self.pool: PoolGuard | None = None
        header_timeout = header_timeout_seconds if header_timeout_seconds > 0 else (timeout_seconds or 120)
        limits = httpx.Limits(max_keepalive_connections=50, max_connections=100, keepalive_expiry=90.0)

        # 常规 RPC client（带总超时）
        self.http = httpx.AsyncClient(
            timeout=timeout_seconds,
            limits=limits,
            transport=transport,
        )

        # 聊天 SSE client（无总超时，仅首字节/头超时）
        chat_timeout = httpx.Timeout(
            header_timeout,
            connect=header_timeout,
            read=None,
            write=header_timeout,
            pool=header_timeout,
        )
        self.chat_http = httpx.AsyncClient(
            timeout=chat_timeout,
            limits=limits,
            transport=transport,
        )

    async def aclose(self) -> None:
        """关闭客户端底层连接。"""
        await self.http.aclose()
        await self.chat_http.aclose()

    def _chat_base(self, account: Account | None = None, region: str = "") -> str:
        if (account is not None and account.is_global()) or region.lower() == "global":
            return self.chat_base_global
        return self.chat_base_cn

    def _billing_base(self, account: Account | None = None, region: str = "") -> str:
        if (account is not None and account.is_global()) or region.lower() == "global":
            return self.billing_base_global
        return self.billing_base_cn

    # -----------------------------------------------------------------------
    # 账号派发守卫（并发锁定/换号后不得继续用旧凭证发子请求）
    # -----------------------------------------------------------------------

    def _check_dispatch(self, account: Account) -> None:
        """在**每次**账号绑定的子请求派发前校验：账号未被锁定且凭据未变。

        只覆盖「用账号 Bearer 打上游业务接口」的路径（billing / growth / CN 模型
        目录等）。匿名 OAuth（auth/state、auth/token）与仅用 access token 校验
        身份的 ``/plugin/account`` 不套用本守卫。

        校验失败抛 :class:`CredentialSuperseded`：调用方必须停止整条链路，
        不能用旧 token 继续后续调用，也不应把它当成上游错误去冷却/换号。
        """
        pool = self.pool
        if pool is None or not account.uid:
            return
        try:
            locked, _code, _at = pool.auth_lock(account.uid)
        except Exception:  # noqa: BLE001 - 守卫绝不因池实现差异而阻断请求
            return
        if locked:
            raise CredentialSuperseded(account.uid, "account locked for reauth")
        try:
            _gen, access_token, refresh_token = pool.peek_credential_snapshot(account.uid)
        except Exception:  # noqa: BLE001
            return
        if not access_token and not refresh_token:
            # 池内没有该账号（例如手工构造的临时账号）：维持既有行为。
            return
        if access_token != account.access_token or refresh_token != account.refresh_token:
            raise CredentialSuperseded(account.uid, "credential rotated")

    async def _do_json(self, request: httpx.Request) -> Any:
        """发送请求并解信封；HTTP 非 2xx 或业务 code != 0 时抛出 UpstreamError。"""
        resp = await self.http.send(request)
        raw = await resp.aread()
        raw_text = raw.decode("utf-8", errors="replace")

        if resp.status_code >= 400:
            kind = classify(resp.status_code, raw_text)
            try:
                env = json.loads(raw_text)
            except ValueError:
                env = None
            code = _business_code(env.get("code")) if isinstance(env, dict) else 0
            msg = raw_text.strip().replace("\n", " ")
            if len(msg) > 200:
                msg = msg[:200]
            raise UpstreamError(kind=kind, status=resp.status_code, msg=msg, code=code)

        try:
            env = json.loads(raw_text)
        except Exception as e:
            msg = raw_text.strip().replace("\n", " ")
            if len(msg) > 120:
                msg = msg[:120]
            raise UpstreamError(
                kind=ErrKind.client,
                status=resp.status_code,
                msg=f"parse failed: {e} (body: {msg})",
            ) from e

        if not isinstance(env, dict):
            raise UpstreamError(
                kind=ErrKind.client,
                status=resp.status_code,
                msg=f"parse failed: response is not a dict (body: {raw_text[:120]})",
            )

        code = env.get("code", 0)
        msg = str(env.get("msg", ""))
        if code != 0:
            kind = classify(resp.status_code, msg)
            if code == FINGERPRINT_CODE:
                kind = ErrKind.fingerprint
            elif code == SESSION_DEAD_CODE:
                # 结构化 12153：凭证/会话已失效，与正文文案无关。
                kind = ErrKind.session_dead
            elif code == 404:
                kind = ErrKind.not_found
            if kind == ErrKind.none:
                kind = ErrKind.client
            truncated_msg = msg.strip().replace("\n", " ")
            if len(truncated_msg) > 160:
                truncated_msg = truncated_msg[:160]
            hint = ""
            if kind == ErrKind.fingerprint:
                hint = "（网关客户端指纹拦截，请检查请求 User-Agent/Origin；非账号问题）"
            raise UpstreamError(
                kind=kind,
                status=resp.status_code,
                msg=f"code={code} msg={truncated_msg}{hint}",
                code=_business_code(code),
            )

        return env.get("data")

    async def _billing_json(self, account: Account, suffix: str, body: Any) -> Any:
        """发 billing 域请求（POST），带**区域感知路径回退**。

        路径候选见 ``billing_path_candidates``。回退**仅在 404（路径不存在）时**发生；
        401/403/10085（指纹）/传输错误一律原样抛出——把它们当成路径问题会掩盖真因，
        并多打一次无意义的请求。
        """
        base = self._billing_base(account)
        headers = billing_headers(account)
        candidates = billing_path_candidates(account, suffix)
        last_exc: UpstreamError | None = None
        for i, path in enumerate(candidates):
            # 每个候选路径都要重新校验：并发锁定/换号后不得继续发下一个候选。
            self._check_dispatch(account)
            req = self.http.build_request("POST", base + path, headers=headers, json=body)
            try:
                return await self._do_json(req)
            except UpstreamError as e:
                last_exc = e
                if i + 1 < len(candidates) and e.kind == ErrKind.not_found:
                    logger.info("billing 路径 %s 不存在，回退下一候选", path)
                    continue
                raise
        if last_exc is not None:
            raise last_exc
        return None

    # -----------------------------------------------------------------------
    # 登录 / OAuth
    # -----------------------------------------------------------------------

    def _login_platform(self, region: str) -> str:
        """两区账号作用域登录都使用产品的 ``CLI`` 平台。"""
        return "CLI"

    def _login_dummy(self, region: str) -> Account:
        domain = "www.workbuddy.ai" if region.lower() == "global" else httpx.URL(self.chat_base_cn).host
        return Account(domain=domain)

    @staticmethod
    def _is_login_pending(err: UpstreamError, pending_code: int) -> bool:
        """CLI 只把指定业务码当成「浏览器还没登完」。"""
        return err.code == pending_code

    def _cn_login_url(self, auth_url: str) -> str:
        """只对已知的官方 HTTPS 登录地址同步 API 主机和 CLI 版本。"""
        try:
            url = httpx.URL(auth_url)
        except httpx.InvalidURL:
            return auth_url
        if url.scheme != "https" or url.port is not None or url.userinfo:
            return auth_url
        base = httpx.URL(self.chat_base_cn)
        if url.host in _CN_CORE_HOSTS and base.scheme == "https" and base.host in _CN_CORE_HOSTS and base.port is None:
            url = url.copy_with(host=base.host)
        if url.host in _CN_CORE_HOSTS or url.host == "www.codebuddy.cn":
            return str(url.copy_set_param("version", CLI_VERSION))
        return auth_url

    async def start_login(self, region: str) -> tuple[str, str]:
        """发起账号作用域外链登录，返回 (state, auth_url)。"""
        base = self._chat_base(region=region)
        platform = self._login_platform(region)
        url = f"{base}/v2{AUTH_PREFIX}/auth/state"
        dummy = self._login_dummy(region)
        headers = anonymous_headers(dummy)
        if not dummy.is_global():
            headers["X-Domain"] = dummy.domain
        req = self.http.build_request("POST", url, headers=headers, params={"platform": platform}, json={})
        data = await self._do_json(req)

        if not isinstance(data, dict):
            raise UpstreamError(kind=ErrKind.client, status=200, msg="授权响应格式错误")

        state = str(data.get("state") or "")
        auth_url = str(data.get("authUrl") or "")
        if not state:
            raise UpstreamError(kind=ErrKind.client, status=200, msg="授权响应缺少 state")
        if not auth_url:
            auth_url = str(httpx.URL(f"{base}/login", params={"state": state, "platform": platform}))
        if not dummy.is_global():
            auth_url = self._cn_login_url(auth_url)
        return state, auth_url

    async def poll_login(self, region: str, state: str) -> Account | None:
        """轮询登录结果。尚未完成返回 None；成功返回 Account。"""
        account = await self.poll_login_token(region, state)
        return await self.finish_login(account) if account is not None else None

    async def poll_login_token(self, region: str, state: str) -> Account | None:
        """换票，不等账号资料；调用方可在下一轮轮询中复用已取得的 token。"""
        if not state or not state.strip():
            raise ValueError("缺少 state")

        base = self._chat_base(region=region)
        url = f"{base}/v2{AUTH_PREFIX}/auth/token"
        dummy = self._login_dummy(region)
        headers = anonymous_headers(dummy)
        if not dummy.is_global():
            headers["X-Domain"] = dummy.domain
        req = self.http.build_request("GET", url, headers=headers, params={"state": state})

        try:
            data = await self._do_json(req)
        except UpstreamError as ue:
            if self._is_login_pending(ue, LOGIN_TOKEN_PENDING_CODE):
                return None
            raise

        if not isinstance(data, dict):
            return None

        access_token = str(data.get("accessToken") or "")
        if not access_token:
            return None

        refresh_token = str(data.get("refreshToken") or "")
        domain = str(data.get("domain") or "")
        if not domain:
            domain = dummy.domain
        if not dummy.is_global() and Account(domain=domain).is_global():
            raise UpstreamError(ErrKind.client, msg="登录凭证区域与中国区不匹配")

        return Account(
            access_token=access_token,
            refresh_token=refresh_token,
            expires_at=_token_expiry(data, cn=not dummy.is_global()),
            domain=domain,
        )

    async def finish_login(self, acct: Account) -> Account | None:
        """CLI 换票成功后用 Bearer 轮询当前账号，不再带 state。"""
        try:
            info = await self._fetch_current_account(acct)
        except UpstreamError as err:
            if not acct.is_global() and self._is_login_pending(err, LOGIN_ACCOUNT_PENDING_CODE):
                return None
            raise
        uid = str(info.get("uid") or "")
        if not uid:
            raise ValueError("登录成功但未能获取 uid")
        domain = str(info.get("domain") or acct.domain)
        if not acct.is_global() and Account(domain=domain).is_global():
            raise UpstreamError(ErrKind.client, msg="账号资料区域与中国区不匹配")
        acct.uid = uid
        acct.enterprise_id = str(info.get("enterpriseId") or "")
        acct.nickname = str(info.get("nickname") or "")
        acct.domain = domain
        return acct

    async def _fetch_current_account(self, account: Account) -> dict[str, Any]:
        """``GET /v2/plugin/account``，仅使用访问 token。"""
        url = f"{self._chat_base(account)}/v2{AUTH_PREFIX}/account"
        headers = refresh_headers(account)
        headers.pop("X-Refresh-Token", None)
        headers.pop("X-Auth-Refresh-Source", None)
        headers["Authorization"] = "Bearer " + account.access_token
        headers["X-No-User-Id"] = "true"
        headers["X-No-Enterprise-Id"] = "true"
        headers["X-No-Department-Info"] = "true"
        headers["X-No-Tenant-Id"] = "true"
        if not account.is_global():
            headers.pop("X-Enterprise-Id", None)
            headers.pop("X-Tenant-Id", None)
            if account.domain:
                headers["X-Domain"] = account.domain
        req = self.http.build_request("GET", url, headers=headers)
        try:
            data = await self._do_json(req)
        except UpstreamError as ue:
            if account.is_global() and self._is_login_pending(ue, LOGIN_ACCOUNT_PENDING_CODE):
                return {}
            raise
        return data if isinstance(data, dict) else {}

    async def refresh_token(self, account: Account) -> None:
        """刷新 access token，就地更新 account 字段。"""
        if not account.refresh_token or not account.refresh_token.strip():
            raise ValueError("no refreshToken")

        url = f"{self._chat_base(account)}/v2{AUTH_PREFIX}/auth/token/refresh"
        headers = refresh_headers(account)
        cn = not account.is_global()
        if cn and account.domain:
            headers["X-Domain"] = account.domain
        req = self.http.build_request("POST", url, headers=headers, json={})
        try:
            data = await self._do_json(req)
        except UpstreamError as err:
            # 刷新被上游拒绝（401、明确凭证过期的 403）= 该账号必须重新授权。
            # 指纹拦截(10085)不算凭证问题，保持原分类。
            if err.kind in (ErrKind.client, ErrKind.auth) and err.status in (
                HTTPStatus.UNAUTHORIZED,
                HTTPStatus.FORBIDDEN,
            ):
                raise UpstreamError(ErrKind.session_dead, status=err.status, msg="刷新凭证无效，请重新登录", code=err.code) from err
            raise

        if not isinstance(data, dict) or not data.get("accessToken"):
            raise UpstreamError(
                kind=ErrKind.session_dead,
                msg="刷新响应缺少 accessToken，需重新登录",
            )

        expires_at = _token_expiry(data, cn=cn)
        domain = str(data.get("domain") or account.domain)
        if cn and Account(domain=domain).is_global():
            raise UpstreamError(ErrKind.client, msg="刷新凭证区域与中国区不匹配")
        if not cn:
            # 保留国际区的原有刷新顺序与账号资料回填行为。
            account.access_token = str(data["accessToken"])
            account.refresh_token = str(data.get("refreshToken") or account.refresh_token)
            account.expires_at = expires_at or account.expires_at
            account.domain = domain
            try:
                info = await self._fetch_current_account(account)
            except UpstreamError:
                return
            account.uid = str(info.get("uid") or account.uid)
            account.enterprise_id = str(info.get("enterpriseId") or account.enterprise_id)
            account.nickname = str(info.get("nickname") or account.nickname)
            return

        updated = Account(
            uid=account.uid,
            enterprise_id=account.enterprise_id,
            domain=domain,
            access_token=str(data["accessToken"]),
            refresh_token=str(data.get("refreshToken") or account.refresh_token),
            expires_at=expires_at or account.expires_at,
        )
        try:
            info = await self._fetch_current_account(updated)
        except (UpstreamError, httpx.HTTPError):
            # 已拿到新凭证，资料查询失败不能丢弃它（refresh token 可能已轮换）。
            info = {}
        if info.get("uid"):
            if str(info["uid"]) != account.uid or str(info.get("enterpriseId") or "") != account.enterprise_id:
                raise UpstreamError(ErrKind.session_dead, msg="刷新返回的账号身份不匹配，请重新登录")
            account.nickname = str(info.get("nickname") or account.nickname)
        account.access_token = updated.access_token
        account.refresh_token = updated.refresh_token
        account.expires_at = updated.expires_at
        account.domain = updated.domain

    # -----------------------------------------------------------------------
    # 聊天与模型
    # -----------------------------------------------------------------------

    async def chat_stream(
        self,
        account: Account,
        body: bytes,
        *,
        conversation_id: str = "",
        turn_id: str = "",
    ) -> tuple[httpx.Response | None, int, bytes]:
        """发起聊天 SSE 请求。

        2xx 的正常响应返回 ``(response, 200, b"")``；非 2xx，或 2xx 但返回的是
        JSON 错误信封（例如 ``{"code":12153}``）时返回 ``(None, status, raw_bytes)``，
        交由上层按结构化字段（而非正文文字）分类。
        """
        url = f"{self._chat_base(account)}/v2/chat/completions"
        headers = chat_headers(account, conversation_id=conversation_id, turn_id=turn_id)
        out_body = prepare_body(
            body,
            sanitize=self.sanitize,
            efforts=self.efforts if account.is_global() else self._cn_efforts.get(
                (account.uid, account.enterprise_id), self._cn_default_efforts
            ),
            guard=self.prompt_guard,
        )
        req = self.chat_http.build_request("POST", url, headers=headers, content=out_body)

        try:
            resp = await self.chat_http.send(req, stream=True)
        except Exception as e:
            raise UpstreamError(kind=ErrKind.server, msg=f"chat transport error: {e}") from e

        if resp.status_code >= 400:
            raw_bytes = await resp.aread()
            await resp.aclose()
            return None, resp.status_code, raw_bytes

        # 上游有时用 HTTP 200 + application/json 返回业务错误信封；SSE 之外的
        # JSON 响应必须整段读完再判定，不能当成流透传给客户端。
        ctype = resp.headers.get("content-type", "").lower()
        if "event-stream" not in ctype and ("json" in ctype or not ctype):
            raw_bytes = await resp.aread()
            await resp.aclose()
            try:
                obj = json.loads(raw_bytes.decode("utf-8", errors="replace"))
            except ValueError:
                obj = None
            if isinstance(obj, dict) and (obj.get("error") is not None or _business_code(obj.get("code"))):
                return None, resp.status_code, raw_bytes
            # 非错误信封的 JSON：按普通响应返回（保留原有非排查路径）。
            return (
                httpx.Response(
                    status_code=resp.status_code,
                    headers=resp.headers,
                    content=raw_bytes,
                    request=req,
                ),
                200,
                b"",
            )

        return resp, 200, b""

    async def fetch_models(self, account: Account) -> list[ModelInfo]:
        """获取上游模型列表并刷新 supportedEfforts 缓存。"""
        if not account.is_global():
            return await self._fetch_cn_models(account)

        chat_base = self._chat_base(account)
        url = f"{chat_base}/console/enterprises/personal/models"
        origin = "https://www.workbuddy.ai"
        headers = {
            "Authorization": f"Bearer {account.access_token}",
            "Accept": "application/json",
            "Origin": origin,
            "Referer": f"{origin}/",
            "User-Agent": GLOBAL_CLIENT_UA,
        }
        req = self.http.build_request("GET", url, headers=headers)
        resp = await self.http.send(req)
        raw = await resp.aread()

        if resp.status_code != 200:
            raw_text = raw.decode("utf-8", errors="replace")[:120]
            raise UpstreamError(
                kind=classify(resp.status_code, raw_text),
                status=resp.status_code,
                msg=f"models api status {resp.status_code}: {raw_text}",
            )

        try:
            env = json.loads(raw.decode("utf-8", errors="replace"))
        except Exception as e:
            raise UpstreamError(kind=ErrKind.client, status=resp.status_code, msg=f"models parse: {e}") from e

        if env.get("code") != 0:
            raise UpstreamError(kind=ErrKind.client, status=resp.status_code, msg=f"models api code={env.get('code')}")

        data = env.get("data") or {}
        models_list = data.get("models") or []
        # Global 响应有 cli 分组时优先取该分组。
        agents_list = data.get("agents") or []
        cli_ids: list[str] = []
        for ag in agents_list:
            if isinstance(ag, dict) and ag.get("name") == "cli":
                cli_ids = [str(x) for x in (ag.get("models") or [])]
                break

        dyn_map = {}
        ordered: list[str] = []
        for m in models_list:
            if not isinstance(m, dict):
                continue
            mid = str(m.get("id") or "")
            if not mid:
                continue
            reasoning = m.get("reasoning") or {}
            efforts = reasoning.get("supportedEfforts") or []
            dyn_map[mid] = {
                "id": mid,
                "name": m.get("name", ""),
                "context_window": int(m.get("maxInputTokens") or 0),
                "max_tokens": int(m.get("maxOutputTokens") or 0),
                "disabled": bool(m.get("disabled", False)),
                "efforts": efforts,
            }
            ordered.append(mid)

        selected = cli_ids or ordered
        out: list[ModelInfo] = []
        for mid in selected:
            m = dyn_map.get(mid)
            if not m or m["disabled"]:
                continue
            out.append(
                ModelInfo(
                    id=m["id"],
                    name=m["name"],
                    context_window=m["context_window"],
                    max_tokens=m["max_tokens"],
                    efforts=m["efforts"],
                )
            )

        if not out:
            raise UpstreamError(kind=ErrKind.client, msg="models api returned empty list")

        # 刷新 effort 缓存
        new_efforts: dict[str, list[str]] = {}
        for mi in out:
            if mi.efforts:
                new_efforts[mi.id] = list(mi.efforts)
        self.efforts = new_efforts

        return out

    async def _fetch_cn_models(self, account: Account) -> list[ModelInfo]:
        base = self._chat_base(account)
        headers = cn_model_headers(account)
        # 每个账号绑定的发送点都要守卫：product 与 enterprise 是两次独立请求。
        self._check_dispatch(account)
        req = self.http.build_request("GET", f"{base}/v3/config", headers=headers)
        product: dict[str, Any] = {}
        product_error: Exception | None = None
        try:
            data = await self._do_json(req)
            if not isinstance(data, dict) or not data:
                raise UpstreamError(ErrKind.client, msg="CN product config is empty or invalid")
            product = data
        except (UpstreamError, httpx.HTTPError) as err:
            product_error = err
            # 凭证失效 / 账号已被并发锁定换号：立即上抛，不再打企业模型接口。
            if is_auth_error(err) or isinstance(err, CredentialSuperseded):
                raise

        enterprise: list[Any] = []
        if re.fullmatch(r"[A-Za-z0-9_-]+", account.enterprise_id):
            self._check_dispatch(account)
            url = f"{base}/console/enterprises/{account.enterprise_id}/config/models"
            req = self.http.build_request("GET", url, headers=headers)
            try:
                data = await self._do_json(req)
            except (UpstreamError, httpx.HTTPError) as err:
                # 凭证失效同样不得被吞掉（否则会拿被拒凭证继续跑完整个目录）。
                if is_auth_error(err):
                    raise
                logger.debug("CN enterprise model config unavailable; using product model config")
            else:
                if isinstance(data, list):
                    enterprise = data

        if product_error is not None and not enterprise:
            raise product_error
        models = _cn_catalog_models(product, enterprise)
        self._cn_efforts[(account.uid, account.enterprise_id)] = {m.id: m.efforts for m in models if m.efforts}
        return models

    # -----------------------------------------------------------------------
    # 计费与签到
    # -----------------------------------------------------------------------

    async def user_resource(self, account: Account) -> Credits:
        """查询账号当前可花费积分余额（所有套餐聚合）。"""
        now = datetime.now()
        begin = now.strftime("%Y-%m-%d %H:%M:%S")
        end = (now + timedelta(days=365 * 101)).strftime("%Y-%m-%d %H:%M:%S")
        body = {
            "PageNumber": 1,
            "PageSize": 100,
            "ProductCode": "p_tcaca",
            "Status": [0, 3],
            "PackageEndTimeRangeBegin": begin,
            "PackageEndTimeRangeEnd": end,
        }
        data = await self._billing_json(account, "/get-user-resource", body)

        response_data = (data or {}).get("Response", {}).get("Data", {}) if isinstance(data, dict) else {}
        total_dosage = int(response_data.get("TotalDosage") or 0)
        accounts = response_data.get("Accounts") or []

        out = Credits(packages=len(accounts))
        for p in accounts:
            remain, used, size = package_remain_used(p)
            out.remain += remain
            out.used += used
            out.size += size

        if out.size > 0:
            derived = out.size - out.remain
            if derived > out.used:
                out.used = derived
        if total_dosage > out.size:
            out.size = total_dosage
            derived = out.size - out.remain
            if derived > out.used:
                out.used = derived
        if out.remain < 0:
            out.remain = 0

        return out

    async def resource_packages(self, account: Account) -> list[ResourcePackage]:
        """获取账号完整套餐包列表。"""
        body = {"PageNumber": 1, "PageSize": 200}
        data = await self._billing_json(account, "/get-user-resource", body)

        response_data = (data or {}).get("Response", {}).get("Data", {}) if isinstance(data, dict) else {}
        accounts = response_data.get("Accounts") or []

        packages: list[ResourcePackage] = []
        for acct in accounts:
            cycle_size = int(acct.get("CycleCapacitySize") or 0)
            cycle = cycle_size > 0
            if cycle:
                total = cycle_size
                used = int(acct.get("CycleCapacityUsed") or 0)
                remain = int(acct.get("CycleCapacityRemain") or 0)
            else:
                total = int(acct.get("CapacitySize") or 0)
                used = int(acct.get("CapacityUsed") or 0)
                remain = int(acct.get("CapacityRemain") or 0)
            if remain < 0:
                remain = 0
            name = str(acct.get("PackageName") or "")
            if not name:
                name = "Credit Package"
            packages.append(
                ResourcePackage(
                    package_name=name,
                    cycle_capacity_size=total,
                    cycle_capacity_used=used,
                    cycle_capacity_remain=remain,
                    cycle_end_time=str(acct.get("CycleEndTime") or ""),
                    recurring=cycle,
                )
            )
        return packages

    async def daily_checkin(self, account: Account) -> CheckinResult:
        """执行每日签到。已签到不抛异常，返回 already=True。

        国际版（workbuddy.ai）没有签到接口：直接返回 unsupported，**不发请求**。
        """
        if not supports_checkin(account):
            return CheckinResult(
                already=False,
                message="该档位（国际版）暂无签到接口",
                raw="",
                unsupported=True,
            )
        try:
            data = await self._billing_json(account, "/daily-checkin", {})
        except Exception as err:
            if is_already_checked_in(err):
                return CheckinResult(already=True, message=str(err), raw="")
            raise

        raw = json.dumps(data, ensure_ascii=False) if data is not None else ""
        msg = "签到成功"
        if raw and raw != "null":
            msg = f"签到成功：{raw[:160]}"
        return CheckinResult(already=False, message=msg, raw=raw)

    # -----------------------------------------------------------------------
    # 猫猫旅行（Growth 域）
    # -----------------------------------------------------------------------

    def _require_growth(self, account: Account) -> None:
        """成长中心（猫猫旅行）为国内版专有；国际版直接拒绝，不发请求。"""
        if not supports_checkin(account):
            raise UpstreamError(
                kind=ErrKind.client,
                status=0,
                msg="该档位（国际版）暂无成长中心接口",
            )

    async def _growth_json(
        self,
        account: Account,
        method: str,
        path: str,
        json_body: Any = None,
    ) -> Any:
        self._require_growth(account)
        # travel_once 等链路会串行发多个 growth 子请求：每次派发前都要校验，
        # 否则 buddy_info 期间被并发聊天锁定后仍会用旧 token 打 agreement/depart。
        self._check_dispatch(account)
        chat_base = self._chat_base(account)
        url = f"{chat_base}{path}"
        headers = billing_headers(account)
        req = self.http.build_request(
            method,
            url,
            headers=headers,
            json=json_body if json_body is not None else None,
        )
        return await self._do_json(req)

    async def buddy_info(self, account: Account) -> Buddy | None:
        """查询猫档案；无猫返回 None。"""
        data = await self._growth_json(account, "GET", "/activity/growth/buddy/info")
        if not isinstance(data, dict):
            return None
        buddy = data.get("buddy")
        if not buddy or buddy == "null" or not isinstance(buddy, dict):
            return None
        return Buddy(id=int(buddy.get("id") or 0), name=str(buddy.get("name") or ""))

    async def buddy_first(self, account: Account) -> None:
        """领养第一只猫。"""
        await self._growth_json(account, "POST", "/activity/growth/buddy/first", {})

    async def buddy_agreement(self, account: Account) -> None:
        """同意活动协议（幂等）。"""
        await self._growth_json(account, "POST", "/activity/growth/buddy/agreement", {"agree": True})

    async def travel_status(self, account: Account) -> TravelState:
        """查询旅行状态。"""
        data = await self._growth_json(account, "GET", "/activity/growth/buddy/travel/status")
        if not isinstance(data, dict):
            data = {}
        return TravelState(
            state=str(data.get("state") or ""),
            daily_limit_reached=bool(data.get("daily_limit_reached", False)),
            record_id=int(data.get("record_id") or 0),
            reward_credit=int(data.get("reward_credit") or 0),
        )

    async def travel_depart(self, account: Account, location_id: int = 4) -> None:
        """派出猫去指定地点旅行（默认 4：古镇客栈）。"""
        await self._growth_json(
            account,
            "POST",
            "/activity/growth/buddy/travel/depart",
            {"location_id": location_id},
        )

    async def travel_claim(self, account: Account, record_id: int) -> int:
        """领取旅行到站奖励，返回 reward_credit。"""
        data = await self._growth_json(
            account,
            "POST",
            "/activity/growth/buddy/travel/claim",
            {"record_id": record_id},
        )
        if isinstance(data, dict):
            return int(data.get("reward_credit") or 0)
        return 0

    async def travel_once(self, account: Account) -> TravelResult:
        """对单账号推进一趟旅行状态机（单趟只执行一个动作）。

        国际版无成长中心接口：直接返回 skip，**不发请求**。
        凭证失效（auth）异常会原样上抛，让调用方立即锁定账号并停止后续调用；
        其余错误仍按既有语义折叠为 ``action="error"``。
        """
        if not supports_checkin(account):
            return TravelResult(
                uid=account.uid,
                action="skip",
                message="该档位（国际版）暂无成长中心接口",
            )
        res = TravelResult(uid=account.uid, action="", message="")
        try:
            buddy = await self.buddy_info(account)
        except Exception as err:
            if is_auth_error(err) or isinstance(err, CredentialSuperseded):
                raise
            res.action = "error"
            res.message = f"查询猫档案失败: {err}"
            return res

        if buddy is None:
            try:
                await self.buddy_agreement(account)
            except Exception as err:
                if is_auth_error(err) or isinstance(err, CredentialSuperseded):
                    raise
                res.action = "error"
                res.message = f"同意协议失败: {err}"
                return res

            try:
                await self.buddy_first(account)
            except Exception as err:
                if is_auth_error(err) or isinstance(err, CredentialSuperseded):
                    raise
                if is_buddy_task_incomplete(err):
                    res.action = "skip"
                    res.message = "领养门槛未达标（今日不再重试）"
                    return res
                res.action = "error"
                res.message = f"领养失败: {err}"
                return res

            res.action = "adopt"
            res.message = "领养成功（+300 积分）"
            return res

        res.buddy = buddy.name
        try:
            st = await self.travel_status(account)
        except Exception as err:
            if is_auth_error(err) or isinstance(err, CredentialSuperseded):
                raise
            res.action = "error"
            res.message = f"查询旅行状态失败: {err}"
            return res

        if st.state == "idle":
            if st.daily_limit_reached:
                res.action = "skip"
                res.message = "今日已派出，等待归来"
                return res
            try:
                await self.travel_depart(account, 4)
            except Exception as err:
                if is_auth_error(err) or isinstance(err, CredentialSuperseded):
                    raise
                if is_buddy_task_incomplete(err):
                    res.action = "skip"
                    res.message = "派出条件未满足，今日跳过"
                    return res
                res.action = "error"
                res.message = f"派出失败: {err}"
                return res
            res.action = "depart"
            res.message = "已派猫出门（古镇客栈）"
            return res
        elif st.state == "arrived":
            try:
                reward = await self.travel_claim(account, st.record_id)
            except Exception as err:
                if is_auth_error(err) or isinstance(err, CredentialSuperseded):
                    raise
                res.action = "error"
                res.message = f"领奖失败: {err}"
                return res
            res.action = "claim"
            res.reward = reward
            res.message = f"已领取到站奖励 +{reward}"
            return res
        elif st.state == "traveling":
            res.action = "skip"
            res.message = "猫正在旅行中"
            return res
        else:
            res.action = "skip"
            res.message = f"未知状态 {st.state!r}，跳过"
            return res
