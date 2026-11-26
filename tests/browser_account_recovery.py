"""Playwright smoke test against a local web build; no real gateway or account is used.

With `npm run preview -- --host 127.0.0.1 --port 4179` running after the build:
    python tests/browser_account_recovery.py --artifacts ./data/artifacts/account-recovery
"""

from __future__ import annotations

import argparse
import json
import re
from pathlib import Path
from urllib.parse import urlparse

from playwright.sync_api import expect, sync_playwright

UID = "primary-fixture"
ALIAS = "主力测试账号"
UPDATED_ALIAS = "控制台更新的别名"
DRAFT = '{"listen": ":9456", "draft": "not yet saved"}'
SAVED = "配置保存完成（模拟）"


class MockConsole:
    def __init__(self, host: str):
        self.host = host
        self.unexpected: list[str] = []
        self.starts = 0
        self.polls = 0
        self.mode = "pending"
        self.locked = True
        self.read_only = False
        self.expired = False
        self.failing_session = False
        self.block_save = False
        self.imports: list[str] = []
        self.batch_calls: list[list[str]] = []
        self.alias = ALIAS
        self.config = {"listen": ":7863"}

    def account(self, backup=False) -> dict:
        locked = self.locked and not backup
        return {
            "uid": "backup-fixture" if backup else UID, "nickname": "备用测试账号" if backup else "测试昵称",
            "alias": "" if backup else self.alias,
            "enterprise_id": "fixture", "domain": "copilot.tencent.com", "has_file": True,
            "file_name": "workbuddy-local-name.json", "expires_at": 4_000_000_000,
            "expired": False, "needs_refresh": False, "has_refresh_token": True, "in_gateway": True,
            "status": "reauth_required" if locked else "healthy", "disabled": locked,
            "reauth_required": locked, "auth_error_code": "upstream_401" if locked else "",
            "auth_error_at": "2026-11-25T08:00:00Z" if locked else "",
            "reason": "上游授权失效" if locked else "", "cooling": False,
            "in_flight": 0, "breaker_fails": 0, "success_count": 12, "err_total": 1, "credits": 123,
        }

    def session(self, status: str) -> dict:
        return {
            "id": f"fixture-{self.starts}", "region": "cn", "target_uid": UID,
            "uid": UID if status == "success" else "", "nickname": "测试昵称", "alias": self.alias,
            "auth_url": "http://127.0.0.1:9/mock-authorize", "status": status, "saved": status == "success",
            "message": "授权的是其他账号，请确认后重试" if status == "error" else "",
            "created_at": "2026-11-25T08:00:00Z", "updated_at": "2026-11-25T08:00:01Z",
        }

    def overview(self) -> dict:
        ready = 2 - int(self.locked)
        return {
            "gateway_url": "http://127.0.0.1:7863", "gateway_ok": True,
            "health": {"healthy": ready, "total": 2, "service": "workbuddy2api"},
            "total": 2, "healthy": ready, "cooling": 0, "disabled": int(self.locked),
            "reauth_required": int(self.locked), "in_flight_full": 0, "in_flight": 0,
            "sticky_sessions": 0, "redis_mode": "noop", "file_count": 2, "expired": 0, "expiring": 0,
            "credits": {"remain": 246, "size": 0, "used": 0, "accounts": 2, "ok": 2, "failed": 0},
            "read_only": self.read_only, "dangerous_ops": False, "server_time": "2026-11-25T08:00:00Z",
        }

    def handle(self, route):
        request = route.request
        url = urlparse(request.url)
        path, method = url.path, request.method
        if url.netloc != self.host:
            self.unexpected.append(f"external request: {url.netloc}")
            route.abort()
            return
        if not path.startswith('/api/'):
            route.continue_()
            return

        def reply(data, status=200):
            route.fulfill(status=status, content_type="application/json", body=json.dumps(data, ensure_ascii=False))

        if path == '/api/session':
            if self.failing_session:
                return reply({"error": "service unavailable"}, 503)
            return reply({"authenticated": not self.expired, "username": "operator", "read_only": self.read_only,
                          "dangerous_ops": False, "using_default_password": False, "password_changeable": True,
                          "gateway_url": "http://127.0.0.1:7863"})
        if path == '/api/login' and method == 'POST':
            self.expired = False
            return reply({"username": "operator", "token": "test-only"})
        if path == '/api/logout' and method == 'POST':
            self.expired = True
            return reply({"ok": True})
        if self.expired:
            return reply({"detail": {"code": "unauthorized", "error": "未登录或会话已过期"}}, 401)
        if path == '/api/overview':
            return reply(self.overview())
        if path == '/api/accounts':
            return reply({"accounts": [self.account(), self.account(backup=True)],
                          "gateway_ok": True, "summary": self.overview()})
        if path == '/api/accounts/sync' and method == 'POST':
            return reply({"ok": True, "message": "凭证已同步", "added": [], "removed": [], "total": 2})
        if path == '/api/accounts/backup-fixture/credits' and method == 'POST':
            return reply({"remain": 100, "used": 20, "size": 120, "packages": 1})
        if path == '/api/tasks/credits' and method == 'POST':
            self.batch_calls.append(request.post_data_json['uids'])
            return reply(self.task(), 202)
        if path == '/api/tasks/test-credits':
            return reply(self.task())
        if path == '/api/accounts/import' and method == 'POST':
            raw = request.post_data_json['raw_json']
            assert json.loads(raw)['account']['uid'] == 'import-fixture'
            self.imports.append(raw)
            return reply({"action": "import", "ok": True, "uid": "import-fixture", "message": "已导入账号"})
        if path == f'/api/accounts/{UID}':
            return reply({"account": self.account()})
        if path == f'/api/accounts/{UID}/alias' and method == 'PUT':
            self.alias = request.post_data_json['alias']
            return reply({"uid": UID, "action": "alias", "ok": True, "message": "已保存别名", "data": {"alias": self.alias}})
        if path == f'/api/accounts/{UID}/export' and method == 'GET':
            return reply({"uid": UID, "ok": True, "file_name": "workbuddy-local-name.json", "credential": {
                "account": {"uid": UID, "alias": self.alias}, "auth": {"accessToken": "synthetic-token"},
            }})
        if path == f'/api/accounts/{UID}/reauth' and method == 'POST':
            if self.read_only:
                return reply({"code": "read_only", "error": "只读模式"}, 403)
            self.starts += 1
            self.mode = "pending"
            return reply(self.session('pending'))
        if re.fullmatch(r'/api/login/fixture-\d+/poll', path) and method == 'POST':
            self.polls += 1
            if self.mode == 'success':
                self.locked = False
            return reply(self.session(self.mode))
        if re.fullmatch(r'/api/login/fixture-\d+/cancel', path) and method == 'POST':
            return reply(self.session('cancelled'))
        if path == '/api/config':
            if method == 'PUT':
                if self.block_save:
                    return reply({"code": "upstream_error", "message": "模拟上游鉴权失败"}, 401)
                self.config = request.post_data_json
                return reply({"ok": True, "message": SAVED})
            return reply({"config": self.config, "meta": {"path": "config.json", "exists": True}})

        self.unexpected.append(f"{method} {path}")
        return reply({"error": "unmocked route"}, 404)

    def task(self):
        return {
            "id": "test-credits", "kind": "credits", "running": False, "title": "批量查积分",
            "started_at": "2026-11-25T08:00:00Z", "total": 2, "done": 2, "ok": 1, "failed": 0, "skipped": 1,
            "items": [{"uid": UID, "nickname": ALIAS, "action": "credits", "ok": False, "skipped": True,
                       "code": "account_reauth_required", "message": "待重新授权，已跳过"}],
        }


