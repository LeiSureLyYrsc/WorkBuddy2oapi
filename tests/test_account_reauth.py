"""Account isolation and recovery through the real API with a synthetic upstream."""

from __future__ import annotations

import asyncio
import json
import os
from contextlib import asynccontextmanager
from dataclasses import dataclass, field
from pathlib import Path

import httpx
import pytest

from wb2api.main import create_app
from wb2api.upstream import UpstreamClient

UID = "primary-user"
BACKUP = "backup-user"
OTHER_REGION = "other-region-user"
MODEL = "cn:hy3"
ALIAS = "主力测试账号"
PANEL_LOGIN = {"username": "operator", "password": "test-only"}
API_HEADERS = {"Authorization": "Bearer gateway-test-key"}
UPSTREAM_ROOTS = {"cn": "copilot.tencent.com", "global": "www.workbuddy.ai"}
OK_FRAME = {"choices": [{"index": 0, "delta": {"content": "ready"}}]}


def _stream(*frames: dict) -> httpx.Response:
    body = "".join(f"data: {json.dumps(frame)}\n\n" for frame in frames) + "data: [DONE]\n\n"
    return httpx.Response(200, text=body, headers={"Content-Type": "text/event-stream"})


@dataclass
class FakeUpstream:
    calls: list[tuple[str, str, str]] = field(default_factory=list)
    chat_attempts: list[str] = field(default_factory=list)
    chat_replies: dict[str, tuple[int, dict]] = field(default_factory=dict)
    envelope_over_json: bool = False
    reject_credits_for: str = ""
    hold_quota_for: str = ""
    rejected_quota: asyncio.Event = field(default_factory=asyncio.Event)
    reject_cn_catalog: bool = False
    account_uid: str = UID
    replacement_token: str = "replacement"
    replacement_refresh: str = "replacement-refresh"
    region: str = "cn"
    hold_chat: bool = False
    refresh_status: int = 401
    refresh_error: str = "refresh token expired"
    entered: asyncio.Event = field(default_factory=asyncio.Event)
    unblock: asyncio.Event = field(default_factory=asyncio.Event)
    hold_credits: bool = False
    hold_buddy: bool = False
    hold_refresh: bool = False
    refresh_after_hold_rejected: bool = False

    async def handle(self, request: httpx.Request) -> httpx.Response:
        path = request.url.path
        uid = request.headers.get("X-User-Id", "")
        token = request.headers.get("Authorization", "")
        self.calls.append((path, uid, token))
        if path.endswith("/auth/state"):
            assert not token  # Recovery never authenticates with the rejected credential.
            return self._data({"state": "mock-state", "authUrl": "https://example.invalid/authorize"})
        if path.endswith("/auth/token"):
            return self._data({"accessToken": self.replacement_token, "refreshToken": self.replacement_refresh,
                               "domain": UPSTREAM_ROOTS[self.region], "expiresAt": 4_000_000_000})
        if path.endswith("/plugin/account"):
            assert token in {f"Bearer {self.replacement_token}", "Bearer late-refreshed-token"}
            return self._data({"uid": self.account_uid, "nickname": "授权后昵称"})
        if path.endswith("/auth/token/refresh"):
            self.calls[-1] = (path, uid, request.headers.get("X-Refresh-Token", ""))
            if self.hold_refresh:
                self.hold_refresh = False
                self.entered.set()
                await self.unblock.wait()
                return self._data({"accessToken": "late-refreshed-token", "refreshToken": "late-refresh",
                                   "expiresAt": 4_000_000_001, "domain": UPSTREAM_ROOTS[self.region]})
            if self.refresh_after_hold_rejected:
                assert request.headers.get("X-Refresh-Token") == "late-refresh", "old rotating refresh token used twice"
                return self._data({"accessToken": "late-refreshed-token", "refreshToken": "late-refresh",
                                   "expiresAt": 4_000_000_001, "domain": UPSTREAM_ROOTS[self.region]})
            return httpx.Response(self.refresh_status, json={"message": self.refresh_error})
        if path.endswith("/chat/completions"):
            self.chat_attempts.append(uid)
            if token == "Bearer old-primary-user" and self.hold_chat:
                self.hold_chat = False
                self.entered.set()
                await self.unblock.wait()
                return httpx.Response(401, json={"message": "invalid access token"})
            failure = self.chat_replies.get(token)
            if failure:
                code, body = failure
                return httpx.Response(code, json=body) if code != 200 or self.envelope_over_json else _stream(body)
            return _stream(OK_FRAME)
        if path.endswith("/get-user-resource") and self.reject_credits_for and uid == self.reject_credits_for:
            self.rejected_quota.set()
            return httpx.Response(200, json={"code": 12153, "msg": "private upstream detail"})
        if path.endswith("/get-user-resource") and self.hold_quota_for and uid == self.hold_quota_for:
            self.entered.set()
            await self.unblock.wait()
            return self._data({})
        if path.endswith("/get-user-resource") and self.hold_credits:
            self.hold_credits = False
            self.entered.set()
            await self.unblock.wait()
            return self._data_error(12153)
        if path.endswith("/buddy/info") and self.hold_buddy:
            self.hold_buddy = False
            self.entered.set()
            await self.unblock.wait()
            return self._data({"id": 1, "name": "Buddy"})
        if path.endswith("/v3/config") and self.reject_cn_catalog:
            return httpx.Response(401, json={"message": "invalid access token"})
        if path.endswith("/get-user-resource") or path.endswith("/v3/config"):
            return self._data({})
        raise AssertionError(f"unexpected mock request: {path}")

    @staticmethod
    def _data(data: dict) -> httpx.Response:
        return httpx.Response(200, json={"code": 0, "data": data})

    @staticmethod
    def _data_error(code: int) -> httpx.Response:
        return httpx.Response(200, json={"code": code, "msg": "业务请求失败"})

    def calls_with(self, uid: str) -> list[str]:
        return [path for path, actor, token in self.calls
                if actor == uid or token in {f"Bearer old-{uid}", f"refresh-{uid}"}]


