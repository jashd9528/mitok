import test, { after } from "node:test"
import assert from "node:assert/strict"
import http from "node:http"
import https from "node:https"
import { Readable } from "node:stream"
import { createHash } from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { startPanel, maskEmail, keyPreview } from "../lib/panel.mjs"
import { remember } from "../lib/asked.mjs"
import { findLmfpd } from "../lib/detector.mjs"

const ROWS = [
  { t: "2026-12-11T01:00:00Z", agentName: "Codex", provider: "p1", providerName: "P1", providerAccount: "alice@example.com", model: "p1/m1", req: "group/g1", served: "p1/m1", effort: "high", in: 10, out: 5, cache_read: 0, cache_write: 0, ms: 100, status: 200, cost: 0.1, priced: true, session: "s-1" },
  { t: "2026-12-11T01:01:00Z", agentName: "Codex", providerName: "P1", providerAccount: "bob@example.com", model: "p1/m1", response_id: "resp-2", effort: "max", in: 0, out: 0, cache_read: 0, cache_write: 0, ms: 20, status: 429, err_type: "usage_limit_reached", err: "bob@example.com is out of quota", cost: 0, priced: false },
  { t: "2026-12-11T01:02:00Z", agentName: "Claude Code", providerName: "P2", providerAccount: "", model: "p2/m2", in: 1, out: 1, cache_read: 0, cache_write: 0, ms: 50, status: 200, cost: 0, priced: false },
]
// /usage/requests 既提供 Key 目录，也提供 callerKey 筛选后的模型汇总。
const SUMMARY = { by: { callerKey: [{ id: "k1", name: "ci", calls: 3, errors: 1, input: 11, output: 6, cost: 0.1, unpriced: 2 }] } }
// /usage 的模型按「供应商/模型/账号」拆开，同一模型会有多条
const zero = { reasoning: 0, cache_read: 0, cache_write: 0 }
const USAGE = {
  calls: 3,
  errors: 1,
  input: 11,
  output: 6,
  reasoning: 0,
  cache_read: 0,
  cache_write: 0,
  unpriced: 2,
  models: [
    { provider: "p1", model: "p1/m1", host: "alice", calls: 1, errors: 0, input: 6, output: 3, ...zero, cost: 0.1, unpriced: 0 },
    { provider: "p1", model: "p1/m1", host: "bob", calls: 1, errors: 1, input: 4, output: 2, ...zero, cost: 0, unpriced: 1 },
    { provider: "p2", model: "p2/m2", host: "", calls: 1, errors: 0, input: 1, output: 1, ...zero, cost: 0, unpriced: 1 },
  ],
  providers: [{ id: "p1", name: "P1", calls: 2, errors: 1, cost: 0.1, unpriced: 1 }],
}

// 假 magpie 网关：明细按 offset/limit 翻页，记下收到的 Authorization
const seen = []
const detectionRequests = []
const partialRequests = []
const gw = http.createServer((req, res) => {
  const url = new URL(req.url, "http://x")
  seen.push(req.headers.authorization)
  const json = (body) => res.end(JSON.stringify(body))
  if (url.pathname === "/bank/bundle.json") {
    detectionRequests.push(url.pathname)
    return res.writeHead(404).end("{}")
  }
  if (url.pathname === "/v1/chat/completions") {
    const samples = JSON.parse(fs.readFileSync(new URL("../lib/selftest-samples.json", import.meta.url), "utf8"))
    const content = samples.map((s) => s.text).join(", ")
    if (req.headers.authorization === "Bearer partial-fixture") {
      let body = ""
      req.on("data", (chunk) => { body += chunk })
      req.on("end", () => {
        const { model, stream } = JSON.parse(body)
        partialRequests.push({ model, stream })
        const text = partialRequests.length === 3 ? "1, 2, 3" : content
        json({ choices: [{ message: { content: text }, finish_reason: "stop" }] })
      })
      return
    }
    detectionRequests.push(url.pathname)
    req.resume()
    res.writeHead(200, { "content-type": "text/event-stream" })
    res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content } }] })}\n\n`)
    res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`)
    return res.end("data: [DONE]\n\n")
  }
  if (url.pathname === "/v1/magpie/usage") return json(USAGE)
  if (url.pathname === "/v1/magpie/usage/requests") {
    const offset = Number(url.searchParams.get("offset") ?? 0)
    const limit = Number(url.searchParams.get("limit"))
    const caller = url.searchParams.get("callerKey")
    if (caller === "ab0001" || caller === "none") {
      const row = caller === "none" ? ROWS[2] : ROWS[1]
      const model = { id: row.model, calls: 1, errors: Number(row.status >= 400), input: row.in, output: row.out, ...zero, cost: row.cost, unpriced: 1 }
      return json({ ...model, by: { model: [model], callerKey: SUMMARY.by.callerKey }, total: 1, offset, rows: offset ? [] : [row] })
    }
    if (url.searchParams.get("period") === "30d") {
      const rows = [...Array(2005).fill(ROWS[0]), ROWS[1], ROWS[2]]
      return json({ ...SUMMARY, total: rows.length, offset, rows: rows.slice(offset, offset + limit) })
    }
    return json({ ...SUMMARY, total: ROWS.length, offset, rows: ROWS.slice(offset, offset + limit) })
  }
  if (url.pathname === "/v1/magpie/quotas") {
    return json({ data: [
      { provider: "claude", name: "Claude", kind: "subscription", plan: "max", user: "carol@example.com", windows: [{ name: "5h", display: "剩 40%" }] },
      { provider: "p1", name: "P1", kind: "subscription", user: "owner@example.com" },
      { provider: "p3", name: "P3", kind: "subscription", user: "owner@example.com" },
    ] })
  }
  if (url.pathname === "/v1/magpie/accounts") {
    return json({ data: [
      { provider: "p1", providerName: "P1", kind: "account", label: "owner@example.com", on: true },
      { provider: "p3", providerName: "P3", kind: "key", label: "owner@example.com", on: false },
    ] })
  }
  if (url.pathname === "/v1/models") return json({ data: [
    { id: "p1/m1" }, { id: "p3/m3" }, { id: "newapi/m3" },
    { id: "auto/fast", magpie_label: "routing group" },
    { id: "group/g1", magpie_label: "routing group" },
    { id: "p1/alias", magpie_label: "routing group" },
  ] })
  res.writeHead(404).end("{}")
})
await new Promise((resolve) => gw.listen(0, "127.0.0.1", resolve))
const gwPort = gw.address().port
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mitok-panel-"))
// API Key 管理调用的 magpie 命令行换成假的，状态记在临时目录
process.env.FAKE_MAGPIE_STATE = path.join(dir, "fake-magpie.json")
const FAKE_CLI = [process.execPath, fileURLToPath(new URL("./fixtures/fake-magpie.mjs", import.meta.url))]
const GATEWAY_KEY = "sk-test-gateway-key-1234"
const panel = await startPanel({ port: 0, gateway: `http://127.0.0.1:${gwPort}/`, gatewayKey: GATEWAY_KEY, dir, magpie: FAKE_CLI })
const servers = [panel.server, gw]
after(() => {
  for (const s of servers) {
    s.closeAllConnections()
    s.close()
  }
})