def _screenshot(page, artifacts: Path | None, filename: str):
    if artifacts:
        page.screenshot(path=artifacts / filename)


def recover_on_desktop(page, base, mock, artifacts):
    def activate(name):
        pattern = re.compile(name)
        page.get_by_role('button', name=pattern).or_(page.get_by_role('link', name=pattern)).first.click()

    page.goto(base + '/')
    activate('待重新授权')
    assert page.url.startswith(base + '/accounts')
    expect(page.get_by_text(ALIAS, exact=True).first).to_be_visible()
    page.get_by_role('button', name=re.compile(f'查看 {ALIAS} 的详情')).click()
    detail = page.get_by_role('dialog')
    expect(detail.get_by_text(re.compile('已停止调用')).first).to_be_visible()
    expect(detail.get_by_role('button', name='查询实时数据')).to_have_count(0)
    page.keyboard.press('Escape')
    expect(detail).to_have_count(0)
    activate(f'^重新授权 {ALIAS}$')
    start = page.get_by_role('button', name='发起重新授权')
    if '/login' in page.url:
        assert 'name=' not in page.url and 'reauth=' in page.url
        start.click()
    expect(page.get_by_role('link', name=re.compile('打开授权'))).to_be_visible()
    assert mock.starts == 1
    mock.mode = 'error'
    expect(page.get_by_text('授权的是其他账号，请确认后重试')).to_be_visible()
    mock.mode = 'pending'
    activate('^重试$|重新发起|发起重新授权')
    expect(page.get_by_role('link', name=re.compile('打开授权'))).to_be_visible()
    assert mock.starts == 2
    mock.mode = 'success'
    expect(page.locator('.toast-stack').get_by_text(re.compile('恢复|已解除授权停用|重新授权.*完成')).first).to_be_visible()
    if '/login' in page.url:
        activate('定位该账号|返回账号列表并定位')
    assert page.url.startswith(base + '/accounts') and mock.polls >= 2
    assert f'focus={UID}' in page.url
    expect(page.get_by_text(ALIAS, exact=True).first).to_be_visible()
    expect(page.get_by_role('button', name=f'查看 {ALIAS} 的详情')).to_be_focused()
    expect(page.get_by_role('button', name=f'重新授权 {ALIAS}', exact=True)).to_have_count(0)
    _screenshot(page, artifacts, '01-desktop-recovered.png')