@pytest.fixture
def testbed(tmp_path, monkeypatch):
    # A developer's WB2API_* environment must not redirect any fixture to live storage.
    for key in os.environ.copy():
        if key.startswith("WB2API_"):
            monkeypatch.delenv(key)
    upstream = FakeUpstream()
    auth_dir = tmp_path / "auths"
    auth_dir.mkdir()
    cfg = tmp_path / "config.json"
    cfg.write_text(json.dumps({
        "api_key": "gateway-test-key", "auth_dir": str(auth_dir), "state_file": str(tmp_path / "pool.json"),
        "pricing_file": str(tmp_path / "pricing.json"), "server": {"metrics_enabled": False},
        "console": {**PANEL_LOGIN, "credentials_file": str(tmp_path / "console.json")},
        "schedule": {"checkin_enabled": False, "keepalive_enabled": False},
    }), encoding="utf-8")
    monkeypatch.setattr("wb2api.app_state.build_upstream", lambda _: UpstreamClient(
        transport=httpx.MockTransport(upstream.handle),
    ))

    def credential(uid=UID, region="cn", *, expires=4_000_000_000, custom=False, tenant=""):
        path = auth_dir / ("workbuddy-local-name.json" if custom else f"workbuddy-{uid}.json")
        path.write_text(json.dumps({
            "account": {"uid": uid, "nickname": "上游账号", "alias": ALIAS if uid == UID else "", "enterpriseId": tenant},
            "auth": {"accessToken": f"old-{uid}", "refreshToken": f"refresh-{uid}",
                     "expiresAt": expires, "domain": UPSTREAM_ROOTS[region]},
        }, ensure_ascii=False), encoding="utf-8")
        return path

    @asynccontextmanager
    async def connect():
        app = create_app(str(cfg))
        async with app.router.lifespan_context(app):
            async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test") as client:
                assert (await client.post("/api/login", json=PANEL_LOGIN)).status_code == 200
                yield client, app.state.wb

    return upstream, credential, connect


async def _chat(client, *, uid="", stream=False, model=MODEL):
    path = f"/v1/a/{uid}/chat/completions" if uid else "/v1/chat/completions"
    return await client.post(path, headers=API_HEADERS, json={
        "model": model, "stream": stream, "messages": [{"role": "user", "content": "hello"}],
    })


async def _account(client, uid=UID):
    response = await client.get("/api/accounts")
    assert response.status_code == 200, response.text
    return next(a for a in response.json()["accounts"] if a["uid"] == uid)


