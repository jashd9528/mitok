import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import http from "node:http"
import zlib from "node:zlib"
import crypto from "node:crypto"
import { findLmfpd } from "../lib/detector.mjs"
import { refreshBank, currentBank, TTL_MS } from "../lib/data.mjs"

// 用随包数据按 lmfpd-data 的布局搭一个本地数据源（检测器数据压缩后拆成两块）
const lmfpd = findLmfpd(path.join(import.meta.dirname, ".."))
const dataDir = path.join(path.dirname(lmfpd.bin), "..", "data")
const bank = JSON.parse(fs.readFileSync(path.join(dataDir, "unified_bank.json"), "utf8"))
const detector = fs.readFileSync(path.join(dataDir, "shared_detector.bin"))
const realSha = crypto.createHash("sha256").update(detector).digest("hex")
const compressed = zlib.zstdCompressSync(detector)
const half = Math.ceil(compressed.length / 2)
const chunks = { "d.0.zst": compressed.subarray(0, half), "d.1.zst": compressed.subarray(half) }
const bundle = (sha256) => JSON.stringify({
  schema: "lmfpd-data-v1", detector_schema: "shared-detector-v2", built_at: bank.built_at,
  models: bank.models.map(({ id, display_name, family, family_name, response_count }) => ({ id, display_name, family, family_name, response_count })),
  files: { "shared_detector.bin": { parts: Object.keys(chunks), bytes: compressed.length, sha256 } },
})
const older = { ...lmfpd, builtAt: "2000-01-01T00:00:00.000Z" }

// /good/ 提供正确数据，/bad/ 的 bundle.json 声明了错误的 SHA-256
async function withSource(fn) {
  const requests = []
  const server = http.createServer((req, res) => {
    requests.push(req.url)
    const [, variant, ...rest] = req.url.split("/")
    const name = rest.join("/")
    if (name === "bundle.json") return res.end(bundle(variant === "bad" ? "0".repeat(64) : realSha))
    const chunk = chunks[name.replace("chunks/", "")]
    if (chunk) return res.end(chunk)
    res.writeHead(404).end()
  })
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  const base = `http://127.0.0.1:${server.address().port}`
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mitok-data-"))
  try {
    await fn({ base, dir, requests })
  } finally {
    server.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

test("refreshBank：下载、校验、自检后启用；未到间隔不检查，数据未变只读 bundle.json", async () => {
  await withSource(async ({ base, dir, requests }) => {
    const sources = [`${base}/good/`]
    const t0 = Date.now()
    assert.equal(await refreshBank({ dir, bin: lmfpd.bin, sources, now: t0 }), "updated")
    const picked = currentBank(dir, older)
    assert.equal(picked.source, "在线更新")
    assert.equal(picked.models, bank.models.length)
    assert.ok(fs.existsSync(picked.file))
    // 随包数据不比缓存旧时用随包
    assert.equal(currentBank(dir, lmfpd).source, "随包")
    assert.equal(await refreshBank({ dir, bin: lmfpd.bin, sources, now: t0 + 1000 }), "fresh")
    requests.length = 0
    assert.equal(await refreshBank({ dir, bin: lmfpd.bin, sources, now: t0 + TTL_MS }), "unchanged")
    assert.deepEqual(requests, ["/good/bundle.json"])
  })
})

test("refreshBank：校验不通过的数据不启用，换下一个数据源", async () => {
  await withSource(async ({ base, dir }) => {
    await assert.rejects(refreshBank({ dir, bin: lmfpd.bin, sources: [`${base}/bad/`] }), /SHA-256/)
    assert.equal(currentBank(dir, older).source, "随包")
    assert.equal(await refreshBank({ dir, bin: lmfpd.bin, sources: [`${base}/bad/`, `${base}/good/`] }), "updated")
  })
})
