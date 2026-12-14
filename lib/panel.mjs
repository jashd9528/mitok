// mitok 面板服务：只监听 127.0.0.1，给 magpie 窗口里的 mitok 页面读 magpie 网关的用量、账号与供应商。
// 每个接口都要带启动时生成的口令；读不到 magpie 时如实报错，不拿空数据冒充“零用量”。
import http from "node:http"
import fs from "node:fs"
import path from "node:path"
import crypto from "node:crypto"
import { PRICE_FIELDS, parsePrices, summarize } from "./billing.mjs"
import { magpieCli, listKeys, parseKeyList } from "./keys.mjs"
import { askedEffort } from "./asked.mjs"
import { runDetection, scoreOutputs } from "./detector.mjs"
import { currentBank, refreshInBackground } from "./data.mjs"
import { sameModel, verdictOf, confidenceOf, LABEL } from "./report.mjs"
import { appendHistory } from "./history.mjs"
import { faviconHost, cachedFavicon, fetchFavicon } from "./favicon.mjs"

const STATIC_DIR = path.join(import.meta.dirname, "..", "static")
const PAGE_DIR = path.join(import.meta.dirname, "..", "page")
const PROVIDER_ICONS = new Map([
  ["openai", "openai.svg"],
  ["anthropic", "claude-color.svg"],
  ["claude", "claude-color.svg"],
  ["google", "gemini-color.svg"],
  ["google-gemini", "gemini-color.svg"],
  ["gemini", "gemini-color.svg"],
  ["deepseek", "deepseek-color.svg"],
  ["qwen", "qwen-color.svg"],
  ["qwencloud", "qwen-color.svg"],
  ["cerebras", "cerebras.svg"],
  ["deepmind", "deepmind-color.svg"],
  ["newapi", "newapi-color.svg"],
  ["workbuddy", "workbuddy-color.svg"],
  ["trae", "trae.svg"],
  ["zcode", "zcode.png"],
  ["antigravity", "antigravity-color.svg"],
  ["aws", "aws.svg"],
  ["aws-quick", "aws.svg"],
  ["azure", "azure-color.svg"],
  ["azure-openai", "azure-color.svg"],
  ["bedrock", "bedrock-color.svg"],
  ["amazon-bedrock", "bedrock-color.svg"],
  ["bedrock-mantle", "bedrock-color.svg"],
  ["aws-bedrock", "bedrock-color.svg"],
  ["codex", "codex-color.svg"],
  ["github", "github.svg"],
  ["github-copilot", "githubcopilot.svg"],
  ["copilot", "githubcopilot.svg"],
  ["grok", "grok.svg"],
  ["groq", "groq.svg"],
  ["kimi", "kimi.svg"],
  ["kimi-code", "kimi.svg"],
  ["moonshot", "kimi.svg"],
  ["minimax", "minimax-color.svg"],
  ["mistral", "mistral-color.svg"],
  ["ollama", "ollama.svg"],
  ["ollama-cloud", "ollama.svg"],
  ["openrouter", "openrouter.svg"],
  ["perplexity", "perplexity-color.svg"],
  ["siliconcloud", "siliconcloud-color.svg"],
  ["siliconflow", "siliconcloud-color.svg"],
  ["volcengine", "volcengine-color.svg"],
  ["volcengine-ark", "volcengine-color.svg"],
  ["xai", "xai.svg"],
  ["zai", "zai.svg"],
  ["zhipu", "zhipu-color.svg"],
  ["zhipu-glm", "zhipu-color.svg"],
  ["glm", "zhipu-color.svg"],
].map(([id, file]) => [id.replaceAll("-", ""), file]))
const ASSETS = {
  "/app.js": [STATIC_DIR, "text/javascript; charset=utf-8"],
  "/style.css": [STATIC_DIR, "text/css; charset=utf-8"],
  "/icon.svg": [PAGE_DIR, "image/svg+xml"], // logo 与 magpie 页面图标共用一份
}
for (const file of PROVIDER_ICONS.values()) {
  ASSETS[`/provider-icons/${file}`] = [import.meta.dirname, file.endsWith(".png") ? "image/png" : "image/svg+xml"]
}
// 网关的 accounts 不含图标。只为本机网关匹配宿主目录中的供应商，不把配置或文件路径发给面板。
function configuredIcons(ctx) {
  const icons = new Map()
  if (!ctx.dir || !LOOPBACK.includes(new URL(ctx.gateway).hostname)) return icons
  function read(file) {
    try {
      return JSON.parse(fs.readFileSync(path.join(ctx.dir, file), "utf8"))
    } catch (error) {
      if (error.code !== "ENOENT") console.warn("[mitok] 供应商图标配置不可用：", file)
    }
  }
  const providers = read("providers.json")?.providers
  if (Array.isArray(providers)) {
    for (const p of providers) {
      if (typeof p?.id !== "string") continue
      icons.set(p.id, { icon: typeof p.icon === "string" ? p.icon : "", brand: brandIcon(p.name), host: faviconHost(p) })
    }
  }
  // Magpie 按插件原始图标的 SHA-256 前 32 位索引本机图片，不直接加载插件提供的 URL。
  const plugins = read("plugin-providers.json")
  if (Array.isArray(plugins)) {
    const files = read("plugin-icons.json")
    for (const p of plugins) {
      if (typeof p?.id !== "string") continue
      const entry = icons.get(p.id) ?? {}
      entry.brand ??= brandIcon(p.name)
      icons.set(p.id, entry)
      if (typeof p.icon !== "string" || !p.icon) continue
      const key = crypto.createHash("sha256").update(p.icon).digest("hex").slice(0, 32)
      const file = files?.[key]
      if (typeof file === "string" && file.startsWith("file:")) entry.pluginIcon = file
    }
  }
  return icons
}

