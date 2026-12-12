"""python -X utf8 test/ui.py — 在 Chromium 中运行真实面板，所有请求由本地夹具应答。"""
import re
from pathlib import Path
from urllib.parse import urlsplit

from playwright.sync_api import expect, sync_playwright

root = Path(__file__).resolve().parents[1]
assets = {
    "/": ("static/index.html", "text/html"),
    "/app.js": ("static/app.js", "text/javascript"),
    "/style.css": ("static/style.css", "text/css"),
    "/icon.svg": ("page/icon.svg", "image/svg+xml"),
}
key = dict(id="ab0001", name="test-a", state="enabled", note="", preview="***",
           quota={"plan": "off"}, models="lab/model-a[1M],lab/b", accounts="lab/!a,!@group", concurrency=None)
data = {
    "/api/overview": dict(categories=[], models=[], cost=0, unpricedCalls=0, totals=dict(calls=0, errors=0)),
    "/api/providers": {"providers": [dict(id="lab", name="Lab", models=2, calls=3, cost=0.01)]},
    "/api/provider-models": {"models": [dict(id=m, name=m) for m in ("lab/model-a", "lab/model-b")]},
    "/api/keys": dict(keys=[key, dict(key, id="ab0002", name="test-b", models="other (2 more)")], other=[], canNote=True),
}
actions = []
errors = []
verdicts = iter(["match", "uncertain", "likely", "mismatch", "pending"])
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
        model = req.post_data_json["model"]
        if kind == "pending":
            pending.append(route)
            return
        probability = None if kind == "uncertain" else 0.9
        ranking = [dict(model=m, probability=probability) for m in ("model-a", "model-c", "model-d")]
        return route.fulfill(json=dict(kind=kind, label=kind, text="候选排名", top="model-a",
                                       ranking=ranking, used=2 if probability is None else 3,
                                       probability=probability, elapsedMs=1400, model=model))
    if path.startswith("/api/keys/"):
        actions.append((path, req.post_data_json if req.post_data else None))
        return route.fulfill(json={"ok": True})
    if path in data:
        cors = {"Access-Control-Allow-Origin": "null", "Access-Control-Allow-Headers": "Authorization, Content-Type"}
        return route.fulfill(json=data[path], headers=cors)
    return route.abort()


with sync_playwright() as pw:
    browser = pw.chromium.launch()
    try:
        page = browser.new_page(viewport={"width": 1440, "height": 900}, reduced_motion="no-preference")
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
        run.click()
        result = page.locator(".verdict")
        expect(result.locator(".rank")).to_have_count(3)
        expect(result).not_to_contain_text("[object")
        expect(result).not_to_contain_text("null")
        expect(result).to_contain_text("lab/model-a")
        expect(page.locator(".fx")).to_have_count(1)
        pick.select_option("lab/model-b")
        expect(result).not_to_be_visible()
        expect(page.locator(".fx")).to_have_count(0)
        for kind in ("uncertain", "likely", "mismatch"):
            run.click()
            expect(result.locator(".verdict-head")).to_contain_text(kind)
            expect(page.locator(".fx")).to_have_count(0)
            if kind == "uncertain":
                expect(result.locator(".meter")).to_have_count(0)
        expect(result).to_contain_text("最接近")
        expect(result).not_to_contain_text("实际：")
        page.get_by_role("button", name="重新获取（2）").click()
        expect(result).not_to_be_visible()
        with page.expect_request("**/api/detect"):
            run.click()
        expect(pick).to_be_disabled()
        expect(result).to_contain_text("lab/model-b")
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

        page.get_by_label("选择 test-b").check()
        all_keys = page.get_by_label("全选")
        assert all_keys.evaluate("e => e.indeterminate")
        page.get_by_text("+ 筛选", exact=True).click()
        search = page.get_by_role("searchbox")
        search.fill("none")
        menu = page.locator("details.menu summary")
        menu.click()
        reset = page.locator(".menu .pop button").last
        expect(reset).to_be_disabled()
        search.fill("test-a")
        expect(all_keys).not_to_be_checked()
        if not reset.is_visible():
            menu.click()
        expect(reset).to_have_text("重置筛选结果（1）")
        reset.click()
        search.fill("test-b")
        expect(reset).to_have_text("重置选中（1）")
        search.fill("test-a")
        if not reset.is_visible():
            menu.click()
        reset.click()
        expect(reset).to_have_text("确认重置筛选结果（1）？")
        with page.expect_response("**/api/keys?*"):
            reset.click()
        assert actions[1:] == [("/api/keys/ab0001/reset", None)], actions
        assert not errors, errors
        print("PASS reset: filtered scope, hidden selection, empty scope, reconfirmation")
    finally:
        browser.close()
