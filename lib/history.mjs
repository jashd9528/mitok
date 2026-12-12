// 检测历史：<directory>/mitok/history.jsonl，每行一次检测。只存主机名与结论，不存密钥和完整地址。
import fs from "node:fs"
import path from "node:path"

const historyFile = (dir) => path.join(dir, "mitok", "history.jsonl")

export function appendHistory(dir, row) {
  fs.mkdirSync(path.dirname(historyFile(dir)), { recursive: true })
  fs.appendFileSync(historyFile(dir), JSON.stringify(row) + "\n")
}

// 最近 limit 条，新→旧
export function readHistory(dir, limit) {
  if (!fs.existsSync(historyFile(dir))) return []
  return fs.readFileSync(historyFile(dir), "utf8").split("\n").filter(Boolean).slice(-limit).reverse().map((line) => JSON.parse(line))
}

export function formatHistory(rows) {
  if (!rows.length) return "还没有检测历史，先用 check 工具跑一次检测。"
  return [
    `最近 ${rows.length} 条检测（新→旧）：`,
    ...rows.map((r, i) =>
      `  ${i + 1}. ${r.ts} · ${r.host} · 所填 ${r.claimed} · ${r.protocol} · 判定 ${r.verdict} · 最接近 ${r.prediction || "—"} · 有效 ${r.used} 份 · lmfpd ${r.lmfpd}（${r.bankSource}参考库 ${r.bankBuiltAt.slice(0, 10)}，${r.bankModels} 个模型）`),
  ].join("\n")
}