function brandIcon(name) {
  if (typeof name !== "string") return null
  // 先匹配完整品牌（如 GitHub Copilot），只逐段去掉已知后缀，不用子串猜测中转站品牌。
  let key = name.toLowerCase().replace(/[\s._()（）-]+/g, "-").replace(/^-|-$/g, "")
  while (key) {
    const file = PROVIDER_ICONS.get(key.replaceAll("-", ""))
    if (file) return `/provider-icons/${file}`
    const base = key.replace(/-(?:color|ai|cn|china|global|intl|international|plugin|token-plan|start-plan|start|decision|\d+)$/, "")
    if (base === key) break
    key = base
  }
  return null
}

const IMAGE_TYPES = { png: "png", jpg: "jpeg", jpeg: "jpeg", webp: "webp", ico: "x-icon", gif: "gif", svg: "svg+xml" }
function providerIcon(dir, configured) {
  if (!configured) return null
  // 自定义图片仅随已鉴权的供应商响应返回，不增加公开的文件服务。
  const match = configured.match(/^file:([a-f0-9]{16})\.([a-z]+)$/)
  if (match && Object.hasOwn(IMAGE_TYPES, match[2])) {
    const [, hash, ext] = match
    const image = path.join(dir, "icons", `${hash}.${ext}`)
    try {
      const stat = fs.lstatSync(image)
      if (!stat.isFile() || stat.size > 2 * 1024 * 1024) return null
      const bytes = fs.readFileSync(image)
      if (!crypto.createHash("sha256").update(bytes).digest("hex").startsWith(hash)) return null
      return `data:image/${IMAGE_TYPES[ext]};base64,${bytes.toString("base64")}`
    } catch (error) {
      if (error.code !== "ENOENT") console.warn("[mitok] 供应商图片读取失败")
      return null
    }
  }
  return brandIcon(configured)
}
const PERIODS = ["today", "7d", "30d"]
const PAGE = 500 // magpie 明细单页条数
const TAKEOVER_MS = 1000 // 端口被别的宿主里的 mitok 占着时，隔多久试一次接手
const EVENT_SCAN = 2000 // 单次扫描上限；前端始终按源记录位置续读
const DETECT_MS = 240_000 // 面板给单份回答 180s，余下时间留给启动、参考库加载及评分
const LOOPBACK = ["127.0.0.1", "localhost", "[::1]"]
// 跳转后的面板页仍在 magpie 的沙盒 iframe 里，源是不透明的 null：'self' 之外再写明本机地址
const csp = (port) => {
  const self = `'self' http://127.0.0.1:${port}`
  return `default-src 'none'; script-src ${self}; style-src ${self}; connect-src ${self}; img-src ${self} data:; frame-ancestors *`
}

class HttpError extends Error {
  constructor(status, message) {
    super(message)
    this.status = status
  }
}

export const maskEmail = (text) => String(text ?? "").replace(/([\w+-])[\w.+-]*@([\w-]+(?:\.[\w-]+)+)/g, "$1***@$2")
export const keyPreview = (key) => (!key ? "" : key.length < 12 ? "已设置" : `${key.slice(0, 3)}…${key.slice(-4)}`)

// 插件自己的数据（价格表 prices.json、Key 备注 notes.json）存在 magpie 给的数据目录下
const dataFile = (dir, name) => path.join(dir, "mitok", name)
const readData = (dir, name) => (dir && fs.existsSync(dataFile(dir, name)) ? JSON.parse(fs.readFileSync(dataFile(dir, name), "utf8")) : {})
const readPrices = (dir) => readData(dir, "prices.json")

function writeData(dir, name, value) {
  const file = dataFile(dir, name)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2))
  fs.renameSync(tmp, file)
}

function send(res, status, body, headers = {}) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    Vary: "Authorization, Origin",
    "X-Content-Type-Options": "nosniff",
    ...headers,
  })
  res.end(typeof body === "string" || Buffer.isBuffer(body) ? body : JSON.stringify(body))
}