async def _begin(client):
    response = await client.post(f"/api/accounts/{UID}/reauth")
    assert response.status_code == 200, response.text
    started = response.json()
    assert started["status"] == "pending" and started["target_uid"] == UID
    return started["id"]


async def _finish(client, sid):
    response = await client.post(f"/api/login/{sid}/poll")
    assert response.status_code == 200, response.text
    return response.json()


@pytest.mark.asyncio
async def test_401_isolates_all_operations_reauth_preserves_alias_and_original_file(testbed):
    upstream, credential, connect = testbed
    path = credential(custom=True)
    credential(BACKUP)
    credential(OTHER_REGION, "global")
    upstream.chat_replies[f"Bearer old-{UID}"] = (401, {"message": "invalid access token; private upstream detail"})

    async with connect() as (client, state):
        first_failure = await _chat(client, uid=UID)
        assert first_failure.status_code == 503 and first_failure.json()["error"]["code"] == "account_reauth_required"
        assert state.pool.status(UID).disabled
        assert upstream.calls_with(UID) == ["/v2/chat/completions"]
        snapshot = await _account(client)
        assert snapshot["status"] == "reauth_required" and snapshot["auth_error_at"]
        assert snapshot["reauth_required"] and snapshot["disabled"] and snapshot["auth_error_code"]
        assert "private upstream detail" not in json.dumps(snapshot)
        assert (await client.get("/api/overview")).json()["reauth_required"] == 1

        # A pool request can still use the healthy account, while fixed routing must not borrow it.
        blocked = await _chat(client, uid=UID, stream=True)
        assert blocked.status_code == 503 and blocked.json()["error"]["code"] == "account_reauth_required"
        assert (await _chat(client)).status_code == 200
        assert upstream.calls_with(BACKUP) == ["/v2/chat/completions"]
        assert upstream.calls_with(OTHER_REGION) == []
        for op in ("credits", "checkin", "refresh", "travel"):
            blocked = await client.post(f"/api/accounts/{UID}/{op}")
            assert blocked.status_code == 409, (op, blocked.text)
            assert blocked.json()["code"] == "account_reauth_required"
        for action in ("credits", "checkin", "refresh", "travel"):
            created = await client.post(f"/api/tasks/{action}", json={"uids": [UID]})
            assert created.status_code == 202, created.text
            task_id = created.json()["id"]
            for _ in range(20):
                task = (await client.get(f"/api/tasks/{task_id}")).json()
                if not task["running"]:
                    break
                await asyncio.sleep(0)
            assert not task["running"] and task["items"], task
            item = task["items"][0]
            assert item.get("skipped") or item.get("code") == "account_reauth_required" or "跳过" in item.get("message", ""), item
        for route in ("/v1/quota", f"/v1/a/{UID}/quota", "/v1/models"):
            await client.get(route, headers=API_HEADERS)
        await client.get(f"/api/accounts/{UID}")
        await state.scheduler.run_keepalive_now()
        assert upstream.calls_with(UID) == ["/v2/chat/completions"]

    async with connect() as (client, _):
        assert (await _account(client))["reauth_required"] is True  # survives a fresh app and sync
        old = path.read_bytes()
        upstream.account_uid = BACKUP
        rejected = await _finish(client, await _begin(client))
        assert rejected["status"] == "error" and not rejected["saved"]
        assert path.read_bytes() == old and (await _account(client))["reauth_required"]

        upstream.account_uid = UID
        cancelled = await _begin(client)
        assert (await client.post(f"/api/login/{cancelled}/cancel")).json()["status"] == "cancelled"
        assert (await _finish(client, cancelled))["status"] == "cancelled" and path.read_bytes() == old

        sid = await _begin(client)
        latest_alias = "授权过程中编辑的新别名"
        updated = await client.put(f"/api/accounts/{UID}/alias", json={"alias": latest_alias})
        assert updated.status_code == 200, updated.text
        saved = await _finish(client, sid)
        assert saved["status"] == "success" and saved["saved"], saved
        data = json.loads(path.read_bytes())
        assert data["account"]["alias"] == latest_alias and data["auth"]["accessToken"] == "replacement"
        assert not (path.parent / f"workbuddy-{UID}.json").exists()
        healthy = await _account(client)
        assert healthy["status"] == "healthy" and healthy["alias"] == latest_alias
        assert (await _chat(client, uid=UID)).status_code == 200

    async with connect() as (client, _):
        assert (await _account(client))["status"] == "healthy"
        assert (await _account(client))["alias"] == latest_alias


