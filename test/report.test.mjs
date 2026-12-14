import test from "node:test"
import assert from "node:assert/strict"
import { normalizeModelId, sameModel, verdictOf, formatReport } from "../lib/report.mjs"

const ranked = (models, extra = {}) => ({
  prediction: models[0][0],
  used_outputs: 3,
  probability_status: "reference_calibrated",
  probability: 0.8,
  results: models.map(([model, family], i) => ({ model, family, score: 5 - i, probability: i ? 0.05 : 0.8 })),
  ...extra,
})
const analysis = ranked([
  ["claude-haiku-5.5", "claude"],
  ["claude-opus-5.5", "claude"],
  ["gpt-6-astra", "gpt"],
  ["qwen4-max", "qwen"],
  ["claude-sonnet-5", "claude"],
])

test("normalizeModelId：去掉多级供应商前缀与日期后缀", () => {
  assert.equal(normalizeModelId("openrouter/anthropic/Claude-Haiku-5.5-20261001"), "claude-haiku-5.5")
  assert.equal(normalizeModelId("deepseek-v4-pro-0813"), "deepseek-v4-pro-0813")
  assert.equal(normalizeModelId("anyrouter/gemini-4-carbon[1M]"), "gemini-4-carbon")
})

test("模型身份：渠道标签和 thinking 模式不影响指纹排名", () => {
  const gemini = ranked([["gemini-4-neon", "gemini"], ["gemini-4-carbon", "gemini"]])
  assert.equal(verdictOf("gemai/[测试]gemini-4-neon", gemini).kind, "match")
  assert.equal(verdictOf("[满血C]gemini-4-neon", gemini).kind, "match")
  assert.equal(verdictOf("[福利]gemini-4-carbon", gemini).claimedRank, 2)
  assert.equal(verdictOf("[测试]gemini-4-neon-thinking", gemini).kind, "match")
})

test("模型身份：免费渠道、DeepSeek 仓库名和版本分隔符不改变型号，1017 仍按真实名次展示", () => {
  const gpt = ranked([["gpt-6.2-astra", "gpt"], ["gpt-6.3-astra", "gpt"]])
  assert.equal(verdictOf("pirouter/openai/gpt-6.2-astra-free", gpt).kind, "match")
  assert.ok(sameModel("openai/gpt-6.2-astra:free", "gpt-6.2-astra"))
  assert.ok(!sameModel("gpt-6.2-astra-free", "gpt-6.3-astra"))
  const claimed = "packet/deepseek-ai-deepseek-v4-1-flash-1017"
  const flash = ranked([["deepseek-v4.1-flash", "deepseek"], ["deepseek-v4.1-flash-1017", "deepseek"], ["deepseek-v4-flash-0731", "deepseek"]])
  const verdict = verdictOf(claimed, flash)
  assert.equal(verdict.kind, "likely")
  assert.equal(verdict.claimedRank, 2)
  assert.ok(sameModel(claimed, "DeepSeek-V4.1-Flash-1017"))
  assert.ok(!sameModel(claimed, "deepseek-v4.1-flash-0731"))
  assert.ok(!sameModel("deepseek-ai-deepseek-v4-1-flash", "deepseek-v4.1-pro"))
  assert.equal(verdictOf("deepseek-v4-1-flash-1118", flash).kind, "unlisted")
  const text = formatReport({ data: { analysis: flash, bank: { models: 3 }, completed_rounds: 1, requested_rounds: 1 }, elapsedMs: 100 }, {
    claimed, verdict, host: "localhost", protocol: "chat", lmfpdVersion: "test", bank: { source: "测试", builtAt: "2026-12-14" },
  })
  assert.match(text, /2\. deepseek-v4\.1-flash-1017 .*← 所填模型/)
})

test("模型身份：sn- 渠道的 DeepSeek 和 GLM 按真实型号、快照匹配", () => {
  const flash = ranked([["deepseek-v4.1-flash-1017", "deepseek"], ["deepseek-v4.1-flash", "deepseek"]])
  assert.equal(verdictOf("lab/sn-deepseek-v4-1-flash-1017", flash).kind, "match")
  assert.equal(verdictOf("sn-deepseek-v4-1-flash", flash).claimedRank, 2)
  assert.equal(verdictOf("sn-deepseek-v4-1-flash-0731", flash).kind, "unlisted")
  assert.ok(sameModel("sn-glm-5-3-flash", "GLM-5.3-Flash"))
  assert.ok(!sameModel("sn-glm-5-3-flash", "glm-5.3-flashx"))
  assert.ok(!sameModel("sn-custom-5-3", "custom-5-3"))
})