def toast_and_session_draft(page, base, mock, artifacts):
    page.goto(base + '/config')
    page.get_by_role('button', name='JSON 源码').click()
    editor = page.get_by_role('textbox').last
    editor.fill(DRAFT)
    button = page.get_by_role('button', name=re.compile('保存配置'))
    mock.block_save = True
    with page.expect_response(lambda response: response.url.endswith('/api/config') and response.status == 401):
        button.click()
    expect(button).to_be_enabled()
    expect(page.get_by_label('密码', exact=True)).to_have_count(0)
    expect(editor).to_have_value(DRAFT)
    mock.block_save = False
    mock.expired = True
    button.click()
    expect(page.get_by_label('密码', exact=True)).to_be_visible()
    assert page.url == base + '/config'
    page.get_by_role('button', name='稍后处理').click()
    expect(editor).to_have_value(DRAFT)
    assert page.url == base + '/config'
    page.get_by_role('button', name=re.compile('^重新登录$')).click()
    expect(page.get_by_label('密码', exact=True)).to_be_visible()
    page.get_by_label('密码', exact=True).fill('test-only')
    page.get_by_role('dialog').get_by_role('button', name=re.compile('^(重新)?登录$')).click()
    expect(editor).to_have_value(DRAFT)
    expect(page.get_by_label('密码', exact=True)).to_have_count(0)
    button.focus()
    page.keyboard.press('Enter')
    toast = page.locator('.toast-stack').get_by_text(SAVED, exact=False)
    expect(toast).to_be_visible()
    assert not toast.evaluate('(el) => el.contains(document.activeElement)')
    _assert_toast_position(page, toast, mobile=False)
    _screenshot(page, artifacts, '02-desktop-toast.png')
    for _ in range(2):
        with page.expect_response(lambda res: res.url.endswith('/api/config') and res.request.method == 'PUT'):
            button.click()
        expect(button).to_be_enabled()
        expect(page.locator('.toast-stack').get_by_text(SAVED, exact=False)).to_have_count(1)
    page.get_by_role('link', name=re.compile('^账号(管理)?$')).click()
    page.get_by_role('button', name=re.compile('从磁盘同步')).click()
    page.get_by_role('button', name=re.compile('备用测试账号.*更多操作')).click()
    page.get_by_role('menuitem', name=re.compile('查询积分')).click()
    stack = page.locator('.toast-stack')
    expect(stack.get_by_text(re.compile('备用测试账号.*剩余'))).to_be_visible()
    assert stack.get_by_role('button', name=re.compile('关闭.*通知')).count() <= 3