// 用 http.request 而不是 fetch：要能自己设 Host 头；值为 undefined 的头不发
function call(route, { method = "GET", headers = {}, body, target = panel } = {}) {
  const sent = { authorization: `Bearer ${target.token}`, ...headers }
  for (const k of Object.keys(sent)) if (sent[k] === undefined) delete sent[k]
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port: target.port, path: route, method, headers: sent }, (res) => {
      let text = ""
      res.setEncoding("utf8")
      res.on("data", (c) => (text += c))
      res.on("end", () => {
        let json = null
        try {
          json = JSON.parse(text)
        } catch {}
        resolve({ status: res.statusCode, headers: res.headers, text, json })
      })
    })
    req.on("error", reject)
    req.end(body)
  })
}

test("maskEmail / keyPreview：邮箱只留首字母，Key 只给前后几位", () => {
  assert.equal(maskEmail("alice@example.com 和 b@x.io"), "a***@example.com 和 b***@x.io")
  assert.equal(maskEmail(undefined), "")
  assert.equal(keyPreview(GATEWAY_KEY), "sk-…1234")
  assert.equal(keyPreview("short"), "已设置")
  assert.equal(keyPreview(""), "")
})

test("接口：要口令、本机 Host、可信来源；沙盒 iframe 的 null 来源可以预检", async () => {
  assert.equal((await call("/api/settings", { headers: { authorization: undefined } })).status, 401)
  assert.equal((await call("/api/settings", { headers: { authorization: "Bearer wrong" } })).status, 401)
  assert.equal((await call("/api/settings", { headers: { host: `evil.example:${panel.port}` } })).status, 403)
  assert.equal((await call("/api/settings", { headers: { origin: "https://evil.example" } })).status, 403)
  assert.equal((await call("/api/settings", { headers: { origin: "http://127.0.0.1:1" } })).status, 403)

  const pre = await call("/api/overview", { method: "OPTIONS", headers: { authorization: undefined, origin: "null", "access-control-request-method": "GET" } })
  assert.equal(pre.status, 204)
  assert.equal(pre.headers["access-control-allow-origin"], "null")
  assert.match(pre.headers["access-control-allow-headers"], /Authorization/)

  const r = await call("/api/settings", { headers: { origin: "null" } })
  assert.equal(r.status, 200)
  assert.equal(r.headers["access-control-allow-origin"], "null")
  assert.equal(r.headers["cache-control"], "no-store")
  assert.match(r.headers.vary, /Authorization/)
  assert.match(r.headers.vary, /Origin/)
})

test("会话检查：只验证面板口令，不读取网关或返回口令", async () => {
  const before = seen.length
  const ok = await call("/api/session", { headers: { origin: "null" } })
  assert.equal(ok.status, 200)
  assert.deepEqual(ok.json, { ok: true })
  assert.equal(ok.headers["cache-control"], "no-store")
  assert.equal(ok.headers["access-control-allow-origin"], "null")
  const stale = await call("/api/session", { headers: { authorization: "Bearer stale", origin: "null" } })
  assert.equal(stale.status, 401)
  assert.equal(stale.json.code, "PANEL_SESSION_EXPIRED")
  assert.ok(!stale.text.includes(panel.token))
  assert.equal(seen.length, before)
})

