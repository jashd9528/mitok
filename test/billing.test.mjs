import test from "node:test"
import assert from "node:assert/strict"
import { parsePrices, priceModel, summarize } from "../lib/billing.mjs"

const row = (extra = {}) => ({
  calls: 2,
  input: 1_000_000,
  output: 1_000_000,
  reasoning: 200_000,
  cacheRead: 1_000_000,
  cacheWrite: 1_000_000,
  magpieCost: 0.5,
  unpricedCalls: 0,
  ...extra,
})
const close = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, `${a} ≠ ${b}`)

test("parsePrices：只收已知字段的非负数，至少要有 input 和 output", () => {
  assert.deepEqual(parsePrices({ " m1 ": { input: 1, output: 2, cacheWrite1h: 0 } }), { m1: { input: 1, output: 2, cacheWrite1h: 0 } })
  assert.throws(() => parsePrices({ m1: { input: 1 } }), /input 和 output/)
  assert.throws(() => parsePrices({ m1: { input: 1, output: -1 } }), /非负数/)
  assert.throws(() => parsePrices({ m1: { input: 1, output: 2, audio: 1 } }), /audio/)
  assert.throws(() => parsePrices([]), /对象/)
})

test("priceModel：没有价格的模型默认放行，费用计 0", () => {
  assert.deepEqual(priceModel(row({ magpieCost: 0, unpricedCalls: 2 }), undefined, false), { cost: 0, source: "unpriced", unclassified: [] })
  assert.equal(priceModel(row({ unpricedCalls: 1 }), undefined, false).source, "partial")
  assert.deepEqual(priceModel(row(), undefined, false), { cost: 0.5, source: "magpie", unclassified: [] })
})

test("priceModel：按类别分别计价，推理按输出的一部分单独计价", () => {
  const r = priceModel(row(), { input: 1, output: 10, reasoning: 20, cacheRead: 0.1, cacheWrite5m: 1.25 }, false)
  assert.equal(r.source, "custom")
  close(r.cost, 1 + 0.8 * 10 + 0.2 * 20 + 0.1 + 1.25)
  assert.deepEqual(r.unclassified, [])
  // 这段时间没有 1h 缓存写入：全部按 5m 价
  close(priceModel(row(), { input: 1, output: 10, cacheWrite5m: 1.25, cacheWrite1h: 2 }, false).cost, 1 + 8 + 2 + 1 + 1.25)
})

test("priceModel：口径对不上的部分标为未分类且不计费", () => {
  const r = priceModel(row({ reasoning: 1_500_000 }), { input: 1, output: 10, cacheWrite5m: 1.25, cacheWrite1h: 2, image: 5 }, true)
  assert.deepEqual(r.unclassified.map((u) => [u.kind, u.tokens]), [["推理", 500_000], ["缓存写入", 1_000_000], ["图像", null]])
  close(r.cost, 1 + 10 + 1)
})

test("summarize：自定价按模型名后缀匹配，类别里拆出 5m / 1h 缓存写入", () => {
  const usage = {
    calls: 3,
    errors: 1,
    input: 10,
    output: 20,
    reasoning: 5,
    cache_read: 30,
    cache_write: 40,
    cache_write_1h: 15,
    unpriced: 1,
    by: {
      model: [
        { id: "m2", calls: 1, errors: 1, input: 0, output: 0, reasoning: 0, cache_read: 0, cache_write: 0, cost: 0, unpriced: 1 },
        { id: "p/m1", calls: 2, errors: 0, input: 10, output: 20, reasoning: 5, cache_read: 30, cache_write: 40, cost: 0.2, unpriced: 0 },
      ],
    },
  }
  const s = summarize(usage, { m1: { input: 1e6, output: 1e6 } })
  assert.deepEqual(s.models.map((m) => [m.id, m.source]), [["p/m1", "custom"], ["m2", "unpriced"]])
  close(s.cost, 10 + 20 + 30 + 40)
  assert.equal(s.unpricedCalls, 1)
  assert.deepEqual(s.categories.slice(4).map((c) => c.tokens), [25, 15, null])
})