def _assert_toast_position(page, toast, *, mobile):
    box = toast.bounding_box()
    assert box is not None
    x, y, width, height = (box[p] for p in ('x', 'y', 'width', 'height'))
    view = page.viewport_size
    assert view is not None
    assert y > view['height'] * 0.65 and y + height <= view['height'], (x, y, width, height)
    if not mobile:
        assert x > view['width'] / 2
    stack_is_fixed = toast.evaluate("el => getComputedStyle(el.closest('.toast-stack')).position === 'fixed'")
    assert stack_is_fixed
    assert page.evaluate('document.documentElement.scrollWidth <= innerWidth + 1')


def mobile_and_read_only(page, base, mock, artifacts):
    mock.locked = True
    mock.read_only = True
    page.goto(base + '/accounts')
    expect(page.get_by_text(ALIAS, exact=True).first).to_be_visible()
    expect(page.get_by_role('navigation', name='底部导航')).to_be_visible()
    button = page.get_by_role('button', name=f'重新授权 {ALIAS}', exact=True)
    expect(button).to_be_disabled()
    assert page.evaluate('document.documentElement.scrollWidth <= innerWidth + 1')
    box = button.bounding_box()
    assert box and box['x'] >= 0 and box['x'] + box['width'] <= page.viewport_size['width']
    _screenshot(page, artifacts, '03-mobile-readonly.png')
    mock.read_only = False
    page.reload()
    expect(button).to_be_enabled()
    assert box['height'] >= 24, box
    _screenshot(page, artifacts, '04-mobile-account.png')
    page.goto(base + '/config')
    page.get_by_role('button', name='JSON 源码').click()
    page.get_by_role('button', name=re.compile('保存配置')).click()
    toast = page.locator('.toast-stack').get_by_text(SAVED, exact=False)
    expect(toast).to_be_visible()
    _assert_toast_position(page, toast, mobile=True)
    _screenshot(page, artifacts, '05-mobile-toast.png')
    page.get_by_role('button', name='更多页面').click()
    page.get_by_role('menuitem', name='退出登录').click()
    expect(page.get_by_label('密码', exact=True)).to_be_visible()


def unreachable_is_not_a_login(page, base, mock, _artifacts):
    mock.failing_session = True
    page.goto(base + '/accounts')
    expect(page.get_by_text(re.compile('无法连接|无法访问|服务暂不可用')).first).to_be_visible()
    expect(page.get_by_label('密码', exact=True)).to_have_count(0)