test("面板页：注入口令，但不给 CORS 头，CSP 写明本机地址", async () => {
  const r = await call("/", { headers: { authorization: undefined, origin: "null" } })
  assert.equal(r.status, 200)
  assert.ok(r.text.includes(panel.token))
  assert.equal(r.headers["access-control-allow-origin"], undefined)
  assert.match(r.headers["content-security-policy"], new RegExp(`connect-src 'self' http://127\\.0\\.0\\.1:${panel.port}`))
  assert.equal((await call("/app.js", { headers: { authorization: undefined } })).status, 200)
  const icon = await call("/icon.svg", { headers: { authorization: undefined } })
  assert.equal(icon.status, 200)
  assert.equal(icon.headers["content-type"], "image/svg+xml")
  assert.match(icon.text, /^<svg/)
  // 插件列表的图标（package.json 的 magpie.icon）必须和页面 logo 是同一份
  const pkg = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8"))
  assert.equal(Buffer.from(pkg.magpie.icon.replace("data:image/svg+xml;base64,", ""), "base64").toString(), icon.text)
  assert.equal((await call("/../package.json", { headers: { authorization: undefined } })).status, 404)
})

test("请求事件：只给页面字段，邮箱打码，网关 Key 转发给 magpie", async () => {
  const r = await call("/api/requests?period=7d&limit=2")
  assert.equal(r.status, 200)
  assert.equal(r.json.total, 3)
  assert.equal(r.json.rows.length, 2)
  assert.equal(r.json.rows[0].account, "a***@example.com")
  // 请求的是路由组 → 箭头后给实际模型；没被替换的 actualModel 为空
  assert.deepEqual([r.json.rows[0].model, r.json.rows[0].effort, r.json.rows[0].actualModel], ["group/g1", "high", "p1/m1"])
  assert.deepEqual([r.json.rows[1].model, r.json.rows[1].actualModel], ["p1/m1", ""])
  // 钩子没记下请求值时 effort 就是 magpie 发出的，actualEffort 为空
  assert.equal(r.json.rows[0].actualEffort, "")
  // 钩子记下客户端要 xhigh，magpie 实际发 max：effort 给请求值，actualEffort 给实际值
  remember("resp-2", "xhigh")
  const swapped = (await call("/api/requests?period=7d&limit=2")).json.rows[1]
  assert.deepEqual([swapped.effort, swapped.actualEffort, swapped.actualModel], ["xhigh", "max", ""])
  assert.equal("session" in r.json.rows[0], false)
  assert.ok(!r.text.includes("alice@"))
  assert.ok(seen.includes(`Bearer ${GATEWAY_KEY}`))
  assert.equal((await call("/api/requests?period=1y")).status, 400)
  assert.equal((await call("/api/requests?limit=999")).status, 400)
})

test("公共筛选：调用方 Key 限定整段分析、请求与错误，而不是供应商 Key", async () => {
  const d = (await call("/api/overview?callerKey=ab0001")).json
  assert.deepEqual(d.totals, { calls: 1, errors: 1 })
  assert.deepEqual(d.models.map((m) => m.id), ["p1/m1"])
  assert.equal(d.unpricedCalls, 1)
  assert.deepEqual((await call("/api/requests?callerKey=ab0001")).json.rows.map((r) => r.status), [429])
  assert.deepEqual((await call("/api/errors?callerKey=none")).json.rows, [])
  assert.equal((await call("/api/overview?callerKey=none")).json.totals.errors, 0)
  assert.equal((await call("/api/requests?callerKey=a%26limit%3D5")).status, 400)
})

test("事件筛选：跨扫描窗口、组合条件和分页游标，未命中时仍可继续", async () => {
  for (const path of ["requests", "errors"]) {
    const url = "/api/" + path + "?period=30d&provider=P1&agent=codex&status=429&errorType=usage_limit&model=m1&account=b***"
    const first = (await call(url)).json
    assert.deepEqual([first.scanned, first.total, first.rows.length], [2000, 2007, 0])
    const next = (await call(url + "&offset=" + first.scanned)).json
    assert.equal(next.scanned, 2007)
    assert.deepEqual(next.rows.map((r) => r.status), [429])
  }
  const swapped = (await call("/api/requests?model=group&actualModel=m1&effort=high&result=ok&change=model")).json
  assert.deepEqual(swapped.rows.map((r) => r.model), ["group/g1"])
  assert.equal((await call("/api/requests?result=failed&status=200")).json.rows.length, 0)
  assert.equal((await call("/api/requests?result=typo")).status, 400)
  assert.equal((await call("/api/requests?limit=0&agent=codex")).status, 400)
  assert.equal((await call("/api/requests?status=abc")).status, 400)
  const one = (await call("/api/requests?provider=P1&limit=1")).json
  assert.deepEqual([one.rows.length, one.scanned], [1, 1])
  assert.equal((await call("/api/requests?provider=P1&limit=1&offset=1")).json.rows[0].status, 429)
})