async function gateway(ctx, route) {
  let res
  try {
    res = await fetch(ctx.gateway + route, {
      headers: ctx.gatewayKey ? { Authorization: `Bearer ${ctx.gatewayKey}` } : {},
      signal: AbortSignal.timeout(15_000),
    })
  } catch (e) {
    throw new HttpError(502, `连不上 magpie 网关 ${ctx.gateway}：${e.message}`)
  }
  if (!res.ok) throw new HttpError(502, `magpie ${route.split("?")[0]} 返回 HTTP ${res.status}`)
  return res.json()
}

// /v1/models 也会列出 auto/*、group/* 等路由组，不把这些入口当成供应商模型。
async function providerModels(ctx) {
  const { data } = await gateway(ctx, "/v1/models")
  return data.filter((m) => !/routing group/.test(m.magpie_label ?? ""))
}

function intParam(url, name, fallback, max) {
  const raw = url.searchParams.get(name)
  if (raw === null) return fallback
  const n = Number(raw)
  if (!Number.isInteger(n) || n < 0 || n > max) throw new HttpError(400, `${name} 必须是 0–${max} 的整数`)
  return n
}

async function readJson(req) {
  let body = ""
  for await (const chunk of req) {
    body += chunk
    if (body.length > 256 * 1024) throw new HttpError(413, "请求体太大")
  }
  try {
    return JSON.parse(body)
  } catch {
    throw new HttpError(400, "请求体不是合法 JSON")
  }
}

const isError = (r) => r.status >= 400 || Boolean(r.err_type)

// callerKey 由网关在汇总和分页前筛选；其余条件对脱敏后的事件做交集，游标按原始记录推进。
async function eventPage(ctx, url, requests) {
  const q = url.searchParams
  const errors = url.pathname === "/api/errors"
  const offset = intParam(url, "offset", 0, 1e9)
  const limit = intParam(url, "limit", errors ? EVENT_SCAN : 50, errors ? EVENT_SCAN : 200)
  if (!limit) throw new HttpError(400, "limit 必须大于 0")
  const result = errors ? "failed" : q.get("result")
  const status = q.get("status")
  const change = q.get("change")
  if (result && !["ok", "failed"].includes(result)) throw new HttpError(400, "请求结果无效")
  if (status && !/^\d{3}$/.test(status)) throw new HttpError(400, "状态码应为三位数字")
  if (change && !["model", "effort", "both", "same", "unknown"].includes(change)) throw new HttpError(400, "替换类型无效")
  const terms = ["agent", "provider", "account", "model", "actualModel", "effort", "errorType"]
    .filter((k) => q.get(k)?.trim()).map((k) => [k, q.get(k).trim().toLowerCase()])
  const filtering = result || status || change || terms.length
  let scanned = offset
  let total = 0
  const rows = []
  do {
    const size = filtering ? Math.min(PAGE, offset + EVENT_SCAN - scanned) : limit
    const page = await gateway(ctx, `${requests}&limit=${size}&offset=${scanned}`)
    total = page.total
    if (!page.rows.length && scanned < total) throw new HttpError(502, "网关请求明细分页不完整，请刷新重试")
    for (const raw of page.rows) {
      scanned++
      if (result && isError(raw) !== (result === "failed")) continue
      if (status && String(raw.status) !== status) continue
      const row = safeRow(raw)
      if (change) {
        const changed = row.actualModel ? (row.actualEffort ? "both" : "model")
          : row.actualEffort ? "effort" : raw.req && askedEffort(raw.response_id) != null ? "same" : "unknown"
        if (changed !== change) continue
      }
      if (terms.length) {
        const fields = { ...row, actualModel: raw.served || raw.model, errorType: row.errType, provider: [raw.provider, row.provider].join(" ") }
        if (!terms.every(([k, v]) => String(fields[k] ?? "").toLowerCase().includes(v))) continue
      }
      rows.push(row)
      if (rows.length === limit) break
    }
  } while (filtering && rows.length < limit && scanned < total && scanned < offset + EVENT_SCAN)
  return { total, offset, scanned, rows }
}

// 保留原始名称用于展示；只有型号不同才用 actualModel 标出替换。
// magpie 的 effort 是它实际发给上游的；网关钩子记下的客户端请求值不同时，effort 给请求值，actualEffort 给实际值
const modelOf = (r) => {
  const model = r.req?.startsWith(`${r.provider}/`) ? r.req.slice(r.provider.length + 1) : r.req || r.model
  const actual = r.served || r.model
  const sent = r.effort ?? ""
  const asked = askedEffort(r.response_id) ?? sent
  const actualModel = sameModel(model, actual) ? "" : actual
  return { model, effort: asked, actualModel, actualEffort: asked === sent ? "" : sent || "未传" }
}

// 明细只挑页面要显示的字段；账号和报错里的邮箱打码，会话、请求 id 之类不往外给
const safeRow = (r) => ({
  t: r.t,
  agent: r.agentName || r.agent,
  provider: r.providerName || r.provider,
  account: maskEmail(r.providerAccount),
  ...modelOf(r),
  status: r.status,
  errType: r.err_type ?? "",
  err: maskEmail(r.err).slice(0, 300),
  ms: r.ms,
  input: r.in,
  output: r.out,
  cacheRead: r.cache_read,
  cacheWrite: r.cache_write,
  cost: r.cost,
  priced: r.priced,
})

