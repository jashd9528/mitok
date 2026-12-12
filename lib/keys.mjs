// API Key 管理：调用本机 magpie 命令行 `magpie gateway-key …`（execFile，不经 shell，参数逐个传）。
// magpie 没有 JSON 输出，这里解析它打印的表格和句子；改动排队串行，不同时改 magpie 配置。
import { execFile } from "node:child_process"

const CLI_TIMEOUT_MS = 60_000
const maskKeys = (text) => text.replace(/\b(sk-[\w-]{2})[\w-]{8,}/g, "$1***")

// cmd 是 magpie 程序（及前置参数），如 ["magpie"]；测试里换成 [node, 假命令行脚本]
export function magpieCli(cmd) {
  const run = (...args) =>
    new Promise((resolve, reject) => {
      execFile(cmd[0], [...cmd.slice(1), "gateway-key", ...args], { timeout: CLI_TIMEOUT_MS, windowsHide: true }, (err, stdout, stderr) => {
        if (err) reject(new Error(maskKeys(String(stderr || stdout).trim() || err.message).replace(/^magpie: /, "")))
        else resolve(String(stdout))
      })
    })
  let queue = Promise.resolve()
  return {
    read: run,
    // 多条关联命令共用一个队列位置，读取快照到失败恢复之间不插入其他写操作。
    write(first, ...args) {
      const done = queue.then(() => typeof first === "function" ? first(run) : run(first, ...args))
      queue = done.catch(() => {})
      return done
    },
  }
}

// LIMIT 列：只有一个按日/周/月的额度时拆出上限和已用；别的写法（多个额度、按小时等）plan 记 custom，页面原样显示
export function quotaOf(limit) {
  if (limit === "-") return { plan: "off" }
  const m = limit.match(/^(?:(\d+)\/(\d+) tokens ?)?(?:\$([\d.]+)\/\$([\d.]+) )?per (day|week|month)$/)
  if (!m || (!m[2] && !m[4])) return { plan: "custom" }
  const n = (v) => (v === undefined ? null : Number(v))
  return { plan: m[5], tokensUsed: n(m[1]), tokens: n(m[2]), costUsed: n(m[3]), cost: n(m[4]) }
}

// list 是两个以上空格分隔的定宽表格；空格子 magpie 写成 -，单元格里只有单个空格
export function parseKeyList(text) {
  const [header, ...rows] = text.split(/\r?\n/).filter((l) => l.trim())
  const cols = header?.trim().split(/\s{2,}/) ?? []
  if (cols[0] !== "ID") throw new Error(`看不懂 magpie gateway-key list 的输出：${maskKeys(String(header)).slice(0, 80)}`)
  return rows.map((line) => {
    const cells = line.trim().split(/\s{2,}/)
    if (cells.length !== cols.length) throw new Error(`看不懂 magpie gateway-key list 的这一行：${maskKeys(line).slice(0, 80)}`)
    const c = Object.fromEntries(cols.map((name, i) => [name, cells[i]]))
    return {
      id: c.ID,
      name: c.NAME,
      state: c.STATE,
      preview: c["GATEWAY KEY"],
      limit: c.LIMIT === "-" ? "" : c.LIMIT,
      quota: quotaOf(c.LIMIT),
      models: c.MODELS,
      accounts: c.ACCOUNTS,
      access: c.ACCESS,
    }
  })
}

export function concurrencyOf(text) {
  if (/no concurrency limit/.test(text)) return null
  const m = text.match(/at most (\d+) requests? at once/)
  if (!m) throw new Error(`看不懂 magpie gateway-key concurrency 的输出：${text.trim().slice(0, 80)}`)
  return Number(m[1])
}

// list 不含并发上限，每个 Key 再并行问一次
export async function listKeys(cli) {
  const keys = parseKeyList(await cli.read("list"))
  await Promise.all(
    keys.map(async (k) => {
      k.concurrency = concurrencyOf(await cli.read("concurrency", k.id))
    }),
  )
  return keys
}