test("模型身份：路由和渠道标签不算换模，实际型号与思考强度独立判断", async () => {
  const offset = ROWS.length
  const events = async (page, query) => (await call(`/api/${page}?offset=${offset}&${query}`)).json.rows
  remember("tagged", "")
  remember("effort-only", "high")
  ROWS.push(
    { req: "gemai/[测试]gemini-4-neon", provider: "gemai", served: "[enterprise]gemini-4-neon", status: 200, response_id: "tagged" },
    { req: "group/gpt-6.3-astra", model: "gpt-6.3-astra", status: 200, response_id: "effort-only", effort: "max" },
    { req: "auto/gpt-6-astra", served: "gpt-6-astra", status: 404 },
    { req: "auto/gpt-6-astra", served: "gpt-6.1-sol", status: 200 },
    { req: "auto/gpt-6-astra", served: "gpt-6.1-sol", status: 499 },
  )
  try {
    const changed = await events("requests", "change=model")
    assert.deepEqual(changed.map((r) => [r.status, r.actualModel]), [[200, "gpt-6.1-sol"], [499, "gpt-6.1-sol"]])
    assert.deepEqual((await events("errors", "change=model")).map((r) => r.status), [499])
    const same = await events("requests", "change=same&actualModel=enterprise")
    assert.deepEqual(same.map((r) => [r.model, r.actualModel]), [["[测试]gemini-4-neon", ""]])
    const effort = await events("requests", "change=effort")
    assert.deepEqual(effort.map((r) => [r.model, r.actualModel, r.actualEffort]), [["group/gpt-6.3-astra", "", "max"]])
  } finally {
    ROWS.length = offset
  }
})

test("模型身份：同型号忽略 thinking，只有明确的日期不同才算换模", async () => {
  const offset = ROWS.length
  const opus = "claude-opus-5-5"
  const first = opus + "-20261001"
  const next = opus + "-2026-10-02-thinking"
  ROWS.push(
    { req: opus, served: opus + "-thinking", status: 200 },
    { req: opus + "-thinking", served: first, status: 200 },
    { req: first, served: opus, status: 200 },
    { req: first, served: opus + "-thinking-2026-10-01", status: 404 },
    { req: first, served: next, status: 429 },
  )
  try {
    const all = (await call(`/api/requests?offset=${offset}`)).json.rows
    assert.deepEqual(all.map((r) => r.actualModel), ["", "", "", "", next])
    for (const page of ["requests", "errors"]) {
      const changed = (await call(`/api/${page}?offset=${offset}&change=model`)).json.rows
      assert.deepEqual(changed.map((r) => r.actualModel), [next])
    }
  } finally {
    ROWS.length = offset
  }
})

test("错误事件：翻页筛出失败请求，报错里的邮箱打码", async () => {
  const r = await call("/api/errors?period=today")
  assert.equal(r.status, 200)
  assert.deepEqual([r.json.total, r.json.scanned, r.json.rows.length], [3, 3, 1])
  assert.equal(r.json.rows[0].errType, "usage_limit_reached")
  assert.equal(r.json.rows[0].err, "b***@example.com is out of quota")
})

test("API Key、认证文件和 AI 供应商", async () => {
  const keys = await call("/api/keys")
  // magpie 里还没有 Key：k1 的调用归到「其他调用」
  assert.deepEqual([keys.json.manageError, keys.json.keys.length], ["", 0])
  assert.deepEqual(keys.json.other.map((k) => [k.id, k.calls]), [["k1", 3]])

  const accounts = await call("/api/accounts")
  assert.equal(accounts.json.accounts[0].user, "c***@example.com")
  assert.equal(accounts.json.accounts[0].windows[0].display, "剩 40%")
  // 同名的供应商 Key 不是订阅账号，缺失或类型不匹配时不猜启用状态。
  assert.deepEqual(accounts.json.accounts.map((a) => a.enabled), [null, true, null])
  assert.ok(!accounts.text.includes("owner@"))

  const { providers } = (await call("/api/providers")).json
  // 路由组不是供应商；保留已停用的 p3 和只有模型、没有账号的 newapi。
  assert.deepEqual(providers.map((p) => p.id).sort(), ["newapi", "p1", "p3"])
  const p1 = providers.find((p) => p.id === "p1")
  const p3 = providers.find((p) => p.id === "p3")
  assert.equal(p1.iconUrl, null)
  assert.equal(providers.find((p) => p.id === "newapi").iconUrl, "/provider-icons/newapi-color.svg")
  assert.deepEqual([p1.accounts, p1.enabled, p1.models, p1.calls], [1, 1, 1, 2])
  assert.deepEqual([p3.keys, p3.enabled, p3.models, p3.calls], [1, 0, 1, 0])
  assert.deepEqual(p1.modelIds, ["p1/m1"])
  // 「获取模型」：只给这个供应商的模型，带完整 id；不给 provider 报 400
  assert.deepEqual((await call("/api/provider-models?provider=p1")).json.models.map((m) => m.id), ["p1/m1"])
  assert.deepEqual((await call("/api/provider-models?provider=group")).json.models, [])
  assert.equal((await call("/api/provider-models")).status, 400)

  // 指纹测试：模型 id 校验；没给检测器时如实报 409，不假装测过
  const detect = (body) => call("/api/detect", { method: "POST", body: JSON.stringify(body) })
  assert.equal((await detect({ model: "-x" })).status, 400)
  assert.equal((await detect({ model: "p1/m1" })).status, 409)

  // 设置页的模型列表：去掉供应商前缀，和计费匹配价格用的名字一致
  assert.deepEqual((await call("/api/models")).json.models, [{ id: "m1", name: "m1" }, { id: "m3", name: "m3" }])
})