const settingsView = (ctx) => ({
  gateway: ctx.gateway,
  gatewayKey: keyPreview(ctx.gatewayKey),
  port: ctx.port,
  canSave: Boolean(ctx.dir),
  priceFields: PRICE_FIELDS,
  prices: readPrices(ctx.dir),
})

// API Key 管理都走 magpie 命令行。id 和每个参数在这里校验：不以 - 开头、不含空白，免得被当成命令行选项
const KEY_ID = /^[0-9a-f]{6,64}$/
const CLI_ARG = /^[^\s-]\S{0,199}$/
const PLANS = ["off", "day", "week", "month"]
const NOTE_MAX = 200

async function manage(ctx, ...args) {
  try {
    return await ctx.cli.write(...args)
  } catch (e) {
    throw new HttpError(502, `magpie 命令行：${e.message}`)
  }
}

function argList(value, name) {
  if (!Array.isArray(value) || value.length > 50 || !value.every((v) => typeof v === "string" && CLI_ARG.test(v))) {
    throw new HttpError(400, `${name} 必须是不以 - 开头、不含空白的字符串列表`)
  }
  return value.length ? value : ["all"]
}

function noteOf(value) {
  if (typeof value !== "string" || value.length > NOTE_MAX) throw new HttpError(400, `备注必须是不超过 ${NOTE_MAX} 字的文本`)
  return value.trim()
}

async function keyAction(req, ctx, id, action) {
  if (!KEY_ID.test(id)) throw new HttpError(404, "没有这个 Key")
  switch (`${req.method} ${action}`) {
    case "DELETE ": {
      await manage(ctx, "remove", id)
      const notes = readData(ctx.dir, "notes.json")
      if (id in notes) {
        delete notes[id]
        writeData(ctx.dir, "notes.json", notes)
      }
      return { ok: true }
    }
    case "POST reset":
      await manage(ctx, "limit", id, "reset")
      return { ok: true }
    case "PUT limit": {
      // 不带 add 时 Magpie 直接替换计划，避免分步清空后写入失败。
      const { plan, tokens = null, cost = null } = (await readJson(req)) ?? {}
      if (!PLANS.includes(plan)) throw new HttpError(400, `plan 只能是 ${PLANS.join(" / ")}`)
      const flags = []
      if (tokens !== null) {
        if (!Number.isInteger(tokens) || tokens < 1) throw new HttpError(400, "Token 上限必须是正整数")
        flags.push("--tokens", String(tokens))
      }
      if (cost !== null) {
        if (typeof cost !== "number" || !Number.isFinite(cost) || cost <= 0) throw new HttpError(400, "费用上限必须是正数")
        flags.push("--cost", String(cost))
      }
      if (plan !== "off" && !flags.length) throw new HttpError(400, "按日/周/月限额时，Token 上限和费用上限至少填一个")
      await manage(ctx, "limit", id, plan, ...(plan === "off" ? [] : flags))
      return { ok: true }
    }
    case "PUT concurrency": {
      const { n = null } = (await readJson(req)) ?? {}
      if (n !== null && (!Number.isInteger(n) || n < 1 || n > 1000)) throw new HttpError(400, "并发上限必须是 1–1000 的整数，不限制传 null")
      await manage(ctx, "concurrency", id, n === null ? "off" : String(n))
      return { ok: true }
    }
    case "PUT routing": {
      // 省略表示保留原值，显式空列表才表示不限制。
      const body = (await readJson(req)) ?? {}
      const models = body.models === undefined ? null : argList(body.models, "models")
      const accounts = body.accounts === undefined ? null : argList(body.accounts, "accounts")
      if (!models && !accounts) throw new HttpError(400, "请指定要修改的模型或账号规则")
      if (!models || !accounts) {
        await manage(ctx, models ? "models" : "accounts", id, ...(models ?? accounts))
        return { ok: true }
      }
      await manage(ctx, async (run) => {
        const key = parseKeyList(await run("list")).find((k) => k.id === id)
        if (!key) throw new Error("找不到要修改的 Key")
        const before = key.models === "-" ? ["all"] : key.models.split(/,\s*/)
        if (!before.every((v) => CLI_ARG.test(v) && !/[…]|\.\.\./.test(v))) {
          throw new Error("原模型规则无法完整还原，未修改路由")
        }
        await run("models", id, ...models)
        try {
          await run("accounts", id, ...accounts)
        } catch (error) {
          try {
            await run("models", id, ...before)
          } catch (rollback) {
            throw new Error(`账号更新失败：${error.message}；模型规则恢复失败：${rollback.message}，请核对当前路由`)
          }
          throw error
        }
      })
      return { ok: true }
    }
    case "PUT note": {
      if (!ctx.dir) throw new HttpError(409, "magpie 没有给插件数据目录，备注存不了")
      const note = noteOf((await readJson(req))?.note)
      const notes = readData(ctx.dir, "notes.json")
      if (note) notes[id] = note
      else delete notes[id]
      writeData(ctx.dir, "notes.json", notes)
      return { ok: true }
    }
    default:
      throw new HttpError(404, "没有这个接口")
  }
}

