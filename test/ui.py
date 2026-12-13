"""python -X utf8 test/ui.py — 在 Chromium 中运行真实面板，所有请求由本地夹具应答。"""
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
}
key = dict(id="ab0001", name="test-a", state="enabled", note="团队 A", preview="ab***", access="full",
           quota=dict(plan="day", tokens=1000, tokensUsed=3, cost=None, costUsed=None), usage=dict(calls=3),
           models="lab/model-a[1M],lab/b", accounts="lab/!a,!@group", concurrency=None)
event = dict(agent="Codex", provider="Lab", model="group/x", actualModel="model-a", status=429,
             account="a***@example.com", errType="usage_limit", err="quota exceeded", effort="high")
data = {
    "/api/overview": dict(categories=[], models=[], cost=0, unpricedCalls=0, totals=dict(calls=0, errors=0)),
    "/api/providers": {"providers": [dict(id="lab", name="Lab", models=2, calls=3, cost=0.01, enabled=1, keys=1,
                                         modelIds=["lab/model-a", "lab/model-b"])]},
    "/api/provider-models": {"models": [dict(id=m, name=m) for m in ("lab/model-a", "lab/model-b")]},
    "/api/keys": dict(keys=[key, dict(key, id="ab0003", name="free", note="", quota={"plan": "off"}, usage=None),
                            dict(key, id="ab0002", name="test-b", state="paused", note="", models="other (2 more)")],
                      other=[dict(id="none", calls=2)], canNote=True),
    "/api/requests": dict(scanned=1, total=1, rows=[event]),
    "/api/errors": dict(scanned=1, total=1, rows=[event]),
    "/api/accounts": dict(accounts=[dict(name="Lab", provider="lab", user=event["account"], kind="subscription",
                                         enabled=None, windows=[], error="quota"),
                                    dict(name="Other", provider="other", user="B", enabled=True, windows=[])]),
    "/api/settings": dict(prices={}, priceFields=["input", "output"], gatewayKey="ab***", canSave=True),
    "/api/models": dict(models=[]),
}
queries = []
actions = []
errors = []
verdicts = iter(["match", "likely", "likely", "uncertain", "unlisted", "inconclusive",
                 "family", "mismatch", "failure", "match", "match", "pending"])
detections = []
pending = []


def handle(route):
    req = route.request
    url = urlsplit(req.url)
    if url.hostname != "mitok.localhost":
        errors.append(url.hostname)
        return route.abort()
    path = url.path
    if path == "/host":
        return route.fulfill(content_type="text/html", body=(
            '<style>html {color-scheme: dark} body {margin:0} iframe {width:100%;height:700px;border:0}</style>'
            '<iframe sandbox="allow-scripts" src="/?theme=dark"></iframe>'
        ))
    if path in assets:
        file, mime = assets[path]
        return route.fulfill(body=(root / file).read_bytes(), content_type=mime + "; charset=utf-8")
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
                                       probability=probability, elapsedMs=1400, model=model))
    if path.startswith("/api/keys/"):
        actions.append((path, req.post_data_json if req.post_data else None))
        return route.fulfill(json={"ok": True})
    if path in data:
        if req.method == "GET":
            queries.append((path, parse_qs(url.query)))
        cors = {"Access-Control-Allow-Origin": "null", "Access-Control-Allow-Headers": "Authorization, Content-Type"}
        return route.fulfill(json=data[path], headers=cors)
    return route.abort()


