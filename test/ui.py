"""python -X utf8 test/ui.py — 在 Chromium 中运行真实面板，所有请求由本地夹具应答。"""
import json
import re
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

from playwright.sync_api import expect, sync_playwright

root = Path(__file__).resolve().parents[1]
assets = {
    "/": ("static/index.html", "text/html"),
    "/app.js": ("static/app.js", "text/javascript"),
    "/style.css": ("static/style.css", "text/css"),
    "/icon.svg": ("page/icon.svg", "image/svg+xml"),
    "/provider-icons/newapi-color.svg": ("lib/provider-icons/newapi-color.svg", "image/svg+xml"),
}
key = dict(id="ab0001", name="test-a", state="enabled", note="团队 A", preview="ab***", access="full",
           quota=dict(plan="day", tokens=1000, tokensUsed=3, cost=None, costUsed=None), usage=dict(calls=3),
           models="lab/model-a[1M],lab/b", accounts="lab/!a,!@group", concurrency=None)
event = dict(agent="Codex", provider="Lab", model="group/x", actualModel="model-a", status=429,
             account="a***@example.com", errType="usage_limit", err="quota exceeded", effort="high")
data = {
    "/api/overview": dict(categories=[], models=[], cost=0, unpricedCalls=0, totals=dict(calls=0, errors=0)),
    "/api/providers": {"providers": [dict(id="lab", name="Lab", models=2, calls=3, errors=1, cost=0.01, enabled=1, keys=1,
                                         iconUrl="/provider-icons/newapi-color.svg", modelIds=["lab/model-a", "lab/model-b"])]},
    "/api/provider-models": {"models": [dict(id=m, name=m) for m in ("lab/model-a", "lab/model-b")]},
    "/api/keys": dict(keys=[key, dict(key, id="ab0003", name="free", note="", quota={"plan": "off"}, usage=None,
                                      models="all", accounts="all", access="read-only", concurrency=2),
                            dict(key, id="ab0002", name="test-b", state="paused", note="", models="other (2 more)")],
                      other=[dict(id="none", calls=2)], canNote=True),
    "/api/requests": dict(scanned=1, total=1, rows=[event]),
    "/api/errors": dict(scanned=1, total=1, rows=[event]),
    "/api/accounts": dict(accounts=[dict(name="Lab", provider="lab", user=event["account"], kind="subscription",
                                         enabled=None, windows=[], error="quota"),
                                    dict(name="Other", provider="other", user="B", kind="account", enabled=True, windows=[])]),
    "/api/settings": dict(prices={}, priceFields=["input", "output"], gatewayKey="ab***", canSave=True),
    "/api/models": dict(models=[dict(id="model-a", name="A")]),
}
queries = []
actions = []
errors = []
verdicts = iter(["match", "likely", "likely", "uncertain", "unlisted", "inconclusive",
                 "family", "mismatch", "failure", "match", "match", "pending"])
detections = []
pending = []
pending_icons = []
service = "/_magpie/plugin/test/_magpie/service"
panel_token = "fixture-initial"
documents = []
rejected = []
forced_401 = None
panel_offline = False


def handle(route):
    req = route.request
    url = urlsplit(req.url)
    if url.hostname not in ("mitok.localhost", "magpie.localhost"):
        errors.append(url.hostname)
        return route.abort()
    path = url.path
    if path == "/host":
        prefix = service if url.hostname == "magpie.localhost" else ""
        return route.fulfill(content_type="text/html", body=(
            '<style>html {color-scheme: dark} body {margin:0} iframe {width:100%;height:700px;border:0}</style>'
            f'<iframe sandbox="allow-scripts" src="{prefix}/?theme=dark"></iframe>'
        ))
    if url.hostname == "magpie.localhost":
        if not path.startswith(service + "/"):
            errors.append(path)
            return route.abort()
        path = path.removeprefix(service)
    if path in assets:
        file, mime = assets[path]
        body = (root / file).read_bytes()
        if path == "/":
            documents.append(req.url)
            body = body.replace(b"__MITOK_TOKEN__", panel_token.encode())
        return route.fulfill(body=body, content_type=mime + "; charset=utf-8")
    cors = {"Access-Control-Allow-Origin": "null", "Access-Control-Allow-Headers": "Authorization, Content-Type",
            "Access-Control-Allow-Methods": "GET, PUT, POST, DELETE"}
    if req.method == "OPTIONS":
        return route.fulfill(status=204, headers=cors)
    if panel_offline:
        return route.abort("connectionrefused")
    if forced_401 or req.headers.get("authorization") != "Bearer " + panel_token:
        rejected.append((req.method, path))
        error = forced_401 or {"code": "PANEL_SESSION_EXPIRED", "error": "面板会话已过期"}
        return route.fulfill(status=401, json=error, headers=cors)
    if path == "/api/session":
        return route.fulfill(json={"ok": True}, headers=cors)
    if path == "/api/provider-icon":
        assert parse_qs(url.query) == {"provider": ["bitwiseplus"]}
        pending_icons.append((route, cors))
        return
    if path == "/api/detect":
        kind = next(verdicts)
        detections.append(kind)
        model = req.post_data_json["model"]
        if kind == "pending":
            pending.append(route)
            return
        if kind == "failure":
            return route.fulfill(status=502, json={"error": "网关超时"})
        if kind == "inconclusive":
            return route.fulfill(json=dict(kind=kind, label=kind, text="样本报错：额度不足",
                                           ranking=[], used=0, probability=None, elapsedMs=500))
        probability = None if kind == "uncertain" else 0.9
        rank = detections.count("likely") + 1 if kind == "likely" else None
        names = ["model-a", "model-c", "model-d"]
        if rank:
            names[rank - 1] = "model-b"
        ranking = [dict(model=m, probability=p if probability else None) for m, p in zip(names, [0.9, 0.08, 0.02])]
        return route.fulfill(json=dict(kind=kind, label=kind, text="候选排名", top="model-a", claimedRank=rank,
                                       ranking=ranking, used=2 if probability is None else 3,
                                       retryId="partial-2" if kind == "uncertain" else None,
                                       probability=probability, elapsedMs=1400, model=model))
    if req.method != "GET":
        body = req.post_data_json if req.post_data else None
        actions.append((req.method, path, body))
    if path.startswith("/api/keys/"):
        keys = data["/api/keys"]["keys"]
        item = next(k for k in keys if k["id"] == path.split("/")[3])
        if path.endswith("/limit"):
            item["quota"] = dict(body, tokensUsed=0, costUsed=0)
        elif path.endswith("/concurrency"):
            item["concurrency"] = body["n"]
        elif path.endswith("/routing"):
            for field, values in body.items():
                item[field] = ",".join(values) or "all"
        elif path.endswith("/note"):
            item["note"] = body["note"]
        elif req.method == "DELETE":
            keys.remove(item)
        return route.fulfill(json={"ok": True}, headers=cors)
    if path == "/api/keys" and req.method == "POST":
        created = dict(key, id="ab0004", name=body["name"], note="", state="enabled", access="read-only" if body["readOnly"] else "full",
                       preview="fixture…", quota={"plan": "off"}, usage=None, models="all", accounts="all")
        data["/api/keys"]["keys"].append(created)
        return route.fulfill(json={"key": "fixture-value"}, headers=cors)
    if path == "/api/notes" and req.method == "POST":
        for item in data["/api/keys"]["keys"]:
            item["note"] = body["notes"].get(item["id"], item["note"])
        return route.fulfill(json={"notes": body["notes"]}, headers=cors)
    if path == "/api/settings" and req.method == "PUT":
        data["/api/settings"]["prices"] = body["prices"]
        return route.fulfill(json=data["/api/settings"], headers=cors)
    if path in data:
        queries.append((path, parse_qs(url.query)))
        reply = data[path]
        if path == "/api/requests" and "provider" in parse_qs(url.query):
            name = parse_qs(url.query)["provider"][0].lower()
            reply = dict(reply, rows=[r for r in reply["rows"] if name in r["provider"].lower()])
        return route.fulfill(json=reply, headers=cors)
    return route.abort()