// 补测凭据只在当前面板进程有效；先取走再发请求，防止重复点击导致重复计费。
async function detectSamples(ctx, bank, model, retryId) {
  const prior = ctx.partialSamples.get(retryId)
  if (retryId !== undefined) {
    if (prior?.model !== model) throw new HttpError(409, "补测记录已过期、已使用或模型已切换，请重新测试")
    ctx.partialSamples.delete(retryId)
  }
  const saved = prior?.outputs ?? []
  const bin = ctx.lmfpd.bin
  const res = await runDetection({
    bin, bank, baseUrl: `${ctx.gateway}/v1`, apiKey: ctx.gatewayKey || "magpie-local",
    model, protocol: "chat", rounds: 1, count: 3 - saved.length, jsonTimeoutSec: 180, deadlineMs: DETECT_MS,
  })
  if (!res.ok) throw new HttpError(res.timedOut ? 504 : 502, `检测没完成：${res.error}`)
  const { data } = res
  // lmfpd 的 outputs 已把拒答、响应未完成、有效数字过少的样本置空；不使用 rawText。
  const outputs = saved.concat(data.outputs.filter((o) => o.text))
  let analysis = data.analysis
  let elapsedMs = res.elapsedMs
  if (prior) {
    const scored = await scoreOutputs({ bin, bank, outputs, deadlineMs: DETECT_MS - elapsedMs })
    if (!scored.ok) throw new HttpError(502, `补测评分失败：${scored.error}`)
    analysis = scored.data.analysis
    elapsedMs += scored.elapsedMs
  }
  let nextId
  if (outputs.length > 0 && outputs.length < 3 && analysis?.used_outputs === outputs.length) {
    nextId = crypto.randomUUID()
    ctx.partialSamples.set(nextId, { model, outputs })
    setTimeout(() => ctx.partialSamples.delete(nextId), 10 * 60_000).unref()
  }
  const error = data.rounds[0].samples.find((s) => s.error)?.error
  let issue = ""
  if (error) {
    if (/timed out|timeout/i.test(error)) issue = "单份回答超时"
    else if (/too few valid numbers/i.test(error)) issue = "回答中的有效数字不足"
    else if (/^HTTP 429\b/.test(error)) issue = "供应商限流（HTTP 429）"
    else if (/did not complete/i.test(error)) issue = "回答未完整返回"
    else issue = maskEmail(error).slice(0, 200)
  }
  return { analysis, elapsedMs, retryId: nextId, issue }
}