test("供应商图标：本地 SVG 和 PNG 可加载，目录中其他文件不公开", async () => {
  const icons = new URL("../lib/provider-icons/", import.meta.url)
  for (const file of fs.readdirSync(icons).filter((name) => /\.(svg|png)$/.test(name))) {
    const response = await fetch(`http://127.0.0.1:${panel.port}/provider-icons/${file}`)
    assert.equal(response.status, 200, file)
    assert.equal(response.headers.get("content-type"), file.endsWith(".png") ? "image/png" : "image/svg+xml")
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), fs.readFileSync(new URL(file, icons)))
  }
  assert.equal((await call("/provider-icons/LICENSE")).status, 404)
})

test("供应商图标：按 ID、显示名和网关品牌匹配，保留复合品牌，不猜测相似名称", async (t) => {
  const cases = [
    [{ id: "trae-cn" }, "trae.svg"],
    [{ id: "workbuddy-ai" }, "workbuddy-color.svg"],
    [{ id: "github.copilot-cn" }, "githubcopilot.svg"],
    [{ id: "azure-openai-2" }, "azure-color.svg"],
    [{ id: "qwen-token-plan" }, "qwen-color.svg"],
    [{ id: "renamed", name: "Kimi Code (China)" }, "kimi.svg"],
    [{ id: "custom", name: "Z.AI" }, "zai.svg"],
    [{ id: "from-usage", icon: "deepseek-color" }, "deepseek-color.svg"],
    [{ id: "openai-compatible", name: "My OpenAI Relay" }, null],
    [{ id: "notgithub" }, null],
    [{ id: "github-unrelated" }, null],
    [{ id: "url", icon: "https://example.com/trae.svg" }, null],
  ]
  for (const file of fs.readdirSync(new URL("../lib/provider-icons/", import.meta.url))) {
    if (!/\.(svg|png)$/.test(file)) continue
    const id = file.replace(/(-color)?\.(svg|png)$/, "").toUpperCase() + "_Global-2"
    cases.push([{ id }, file])
  }
  const count = USAGE.providers.length
  USAGE.providers.push(...cases.map(([p]) => p))
  t.after(() => { USAGE.providers.length = count })
  const { providers } = (await call("/api/providers")).json
  const icons = Object.fromEntries(providers.map((p) => [p.id, p.iconUrl]))
  for (const [{ id }, file] of cases) assert.equal(icons[id], file && "/provider-icons/" + file, id)
})

test("供应商图标：按宿主配置显示自定义图片，文件缺失、越界、内容不符时回退", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "mitok-icons-"))
  const target = await startPanel({ port: 0, gateway: `http://127.0.0.1:${gwPort}`, dir: home, magpie: FAKE_CLI })
  servers.push(target.server)
  const png = fs.readFileSync(new URL("../lib/provider-icons/zcode.png", import.meta.url))
  const file = createHash("sha256").update(png).digest("hex").slice(0, 16) + ".png"
  fs.mkdirSync(path.join(home, "icons"))
  const image = path.join(home, "icons", file)
  const icons = async (icon) => {
    const providers = [{ id: "p1", icon, privateField: "fixture-private" }, { id: "p3", icon: "deepmind-color" }, { id: "newapi", icon: "generic" }]
    fs.writeFileSync(path.join(home, "providers.json"), JSON.stringify({ providers }))
    const reply = await call("/api/providers", { target })
    assert.equal(reply.status, 200)
    assert.ok(!reply.text.includes("fixture-private"))
    return Object.fromEntries(reply.json.providers.map((p) => [p.id, p.iconUrl]))
  }
  assert.equal((await icons(`file:${file}`)).p1, null)
  fs.writeFileSync(image, png)
  assert.deepEqual(await icons(`file:${file}`), {
    p1: `data:image/png;base64,${png.toString("base64")}`, p3: "/provider-icons/deepmind-color.svg", newapi: null,
  })
  // 网关传来的供应商 ID 即使看起来像文件名，也不代表宿主给它设置了图标。
  USAGE.providers.push({ id: `file:${file}`, calls: 0 })
  try {
    assert.equal((await icons(`file:${file}`))[`file:${file}`], null)
  } finally {
    USAGE.providers.pop()
  }
  assert.equal((await icons(`file:../icons/${file}`)).p1, null)
  fs.writeFileSync(image, "invalid")
  assert.equal((await icons(`file:${file}`)).p1, null)
  assert.equal((await call(`/provider-icons/${file}`, { target })).status, 404)
})