def choose(select, value):
    # select_option 直接改值，抓不到宿主中点击后只有焦点、无法点选的问题。
    select.click()
    option = select.locator(f'option[value="{value}"]')
    expect(option).to_be_visible()
    option.click()
    expect(option).not_to_be_visible()


with sync_playwright() as pw:
    browser = pw.chromium.launch()
    try:
        page = browser.new_page(viewport={"width": 1440, "height": 900}, reduced_motion="no-preference")
        page.set_default_timeout(5000)
        page.add_init_script('''Object.defineProperty(navigator, 'clipboard', {value: {
            writeText: async text => { window.copied = text }
        }})''')
        page.route("**/*", handle)
        page.on("pageerror", lambda error: errors.append(str(error)))
        page.set_viewport_size({"width": 390, "height": 844})
        page.goto("http://mitok.localhost/host")
        frame = page.frame_locator("iframe")
        expect(frame.locator("html")).to_have_attribute("data-theme", "dark")
        expect(frame.locator("html")).to_have_css("background-color", "rgba(0, 0, 0, 0)")
        expect(frame.locator(".card:not(.sk)")).to_have_count(4)
        assert frame.locator("html").evaluate("el => el.scrollWidth <= el.clientWidth")
        frame.locator("#page-menu > summary").click()
        frame.get_by_text("导出分析数据（JSON）").click()
        expect(frame.get_by_label("导出内容")).to_have_value(re.compile("totals"))
        frame.get_by_text("复制", exact=True).click()
        expect(frame.get_by_text("已复制", exact=True)).to_be_visible()
        assert frame.locator("body").evaluate("() => window.copied") == frame.get_by_label("导出内容").input_value()
        frame.get_by_text("关闭", exact=True).click()
        frame.locator('[data-period="7d"]').click()
        expect(frame.locator(".card:not(.sk)")).to_have_count(4)
        frame.locator("#privacy").click()
        choose(frame.locator("#auto-refresh"), "300")
        panel_token = "fixture-updated"
        frame.locator('[data-tab="overview"]').press("Home")
        expect(frame.locator(".keys")).to_be_visible()
        expect(frame.locator('[data-tab="keys"]')).to_have_attribute("aria-selected", "true")
        expect(frame.locator("#privacy")).to_have_attribute("aria-pressed", "true")
        expect(frame.locator("#auto-refresh")).to_have_value("300")
        assert queries[-1] == ("/api/keys", {"period": ["7d"]})
        assert rejected == [("GET", "/api/keys")] and documents == ["http://mitok.localhost/?theme=dark"] * 2
        frame.locator("#privacy").click()
        frame.get_by_text("+ 新建 Key", exact=True).click()
        draft = frame.locator("dialog")
        draft.get_by_label("名称").fill("not-submitted")
        panel_token = "fixture-restarted"
        draft.get_by_text("创建", exact=True).click()
        expect(draft.locator(".error")).to_contain_text("重新连接")
        expect(draft.get_by_label("名称")).to_have_value("not-submitted")
        assert len(documents) == 2 and rejected[1:] == [("POST", "/api/keys")] and not actions
        draft.get_by_text("关闭", exact=True).click()
        frame.locator("#reload").click()
        expect(frame.locator(".keys")).to_be_visible()
        assert len(documents) == 3 and not actions
        print("PASS panel update: sandbox reconnect restores tab, period, privacy and refresh; no write replay")
        # Magpie 的 iframe 只有 allow-scripts，浏览器会拦截原生表单提交。
        data["/api/requests"] = dict(scanned=3, total=3, rows=[dict(event, provider=p) for p in ("relayfor", "CPA", "Lab")])
        frame.locator("[data-tab=requests]").click()
        expect(frame.locator("tbody tr")).to_have_count(3)
        frame.locator("#filter-add").click()
        provider = frame.get_by_label("筛选：供应商", exact=True)
        provider.fill("re")
        frame.get_by_text("应用筛选", exact=True).click()
        expect(frame.locator("tbody td:nth-child(3)")).to_have_text(["relayfor"])
        expect(frame.locator("#filter-panel")).to_be_hidden()
        frame.locator("#filter-add").click()
        provider.fill("cpa")
        expect(frame.locator("tbody td:nth-child(3)")).to_have_text(["CPA"])
        expect(provider).to_be_focused()
        status = frame.get_by_label("筛选：HTTP 状态码", exact=True)
        status.fill("42")
        status.press("Enter")
        expect(status).to_be_visible()
        status.fill("429")
        status.press("Enter")
        expect(frame.locator("#filter-panel")).to_be_hidden()
        expect(frame.locator("#filter-chips")).to_contain_text("429")
        expect(frame.locator("tbody tr")).to_have_count(1)
        assert queries[-1][1]["status"] == ["429"] and queries[-1][1]["provider"] == ["cpa"]
        frame.locator("#filter-chips").get_by_text("清除全部筛选").click()
        expect(frame.locator("tbody tr")).to_have_count(3)
        data["/api/requests"] = dict(scanned=1, total=1, rows=[event])
        frame.locator("[data-tab=errors]").click()
        frame.locator("#filter-add").click()
        choose(frame.get_by_label("筛选：替换情况"), "model")
        expect(frame.locator("#filter-chips")).to_contain_text("模型有变化")
        expect(frame.locator("tbody tr")).to_have_count(1)
        assert queries[-1][0] == "/api/errors" and queries[-1][1]["change"] == ["model"]
        print("PASS embedded filters: apply, live provider, status validation, Enter, clear, error selection")
        frame.locator("[data-tab=accounts]").click()
        add = frame.locator("#filter-add")
        panel = frame.locator("#filter-panel")
        chips = frame.locator("#filter-chips")
        cards = frame.locator(".account:visible")
        expect(cards).to_have_count(2)
        add.click()
        kind = frame.get_by_label("筛选：类别", exact=True)
        choose(kind, "subscription")
        expect(cards).to_have_count(1)
        expect(cards).to_contain_text("Lab")
        expect(chips).to_contain_text("类别：subscription")
        kind.click()
        expect(kind.locator("option").first).to_be_visible()
        page.keyboard.press("Escape")
        expect(kind.locator("option").first).to_be_hidden()
        expect(kind).to_be_visible()
        expect(kind).to_have_value("subscription")
        kind.click()
        page.keyboard.press("ArrowUp")
        page.keyboard.press("Enter")
        expect(kind).to_have_value("account")
        expect(cards).to_contain_text("Other")
        panel.get_by_text("完成").click()
        expect(panel).to_be_hidden()
        add.click()
        expect(kind).to_have_value("account")
        panel.get_by_text("清空").click()
        expect(chips).to_be_hidden()
        expect(cards).to_have_count(2)
        print("PASS category: embedded click, visible choices, subscription 2->1, Escape, arrows, Enter, done, clear")

        # 每个下拉框实际点开并点选，验证各页面的筛选结果或发出的查询。
        page.set_viewport_size({"width": 1080, "height": 800})
        for tab, fields in {
            "accounts": [("provider", "lab"), ("state", "unknown"), ("health", "error")],
            "keys": [("state", "enabled"), ("plan", "off"), ("access", "read-only"), ("concurrency", "limited"), ("route", "all")],
            "providers": [("state", "on"), ("type", "key"), ("model", "model-a"), ("usage", "failed"), ("verdict", "pending")],
            "overview": [("callerKey", "ab0001")],
            "requests": [("callerKey", "ab0002"), ("result", "failed"), ("change", "model")],
            "errors": [("callerKey", "none"), ("change", "both")],
        }.items():
            frame.locator(f"[data-tab={tab}]").click()
            add.click()
            expect(panel.locator("select")).to_have_count(len(fields) + int(tab == "accounts"))
            for name, value in fields:
                control = panel.locator(f"select[name={name}]")
                choose(control, value)
                expect(control).to_have_value(value)
                expect(chips).to_contain_text(control.locator("option:checked").text_content())
                if tab in ("overview", "requests", "errors"):
                    expect(frame.locator("#reload")).not_to_have_class(re.compile("spin"))
                    assert queries[-1][0] == f"/api/{tab}" and queries[-1][1][name] == [value], queries[-1]
            if tab == "keys":
                expect(frame.locator(".keys tbody tr:visible")).to_contain_text("free")
            if tab == "accounts":
                expect(cards).to_contain_text("Lab")
            if tab == "providers":
                expect(frame.locator(".provider:visible")).to_contain_text("Lab")
            panel.get_by_text("清空").click()
            expect(chips).to_be_hidden()
        print("PASS pickers: all 20 embedded filter menus opened and selected with the mouse")
        page.goto("http://magpie.localhost/host")
        frame.locator("[data-tab=providers]").click()
        expect(frame.locator(".provider")).to_have_count(1)
        logo = frame.locator(".provider-icon img")
        expect(logo).to_have_js_property("complete", True)
        assert logo.evaluate("img => img.naturalWidth > 0")
        add.click()
        choose(panel.locator("select[name=state]"), "off")
        expect(frame.locator(".provider:visible")).to_have_count(0)
        panel.get_by_text("清空").click()
        expect(frame.locator(".provider:visible")).to_have_count(1)
        assert not errors, errors
        print("PASS Magpie Web: service-relative API, icon, filter and clear")
        before = len(documents)
        forced_401 = {"error": "其他认证错误"}
        frame.locator("[data-tab=keys]").click()
        expect(frame.locator("#view .error")).to_contain_text("其他认证错误")
        assert len(documents) == before
        forced_401 = {"code": "PANEL_SESSION_EXPIRED", "error": "面板会话已过期"}
        frame.locator("#reload").click()
        retry = frame.get_by_role("button", name="重新连接", exact=True)
        expect(retry).to_be_visible()
        assert len(documents) == before + 1 and documents[-1] == documents[-2]
        forced_401 = None
        retry.click()
        expect(frame.locator(".keys")).to_be_visible()
        assert len(documents) == before + 2
        print("PASS Magpie Web reconnect: unrelated 401 untouched, one automatic reload, manual recovery")
        page.clock.install(time=datetime(2026, 12, 12, 12, 0, tzinfo=timezone.utc))
        page.set_viewport_size({"width": 1440, "height": 900})
        page.goto("http://mitok.localhost/?theme=light")
        expect(page.locator("html")).to_have_attribute("data-theme", "light")
        expect(page.locator(".card:not(.sk)")).to_have_count(4)
        expect(page.locator(".brand img")).to_have_js_property("complete", True)
        assert page.locator(".brand img").evaluate("img => img.naturalWidth > 0")
        for direction, tab in [("End", "settings"), ("ArrowLeft", "providers"), ("ArrowRight", "settings"), ("Home", "keys"), ("ArrowRight", "overview")]:
            page.locator('[aria-selected=true]').press(direction)
            expect(page.locator(f'[data-tab={tab}]')).to_be_focused()
            expect(page.locator("#reload")).not_to_have_class(re.compile("spin"))
        for period in ("30d", "today", "7d"):
            button = page.locator(f'[data-period="{period}"]')
            with page.expect_response(f"**/api/overview?period={period}"):
                button.click()
            expect(button).to_have_attribute("aria-pressed", "true")
        with page.expect_response("**/api/overview?period=7d"):
            page.locator("#reload").click()
        print("PASS design: embedded dark, standalone light, logo, narrow tabs, keyboard, period")
        page.locator("[data-tab=providers]").click()
        expect(page.locator(".provider")).to_have_count(1)
        logo = page.locator(".provider-icon img")
        expect(logo).to_have_js_property("complete", True)
        assert logo.evaluate("img => img.naturalWidth > 0")
        page.get_by_text("获取模型", exact=True).click()
        pick = page.get_by_label("Lab 的模型")
        choose(pick, "lab/model-a")
        run = page.get_by_text("测试", exact=True)
        page.clock.pause_at(datetime(2026, 12, 12, 12, 1, tzinfo=timezone.utc))
        run.click()
        result = page.locator(".verdict")
        expect(result.locator(".rank")).to_have_count(3)
        expect(result).not_to_contain_text("[object")
        expect(result).not_to_contain_text("null")
        expect(result).to_contain_text("lab/model-a")
        expect(page.locator(".fx")).to_have_count(1)
        page.clock.fast_forward(4999)
        assert result.is_visible()
        page.clock.fast_forward(1)
        assert not result.is_visible()
        expect(pick).to_have_value("lab/model-a")
        expect(run).to_be_enabled()
        expand = page.get_by_role("button", name="展开检测结果")
        expect(expand).to_have_attribute("aria-expanded", "false")
        expand.click()
        page.clock.fast_forward(5000)
        expect(result).to_be_visible()
        expect(result.locator(".rank")).to_have_count(3)
        assert len(detections) == 1
        page.get_by_role("button", name="收起检测结果").click()
        expect(result).not_to_be_visible()
        page.clock.resume()
        choose(pick, "lab/model-b")
        expect(expand).to_have_count(0)
        expect(result).not_to_be_visible()
        expect(page.locator(".fx")).to_have_count(0)
        head = result.locator(".verdict-head")
        replay = result.get_by_role("button", name="重播动画")
        for kind, effect in [("likely", "podium"), ("likely", "podium"), ("uncertain", "question"),
                             ("unlisted", "scan"), ("inconclusive", "signal-loss"),
                             ("family", "fork"), ("mismatch", "rupture")]:
            run.click()
            expect(head).to_contain_text(kind)
            expect(result).to_have_class(re.compile("playing"))
            names = head.evaluate("e => e.getAnimations({subtree:true}).map(a => a.animationName)")
            assert effect in names, (kind, names)
            assert not replay.evaluate("e => e.getAnimations({subtree:true}).some(a => a.animationName)")
            expect(replay.locator("svg path").first).to_have_css("opacity", "1")
            expect(replay.locator("svg path").first).to_have_css("fill", "none")
            expect(page.locator(".fx")).to_have_count(0)
            if kind == "likely":
                rank = detections.count("likely") + 1
                expect(result.locator(".rank.requested")).to_contain_text(f"{rank}. model-b")
                count = len(detections)
                head.evaluate("e => e.getAnimations({subtree:true}).forEach(a => a.finish())")
                replay.click()
                assert head.evaluate("e => e.getAnimations({subtree:true}).some(a => a.animationName === 'podium' && a.playState === 'running')")
                assert len(detections) == count
            if kind == "uncertain":
                expect(result.locator(".meter")).to_have_count(0)
            if kind == "inconclusive":
                expect(result).to_contain_text("样本报错：额度不足")
                expect(result.locator(".rank")).to_have_count(0)
            if kind in ("family", "mismatch"):
                assert "shatter" in names and "glitch" in names
        expect(result).to_contain_text("最接近")
        expect(result).not_to_contain_text("实际：")
        run.click()
        expect(result).to_contain_text("网关超时")
        expect(head).to_have_attribute("data-kind", "inconclusive")
        expect(page.get_by_role("button", name="收起检测结果")).to_be_visible()
        page.clock.fast_forward(3500)
        page.emulate_media(reduced_motion="reduce")
        choose(pick, "lab/model-a")
        run.click()
        expect(head).to_contain_text("match")
        expect(page.get_by_role("button", name="收起检测结果")).to_be_visible()
        page.clock.fast_forward(2000)  # 上次失败结果的计时已过，不应收起新结果
        expect(result).to_be_visible()
        expect(page.locator(".fx")).to_have_count(0)
        assert not head.evaluate("e => e.getAnimations({subtree:true}).length")
        result.get_by_role("button", name="播放动画").click()
        expect(page.locator(".fx")).to_have_count(1)
        page.clock.fast_forward(3300)
        expect(result).to_be_visible()  # 重播后重新计时
        page.clock.fast_forward(1800)
        expect(result).not_to_be_visible()
        page.emulate_media(reduced_motion="no-preference")
        page.set_viewport_size({"width": 390, "height": 245})
        page.evaluate("window.scrollTo(0, 0)")
        run.evaluate("button => button.click()")
        expect(head).to_contain_text("match")
        expect(head).not_to_be_in_viewport()
        page.evaluate("() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))")
        page.clock.fast_forward(5100)
        expect(result).to_be_visible()
        expect(page.locator(".fx")).to_have_count(0)
        head.scroll_into_view_if_needed()
        expect(page.locator(".fx")).to_have_count(1)
        assert head.evaluate("e => e.getAnimations({subtree:true}).some(a => a.animationName === 'spark')")
        replay.click()
        expect(page.locator(".fx")).to_have_count(1)
        assert len(detections) == 11
        assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")
        page.set_viewport_size({"width": 1440, "height": 900})
        print("PASS motion: all 7 verdicts, rank 2/3, replay without requests, errors, reduced motion, narrow viewport")
        choose(pick, "lab/model-b")
        page.get_by_role("button", name="重新获取（2）").click()
        expect(result).not_to_be_visible()
        expect(page.locator(".fx")).to_have_count(0)
        with page.expect_request("**/api/detect"):
            run.click()
        expect(pick).to_be_disabled()
        page.clock.fast_forward(5100)
        expect(result).to_contain_text("lab/model-b")
        expect(result).to_be_visible()
        print("PASS fold: visible at 4999ms, collapsed at 5000ms, reopen without request, offscreen and pending preserved")
        page.locator("[data-tab=keys]").click()
        edit = page.get_by_text("编辑", exact=True)
        expect(edit.first).to_be_visible()
        with page.expect_event("requestfinished", predicate=lambda req: req.url.endswith("/api/detect")):
            pending.pop().fulfill(json=dict(kind="match", label="match", text="model-b", ranking=[],
                                            used=3, probability=0.9, elapsedMs=1400))
        expect(page.locator(".fx")).to_have_count(0)
        print("PASS detection: ranking, animation, switch, refresh, weak evidence, late response")

        edit.first.click()
        models = page.get_by_label("可用模型").first
        accounts = page.get_by_label("可用账号").first
        expect(models).to_have_value(key["models"])
        expect(accounts).to_have_value(key["accounts"])
        save = page.locator(".route button.primary").first
        expect(save).to_be_disabled()
        models.fill("lab/other")
        page.get_by_text("取消", exact=True).first.click()
        edit.first.click()
        expect(models).to_have_value(key["models"])
        accounts.fill("")
        save.click()
        expect(save).to_have_class(re.compile("armed"))
        assert not actions
        accounts.fill("all, ")
        save.click()
        expect(save).to_have_class(re.compile("armed"))
        assert not actions
        accounts.fill("lab/!b, @team")
        with page.expect_response("**/api/keys?*"):
            save.click()
        assert actions == [("PUT", "/api/keys/ab0001/routing", {"accounts": ["lab/!b", "@team"]})], actions
        edit.last.click()
        expect(page.get_by_label("可用模型").last).to_have_attribute("readonly", "")
        print("PASS routing: preserve, cancel, confirm clear, partial save, unknown rule")

        add = page.locator("#filter-add")
        menu = page.locator("#page-menu > summary")
        chips = page.locator("#filter-chips")
        panel = page.locator("#filter-panel")
        apply = panel.get_by_text("应用筛选", exact=True)
        caller = page.get_by_label("筛选：API Key", exact=True)
        search = page.get_by_label("筛选：关键词", exact=True)
        privacy = page.locator("#privacy")

        def switch(tab):
            page.locator(f"[data-tab={tab}]").click()
            expect(page.locator("#reload")).not_to_have_class(re.compile("spin"))

        def download(label, name):
            menu.click()
            with page.expect_download() as info:
                page.get_by_text(label, exact=True).click()
            assert info.value.suggested_filename == f"mitok-{name}.json"
            return json.loads(info.value.path().read_text(encoding="utf-8"))

        def confirm(button, expected):
            before = len(actions)
            button.click()
            expect(button).to_have_class(re.compile("armed"))
            assert len(actions) == before
            with page.expect_response("**/api/keys?*"):
                button.click()
            expect(page.locator("#reload")).not_to_have_class(re.compile("spin"))
            assert actions[before:] == expected, actions[before:]

        assert add.bounding_box()["x"] > page.locator("[data-tab=settings]").bounding_box()["x"]
        expect(page.locator("#view #filter-add")).to_have_count(0)
        expect(page.locator("#auto-refresh")).to_be_hidden()
        menu.click()
        reset = page.locator("#page-menu .danger")
        expect(reset).to_have_text("重置全部额度（2）")
        menu.click()
        page.get_by_label("选择 test-b").check()
        all_keys = page.get_by_label("全选")
        assert all_keys.evaluate("e => e.indeterminate")
        batch = page.locator(".batch .danger")
        expect(batch).to_have_text("重置选中额度（1）")
        batch.click()
        all_keys.check()
        expect(batch).to_have_text("重置选中额度（2）")
        assert len(actions) == 1
        add.click()
        search.fill("no-such-key")
        expect(page.locator(".batch")).to_be_hidden()
        expect(all_keys).to_be_disabled()
        menu.click()
        expect(reset).to_be_disabled()
        search.fill("test-a")
        expect(all_keys).not_to_be_checked()
        expect(page.locator(".key-usage tbody tr")).to_have_count(1)
        expect(page.locator(".key-usage")).to_contain_text("test-a")
        if not reset.is_visible():
            menu.click()
        expect(reset).to_have_text("重置筛选结果额度（1）")
        reset.click()
        search.fill("test-b")
        expect(page.get_by_label("选择 test-b")).not_to_be_checked()
        expect(reset).to_have_text("重置筛选结果额度（1）")
        search.fill("test-a")
        if not reset.is_visible():
            menu.click()
        reset.click()
        expect(reset).to_have_text("确认重置筛选结果额度（1）？")
        assert len(actions) == 1
        with page.expect_response("**/api/keys?*"):
            reset.click()
        expect(chips).to_contain_text("test-a")
        assert actions[1:] == [("POST", "/api/keys/ab0001/reset", None)], actions
        add.click()
        choose(page.get_by_label("筛选：状态", exact=True), "paused")
        expect(page.locator(".keys")).to_be_hidden()
        chips.get_by_label("移除筛选：关键词").click()
        expect(page.locator(".keys tbody tr:visible")).to_have_count(1)
        expect(page.locator(".key-usage")).to_contain_text("test-b")
        chips.get_by_text("清除全部筛选").click()
        expect(page.locator(".key-usage tbody tr")).to_have_count(3)
        page.get_by_label("选择 free").check()
        expect(batch).to_be_disabled()
        page.get_by_text("取消选择", exact=True).click()
        print("PASS reset: shared bar, usage, selected/filtered scope, unlimited and hidden excluded, reconfirmation")

        all_keys.check()
        resets = [("POST", f"/api/keys/{k}/reset", None) for k in ("ab0001", "ab0002")]
        confirm(batch, resets)
        menu.click()
        confirm(reset, resets)
        page.get_by_text("+ 新建 Key", exact=True).click()
        dialog = page.locator("dialog")
        dialog.get_by_label("名称").fill("fixture")
        dialog.get_by_label("只读 Key").check()
        dialog.get_by_text("创建", exact=True).click()
        out = dialog.get_by_label("完整 Key")
        expect(out).to_have_attribute("readonly", "")
        assert actions[-1] == ("POST", "/api/keys", {"name": "fixture", "readOnly": True})
        dialog.get_by_text("复制", exact=True).click()
        expect(dialog).to_contain_text("已复制")
        assert out.input_value() and page.evaluate("window.copied") == out.input_value()
        dialog.get_by_text("关闭", exact=True).click()
        expect(out).to_have_count(0)
        row = page.locator(".keys tbody tr").filter(has_text="fixture")
        expect(row).to_contain_text("read-only")
        row.get_by_title("复制 ID").click()
        expect(row).to_contain_text("已复制")
        assert page.evaluate("window.copied") == "ab0004"
        row.get_by_text("备注", exact=True).click()
        row.get_by_label("备注", exact=True).fill("临时备注")
        row.locator(".keycell .primary").click()
        expect(row.locator(".note")).to_have_text("临时备注")
        notes = download("导出备注文件", "key-notes")
        assert notes == {"ab0001": "团队 A", "ab0004": "临时备注"}
        menu.click()
        with page.expect_file_chooser() as chooser:
            page.get_by_text("导入备注文件").click()
        chooser.value.set_files({"name": "notes.json", "mimeType": "application/json",
                                 "buffer": json.dumps({"ab0004": "新备注"}).encode()})
        expect(row.locator(".note")).to_have_text("新备注")
        print("PASS keys: selected/all reset, create read-only, copy value and ID, save/export/import notes")

        path = "/api/keys/ab0004"
        plan = row.get_by_label("订阅计划")
        choose(plan, "week")
        row.get_by_label("Token 上限").fill("2000")
        row.get_by_label("费用上限").fill("1.25")
        row.get_by_role("button", name="保存", exact=True).click()
        expect(row.locator(".quota")).to_contain_text("每周")
        assert actions[-1] == ("PUT", path + "/limit", dict(plan="week", tokens=2000, cost=1.25))
        conc = row.get_by_label("并发限制")
        choose(conc, "custom")
        number = row.get_by_label("自定义并发上限")
        number.fill("12")
        number.press("Tab")
        expect(conc).to_have_value("12")
        assert actions[-1] == ("PUT", path + "/concurrency", {"n": 12})
        with page.expect_response("**/api/keys?*"):
            choose(conc, "2")
        assert actions[-1] == ("PUT", path + "/concurrency", {"n": 2})
        row.get_by_text("编辑", exact=True).click()
        row.get_by_label("可用模型").fill("lab/model-a")
        row.get_by_label("可用账号").fill("lab/b")
        row.locator(".route .primary").click()
        expect(row).to_contain_text("模型：lab/model-a")
        row.get_by_text("编辑", exact=True).click()
        row.get_by_label("可用模型").fill("")
        confirm(row.locator(".route .primary"), [("PUT", path + "/routing", {"models": []})])
        expect(row).to_contain_text("账号：lab/b")
        confirm(row.get_by_text("清空"), [("PUT", path + "/routing", {"models": [], "accounts": []})])
        expect(row.get_by_text("清空")).to_be_disabled()
        confirm(row.get_by_text("重置额度"), [("POST", path + "/reset", None)])
        confirm(row.locator("button.danger"), [("DELETE", path, None)])
        expect(row).to_have_count(0)
        print("PASS keys: weekly limits, custom/preset concurrency, clear one/both routes, reset and delete")

        privacy.click()
        expect(page.locator(".keycell code").first).to_have_css("filter", "blur(5px)")
        switch("overview")
        add.click()
        expect(caller).to_be_enabled()
        expect(caller.locator("option")).to_have_count(5)
        expect(caller).not_to_contain_text("test-a")
        privacy.click()
        add.click()
        choose(caller, "ab0001")
        apply.click()
        expect(page.locator(".card:not(.sk)")).to_have_count(4)
        assert queries[-1] == ("/api/overview", {"period": ["7d"], "callerKey": ["ab0001"]})
        switch("requests")
        assert queries[-1][1]["callerKey"] == ["ab0001"]
        expect(chips).to_contain_text("团队 A")
        add.click()
        data["/api/requests"] = dict(scanned=2000, total=2001, rows=[])
        page.get_by_label("筛选：请求模型", exact=True).fill("group/x")
        choose(page.get_by_label("筛选：替换情况"), "model")
        apply.click()
        more = page.get_by_text("加载更多", exact=True)
        expect(more).to_be_visible()
        expect(page.locator("#view")).to_contain_text("可继续加载")
        data["/api/requests"] = dict(scanned=2001, total=2001, rows=[event])
        more.click()
        expect(page.locator(".model")).to_contain_text("model-a")
        expect(more).to_be_hidden()
        assert queries[-1][1]["offset"] == ["2000"] and queries[-1][1]["callerKey"] == ["ab0001"]
        data["/api/requests"] = dict(scanned=1, total=1, rows=[event])
        assert queries[-1][1]["model"] == ["group/x"] and queries[-1][1]["change"] == ["model"]
        assert download("导出已加载事件（JSON）", "requests") == [event]
        menu.click()
        page.get_by_text("显示列", exact=True).click()
        page.locator("#page-menu").get_by_text("账号", exact=True).click()
        expect(page.locator("th").filter(has_text="账号")).to_be_hidden()
        page.keyboard.press("Escape")
        switch("errors")
        assert queries[-1][1]["callerKey"] == ["ab0001"] and "model" not in queries[-1][1]
        add.click()
        choose(caller, "none")
        page.get_by_label("筛选：错误类型").fill("usage")
        apply.click()
        expect(page.locator("tbody")).to_contain_text("usage_limit")
        assert queries[-1][1]["errorType"] == ["usage"]
        assert download("导出已加载事件（JSON）", "errors") == [event]
        privacy.click()
        expect(page.locator("tbody .sensitive").last).to_have_css("filter", "blur(5px)")
        switch("overview")
        assert queries[-1] == ("/api/overview", {"period": ["7d"], "callerKey": ["none"]})
        privacy.click()
        chips.get_by_label("移除筛选：API Key").click()
        expect(page.locator(".card:not(.sk)")).to_have_count(4)
        switch("requests")
        assert "callerKey" not in queries[-1][1] and queries[-1][1]["model"] == ["group/x"]
        expect(page.locator("th").filter(has_text="账号")).to_be_hidden()
        chips.get_by_text("清除全部筛选").click()
        expect(page.locator("tbody")).to_be_visible()
        print("PASS events: API Key across three views, local conditions, columns, privacy, unbound and clear")

        switch("accounts")
        menu.click()
        page.get_by_text("仅看额度查询异常").click()
        expect(page.locator(".account:visible")).to_contain_text("quota")
        chips.get_by_text("清除全部筛选").click()
        expect(page.locator(".account:visible")).to_have_count(2)
        add.click()
        choose(page.get_by_label("筛选：启用状态"), "unknown")
        expect(page.locator(".account:visible")).to_have_count(1)
        expect(page.locator(".account:visible")).to_contain_text("状态未知")
        data["/api/providers"]["providers"].append(dict(id="agentrouter", name="AgentRouter", iconUrl=None, errors=0))
        switch("providers")
        expect(page.locator(".provider:visible")).to_have_count(2)
        badge = page.locator(".provider").last.locator(".provider-icon")
        expect(badge).to_have_text("AR")
        color = badge.evaluate("el => getComputedStyle(el).backgroundColor")
        data["/api/providers"]["providers"][-1]["iconUrl"] = "data:image/png;base64,AAAA"
        page.locator("#reload").click()
        expect(page.locator("#reload")).not_to_have_class(re.compile("spin"))
        expect(badge).to_have_text("AR")
        expect(badge.locator("img")).to_have_count(0)
        expect(badge).to_have_css("background-color", color)
        menu.click()
        page.get_by_text("仅看有失败的供应商").click()
        expect(chips).to_contain_text("有失败")
        expect(page.locator(".provider:visible")).to_contain_text("Lab")
        add.click()
        choose(page.get_by_label("筛选：模型", exact=True), "model-a")
        expect(page.locator(".provider:visible")).to_have_count(1)
        choose(page.get_by_label("筛选：状态", exact=True), "off")
        expect(page.locator(".provider:visible")).to_have_count(0)
        page.set_viewport_size({"width": 390, "height": 844})
        assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")
        chips.get_by_text("清除全部筛选").click()
        expect(page.locator(".provider:visible")).to_have_count(2)
        switch("settings")
        expect(add).to_be_hidden()
        expect(menu).to_be_hidden()
        expect(page.locator("#auto-refresh")).to_be_hidden()
        page.get_by_text("添加模型", exact=True).click()
        prices = page.locator(".prices tbody tr")
        expect(prices).to_have_count(2)
        prices.first.get_by_text("移除").click()
        expect(prices).to_have_count(1)
        expect(page.locator("#mitok-models option")).to_have_attribute("value", "model-a")
        prices.get_by_label("模型").fill("model-a")
        prices.get_by_label("输入").fill("0.5")
        prices.get_by_label("输出").fill("2")
        page.get_by_text("保存价格表").click()
        expect(page.get_by_text("已保存", exact=True)).to_be_visible()
        assert actions[-1] == ("PUT", "/api/settings", {"prices": {"model-a": {"input": 0.5, "output": 2}}})
        page.locator("#reload").click()
        expect(prices.get_by_label("输入")).to_have_value("0.5")
        expect(prices.get_by_label("输出")).to_have_value("2")
        print("PASS menus and settings: event downloads, quick filters, model add/remove, price save and reload")
        switch("overview")
        auto = page.locator("#auto-refresh")
        add.click()
        expect(caller).to_be_enabled()
        choose(auto, "5")
        count = len(queries)
        page.clock.fast_forward(5100)
        assert len(queries) == count
        page.keyboard.press("Escape")
        with page.expect_request("**/api/overview?*"):
            page.clock.fast_forward(5100)
        choose(auto, "0")
        data["/api/keys"] = dict(keys=[], other=[], canNote=True)
        switch("keys")
        expect(page.get_by_text("+ 新建 Key", exact=True)).to_be_visible()
        expect(page.locator("#page-menu .danger")).to_have_count(0)
        assert not errors, errors
        print("PASS tools: account state, provider filters, narrow layout, settings, auto-refresh pause, empty keys")

        # API Key 页没有自动刷新：更新时不必再点任何按钮，也不能打断输入。
        data["/api/keys"] = dict(keys=[key], other=[], canNote=True)
        page.goto("http://mitok.localhost/host")
        frame.locator("[data-tab=keys]").click()
        expect(frame.locator(".keys")).to_be_visible()
        before, writes, reads = len(documents), len(actions), len(queries)
        with page.expect_response("**/api/session"):
            page.clock.fast_forward(16000)
        assert len(queries) == reads and len(documents) == before
        frame.get_by_text("+ 新建 Key", exact=True).click()
        draft.get_by_label("名称").fill("keep-this-draft")
        panel_token = "fixture-idle-update"
        page.clock.fast_forward(16000)
        expect(draft.get_by_label("名称")).to_have_value("keep-this-draft")
        assert len(documents) == before
        draft.get_by_text("关闭", exact=True).click()
        with page.expect_response("**/api/keys?period=today"):
            page.clock.fast_forward(16000)
        expect(frame.locator(".keys")).to_be_visible()
        assert len(documents) == before + 1 and rejected[-1] == ("GET", "/api/session")
        assert len(actions) == writes
        print("PASS idle session: no business polling, draft preserved, keys reconnect without a click")

        # 交接空窗期没有 401 响应。先等本机服务回来，再恢复当前只读视图。
        panel_offline = True
        frame.locator('[data-period="7d"]').click()
        expect(frame.locator("#view [role=status]")).to_contain_text("正在重新连接")
        panel_token = "fixture-port-handoff"
        panel_offline = False
        with page.expect_response("**/api/keys?period=7d"):
            page.clock.fast_forward(2000)
        expect(frame.locator(".keys")).to_be_visible()
        assert len(documents) == before + 2 and len(actions) == writes
        assert not errors, errors
        print("PASS handoff gap: offline -> service returns -> keys restored at 7d; no writes")

        panel_offline = True
        frame.locator('[data-period="30d"]').click()
        expect(frame.locator("#view [role=status]")).to_contain_text("正在重新连接")
        panel_offline = False
        with page.expect_response("**/api/keys?period=30d"):
            page.clock.fast_forward(2000)
        expect(frame.locator(".keys")).to_be_visible()
        assert len(documents) == before + 2
        frame.locator("[data-tab=settings]").click()
        price = frame.locator(".prices").get_by_label("输入", exact=True).first
        price.fill("0.75")
        panel_token = "fixture-edited-settings"
        page.clock.fast_forward(16000)
        expect(price).to_have_value("0.75")
        assert len(documents) == before + 2 and len(actions) == writes
        assert not errors, errors
        print("PASS same-session recovery: retry read without reload; unsaved price retained")

        # 沙盒内只请求 Magpie Web 子目录的已鉴权接口，图标下载不阻塞卡片。
        data["/api/providers"]["providers"] = [
            dict(id=name.lower().replace(" ", "-"), name=name, hasFavicon=name == "bitwiseplus")
            for name in ("AgentRouter", "AGI", "ark717", "AWS Quick", "月城公益站", "bitwiseplus")]
        page.goto("http://magpie.localhost/host")
        with page.expect_request(lambda r: r.method == "GET" and "/api/provider-icon?" in r.url):
            frame.locator("[data-tab=providers]").click()
        marks = frame.locator(".provider-icon")
        expect(marks).to_have_count(6)
        expect(marks.last).to_have_text("B")
        route, cors = pending_icons.pop()
        route.fulfill(json={"iconUrl": "/provider-icons/newapi-color.svg"}, headers=cors)
        expect(marks.last.locator("img")).to_be_visible()
        assert marks.last.locator("img").evaluate("el => el.naturalWidth > 0")
        assert marks.all_text_contents()[:5] == ["AR", "AG", "A7", "AQ", "月城"]
        assert len(set(marks.evaluate_all("els => els.slice(0,5).map(el => getComputedStyle(el).backgroundColor)"))) >= 4
        assert not errors, errors
        print("PASS logos: stable monograms, broken images and authenticated Web favicon")

        # 仅在用户点击补测时复用本次记录；补测前不因 5 秒自动收起而丢失入口。
        verdicts = iter(["uncertain", "match"])
        data["/api/providers"] = {"providers": [dict(id="lab", name="Lab", errors=0)]}
        page.goto("http://mitok.localhost/?theme=dark")
        page.get_by_role("tab", name="供应商").click()
        page.get_by_text("获取模型", exact=True).click()
        before = len(detections)
        with page.expect_request("**/api/detect") as first:
            page.get_by_text("测试", exact=True).click()
        assert first.value.post_data_json == {"model": "lab/model-a"}
        fill = page.get_by_role("button", name="补测 1 份（新增 1 次请求）")
        expect(fill).to_be_visible()
        page.clock.fast_forward(6000)
        expect(fill).to_be_visible()
        expect(page.locator(".verdict .meter")).to_have_count(0)
        assert len(detections) == before + 1
        with page.expect_request("**/api/detect") as extra:
            fill.click()
        assert extra.value.post_data_json == {"model": "lab/model-a", "retryId": "partial-2"}
        expect(page.locator(".verdict-head")).to_have_attribute("data-kind", "match")
        expect(fill).to_have_count(0)
        assert len(detections) == before + 2 and not errors, errors
        print("PASS detection: manual top-up only, retained partial ranking, calibrated result")
    finally:
        browser.close()