async function api(req, url, ctx) {
  const period = url.searchParams.get("period") ?? "today"
  if (!PERIODS.includes(period)) throw new HttpError(400, `period 只能是 ${PERIODS.join(" / ")}`)
  const caller = url.searchParams.get("callerKey")
  if (caller && !/^[\w-]{1,64}$/.test(caller)) throw new HttpError(400, "调用方 Key ID 无效")
  const requests = `/v1/magpie/usage/requests?period=${period}${caller ? "&callerKey=" + encodeURIComponent(caller) : ""}`
  // /usage 只要几十毫秒，/usage/requests 即使 limit=1 也要好几秒；汇总尽量走 /usage
  const summary = `/v1/magpie/usage?period=${period}`
  const keyPath = url.pathname.match(/^\/api\/keys\/([^/]+)(?:\/([a-z]+))?$/)
  if (keyPath) return keyAction(req, ctx, keyPath[1], keyPath[2] ?? "")
  switch (`${req.method} ${url.pathname}`) {
    // 与公开的 /api/ping 不同，这里已经过面板鉴权，不需要查询网关或 CLI。
    case "GET /api/session":
      return { ok: true }

    case "GET /api/overview": {
      if (caller) {
        // limit 只缩小明细页，by.model 和总量仍覆盖该 Key 的完整时段。
        const usage = await gateway(ctx, `${requests}&limit=1`)
        return { period, ...summarize(usage, readPrices(ctx.dir)) }
      }
      // /usage 的模型按「供应商/模型/账号」拆开，按模型名合并成 summarize 要的 by.model
      const usage = await gateway(ctx, summary)
      const byModel = new Map()
      for (const m of usage.models) {
        const row = byModel.get(m.model) ?? { id: m.model, calls: 0, errors: 0, input: 0, output: 0, reasoning: 0, cache_read: 0, cache_write: 0, cost: 0, unpriced: 0 }
        for (const k of Object.keys(row)) if (k !== "id") row[k] += m[k]
        byModel.set(m.model, row)
      }
      return { period, ...summarize({ ...usage, by: { model: [...byModel.values()] } }, readPrices(ctx.dir)) }
    }

    // Key 本身由 magpie 命令行列出；用量来自 /usage/requests 的 by.callerKey（/usage 的 callerKeys 是空的）。
    // 命令行用不了时照样给用量，并说明原因
    case "GET /api/keys": {
      const [usage, managed] = await Promise.all([gateway(ctx, `${requests}&limit=1`), listKeys(ctx.cli).catch((e) => e)])
      const used = new Map(
        usage.by.callerKey.map((k) => [k.id, { name: k.name, calls: k.calls, errors: k.errors, input: k.input, output: k.output, cost: k.cost, unpriced: k.unpriced }]),
      )
      const notes = readData(ctx.dir, "notes.json")
      const keys = managed instanceof Error ? [] : managed.map((k) => ({ ...k, note: notes[k.id] ?? "", usage: used.get(k.id) ?? null }))
      const known = new Set(keys.map((k) => k.id))
      return {
        manageError: managed instanceof Error ? managed.message : "",
        canNote: Boolean(ctx.dir),
        keys,
        other: [...used].filter(([id]) => !known.has(id)).map(([id, u]) => ({ id, ...u })),
      }
    }

    case "POST /api/keys": {
      const { name, readOnly = false } = (await readJson(req)) ?? {}
      if (typeof name !== "string" || !/^[^\s-]\S{0,63}$/.test(name)) throw new HttpError(400, "名称必须是 1–64 个不含空白、不以 - 开头的字符")
      if (typeof readOnly !== "boolean") throw new HttpError(400, "readOnly 必须是 true 或 false")
      // 完整 Key 只在这一次返回给页面，面板不保存
      const key = (await manage(ctx, "add", name, ...(readOnly ? ["--read-only"] : []))).trim()
      return { key }
    }

    // 导入备注：{ Key id: 备注 }，合并进已有的
    case "POST /api/notes": {
      if (!ctx.dir) throw new HttpError(409, "magpie 没有给插件数据目录，备注存不了")
      const incoming = (await readJson(req))?.notes
      if (!incoming || typeof incoming !== "object" || Array.isArray(incoming)) throw new HttpError(400, "备注文件必须是 { Key id: 备注 } 形式的 JSON")
      const notes = readData(ctx.dir, "notes.json")
      for (const [id, value] of Object.entries(incoming)) {
        if (!KEY_ID.test(id)) throw new HttpError(400, `${id} 不是 Key id`)
        const note = noteOf(value)
        if (note) notes[id] = note
        else delete notes[id]
      }
      writeData(ctx.dir, "notes.json", notes)
      return { notes }
    }

    case "GET /api/requests":
    case "GET /api/errors":
      return eventPage(ctx, url, requests)

    case "GET /api/accounts": {
      const [quotas, accounts] = await Promise.all([
        gateway(ctx, "/v1/magpie/quotas?kept=1"),
        gateway(ctx, "/v1/magpie/accounts").catch((e) => e),
      ])
      // 额度接口不含启用状态。只关联同供应商下能唯一匹配的账号，缺失或重名保留未知。
      const states = new Map()
      if (!(accounts instanceof Error)) {
        for (const a of accounts.data) {
          if (!a.label || a.kind === "key") continue
          const id = JSON.stringify([a.provider, a.label])
          states.set(id, states.has(id) ? null : a.on)
        }
      }
      return {
        statusError: accounts instanceof Error ? accounts.message : "",
        accounts: quotas.data.map((a) => ({
          provider: a.provider,
          enabled: states.get(JSON.stringify([a.provider, a.user || a.alias])) ?? null,
          name: a.name,
          kind: a.kind,
          plan: a.plan ?? "",
          user: maskEmail(a.user),
          error: maskEmail(a.error),
          lastServedAt: a.lastServedAt ?? null,
          windows: (a.windows ?? []).map((w) => ({
            name: w.name,
            display: w.display ?? "",
            used: w.used ?? null,
            remaining: w.remaining ?? null,
            resetsAt: w.resetsAt ?? null,
          })),
        })),
      }
    }

    case "GET /api/providers": {
      const [accounts, models, usage] = await Promise.all([
        gateway(ctx, "/v1/magpie/accounts"),
        providerModels(ctx),
        gateway(ctx, summary),
      ])
      const byId = new Map()
      const entry = (id, name) => {
        if (!byId.has(id)) byId.set(id, { id, name: id, keys: 0, accounts: 0, enabled: 0, models: 0, modelIds: [], calls: 0, errors: 0, cost: 0, unpriced: 0 })
        const p = byId.get(id)
        if (name) p.name = name
        return p
      }
      for (const a of accounts.data) {
        const p = entry(a.provider, a.providerName)
        if (a.kind === "key") p.keys++
        else p.accounts++
        if (a.on) p.enabled++
      }
      for (const m of models) {
        const p = entry(m.id.split("/")[0])
        p.modelIds.push(m.id)
        p.models = p.modelIds.length
      }
      for (const s of usage.providers) {
        const p = entry(s.id, s.name)
        Object.assign(p, { calls: s.calls, errors: s.errors, cost: s.cost, unpriced: s.unpriced })
        // 网关的图标字段只匹配内置品牌，不读取它给出的路径或网址。
        p.iconUrl = brandIcon(s.icon)
      }
      const icons = configuredIcons(ctx)
      ctx.iconHosts.clear()
      for (const p of byId.values()) {
        const { icon, pluginIcon, brand, host } = icons.get(p.id) ?? {}
        let cachedIcon = pluginIcon
        if (!cachedIcon && icon !== "generic") {
          // 重名插件的 -plugin、编号变体只复用插件缓存，不借用其他供应商的自选图片。
          const base = p.id.toLowerCase().replace(/[._-]\d+$/, "")
          cachedIcon = icons.get(base)?.pluginIcon ?? icons.get(base.replace(/[._-]plugin$/, ""))?.pluginIcon
        }
        const selected = providerIcon(ctx.dir, icon) ?? providerIcon(ctx.dir, cachedIcon)
        if (selected || icon === "generic") p.iconUrl = selected
        else p.iconUrl ??= brandIcon(p.id) ?? brand ?? brandIcon(p.name)
        if (p.iconUrl || !host) continue
        ctx.iconHosts.set(p.id, host)
        const cached = cachedFavicon(host)
        if (cached === undefined) p.hasFavicon = true
        else p.iconUrl = cached
      }
      return { providers: [...byId.values()].sort((a, b) => b.calls - a.calls || a.name.localeCompare(b.name)) }
    }

    // 只接受刚才列表中的供应商 ID，站点始终由本机配置决定。
    case "GET /api/provider-icon": {
      const host = ctx.iconHosts.get(url.searchParams.get("provider"))
      if (!host) throw new HttpError(404, "没有可获取的站点图标")
      return { iconUrl: await fetchFavicon(host) }
    }

    // 供应商页的「获取模型」：现读 magpie 里这个供应商的模型（完整 id，带供应商前缀，测试时原样发给网关）
    case "GET /api/provider-models": {
      const provider = url.searchParams.get("provider") ?? ""
      if (!provider) throw new HttpError(400, "要给 provider")
      const models = await providerModels(ctx)
      return { models: models.filter((m) => m.id.startsWith(`${provider}/`)).map((m) => ({ id: m.id, name: m.display_name || m.id })) }
    }

    // 每次只测一个模型。lmfpd 会把逗号分隔的 ID 当成多个模型，产生额外请求。
    case "POST /api/detect": {
      const { model, retryId } = (await readJson(req)) ?? {}
      if (typeof model !== "string" || !/^[^\s,-][^\s,]{0,199}$/.test(model)) throw new HttpError(400, "model 必须是不含空白、逗号且不以 - 开头的单个模型 id")
      if (!ctx.lmfpd) throw new HttpError(409, "找不到检测器依赖 lmfpd，请在插件目录执行 npm install 后重载插件")
      if (ctx.dir) refreshInBackground({ dir: ctx.dir, bin: ctx.lmfpd.bin })
      const bank = currentBank(ctx.dir, ctx.lmfpd)
      const result = await detectSamples(ctx, bank.file, model, retryId)
      const a = result.analysis
      const verdict = verdictOf(model, a)
      const probability = confidenceOf(a)
      if (ctx.dir) {
        try {
          appendHistory(ctx.dir, {
            ts: new Date().toISOString(),
            host: new URL(ctx.gateway).host,
            claimed: model,
            protocol: "chat",
            verdict: verdict.kind,
            prediction: a?.prediction ?? "",
            probability,
            used: a?.used_outputs ?? 0,
            lmfpd: ctx.lmfpd.version,
            bankModels: bank.models,
            bankSource: bank.source,
            bankBuiltAt: bank.builtAt,
          })
        } catch (e) {
          console.error("[mitok] 检测历史写入失败：", e.message)
        }
      }
      return {
        kind: verdict.kind,
        claimedRank: verdict.claimedRank,
        label: LABEL[verdict.kind],
        text: result.issue ? `${verdict.text}。样本报错：${result.issue}` : verdict.text,
        retryId: result.retryId,
        top: a?.results?.[0]?.model ?? "",
        ranking: (a?.results ?? []).slice(0, 3).map((r) => ({ model: r.model, probability: probability === null ? null : r.probability ?? null })),
        probability,
        used: a?.used_outputs ?? 0,
        elapsedMs: result.elapsedMs,
      }
    }

    // 设置页选模型用：计费按不带供应商前缀的模型名匹配价格，这里给同样的名字
    case "GET /api/models": {
      const models = await providerModels(ctx)
      const names = new Map()
      for (const m of models) {
        const id = m.id.slice(m.id.indexOf("/") + 1)
        if (!names.has(id)) names.set(id, m.display_name || id)
      }
      return { models: [...names].map(([id, name]) => ({ id, name })).sort((a, b) => a.id.localeCompare(b.id)) }
    }

    case "GET /api/settings":
      return settingsView(ctx)

    case "PUT /api/settings": {
      if (!ctx.dir) throw new HttpError(409, "magpie 没有给插件数据目录，价格表存不了")
      const body = await readJson(req)
      let prices
      try {
        prices = parsePrices(body?.prices)
      } catch (e) {
        throw new HttpError(400, e.message)
      }
      writeData(ctx.dir, "prices.json", prices)
      return settingsView(ctx)
    }

    default:
      throw new HttpError(404, "没有这个接口")
  }
}