test("供应商图标：个人选择优先，插件缓存、品牌库与站点按需补齐，不公开来源", async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "mitok-logos-"))
  const target = await startPanel({ port: 0, gateway: `http://127.0.0.1:${gwPort}`, dir: home, magpie: FAKE_CLI })
  servers.push(target.server)
  const png = fs.readFileSync(new URL("../lib/provider-icons/zcode.png", import.meta.url))
  const hash = (data, n) => createHash("sha256").update(data).digest("hex").slice(0, n)
  const file = hash(png, 16) + ".png"
  fs.mkdirSync(path.join(home, "icons"))
  fs.writeFileSync(path.join(home, "icons", file), png)
  const source = "https://cdn.example.com/plugin-logo.png"
  fs.writeFileSync(path.join(home, "plugin-providers.json"), JSON.stringify([
    { id: "p1", icon: source }, { id: "p3", icon: source }, { id: "sub", name: "MiniMax CN" },
  ]))
  fs.writeFileSync(path.join(home, "plugin-icons.json"), JSON.stringify({ [hash(source, 32)]: "file:" + file }))
  const count = USAGE.providers.length
  USAGE.providers.push(
    { id: "p1-plugin-2" }, { id: "p1-plugin-3" }, { id: "sub" }, { id: "custom-id" },
    { id: "unsafe", icon: "file:" + file }, { id: "p3-2" },
  )
  t.after(() => { USAGE.providers.length = count })
  const config = path.join(home, "providers.json")
  const get = t.mock.method(https, "get", (options, receive) => {
    const res = Object.assign(Readable.from([png]), { statusCode: 200, headers: {} })
    queueMicrotask(() => receive(res))
    return res
  })
  fs.writeFileSync(config, JSON.stringify({ providers: [
    { id: "p1" }, { id: "p3", icon: "bedrock-color" }, { id: "custom-id", name: "Open Router" },
    { id: "p1-plugin-3", icon: "generic" },
    { id: "newapi", icon: "generic", chat: "https://example.com/private-path?secret=not-for-client" },
  ] }))
  const reply = await call("/api/providers", { target })
  const byId = Object.fromEntries(reply.json.providers.map((p) => [p.id, p]))
  assert.equal(byId.p1.iconUrl, `data:image/png;base64,${png.toString("base64")}`)
  assert.equal(byId.p3.iconUrl, "/provider-icons/bedrock-color.svg")
  assert.equal(byId["p1-plugin-2"].iconUrl, byId.p1.iconUrl)
  assert.equal(byId["p1-plugin-3"].iconUrl, null)
  assert.equal(byId["p3-2"].iconUrl, byId.p1.iconUrl)
  assert.equal(byId.sub.iconUrl, "/provider-icons/minimax-color.svg")
  assert.equal(byId["custom-id"].iconUrl, "/provider-icons/openrouter.svg")
  assert.equal(byId.unsafe.iconUrl, null)
  assert.ok(!reply.text.includes("file:" + file))
  assert.equal(byId.newapi.hasFavicon, true)
  assert.doesNotMatch(reply.text, /example\.com|private-path|not-for-client/)
  assert.equal((await call("/api/provider-icon?provider=p1", { target })).status, 404)
  assert.equal((await call("/api/provider-icon?provider=unknown&url=https://example.com", { target })).status, 404)
  assert.equal((await call("/api/provider-icon?provider=newapi", { target, headers: { authorization: undefined } })).status, 401)
  assert.equal(get.mock.callCount(), 0)
  const fetched = await call("/api/provider-icon?provider=newapi&url=https://unrelated.example.org", { target })
  assert.equal(fetched.json.iconUrl, byId.p1.iconUrl)
  const [request] = get.mock.calls[0].arguments
  assert.deepEqual([request.hostname, request.path, request.headers], ["example.com", "/favicon.ico", undefined])
  const cached = (await call("/api/providers", { target })).json.providers.find((p) => p.id === "newapi")
  assert.equal(cached.iconUrl, fetched.json.iconUrl)
  assert.equal(cached.hasFavicon, undefined)
  assert.equal(get.mock.callCount(), 1)
  fs.writeFileSync(config, JSON.stringify({ providers: [{ id: "p1", icon: "openrouter" }, { id: "p3", icon: "file:" + file }] }))
  const updated = (await call("/api/providers", { target })).json.providers
  assert.equal(updated.find((p) => p.id === "p1").iconUrl, "/provider-icons/openrouter.svg")
  assert.equal(updated.find((p) => p.id === "p3").iconUrl, byId.p1.iconUrl)
  assert.equal((await call("/api/provider-icon?provider=newapi", { target })).status, 404)
})

test("供应商指纹检测：后台检查参考库，更新失败不阻塞本地评分", async () => {
  const gateway = `http://127.0.0.1:${gwPort}`
  const target = await startPanel({ port: 0, gateway, dir, lmfpd: findLmfpd(import.meta.dirname), magpie: FAKE_CLI })
  servers.push(target.server)
  const old = process.env.MITOK_DATA_SOURCES
  process.env.MITOK_DATA_SOURCES = gateway + "/bank/"
  try {
    const result = await call("/api/detect", { target, method: "POST", body: JSON.stringify({ model: "p1/m1" }) })
    assert.equal(result.status, 200, result.text)
    assert.equal(result.json.ranking.length, 3)
    assert.equal(detectionRequests.filter((url) => url === "/v1/chat/completions").length, 3)
    assert.equal(detectionRequests.filter((url) => url === "/bank/bundle.json").length, 1)
  } finally {
    if (old === undefined) delete process.env.MITOK_DATA_SOURCES
    else process.env.MITOK_DATA_SOURCES = old
  }
})

