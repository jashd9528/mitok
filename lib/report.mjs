// 把 lmfpd 的检测 JSON 变成判定与报告文本。结果只是参考库内的封闭集合排序，报告始终带免责行。

// 只统一比较名称，发给网关的 ID 保持原样。DeepSeek 的四位快照（如 1017）仍参与排名。
export function modelName(id) {
  return String(id).split("/").pop().trim().toLowerCase()
    .replace(/^(?:\[[^\]]+\]\s*)+/, "").replace(/\[[^\]]*\]$/, "")
    .replace(/(?:-thinking|[-:]free)+$/, "")
    .replace(/^sn-(?=deepseek-v\d|glm-\d)/, "")
    .replace(/^deepseek-ai-(?=deepseek-)/, "")
    .replace(/^(deepseek-v\d+|glm-\d+)-(\d)(?=-|$)/, "$1.$2")
    .replace(/(?:-thinking)?-(\d{8}|\d{4}-\d{2}-\d{2})$/, (_, date) => "-" + date.replaceAll("-", ""))
}

const snapshot = /-\d{8}$/
export function normalizeModelId(id) {
  return modelName(id).replace(snapshot, "")
}

// 同一型号只有两端都指定了日期且日期不同时才算替换。
export function sameModel(left, right) {
  const a = modelName(left)
  const b = modelName(right)
  return a === b || a.replace(snapshot, "") === b || b.replace(snapshot, "") === a
}

// lmfpd 允许用 1–2 份回答排名，但至少 3 份才会校准。
export function confidenceOf(a) {
  return a?.probability_status === "reference_calibrated" && a.used_outputs >= 3 && Number.isFinite(a.probability)
    ? a.probability : null
}

export function verdictOf(claimed, analysis) {
  const results = analysis?.results ?? []
  if (analysis?.decision === "not_model" || !analysis?.prediction || !results.length) {
    const reason = analysis?.evidence?.reason
    return { kind: "inconclusive", text: "未能形成有效排名" + (reason ? `：${reason}` : "") }
  }
  const want = normalizeModelId(claimed)
  const top = results[0]
  // results 覆盖参考库全部模型，找不到即说明所填模型不在库中
  const rank = results.findIndex((r) => sameModel(claimed, r.model))
  const sameFamily = Boolean(top.family) && want.startsWith(top.family.toLowerCase())
  if (rank < 0) {
    return { kind: "unlisted", text: `所填模型 ${modelName(claimed)} 不在参考库中，无法直接核对；最接近的是${sameFamily ? "同家族的" : "其他家族的"} ${top.model}` }
  }
  if (confidenceOf(analysis) === null) {
    const reason = analysis.used_outputs < 3 ? `有效回答仅 ${analysis.used_outputs}/3 份，未达到置信度校准要求` : "本次结果未校准"
    return { kind: "uncertain", text: `${reason}，仅展示候选排名，建议复检` }
  }
  if (results.length < 2 || !(top.score > results[1].score)) {
    return { kind: "uncertain", text: "没有明确领先的候选，建议复检" }
  }
  if (rank === 0) return { kind: "match", text: `最接近的候选是所填模型 ${top.model}` }
  if (rank === 1 || rank === 2) return { kind: "likely", claimedRank: rank + 1, text: `所填模型排第 ${rank + 1} 名，第 1 名是 ${top.model}，建议复检` }
  if (sameFamily) return { kind: "family", text: `最接近的是同家族的 ${top.model}，所填模型排第 ${rank + 1} 名，需核对具体型号` }
  return { kind: "mismatch", text: `最接近的是 ${top.model}，所填模型排第 ${rank + 1} 名，家族不同` }
}

export const LABEL = {
  match: "所填模型排名第一",
  likely: "进入前三，待复检",
  uncertain: "证据不足",
  family: "首位候选为同家族其他型号",
  mismatch: "首位候选与所填模型不同",
  unlisted: "所填模型不在参考库",
  inconclusive: "无法判定",
}

function percent(p) {
  if (typeof p !== "number") return "—"
  if (p >= 0.9995) return "≈100%"
  if (p >= 0.001) return `${(p * 100).toFixed(1)}%`
  return "<0.1%"
}

export function formatReport({ data, elapsedMs }, { claimed, host, protocol, lmfpdVersion, verdict, bank, refreshError }) {
  const a = data.analysis
  const lines = [
    "模型指纹检测报告",
    `目标 ${host} · 所填模型 ${claimed} · 协议 ${protocol} · 用时 ${(elapsedMs / 1000).toFixed(1)}s`,
    `检测器 lmfpd ${lmfpdVersion} · 参考库 ${data.bank.models} 个模型（${bank.source}数据，${bank.builtAt.slice(0, 10)}）· 有效回答 ${a?.used_outputs ?? 0} 份 · 完成 ${data.completed_rounds}/${data.requested_rounds} 轮`,
  ]
  if (refreshError) lines.push(`参考库在线更新失败（本次照常用${bank.source}数据）：${refreshError}`)
  lines.push("")
  if (verdict.kind === "inconclusive") {
    lines.push(`判定：${LABEL.inconclusive} —— ${verdict.text}`)
    const sampleError = data.rounds.flatMap((r) => r.samples ?? []).find((s) => s.error)?.error
    if (sampleError) lines.push(`样本错误：${sampleError}`)
  } else {
    const confidence = confidenceOf(a)
    lines.push("排名（参考库内的封闭集合排序）：")
    const ranking = a.results.slice(0, 5)
    const rank = ranking.findIndex((r) => sameModel(claimed, r.model))
    ranking.forEach((r, i) => {
      const mark = i === rank ? "  ← 所填模型" : ""
      const probability = confidence === null ? "" : `  概率 ${percent(r.probability)}`
      lines.push(`  ${i + 1}. ${r.model}  score ${r.score.toFixed(2)}${probability}${mark}`)
    })
    lines.push("", `判定：${LABEL[verdict.kind]} —— ${verdict.text}`)
    lines.push(confidence === null
      ? "置信度：不可用（有效回答不足或未校准，仅供参考，建议复检）"
      : `首位候选置信度：${percent(confidence)}（已按参考库校准）`)
  }
  lines.push("", "注意：这是参考库内的封闭集合排序，不是身份证明。判断渠道请固定参数、多跑几轮并结合其他证据。")
  return lines.join("\n")
}
