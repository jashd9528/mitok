import test from "node:test"
import assert from "node:assert/strict"
import dns from "node:dns"
import https from "node:https"
import fs from "node:fs"
import { Readable } from "node:stream"
import { cachedFavicon, faviconHost, fetchFavicon } from "../lib/favicon.mjs"

const png = fs.readFileSync(new URL("../lib/provider-icons/zcode.png", import.meta.url))
const expected = "data:image/png;base64," + png.toString("base64")

test("站点只取官网或接口的 HTTPS 主机，不接受凭据、内网名称、IP 和自定义端口", () => {
  const source = { website: "https://Brand.example.com/logo?token=secret", chat: "https://api.example.com/v1" }
  assert.equal(faviconHost(source), "brand.example.com")
  for (const key of ["chat", "responses", "anthropic"]) {
    assert.equal(faviconHost({ [key]: source.chat + "?secret#fragment" }), "api.example.com")
  }
  for (const website of ["http://a.example.com", "https://u:p@a.example.com", "https://:pass@a.example.com",
    "https://example.com:8080", "https://127.1", "https://[::1]", "https://8.8.8.8", "https://localhost",
    "https://app.localhost", "https://router.lan", "https://internal", "file:///tmp", "not a url", {}]) {
    assert.equal(faviconHost({ website }), null, String(website))
  }
})

test("实际连接的 DNS 解析拒绝非公网地址，包括映射地址；失败短时缓存", async (t) => {
  let address
  const lookup = t.mock.method(dns, "lookup", (host, family, done) => {
    queueMicrotask(() => done(null, address, 4))
  })
  let n = 0
  for (address of ["127.0.0.1", "169.254.169.254", "10.0.0.1", "172.16.0.1", "192.168.1.2",
    "100.64.0.1", "198.18.0.1", "224.1.2.3", "::ffff:127.0.0.1"]) {
    const host = `private${++n}.example.com`
    assert.equal(await fetchFavicon(host), null)
    assert.equal(cachedFavicon(host), null)
    assert.equal(await fetchFavicon(host), null)
    assert.equal(lookup.mock.callCount(), n)
  }
})

// 仅替换出站 HTTPS，使用真实的分块读取、图片识别与缓存逻辑。
function replyWith(t, respond) {
  const requests = []
  t.mock.method(https, "get", (options, receive) => {
    requests.push(options)
    const { status = 200, chunks, headers = {} } = respond(options.path)
    const res = Readable.from(chunks)
    res.statusCode = status
    res.headers = headers
    queueMicrotask(() => receive(res))
    return res
  })
  return requests
}

test("同站点并发合并，命中和过期；不转发 API 参数或认证头", async (t) => {
  const now = Date.now()
  let elapsed = 0
  t.mock.method(Date, "now", () => now + elapsed)
  const requests = replyWith(t, () => ({ chunks: [png.subarray(0, 5), png.subarray(5)] }))
  const host = faviconHost({ responses: "https://image.example.com/api/key?secret=private" })
  assert.equal(cachedFavicon(host), undefined)
  assert.deepEqual(await Promise.all([fetchFavicon(host), fetchFavicon(host)]), [expected, expected])
  assert.equal(cachedFavicon(host), expected)
  assert.equal(await fetchFavicon(host), expected)
  assert.equal(requests.length, 1)
  const [request] = requests
  assert.equal(request.hostname, "image.example.com")
  assert.equal(request.path, "/favicon.ico")
  assert.equal(request.headers, undefined)
  assert.equal(request.family, 4)
  assert.equal(request.agent, false)
  assert.ok(request.signal instanceof AbortSignal)
  elapsed = 24 * 60 * 60_000
  assert.equal(cachedFavicon(host), undefined)
  assert.equal(await fetchFavicon(host), expected)
  assert.equal(requests.length, 2)
})

test("默认图标缺失时仅尝试首页同源图标，跳过重定向、跨站和主动内容", async (t) => {
  const home = Buffer.from(`<link rel="icon" href="https://other.example.com/a.png">
    <link rel="icon" href="//127.0.0.1/logo.png"><link rel="icon" href="/active.svg">
    <link href='assets/logo.png?v=2' rel='shortcut icon'>`)
  const requests = replyWith(t, (path) => {
    if (path === "/favicon.ico") return { status: 302, headers: { location: "https://other.example.com" }, chunks: [] }
    return { chunks: [path === "/" ? home : png] }
  })
  assert.equal(await fetchFavicon("links.example.com"), expected)
  assert.deepEqual(requests.map((r) => r.path), ["/favicon.ico", "/", "/assets/logo.png"])
  assert.ok(requests.every((r) => r.hostname === "links.example.com"))
})

test("超长图片、伪造 MIME 和网页响应不显示；失败缓存到期后可恢复", async (t) => {
  let now = Date.now()
  t.mock.method(Date, "now", () => now)
  const samples = [
    { chunks: [png, Buffer.alloc(256 * 1024)] },
    { chunks: [png], headers: { "content-length": "999999" } },
    { chunks: [Buffer.from("<svg onload='alert(1)'/>")], headers: { "content-type": "image/png" } },
    { chunks: [Buffer.from("<html>no icon here</html>")] },
  ]
  const requests = replyWith(t, (path) => path === "/" ? { chunks: [] } : (samples.shift() ?? { chunks: [png] }))
  const host = "retry.example.com"
  for (let left = samples.length; left > 0; left--) {
    assert.equal(await fetchFavicon(host), null)
    assert.equal(samples.length, left - 1)
    assert.equal(cachedFavicon(host), null)
    now += 10 * 60_000
  }
  assert.equal(await fetchFavicon(host), expected)
  assert.equal(requests.length, 9)
})