test("供应商指纹补测：只请求缺少的样本，原样传递模型，离线合并校准，拒绝错用或重放", async () => {
  const target = await startPanel({ port: 0, gateway: `http://127.0.0.1:${gwPort}`, gatewayKey: "partial-fixture", lmfpd: findLmfpd(import.meta.dirname) })
  servers.push(target.server)
  const model = "pirouter/openai/gpt-6.2-astra-free"
  const detect = (body) => call("/api/detect", { target, method: "POST", body: JSON.stringify(body) })
  assert.equal((await detect({ model: "p/a,p/b" })).status, 400)
  const partial = await detect({ model })
  assert.equal(partial.status, 200)
  assert.equal(partial.json.kind, "uncertain")
  assert.equal(partial.json.used, 2)
  assert.match(partial.json.text, /有效数字不足/)
  assert.equal(partial.json.probability, null)
  assert.ok(partial.json.ranking.every((r) => r.probability === null))
  assert.doesNotMatch(partial.text, /expected_count|rawText|partial-fixture/)
  const { retryId } = partial.json
  assert.ok(retryId)
  assert.equal(partialRequests.length, 3)
  assert.equal((await detect({ model: "other/gpt-6.2-astra-free", retryId })).status, 409)
  assert.equal((await detect({ model, retryId: "stale" })).status, 409)
  const retry = detect({ model, retryId })
  const duplicate = detect({ model, retryId })
  const replies = await Promise.all([retry, duplicate])
  assert.deepEqual(replies.map((r) => r.status).sort(), [200, 409])
  const full = replies.find((r) => r.status === 200).json
  assert.equal(full.used, 3)
  assert.equal(typeof full.probability, "number")
  assert.equal(full.retryId, undefined)
  assert.equal((await detect({ model, retryId })).status, 409)
  assert.equal(partialRequests.length, 4)
  assert.ok(partialRequests.every((r) => r.model === model && r.stream === false))
})

test("API Key 管理：经 magpie 命令行新建、设额度/并发/路由、重置、备注、删除", async () => {
  const send = (method, route, body) => call(route, { method, body: body === undefined ? undefined : JSON.stringify(body) })
  const created = await send("POST", "/api/keys", { name: "ci", readOnly: true })
  assert.equal(created.status, 200)
  assert.match(created.json.key, /^sk-magpie-key-x+$/)
  const find = async () => (await call("/api/keys")).json.keys.find((k) => k.name === "ci")
  const { id } = await find()
  for (const [route, body] of [
    ["limit", { plan: "day", tokens: 1000, cost: 5 }],
    ["concurrency", { n: 2 }],
    ["routing", { models: ["cpa/*"], accounts: [] }],
    ["note", { note: "给 CI 用" }],
  ]) {
    assert.equal((await send("PUT", `/api/keys/${id}/${route}`, body)).status, 200, route)
  }
  assert.equal((await send("POST", `/api/keys/${id}/reset`)).status, 200)
  const k = await find()
  assert.deepEqual([k.access, k.quota.plan, k.quota.tokens, k.quota.cost, k.concurrency, k.models, k.accounts, k.note], ["read-only", "day", 1000, 5, 2, "cpa/*", "all", "给 CI 用"])

  // 参数在面板这边校验，不合法的不会传给命令行
  assert.equal((await send("POST", "/api/keys", { name: "--help" })).status, 400)
  assert.equal((await send("PUT", `/api/keys/${id}/limit`, { plan: "year" })).status, 400)
  assert.equal((await send("PUT", `/api/keys/${id}/limit`, { plan: "day" })).status, 400)
  assert.equal((await send("PUT", `/api/keys/${id}/routing`, { models: ["--all"], accounts: [] })).status, 400)
  assert.equal((await send("PUT", "/api/keys/zz/concurrency", { n: 1 })).status, 404)
  const calls = JSON.parse(fs.readFileSync(process.env.FAKE_MAGPIE_STATE, "utf8")).calls
  assert.deepEqual(calls.filter((c) => c[0] === "limit"), [["limit", id, "day", "--tokens", "1000", "--cost", "5"], ["limit", id, "reset"]])
  assert.ok(!calls.flat().some((a) => a.startsWith("-") && !["--read-only", "--tokens", "--cost"].includes(a)))

  assert.equal((await send("DELETE", `/api/keys/${id}`)).status, 200)
  assert.equal(await find(), undefined)
})

const fakeState = () => JSON.parse(fs.readFileSync(process.env.FAKE_MAGPIE_STATE, "utf8"))
const seed = (key, failNext) => fs.writeFileSync(process.env.FAKE_MAGPIE_STATE, JSON.stringify({
  keys: [{ id: "ab0001", name: "demo", access: "read-only", ...key }], calls: [], failNext,
}))
const change = (route, body) => call(`/api/keys/ab0001/${route}`, { method: "PUT", body: JSON.stringify(body) })

test("额度：替换失败保留旧额度和用量，只有显式 off 才关闭", async () => {
  seed({ limit: "80/100 tokens per day" }, "limit")
  assert.equal((await change("limit", { plan: "week", cost: 3.5 })).status, 502)
  assert.equal(fakeState().keys[0].limit, "80/100 tokens per day")
  assert.equal((await change("limit", { plan: "off" })).status, 200)
  assert.equal(fakeState().keys[0].limit, undefined)
})

