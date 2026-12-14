import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import http from "node:http"
import { execFileSync } from "node:child_process"
import plugin from "../index.mjs"
import { findLmfpd, runDetection } from "../lib/detector.mjs"

const fixtures = path.join(import.meta.dirname, "fixtures")
const samplesFile = path.join(import.meta.dirname, "..", "lib", "selftest-samples.json")
const lmfpd = findLmfpd(path.join(import.meta.dirname, ".."))
// 关闭插件的后台参考库更新，测试不访问外网
process.env.MITOK_DATA_SOURCES = ""

test("runDetection：超过整段预算立即返回，不等子进程自己退出", async () => {
  const res = await runDetection({
    bin: path.join(fixtures, "hang.mjs"), baseUrl: "http://127.0.0.1:9", apiKey: "k", model: "m",
    protocol: "chat", rounds: 1, deadlineMs: 300,
  })
  assert.equal(res.ok, false)
  assert.equal(res.timedOut, true)
  assert.ok(res.elapsedMs < 2000)
})

// 以下测试使用真实安装的 lmfpd，是自动同步上游时的兼容性闸门：CLI 参数或 JSON 结构变了就会失败
test("面板单份超时：第三份 JSON 响应卡住时前两份照常评分，不触发整段中止", async () => {
  const text = JSON.parse(fs.readFileSync(samplesFile, "utf8")).map((s) => s.text).join(", ")
  let count = 0
  const server = http.createServer((req, res) => {
    req.resume()
    res.writeHead(200, { "content-type": "application/json" })
    if (++count === 3) return res.write("{")
    res.end(JSON.stringify({ choices: [{ message: { content: text }, finish_reason: "stop" }] }))
  })
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  try {
    const result = await runDetection({
      bin: lmfpd.bin, baseUrl: `http://127.0.0.1:${server.address().port}/v1`, apiKey: "local-test",
      model: "gpt-6.3-astra", protocol: "chat", rounds: 1, jsonTimeoutSec: 1, deadlineMs: 60_000,
    })
    assert.equal(result.ok, true, result.error)
    assert.equal(count, 3)
    assert.equal(result.data.analysis.used_outputs, 2)
    assert.equal(result.data.request.stream, false)
    assert.match(result.data.rounds[0].samples.find((s) => s.error).error, /timed out/i)
  } finally {
    server.closeAllConnections()
    server.close()
  }
})

test("上游 lmfpd 离线评分：JSON 结构与随包参考库一致", () => {
  const out = execFileSync(process.execPath, [lmfpd.bin, "detect", "--input", samplesFile, "--json", "--no-update-check"], { encoding: "utf8" })
  const data = JSON.parse(out)
  const bank = JSON.parse(fs.readFileSync(path.join(path.dirname(lmfpd.bin), "..", "data", "unified_bank.json"), "utf8"))
  assert.equal(data.scored_rounds, 1)
  assert.equal(data.bank.models, bank.models.length)
  assert.equal(data.analysis.results.length, bank.models.length)
  assert.equal(data.analysis.probability_status, "reference_calibrated")
  const [top] = data.analysis.results
  assert.equal(data.analysis.prediction, top.model)
  for (const key of ["model", "family", "score", "probability"]) assert.ok(key in top, key)
})

test("check 工具经 Chat Completions 跑通上游 lmfpd，历史不含密钥", async () => {
  const text = JSON.parse(fs.readFileSync(samplesFile, "utf8")).map((s) => s.text).join(", ")
  const requests = []
  const server = http.createServer((req, res) => {
    req.resume()
    req.on("end", () => {
      requests.push({ url: req.url, auth: req.headers.authorization })
      res.writeHead(200, { "content-type": "text/event-stream" })
      res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: text } }] })}\n\n`)
      res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`)
      res.end("data: [DONE]\n\n")
    })
  })
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mitok-test-"))
  const apiKey = "sk-mitok-test-secret"
  try {
    const { tool } = await plugin.server({ directory: dir })
    const report = await tool.check.execute({ baseUrl: `http://127.0.0.1:${server.address().port}/v1`, apiKey, model: "openrouter/some-vendor/some-model" })
    assert.match(report, /排名（参考库内的封闭集合排序）/, report)
    assert.ok(report.includes(`lmfpd ${lmfpd.version}`))
    assert.match(report, /随包数据/)
    assert.equal(requests.length, 3)
    for (const r of requests) {
      assert.equal(r.url, "/v1/chat/completions")
      assert.equal(r.auth, `Bearer ${apiKey}`)
    }
    const history = fs.readFileSync(path.join(dir, "mitok", "history.jsonl"), "utf8")
    assert.ok(!history.includes(apiKey) && !history.includes("/v1"))
    assert.match(await tool.history.execute({}), /some-model/)
  } finally {
    server.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