@pytest.mark.asyncio
async def test_normal_chat_retries_within_region_and_never_reselects_locked_account(testbed):
    upstream, credential, connect = testbed
    credential()
    credential("zz-backup-user")
    credential(OTHER_REGION, "global")
    upstream.chat_replies[f"Bearer old-{UID}"] = (401, {"message": "expired"})
    async with connect() as (client, state):
        state.pool.set_random_source(lambda n: 0)
        assert (await _chat(client, stream=True)).status_code == 200
        assert upstream.chat_attempts == [UID, "zz-backup-user"]
        assert (await _chat(client)).status_code == 200
        assert upstream.chat_attempts[-1] == "zz-backup-user"
        assert upstream.calls_with(UID) == ["/v2/chat/completions"]


@pytest.mark.asyncio
async def test_chat_http_200_json_error_is_not_reported_as_a_completion(testbed):
    upstream, credential, connect = testbed
    credential()
    upstream.envelope_over_json = True
    upstream.chat_replies[f"Bearer old-{UID}"] = (200, {"code": 12153, "msg": "业务请求失败"})
    async with connect() as (client, _):
        assert (await _chat(client)).status_code != 200
        assert (await _account(client))["reauth_required"]
        assert upstream.calls_with(UID) == ["/v2/chat/completions"]


@pytest.mark.asyncio
async def test_nonstream_chat_does_not_turn_sse_auth_error_into_an_empty_success(testbed):
    upstream, credential, connect = testbed
    credential()
    upstream.chat_replies[f"Bearer old-{UID}"] = (200, {"error": {"data": {"code": "12153"}}})
    async with connect() as (client, _):
        assert (await _chat(client)).status_code != 200
        assert (await _account(client))["reauth_required"]


@pytest.mark.asyncio
async def test_non_chat_business_error_locks_without_followup_requests(testbed):
    upstream, credential, connect = testbed
    credential()
    upstream.reject_credits_for = UID
    async with connect() as (client, _):
        await client.get(f"/api/accounts/{UID}")
        assert (await _account(client))["reauth_required"]
        calls = upstream.calls_with(UID)
        assert len(calls) == 1 and calls[0].endswith("/get-user-resource"), calls
        assert (await _chat(client)).status_code == 503
        assert upstream.calls_with(UID) == calls


@pytest.mark.asyncio
async def test_model_probe_does_not_continue_with_rejected_credentials(testbed):
    upstream, credential, connect = testbed
    credential(tenant="test-tenant")
    upstream.reject_cn_catalog = True
    async with connect() as (client, _):
        assert (await client.get("/v1/models", headers=API_HEADERS)).status_code == 200
        assert (await _account(client))["reauth_required"]
        assert upstream.calls_with(UID) == ["/v3/config"]


@pytest.mark.asyncio
async def test_quota_auth_lock_does_not_wait_for_another_account(testbed, monkeypatch):
    upstream, credential, connect = testbed
    credential()
    credential(BACKUP)
    upstream.reject_credits_for = UID
    upstream.hold_quota_for = BACKUP
    monkeypatch.setattr("wb2api.routers.openai_api._quota_cached_rows", [])
    monkeypatch.setattr("wb2api.routers.openai_api._quota_cached_at", 0)

    async with connect() as (client, _):
        quotas = asyncio.create_task(client.get("/v1/quota", headers=API_HEADERS))
        try:
            await asyncio.wait_for(upstream.entered.wait(), timeout=2)
            await asyncio.wait_for(upstream.rejected_quota.wait(), timeout=2)
            assert not quotas.done()
            assert (await _account(client))["reauth_required"]
            assert (await _chat(client, uid=UID)).status_code == 503
            assert len(upstream.calls_with(UID)) == 1
        finally:
            upstream.unblock.set()
            response = await asyncio.wait_for(quotas, timeout=2)
        assert response.status_code == 200 and "private upstream detail" not in response.text