test("路由：允许单项更新，双项更新失败恢复原规则", async () => {
  const models = "lab/model-a[1M],lab/b"
  seed({ models, accounts: "lab/!a" }, "accounts")
  assert.equal((await change("routing", { models: ["lab/c"], accounts: ["@team"] })).status, 502)
  const restored = fakeState().keys[0]
  assert.deepEqual([restored.models, restored.accounts], [models, "lab/!a"])
  assert.equal((await change("routing", { accounts: ["!@group"] })).status, 200)
  assert.equal(fakeState().keys[0].models, models)
  assert.equal((await change("routing", { models: [] })).status, 200)
  const cleared = fakeState().keys[0]
  assert.deepEqual([cleared.models, cleared.accounts], ["all", "!@group"])
  assert.equal((await change("routing", {})).status, 400)
})

test("路由：两个同时提交的模型和账号规则按组执行，不交叉写入", async () => {
  seed({ models: "lab/old", accounts: "@old" })
  const updates = ["a", "b"].map((name) => change("routing", { models: ["lab/" + name], accounts: ["@" + name] }))
  for (const result of await Promise.all(updates)) assert.equal(result.status, 200)
  const writes = fakeState().calls.filter(([cmd]) => cmd !== "list")
  assert.deepEqual(writes.map(([cmd]) => cmd), ["models", "accounts", "models", "accounts"])
  for (const i of [0, 2]) assert.equal(writes[i][2].slice(4), writes[i + 1][2].slice(1))
})

test("分析与设置：未定价模型默认放行；价格表校验后保存，自定价优先", async () => {
  let d = (await call("/api/overview")).json
  const m2 = d.models.find((m) => m.id === "p2/m2")
  assert.deepEqual([m2.source, m2.cost], ["unpriced", 0])
  assert.equal(d.models.find((m) => m.id === "p1/m1").source, "partial")
  assert.equal(d.cost, 0.1)

  const put = (prices) => call("/api/settings", { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ prices }) })
  assert.equal((await put({ m1: { input: 1 } })).status, 400)
  assert.equal((await call("/api/settings", { method: "PUT", body: "{" })).status, 400)
  const saved = await put({ m1: { input: 1e6, output: 1e6 } })
  assert.equal(saved.status, 200)
  assert.equal(saved.json.gatewayKey, "sk-…1234")
  assert.ok(!saved.text.includes(GATEWAY_KEY))
  assert.ok(fs.existsSync(path.join(dir, "mitok", "prices.json")))

  d = (await call("/api/overview")).json
  const m1 = d.models.find((m) => m.id === "p1/m1")
  assert.deepEqual([m1.source, m1.cost], ["custom", 15])
  assert.deepEqual([m1.unpricedCalls, d.unpricedCalls], [0, 1])
  await put({ m1: { input: 0, output: 0 }, m2: { input: 0, output: 0 } })
  assert.equal((await call("/api/overview")).json.unpricedCalls, 0)
})

test("magpie 连不上时报 502，不拿空数据冒充零用量", async () => {
  const probe = http.createServer()
  await new Promise((resolve) => probe.listen(0, "127.0.0.1", resolve))
  const dead = probe.address().port
  await new Promise((resolve) => probe.close(resolve))
  const down = await startPanel({ port: 0, gateway: `http://127.0.0.1:${dead}`, dir: null })
  servers.push(down.server)
  const r = await call("/api/overview", { target: down })
  assert.equal(r.status, 502)
  assert.match(r.json.error, /连不上 magpie/)
  assert.equal((await call("/api/settings", { target: down })).json.canSave, false)
})

test("端口已是 mitok 就沿用；被别的程序占着就报错", async () => {
  const again = await startPanel({ port: panel.port, gateway: "http://127.0.0.1:1", dir: null })
  servers.push(again.server)
  assert.deepEqual([again.reused, again.port], [true, panel.port])
  await assert.rejects(startPanel({ port: gwPort, gateway: "http://127.0.0.1:1", dir: null }), /被别的程序占用/)
})

test("插件重载：占着端口的旧面板退出后，新面板接手", async () => {
  const old = await startPanel({ port: 0, gateway: "http://127.0.0.1:1", dir: null })
  const next = await startPanel({ port: old.port, gateway: "http://127.0.0.1:1", dir: null })
  servers.push(next.server)
  assert.equal(next.reused, true)
  old.server.closeAllConnections()
  await new Promise((resolve) => old.server.close(resolve))
  for (let i = 0; i < 30 && !next.server.listening; i++) await new Promise((r) => setTimeout(r, 100))
  assert.ok(next.server.listening)
  const stale = await call("/api/settings", { target: next, headers: { authorization: `Bearer ${old.token}`, origin: "null" } })
  assert.equal(stale.status, 401)
  assert.equal(stale.json.code, "PANEL_SESSION_EXPIRED")
  assert.ok(!stale.text.includes(next.token))
  const page = await call("/", { target: next, headers: { authorization: undefined, origin: "null" } })
  assert.equal(page.headers["cache-control"], "no-store")
  assert.equal(page.headers["access-control-allow-origin"], undefined)
  assert.ok(page.text.includes(next.token) && !page.text.includes(old.token))
  assert.equal((await call("/api/settings", { target: next })).status, 200)
})
