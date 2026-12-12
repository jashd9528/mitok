// 客户端请求的思考程度。网关钩子（mitok.hooks.mjs）在请求时读出来，回复时按回复 id 存进这里；
// magpie 用量明细里的 effort 是它实际发给上游的（模型不支持时会换档，如 xhigh → max），面板按 response_id 对照。
// 钩子和面板在同一个插件宿主进程里，共用这个模块；有数据目录时追加写入 mitok/asked.jsonl，插件重载后接着用。
import fs from "node:fs"
import path from "node:path"

const MAX = 5000
const asked = new Map()
let file = ""

export function useDir(dir) {
  if (file || !dir) return
  fs.mkdirSync(path.join(dir, "mitok"), { recursive: true })
  file = path.join(dir, "mitok", "asked.jsonl")
  if (!fs.existsSync(file)) return
  const lines = fs.readFileSync(file, "utf8").split("\n").filter(Boolean)
  const kept = lines.slice(-MAX)
  for (const line of kept) {
    const r = JSON.parse(line)
    if (!asked.has(r.id)) asked.set(r.id, r.effort)
  }
  // 文件只追加，读的时候顺手截到最近 MAX 条
  if (kept.length < lines.length) fs.writeFileSync(file, kept.join("\n") + "\n")
}

export function remember(id, effort) {
  asked.delete(id)
  asked.set(id, effort)
  if (asked.size > MAX) asked.delete(asked.keys().next().value)
  if (file) fs.appendFileSync(file, JSON.stringify({ id, effort }) + "\n")
}

export const askedEffort = (id) => asked.get(id)