test("模型身份：指纹排名和报告区分同一型号的不同日期", () => {
  const opus = "claude-opus-5-5"
  const snapshots = ranked([[opus + "-20261001", "claude"], [opus + "-20261002", "claude"]])
  assert.equal(verdictOf(opus + "-thinking", snapshots).kind, "match")
  const claimed = "group/[限时福利]" + opus + "-thinking-2026-10-02"
  const verdict = verdictOf(claimed, snapshots)
  assert.equal(verdict.claimedRank, 2)
  const data = { analysis: snapshots, bank: { models: 2 }, completed_rounds: 1, requested_rounds: 1 }
  const text = formatReport({ data, elapsedMs: 100 }, {
    claimed, verdict, host: "localhost", protocol: "chat", lmfpdVersion: "test",
    bank: { source: "测试", builtAt: "2026-10-02" },
  })
  assert.doesNotMatch(text, /1\. claude-opus-5-5-20261001 .*← 所填模型/)
  assert.match(text, /2\. claude-opus-5-5-20261002 .*← 所填模型/)
})

test("verdictOf：按所填模型在排名中的位置与家族判定", () => {
  assert.equal(verdictOf("openrouter/anthropic/claude-haiku-5.5", analysis).kind, "match")
  assert.equal(verdictOf("claude-opus-5.5", analysis).kind, "likely")
  assert.equal(verdictOf("host/claude-opus-5.5[1M]", analysis).claimedRank, 2)
  assert.equal(verdictOf("host/gpt-6-astra-20261212", analysis).claimedRank, 3)
  assert.equal(verdictOf("claude-sonnet-5", analysis).kind, "family")
  assert.equal(verdictOf("qwen4-max", analysis).kind, "mismatch")
  assert.match(verdictOf("claude-next", analysis).text, /不在参考库.*同家族/)
  assert.match(verdictOf("llama-5", analysis).text, /不在参考库.*其他家族/)
  assert.equal(verdictOf("x", { results: [] }).kind, "inconclusive")
})

test("verdictOf：样本不足、未校准或并列时只展示候选", () => {
  assert.match(verdictOf("claude-haiku-5.5", { ...analysis, used_outputs: 2 }).text, /2\/3/)
  assert.doesNotMatch(verdictOf("claude-haiku-5.5", { ...analysis, probability_status: "uncalibrated" }).text, /回答不足/)
  for (const extra of [
    { used_outputs: 2 },
    { probability_status: "uncalibrated" },
    { probability: null },
    { results: analysis.results.map((r) => ({ ...r, score: 1 })) },
  ]) {
    for (const model of ["claude-haiku-5.5", "qwen4-max"]) {
      assert.equal(verdictOf(model, { ...analysis, ...extra }).kind, "uncertain")
    }
  }
})

test("formatReport：未校准时不给置信度，始终带免责行", () => {
  const data = {
    analysis: { ...analysis, used_outputs: 2, probability_status: "uncalibrated" },
    bank: { models: 5 }, completed_rounds: 1, requested_rounds: 1, rounds: [],
  }
  const text = formatReport({ data, elapsedMs: 1200 }, {
    claimed: "claude-haiku-5.5", host: "api.example.com", protocol: "chat", lmfpdVersion: "0.0.1",
    verdict: verdictOf("claude-haiku-5.5", data.analysis),
    bank: { source: "在线更新", builtAt: "2026-12-08T16:48:54.050Z" }, refreshError: "网络不通",
  })
  assert.match(text, /1\. claude-haiku-5\.5 .*← 所填模型/)
  assert.match(text, /置信度：不可用/)
  assert.doesNotMatch(text, /概率 [\d<≈]|与所填模型一致/)
  assert.match(text, /建议复检/)
  assert.match(text, /在线更新数据，2026-12-08/)
  assert.match(text, /参考库在线更新失败.*网络不通/)
  assert.match(text, /不是身份证明/)
})