with sync_playwright() as pw:
    browser = pw.chromium.launch()
    try:
        page = browser.new_page(viewport={"width": 1440, "height": 900}, reduced_motion="no-preference")
        page.clock.install(time=datetime(2026, 12, 12, 12, 0, tzinfo=timezone.utc))
        page.set_default_timeout(5000)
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
        frame.get_by_text("关闭", exact=True).click()
        frame.locator('[data-tab="overview"]').press("Home")
        expect(frame.locator(".keys")).to_be_visible()
        expect(frame.locator('[data-tab="keys"]')).to_have_attribute("aria-selected", "true")
        page.set_viewport_size({"width": 1440, "height": 900})
        page.goto("http://mitok.localhost/?theme=light")
        expect(page.locator("html")).to_have_attribute("data-theme", "light")
        expect(page.locator(".card:not(.sk)")).to_have_count(4)
        expect(page.locator(".brand img")).to_have_js_property("complete", True)
        assert page.locator(".brand img").evaluate("img => img.naturalWidth > 0")
        page.locator('[data-period="7d"]').click()
        expect(page.locator('[data-period="7d"]')).to_have_attribute("aria-pressed", "true")
        print("PASS design: embedded dark, standalone light, logo, narrow tabs, keyboard, period")
        page.locator("[data-tab=providers]").click()
        expect(page.locator(".provider")).to_have_count(1)
        page.get_by_text("获取模型", exact=True).click()
        pick = page.get_by_label("Lab 的模型")
        pick.select_option("lab/model-a")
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
        pick.select_option("lab/model-b")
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
        pick.select_option("lab/model-a")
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
        pick.select_option("lab/model-b")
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
        assert actions == [("/api/keys/ab0001/routing", {"accounts": ["lab/!b", "@team"]})], actions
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
        assert actions[1:] == [("/api/keys/ab0001/reset", None)], actions
        add.click()
        page.get_by_label("筛选：状态", exact=True).select_option("paused")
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

        privacy.click()
        expect(page.locator(".keycell code").first).to_have_css("filter", "blur(5px)")
        switch("overview")
        add.click()
        expect(caller).to_be_enabled()
        expect(caller.locator("option")).to_have_count(5)
        expect(caller).not_to_contain_text("test-a")
        privacy.click()
        add.click()
        caller.select_option("ab0001")
        apply.click()
        expect(page.locator(".card:not(.sk)")).to_have_count(4)
        assert queries[-1] == ("/api/overview", {"period": ["7d"], "callerKey": ["ab0001"]})
        switch("requests")
        assert queries[-1][1]["callerKey"] == ["ab0001"]
        expect(chips).to_contain_text("团队 A")
        add.click()
        page.get_by_label("筛选：请求模型", exact=True).fill("group/x")
        page.get_by_label("筛选：替换情况").select_option("model")
        data["/api/requests"] = dict(scanned=2000, total=2001, rows=[])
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
        menu.click()
        page.get_by_text("显示列", exact=True).click()
        page.locator("#page-menu").get_by_text("账号", exact=True).click()
        expect(page.locator("th").filter(has_text="账号")).to_be_hidden()
        page.keyboard.press("Escape")
        switch("errors")
        assert queries[-1][1]["callerKey"] == ["ab0001"] and "model" not in queries[-1][1]
        add.click()
        caller.select_option("none")
        page.get_by_label("筛选：错误类型").fill("usage")
        apply.click()
        expect(page.locator("tbody")).to_contain_text("usage_limit")
        assert queries[-1][1]["errorType"] == ["usage"]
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
        add.click()
        page.get_by_label("筛选：启用状态").select_option("unknown")
        expect(page.locator(".account:visible")).to_have_count(1)
        expect(page.locator(".account:visible")).to_contain_text("状态未知")
        switch("providers")
        add.click()
        page.get_by_label("筛选：模型", exact=True).select_option("model-a")
        expect(page.locator(".provider")).to_be_visible()
        page.get_by_label("筛选：状态", exact=True).select_option("off")
        expect(page.locator(".provider")).to_be_hidden()
        page.set_viewport_size({"width": 390, "height": 844})
        assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")
        chips.get_by_text("清除全部筛选").click()
        expect(page.locator(".provider")).to_be_visible()
        switch("settings")
        expect(add).to_be_hidden()
        expect(menu).to_be_hidden()
        expect(page.locator("#auto-refresh")).to_be_hidden()
        switch("overview")
        auto = page.locator("#auto-refresh")
        add.click()
        expect(caller).to_be_enabled()
        auto.select_option("5")
        count = len(queries)
        page.clock.fast_forward(5100)
        assert len(queries) == count
        page.keyboard.press("Escape")
        with page.expect_request("**/api/overview?*"):
            page.clock.fast_forward(5100)
        auto.select_option("0")
        data["/api/keys"] = dict(keys=[], other=[], canNote=True)
        switch("keys")
        expect(page.get_by_text("+ 新建 Key", exact=True)).to_be_visible()
        expect(page.locator("#page-menu .danger")).to_have_count(0)
        assert not errors, errors
        print("PASS tools: account state, provider filters, narrow layout, settings, auto-refresh pause, empty keys")
    finally:
        browser.close()