function sameToken(header, token) {
  const got = Buffer.from(header ?? "")
  const want = Buffer.from(`Bearer ${token}`)
  return got.length === want.length && crypto.timingSafeEqual(got, want)
}

async function handle(req, res, ctx) {
  const url = new URL(req.url, "http://127.0.0.1")
  // 只认本机地址的 Host，挡住 DNS 重绑定把别的网页变成“本机来源”
  if (!LOOPBACK.includes((req.headers.host ?? "").replace(/:\d+$/, ""))) return send(res, 403, { error: "mitok 面板只接受本机访问" })
  if (url.pathname === "/api/ping") return send(res, 200, { service: "mitok" })
  if (url.pathname.startsWith("/api/")) {
    // 沙盒 iframe 里的面板页带 Origin: null，读接口是跨源请求，要给 CORS；别的网站的来源一律拒绝。
    // 含口令的页面 HTML 不给 CORS 头，别的页面 fetch 不到它
    const origin = req.headers.origin
    if (origin !== undefined) {
      if (origin !== "null" && !LOOPBACK.some((h) => origin === `http://${h}:${ctx.port}`)) {
        return send(res, 403, { error: "mitok 面板不接受这个来源" })
      }
      res.setHeader("Access-Control-Allow-Origin", origin)
    }
    if (req.method === "OPTIONS") {
      res.writeHead(204, {
        "Access-Control-Allow-Methods": "GET, PUT, POST, DELETE",
        "Access-Control-Allow-Headers": "Authorization, Content-Type",
        "Access-Control-Max-Age": "600",
        Vary: "Origin",
      })
      return res.end()
    }
    if (!sameToken(req.headers.authorization, ctx.token)) {
      return send(res, 401, { code: "PANEL_SESSION_EXPIRED", error: "面板会话已过期，请在 Magpie 中重新打开 mitok 面板。" })
    }
    return send(res, 200, await api(req, url, ctx))
  }
  if (req.method !== "GET") return send(res, 405, { error: "只支持 GET" })
  if (url.pathname === "/") {
    return send(res, 200, ctx.html, { "Content-Type": "text/html; charset=utf-8", "Content-Security-Policy": csp(ctx.port) })
  }
  const asset = ASSETS[url.pathname]
  if (asset) return send(res, 200, fs.readFileSync(path.join(asset[0], url.pathname)), { "Content-Type": asset[1] })
  return send(res, 404, { error: "没有这个页面" })
}