@pytest.mark.asyncio
async def test_reauth_keeps_existing_quota_cooldown_and_request_history(testbed):
    upstream, credential, connect = testbed
    credential()
    async with connect() as (client, state):
        assert (await _chat(client, uid=UID)).status_code == 200
        state.pool.cooldown(UID, "hard_credit", 3600, "余额不足")
        upstream.reject_credits_for = UID
        await client.post(f"/api/accounts/{UID}/credits")
        before = await _account(client)
        assert before["reauth_required"] and before["success_count"] == 1
        saved = await _finish(client, await _begin(client))
        assert saved["status"] == "success" and saved["saved"]
        after = await _account(client)
        assert after["status"] == "cooling" and after["cool_kind"] == "hard_credit"
        assert after["success_count"] == before["success_count"]


@pytest.mark.asyncio
async def test_legacy_auth_disable_can_recover_after_restart(testbed):
    _, credential, connect = testbed
    credential()
    async with connect() as (_, state):
        state.pool.disable(UID, "12153 session dead")
    async with connect() as (client, _):
        assert (await _account(client))["reauth_required"]
        assert (await _finish(client, await _begin(client)))["saved"]
        assert (await _account(client))["status"] == "healthy"


@pytest.mark.asyncio
async def test_standard_login_of_existing_uid_never_loses_alias_or_duplicates_file(testbed):
    _, credential, connect = testbed
    path = credential(custom=True)
    async with connect() as (client, _):
        started = await client.post("/api/login/start", json={"region": "cn"})
        assert started.status_code == 200
        finished = await _finish(client, started.json()["id"])
        assert finished["status"] in {"success", "error"}
        assert (await _account(client))["alias"] == ALIAS
        assert path.is_file() and not (path.parent / f"workbuddy-{UID}.json").exists()


@pytest.mark.asyncio
async def test_deleted_account_is_not_recreated_by_a_pending_authorization(testbed):
    upstream, credential, connect = testbed
    path = credential()
    upstream.chat_replies[f"Bearer old-{UID}"] = (401, {"message": "expired"})
    async with connect() as (client, _):
        assert (await _chat(client, uid=UID)).status_code == 503
        sid = await _begin(client)
        deleted = await client.delete(f"/api/accounts/{UID}", params={"confirm": UID})
        assert deleted.status_code == 200, deleted.text
        finished = await _finish(client, sid)
        assert finished["status"] in {"error", "cancelled"} and not finished["saved"]
        assert not path.exists()
        assert (await client.get("/api/accounts")).json()["accounts"] == []


@pytest.mark.asyncio
async def test_wrong_region_and_read_only_cannot_replace_existing_credentials(testbed):
    upstream, credential, connect = testbed
    path = credential()
    old = path.read_bytes()
    upstream.chat_replies[f"Bearer old-{UID}"] = (401, {"message": "expired"})
    async with connect() as (client, state):
        assert (await _chat(client, uid=UID)).status_code == 503
        upstream.region = "global"
        rejected = await _finish(client, await _begin(client))
        assert rejected["status"] == "error" and not rejected["saved"]
        assert path.read_bytes() == old and (await _account(client))["reauth_required"]

        upstream.region = "cn"
        sid = await _begin(client)
        state.cfg.console.read_only = True
        rejected_start = await client.post(f"/api/accounts/{UID}/reauth")
        assert rejected_start.status_code == 403
        rejected_commit = await client.post(f"/api/login/{sid}/poll")
        assert rejected_commit.status_code in {200, 403}
        assert not rejected_commit.json().get("saved")
        assert path.read_bytes() == old and (await _account(client))["reauth_required"]


