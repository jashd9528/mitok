// 细分计费：把 magpie 的用量按类别拆开计价。用户自定价优先，其次用 magpie 自己的计价；
// 两边都没有价格的模型默认放行：费用计 0，标「未定价」。口径对不上的部分标为未分类，不计费。
export const PRICE_FIELDS = ["input", "output", "reasoning", "cacheRead", "cacheWrite5m", "cacheWrite1h", "image"]

// 设置页提交的价格表在这里校验：{ 模型: { 字段: 每百万 token 的美元价 } }，至少要有 input 和 output
export function parsePrices(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("价格表必须是 { 模型: { 字段: 数字 } } 形式的对象")
  const prices = {}
  for (const [model, fields] of Object.entries(value)) {
    const id = model.trim()
    if (!id) throw new Error("模型名不能为空")
    if (!fields || typeof fields !== "object" || Array.isArray(fields)) throw new Error(`${id} 的价格必须是对象`)
    for (const [k, v] of Object.entries(fields)) {
      if (!PRICE_FIELDS.includes(k)) throw new Error(`${id}：没有 ${k} 这个价格字段`)
      if (typeof v !== "number" || !Number.isFinite(v) || v < 0) throw new Error(`${id}.${k} 必须是非负数`)
    }
    if (!("input" in fields) || !("output" in fields)) throw new Error(`${id} 至少要有 input 和 output 价格`)
    prices[id] = { ...fields }
  }
  return prices
}

// 一个模型在一段时间里的费用。row 的 token 数来自 magpie 的 by.model 汇总；
// 约定 output 含推理 token、input 不含缓存读写（magpie 把缓存读写单独记数）
export function priceModel(row, price, cacheWrite1hSeen) {
  if (!price) {
    const source = row.unpricedCalls === 0 ? "magpie" : row.unpricedCalls < row.calls ? "partial" : "unpriced"
    return { cost: row.magpieCost, source, unclassified: [] }
  }
  const unclassified = []
  const reasoning = Math.min(row.reasoning, row.output)
  if (row.reasoning > row.output) {
    unclassified.push({ kind: "推理", tokens: row.reasoning - row.output, why: "推理 token 多于输出 token，口径对不上" })
  }
  const write5m = price.cacheWrite5m ?? price.input
  const write1h = price.cacheWrite1h ?? write5m
  let cacheWriteCost = row.cacheWrite * write5m
  if (row.cacheWrite > 0 && cacheWrite1hSeen && write1h !== write5m) {
    unclassified.push({ kind: "缓存写入", tokens: row.cacheWrite, why: "magpie 不按模型区分 5m/1h 缓存写入" })
    cacheWriteCost = 0
  }
  if (price.image !== undefined) unclassified.push({ kind: "图像", tokens: null, why: "magpie 用量记录不含图像 token" })
  const cost =
    (row.input * price.input +
      (row.output - reasoning) * price.output +
      reasoning * (price.reasoning ?? price.output) +
      row.cacheRead * (price.cacheRead ?? price.input) +
      cacheWriteCost) /
    1e6
  return { cost, source: "custom", unclassified }
}

// magpie /v1/magpie/usage/requests 的汇总 → 分析页：类别合计 + 每个模型的计价
export function summarize(usage, prices) {
  const lookup = (id) => prices[id] ?? prices[id.slice(id.lastIndexOf("/") + 1)]
  const cacheWrite1h = usage.cache_write_1h ?? 0
  const models = usage.by.model
    .map((m) => {
      const price = lookup(m.id)
      const row = {
        id: m.id,
        calls: m.calls,
        errors: m.errors,
        input: m.input,
        output: m.output,
        reasoning: m.reasoning,
        cacheRead: m.cache_read,
        cacheWrite: m.cache_write,
        magpieCost: m.cost,
        unpricedCalls: price ? 0 : m.unpriced,
      }
      return { ...row, ...priceModel(row, price, cacheWrite1h > 0) }
    })
    .sort((a, b) => b.cost - a.cost || b.calls - a.calls)
  return {
    totals: { calls: usage.calls, errors: usage.errors },
    cost: models.reduce((sum, m) => sum + m.cost, 0),
    unpricedCalls: models.reduce((sum, m) => sum + m.unpricedCalls, 0),
    categories: [
      { label: "输入", tokens: usage.input },
      { label: "输出（含推理）", tokens: usage.output },
      { label: "其中推理", tokens: usage.reasoning },
      { label: "缓存读取", tokens: usage.cache_read },
      { label: "缓存写入 5m", tokens: usage.cache_write - cacheWrite1h },
      { label: "缓存写入 1h", tokens: cacheWrite1h },
      { label: "图像", tokens: null },
    ],
    models,
  }
}