def alias_import_export_still_work(page, base, mock, _artifacts):
    def action(name):
        button = page.get_by_role('button', name=re.compile(name))
        if not button.count() or not button.first.is_visible():
            page.get_by_role('button', name=re.compile(f'(?:{ALIAS}|{UPDATED_ALIAS}).*更多操作')).click()
        visible = page.get_by_role('button', name=re.compile(name))
        if visible.count() and visible.first.is_visible():
            visible.first.click()
        else:
            page.get_by_role('menuitem', name=re.compile(name)).first.click()

    mock.locked = False
    page.goto(base + '/accounts')
    expect(page.get_by_text(ALIAS, exact=True).first).to_be_visible()
    action('修改.+别名|设置别名|^别名$')
    dialog = page.get_by_role('dialog').last
    alias_editor = dialog.get_by_label(re.compile('别名'))
    alias_editor.fill('')
    alias_editor.press_sequentially(UPDATED_ALIAS)
    expect(alias_editor).to_have_value(UPDATED_ALIAS)
    expect(alias_editor).to_be_focused()
    dialog.get_by_role('button', name='保存别名').click()
    dialog.get_by_role('button', name='完成').click()
    expect(page.get_by_text(UPDATED_ALIAS, exact=True)).to_be_visible()

    action('导出.*凭证|^导出$')
    dialog = page.get_by_role('dialog').last
    with page.expect_download() as downloadable:
        dialog.get_by_role('button', name='下载 JSON').click()
    result = json.loads(Path(downloadable.value.path()).read_bytes())
    assert result['account']['alias'] == UPDATED_ALIAS
    dialog.get_by_role('button', name='完成').click()

    action('导入凭证')
    dialog = page.get_by_role('dialog').last
    dialog.get_by_role('textbox').fill('{"account":{"uid":"import-fixture"},"auth":{"accessToken":"sample"}}')
    dialog.get_by_role('button', name='导入', exact=True).click()
    expect(dialog).to_have_count(0)
    expect(page.locator('.toast-stack').get_by_text('已导入账号')).to_be_visible()
    assert len(mock.imports) == 1


def explicit_batch_scope(page, base, mock, _artifacts):
    page.goto(base + '/accounts')
    page.get_by_role('checkbox', name=re.compile('备用测试账号')).check()
    page.get_by_role('button', name=re.compile('批量操作菜单')).click()
    page.get_by_role('menuitem', name='全部账号查积分').click()
    dialog = page.get_by_role('dialog')
    expect(dialog).to_be_visible()
    assert not mock.batch_calls
    dialog.get_by_role('button', name=re.compile('确认|执行')).click()
    group = page.get_by_role('region', name='批量任务进度')
    group.get_by_role('button', name=re.compile('明细')).click()
    expect(page.get_by_text(re.compile('待重新授权，已跳过'))).to_be_visible()
    assert len(mock.batch_calls) == 1 and set(mock.batch_calls[0]) == {UID, 'backup-fixture'}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--url', default='http://127.0.0.1:4179')
    parser.add_argument('--artifacts', type=Path)
    parser.add_argument('--scenario', action='append', help='Only run the named scenario (repeatable)')
    args = parser.parse_args()
    base = args.url.rstrip('/')
    parsed = urlparse(base)
    if parsed.scheme not in {'http', 'https'} or parsed.hostname not in {'127.0.0.1', 'localhost', '::1'}:
        parser.error('--url must use a loopback address')
    if args.artifacts:
        args.artifacts.mkdir(parents=True, exist_ok=True)

    scenarios = (
        (recover_on_desktop, 1440, 900), (toast_and_session_draft, 1440, 900),
        (mobile_and_read_only, 375, 812), (unreachable_is_not_a_login, 1440, 900),
        (alias_import_export_still_work, 1440, 900), (explicit_batch_scope, 1440, 900),
    )
    if args.scenario:
        valid = {scenario.__name__ for scenario, _, _ in scenarios}
        if missing := set(args.scenario) - valid:
            parser.error('unknown scenario: ' + ', '.join(sorted(missing)))
        scenarios = tuple(s for s in scenarios if s[0].__name__ in args.scenario)

    with sync_playwright() as pw:
        browser = pw.chromium.launch()
        for scenario, width, height in scenarios:
            context = browser.new_context(viewport={'width': width, 'height': height}, reduced_motion='reduce')
            mock = MockConsole(parsed.netloc)
            context.route('**/*', mock.handle)
            page = context.new_page()
            page.set_default_timeout(6000)
            errors = []
            page.on('pageerror', lambda err: errors.append(str(err)))
            try:
                scenario(page, base, mock, args.artifacts)
                assert not mock.unexpected and not errors, (mock.unexpected, errors)
                print(f'PASS {scenario.__name__}')
            except Exception:
                _screenshot(page, args.artifacts, f'failed-{scenario.__name__}.png')
                raise
            finally:
                context.close()
        browser.close()


if __name__ == '__main__':
    main()