@pytest.mark.asyncio
@pytest.mark.parametrize("status,body,locks", [
    (200, {"error": {"code": 12153, "message": "登录状态不可用"}}, True),
    (200, {"choices": [{"index": 0, "delta": {"content": "12153 is just generated text"}}]}, False),
    (403, {"message": "forbidden for this model"}, False),
    (403, {"message": "This access token has no access to the selected model"}, False),
    (403, {"message": "authorization failed: the selected model is not permitted"}, False),
    (403, {"code": 10085, "message": "request rejected"}, False),
    (403, {"message": "access token expired"}, True),
    (401, {"code": 10085, "message": "request rejected"}, False),
    (401, {"message": "request failed", "requestId": "r-12153-907"}, True),
    (429, {"message": "rate limit"}, False),
    (402, {"message": "quota exceeded"}, False),
    (500, {"message": "upstream unavailable"}, False),
    (500, {"message": "upstream unavailable", "requestId": "r-12153-907"}, False),
    (500, {"code": 121530, "message": "unrelated error code"}, False),
])
async def test_only_definitive_account_errors_lock(testbed, status, body, locks):
    upstream, credential, connect = testbed
    credential()
    upstream.chat_replies[f"Bearer old-{UID}"] = (status, body)
    async with connect() as (client, _):
        response = await _chat(client, uid=UID, stream=True)
        assert bool((await _account(client)).get("reauth_required")) is locks
        if locks:
            assert response.status_code == 503 or '"error"' in response.text
            assert (await _chat(client)).status_code == 503
            assert upstream.calls_with(UID) == ["/v2/chat/completions"]
        if status == 200 and not locks:
            assert "just generated text" in response.text


@pytest.mark.asyncio
@pytest.mark.parametrize("region", ["cn", "global"])
async def test_refresh_rejected_never_attempts_chat_and_local_401_never_locks(testbed, region):
    upstream, credential, connect = testbed
    credential(region=region, expires=1)
    async with connect() as (client, _):
        unauthorized = await client.post("/v1/chat/completions", json={"model": f"{region}:hy3"})
        assert unauthorized.status_code == 401
        assert not (await _account(client)).get("reauth_required")
        assert not upstream.calls
        assert (await _chat(client, model=f"{region}:hy3")).status_code == 503
        assert (await _account(client))["reauth_required"]
        assert [path for path, _, _ in upstream.calls] == ["/v2/plugin/auth/token/refresh"]


@pytest.mark.asyncio
async def test_refresh_service_failure_does_not_mark_credentials_invalid(testbed):
    upstream, credential, connect = testbed
    upstream.refresh_status = 500
    upstream.refresh_error = "temporary failure"
    credential(expires=1)
    async with connect() as (client, _):
        assert (await _chat(client)).status_code == 503
        assert not (await _account(client)).get("reauth_required")


@pytest.mark.asyncio
async def test_late_manual_probe_cannot_relock_new_credentials(testbed):
    upstream, credential, connect = testbed
    credential()
    upstream.hold_credits = True
    async with connect() as (client, _):
        probe = asyncio.create_task(client.get(f"/api/accounts/{UID}"))
        try:
            await asyncio.wait_for(upstream.entered.wait(), timeout=2)
            upstream.chat_replies[f"Bearer old-{UID}"] = (401, {"message": "expired"})
            assert (await _chat(client, uid=UID)).status_code == 503
            assert (await _finish(client, await _begin(client)))["saved"]
        finally:
            upstream.unblock.set()
            await asyncio.wait_for(probe, timeout=2)
        assert (await _account(client))["status"] == "healthy"
        assert len(upstream.calls_with(UID)) == 2  # initial credits call and the invalidating chat only


@pytest.mark.asyncio
async def test_active_travel_does_not_send_a_fresh_subrequest_after_auth_lock(testbed):
    upstream, credential, connect = testbed
    credential()
    upstream.hold_buddy = True
    async with connect() as (client, _):
        travel = asyncio.create_task(client.post(f"/api/accounts/{UID}/travel"))
        try:
            await asyncio.wait_for(upstream.entered.wait(), timeout=2)
            upstream.chat_replies[f"Bearer old-{UID}"] = (401, {"message": "expired"})
            assert (await _chat(client, uid=UID)).status_code == 503
        finally:
            upstream.unblock.set()
            await asyncio.wait_for(travel, timeout=2)
        assert upstream.calls_with(UID) == ["/activity/growth/buddy/info", "/v2/chat/completions"]


@pytest.mark.asyncio
async def test_late_refresh_cannot_overwrite_new_credentials_or_alias(testbed):
    upstream, credential, connect = testbed
    path = credential()
    upstream.hold_refresh = True
    async with connect() as (client, _):
        refresh = asyncio.create_task(client.post(f"/api/accounts/{UID}/refresh"))
        try:
            await asyncio.wait_for(upstream.entered.wait(), timeout=2)
            upstream.chat_replies[f"Bearer old-{UID}"] = (401, {"message": "expired"})
            assert (await _chat(client, uid=UID)).status_code == 503
            assert (await _finish(client, await _begin(client)))["saved"]
        finally:
            upstream.unblock.set()
            await asyncio.wait_for(refresh, timeout=2)
        current = json.loads(path.read_bytes())
        assert current["auth"]["accessToken"] == "replacement"
        assert current["account"]["alias"] == ALIAS
        assert (await _account(client))["status"] == "healthy"