export async function startPanel({ port, gateway: gatewayUrl, gatewayKey = "", dir, magpie = ["magpie"], lmfpd = null }) {
  const token = crypto.randomBytes(24).toString("base64url")
  const ctx = {
    gateway: gatewayUrl.replace(/\/+$/, ""),
    gatewayKey,
    dir,
    iconHosts: new Map(),
    partialSamples: new Map(),
    cli: magpieCli(magpie),
    lmfpd,
    port,
    token,
    html: fs.readFileSync(path.join(STATIC_DIR, "index.html"), "utf8").replace("__MITOK_TOKEN__", token),
  }
  const server = http.createServer((req, res) => {
    handle(req, res, ctx).catch((e) => {
      if (!(e instanceof HttpError)) console.error("[mitok] 面板接口出错：", e)
      send(res, e instanceof HttpError ? e.status : 500, { error: e.message })
    })
  })
  // 面板只陪着宿主进程：不单独拖住进程退出（测试、宿主关闭插件时都要能正常结束）
  server.unref()
  const listen = () =>
    new Promise((resolve, reject) => {
      server.once("error", reject)
      server.listen(port, "127.0.0.1", resolve)
    })
  try {
    await listen()
  } catch (e) {
    if (e.code !== "EADDRINUSE") throw e
    // magpie 桌面版和 magpie web 可能各启动一次插件：端口上已经是 mitok 就沿用它
    const ping = await fetch(`http://127.0.0.1:${port}/api/ping`, { signal: AbortSignal.timeout(2000) })
      .then((r) => r.json())
      .catch(() => null)
    if (ping?.service !== "mitok") throw new Error(`端口 ${port} 被别的程序占用了，请用 magpie plugin options 给 mitok 换一个 port`)
    // 插件重载时旧宿主还占着端口；它退出后端口空出来就由这里接手，否则面板没人服务
    const retry = setInterval(() => listen().then(() => clearInterval(retry), () => {}), TAKEOVER_MS)
    retry.unref()
    server.once("close", () => clearInterval(retry))
    return { reused: true, port, token, server }
  }
  ctx.port = server.address().port
  return { reused: false, port: ctx.port, token, server }
}