@pytest.mark.asyncio
@pytest.mark.parametrize("first_caller", ["manual", "scheduler"])
async def test_parallel_refresh_avoids_resending_same_rotating_token(testbed, first_caller):
    upstream, credential, connect = testbed
    path = credential()
    upstream.hold_refresh = True
    upstream.refresh_after_hold_rejected = True
    async with connect() as (client, state):
        url = f"/api/accounts/{UID}/refresh"
        first = asyncio.create_task(
            state.scheduler.run_keepalive_now() if first_caller == "scheduler" else client.post(url),
        )
        second = None
        try:
            await asyncio.wait_for(upstream.entered.wait(), timeout=2)
            second = asyncio.create_task(client.post(url))
            # Give the second endpoint call a bounded window to reach a held upstream.
            # A serialized refresh waits (an implemented coalescing variant may finish early).
            await asyncio.wait({second}, timeout=0.05)
            assert upstream.calls_with(UID) == ["/v2/plugin/auth/token/refresh"]
        finally:
            upstream.unblock.set()
            responses = await asyncio.wait_for(asyncio.gather(first, *([second] if second else [])), timeout=2)
        http_responses = [response for response in responses if response is not None]
        assert http_responses and all(response.json()["ok"] for response in http_responses)
        assert json.loads(path.read_bytes())["auth"]["accessToken"] == "late-refreshed-token"
        assert (await _account(client))["status"] == "healthy"


@pytest.mark.asyncio
async def test_in_flight_refresh_success_does_not_lift_an_auth_lock(testbed):
    upstream, credential, connect = testbed
    path = credential()
    old = path.read_bytes()
    upstream.hold_refresh = True
    async with connect() as (client, _):
        refresh = asyncio.create_task(client.post(f"/api/accounts/{UID}/refresh"))
        try:
            await asyncio.wait_for(upstream.entered.wait(), timeout=2)
            upstream.chat_replies[f"Bearer old-{UID}"] = (401, {"message": "expired"})
            assert (await _chat(client, uid=UID)).status_code == 503
        finally:
            upstream.unblock.set()
            await asyncio.wait_for(refresh, timeout=2)
        assert path.read_bytes() == old and (await _account(client))["reauth_required"]


@pytest.mark.asyncio
@pytest.mark.parametrize("replacement", ["replacement", f"old-{UID}"])
async def test_write_failure_and_late_old_401_do_not_change_current_credentials(testbed, monkeypatch, replacement):
    upstream, credential, connect = testbed
    upstream.replacement_token = replacement
    if replacement == f"old-{UID}":
        upstream.replacement_refresh = f"refresh-{UID}"
    path = credential()
    old = path.read_bytes()

    async with connect() as (client, state):
        upstream.hold_chat = True
        pending = asyncio.create_task(_chat(client, uid=UID))
        try:
            await asyncio.wait_for(upstream.entered.wait(), timeout=2)
            upstream.chat_replies[f"Bearer old-{UID}"] = (401, {"message": "expired"})
            assert (await _chat(client, uid=UID)).status_code == 503
            with monkeypatch.context() as m:
                def fail_save(*args, **kwargs):
                    raise OSError("private-path-should-not-leak")

                m.setattr(type(state.store), "save", fail_save)
                failed = await _finish(client, await _begin(client))
                assert failed["status"] == "error" and not failed["saved"]
                assert "private-path" not in json.dumps(failed)
                assert path.read_bytes() == old and (await _account(client))["reauth_required"]

            saved = await _finish(client, await _begin(client))
            assert saved["saved"] and saved["status"] == "success"
            upstream.chat_replies.clear()
        finally:
            upstream.unblock.set()
            await asyncio.wait_for(pending, timeout=2)

        assert (await _account(client))["status"] == "healthy"
        assert json.loads(path.read_bytes())["auth"]["accessToken"] == replacement
        assert (await _chat(client, uid=UID)).status_code == 200
