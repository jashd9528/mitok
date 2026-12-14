// mitok 面板前端：数据都走面板服务的 api/*，带页面里的口令认证；上游给的文本一律按纯文本渲染。
// CSP 不放行内联样式属性，动效只用 class 和经 CSSOM 设置的 CSS 变量。
const token = document.querySelector('meta[name="mitok-token"]').content
const root = document.documentElement
const theme = new URLSearchParams(location.search).get("theme")
if (theme === "dark" || theme === "light") root.dataset.theme = theme
root.toggleAttribute("data-embedded", window.self !== window.top)
const calm = matchMedia("(prefers-reduced-motion: reduce)")

const view = document.getElementById("view")
const tabsEl = document.getElementById("tabs")
const periodEl = document.getElementById("period")
const reloadEl = document.getElementById("reload")
let tab = "overview"
let period = "today"
let seq = 0

function h(tag, props = {}, ...children) {
  const el = document.createElement(tag)
  for (const [k, v] of Object.entries(props)) {
    if (k.startsWith("on")) el.addEventListener(k.slice(2), v)
    else el.setAttribute(k, v)
  }
  const nodes = children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false)
  el.append(...nodes.map((c) => (c instanceof Node ? c : String(c))))
  return el
}

// 桌面版的服务在根目录，Magpie Web 通过子目录代理。自定义图标的 data: 地址保持原样。
const serviceUrl = (url) => url.startsWith("/") ? "." + url : url

class PanelSessionExpired extends Error {}
class PanelOffline extends Error {}

async function api(url, init = {}) {
  const res = await fetch(serviceUrl(url), {
    ...init, headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
  }).catch((cause) => {
    if (init.method || !(cause instanceof TypeError)) throw cause
    throw new PanelOffline("暂时连不上面板服务。", { cause })
  })
  const body = await res.json()
  if (res.status === 401 && body.code === "PANEL_SESSION_EXPIRED") {
    throw new PanelSessionExpired("面板会话已过期。请先保留输入内容，点击右上角刷新重新连接后再试。")
  }
  if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`)
  return body
}

const num = (n) => (n ?? 0).toLocaleString("zh-CN")
const int = (n) => num(Math.round(n))
const usd = (n) => `$${(n ?? 0).toFixed(4)}`
const time = (t) => (t ? new Date(t).toLocaleString("zh-CN", { hour12: false }) : "—")
const setVars = (el, vars) => {
  for (const [k, v] of Object.entries(vars)) el.style.setProperty(k, v)
}

// 数字从 0 滚到实际值（ease-out）
function countUp(el, to, fmt) {
  el.textContent = fmt(calm.matches ? to : 0)
  if (calm.matches || !to) return el
  const start = performance.now()
  const step = (now) => {
    const p = Math.min(1, (now - start) / 420)
    el.textContent = fmt(p < 1 ? to * (1 - (1 - p) ** 3) : to)
    if (p < 1) requestAnimationFrame(step)
  }
  requestAnimationFrame(step)
  return el
}

// 进度条：插入页面后下一帧再给宽度，CSS 过渡让它从 0 长出来
function bar(ratio) {
  const fill = h("i")
  requestAnimationFrame(() => requestAnimationFrame(() => fill.style.setProperty("--w", `${(ratio * 100).toFixed(1)}%`)))
  return h("span", { class: "meter" }, fill)
}

const card = (label, value, fmt, glyph, note) =>
  h("div", { class: "glass card" },
    h("span", { class: "metric-label" }, icon(glyph), label),
    countUp(h("b"), value, fmt),
    note ? h("small", {}, note) : null,
  )
const chip = (text, kind = "") => h("span", { class: `chip ${kind}` }, text)
const tr = (cells) => h("tr", {}, cells.map((c) => h("td", {}, c)))
const table = (head, rows, body = h("tbody")) => {
  body.append(...rows.map(tr))
  return h("div", { class: "glass scroll" }, h("table", {}, h("thead", {}, h("tr", {}, head.map((x) => h("th", {}, x)))), body))
}
const showError = (e, what = "读取失败") => view.prepend(h("p", { class: "glass error" }, `${what}：${e.message}`))
const skeleton = () => [h("div", { class: "cards" }, [1, 2, 3, 4].map(() => h("div", { class: "glass card sk" }))), h("div", { class: "glass sk block" })]

const SOURCE = { custom: "自定价", magpie: "magpie 计价", partial: "部分未定价（已放行）", unpriced: "未定价（已放行）" }
const PRICE_LABEL = { input: "输入", output: "输出", reasoning: "推理", cacheRead: "缓存读", cacheWrite5m: "缓存写 5m", cacheWrite1h: "缓存写 1h", image: "图像" }
const PRICE_HINT = { input: "必填", output: "必填", reasoning: "同输出", cacheRead: "同输入", cacheWrite5m: "同输入", cacheWrite1h: "同 5m", image: "不计" }
// 请求的模型 + 思考程度；模型被换、思考程度被换、或两者都换时，下面一行用箭头标出实际的
const modelCell = (r) =>
  h(
    "div",
    { class: "model" },
    h("span", {}, r.model || "—", r.effort ? chip(r.effort) : null),
    r.actualModel || r.actualEffort ? h("small", { class: "swap" }, `↳ ${r.actualModel || r.model}`, r.actualEffort ? chip(r.actualEffort, "warn") : null) : null,
  )
const REQUEST_HEAD = ["时间", "Agent", "供应商", "账号", "模型", "状态", "耗时", "输入 / 输出", "缓存读 / 写", "网关费用"]
const requestCells = (r) => [
  time(r.t),
  r.agent,
  r.provider,
  sensitive(r.account || "—"),
  modelCell(r),
  chip(r.status, r.status >= 400 ? "bad" : ""),
  `${num(r.ms)} ms`,
  `${num(r.input)} / ${num(r.output)}`,
  `${num(r.cacheRead)} / ${num(r.cacheWrite)}`,
  r.priced ? usd(r.cost) : chip("未定价", "warn"),
]

// 所有翻页使用首次查询的条件快照。网关扫描游标与已显示条数分开，空的中间页也能继续。
async function eventList(period, ui, errors) {
  const path = errors ? "errors" : "requests"
  const query = new URLSearchParams({ period, ...filters[path] })
  const head = errors ? ["错误类型", "说明", ...REQUEST_HEAD] : REQUEST_HEAD
  const body = h("tbody")
  const grid = table(head, [], body)
  const info = h("p", { class: "hint", role: "status" })
  const more = h("button", { class: "more" }, "加载更多")
  const loaded = []
  const download = menuAction("导出已加载事件（JSON）", () => exportJSON(path, loaded))
  ui.menu = [download]
  if (!errors) {
    const columns = h("details", {}, h("summary", { class: "columns-title" }, "显示列"))
    head.forEach((name, i) => {
      if (!i) return
      const checkbox = h("input", { type: "checkbox" })
      checkbox.checked = !hiddenColumns.has(i)
      checkbox.onchange = () => {
        if (checkbox.checked) hiddenColumns.delete(i)
        else hiddenColumns.add(i)
        for (const row of grid.querySelectorAll("tr")) row.cells[i].hidden = !checkbox.checked
      }
      columns.append(h("label", {}, checkbox, name))
    })
    ui.menu.unshift(columns)
    for (const i of hiddenColumns) grid.querySelectorAll("th")[i].hidden = true
  }
  let offset = 0
  const next = async () => {
    more.disabled = true
    more.classList.add("busy")
    try {
      const page = await api(`/api/${path}?${query}&offset=${offset}&limit=100`)
      for (const r of page.rows) {
        const cells = requestCells(r)
        if (errors) cells.unshift(chip(r.errType || "—", "bad"), sensitive(r.err || "—"))
        const row = tr(cells)
        if (!errors) for (const i of hiddenColumns) row.cells[i].hidden = true
        body.append(row)
        loaded.push(r)
      }
      if (offset) more.dataset.loaded = "true"
      offset = page.scanned
      download.disabled = !loaded.length
      more.hidden = offset >= page.total
      info.textContent = `已扫描 ${num(offset)} / ${num(page.total)} 条请求，${more.hidden ? "共匹配" : "已匹配"} ${num(loaded.length)} 条`
      if (!more.hidden && !page.rows.length) info.textContent += "，可继续加载"
    } finally {
      more.disabled = false
      more.classList.remove("busy")
    }
  }
  more.addEventListener("click", () => next().catch((e) => { if (more.isConnected) showError(e) }))
  await next()
  return [info, grid, more]
}
const hiddenColumns = new Set()

// 七种状态使用独立的图形和动效，判定、名次只取服务端结果。
const SIGNALS = {
  match: ["M5 12l5 5L20 6"],
  likely: ["M3 20V10h5v10", "M10 20V4h5v16", "M17 20v-6h4v6"],
  family: ["M12 21v-5C12 10 5 14 5 7V3m-3 3 3-3 3 3", "M12 16c0-6 7-2 7-9V3m-3 3 3-3 3 3"],
  mismatch: ["M2 12h4l3-8 2 6", "M13 14l2 6 3-8h4", "M15 3 9 21"],
  uncertain: ["M7 8a5 5 0 1 1 8 4c-2 1-3 2-3 4M12 20h.01"],
  unlisted: ["M17 10a7 7 0 1 1-14 0 7 7 0 0 1 14 0m-2 5 6 6"],
  inconclusive: ["M2 12h5l2-8 4 16 2-8h7", "M12 5v9m0 5h.01"],
}
const pct = (p) => (p >= 0.9995 ? "≈100%" : p >= 0.001 ? `${(p * 100).toFixed(1)}%` : "<0.1%")

// 烟花跟随结果卡片，不依赖测试按钮的视口位置；卡片销毁时一起清除。
function fireworks(head) {
  const fx = h("div", { class: "fx", "aria-hidden": "true" })
  for (const [i, x] of [50, 22, 78].entries()) {
    const burst = h("div", { class: "burst" }, h("s"), h("b"))
    setVars(burst, { "--x": x + "%", "--y": i ? "47%" : "30%", "--delay": i * 0.36 + "s", "--hue": [164, 43, 204][i] })
    for (let j = 0; j < 24; j++) {
      const angle = j * Math.PI / 12
      const radius = j % 2 ? 40 : 68
      const spark = h("i")
      setVars(spark, { "--dx": `${Math.cos(angle) * radius}px`, "--dy": `${Math.sin(angle) * radius}px` })
      burst.append(spark)
    }
    fx.append(burst)
  }
  head.append(fx)
  setTimeout(() => fx.remove(), 2600)
}

function playVerdict(head) {
  const out = head.parentElement
  head.querySelector(".fx")?.remove()
  out.classList.remove("playing")
  void out.offsetWidth
  out.classList.add("playing")
  head.querySelector("button").setAttribute("aria-label", "重播动画")
  if (head.dataset.kind === "match") fireworks(head)
}

// 检测可能耗时一分钟。等用户看到结果再开始计时，减少动态效果也照常收起。
const pendingVerdicts = new Map()
const onScreen = new IntersectionObserver((entries) => {
  for (const { target, intersectionRatio } of entries) {
    if (intersectionRatio >= 0.5 && target.isConnected && !document.hidden) {
      pendingVerdicts.get(target)?.()
    }
  }
}, { threshold: 0.5 })

document.addEventListener("visibilitychange", () => {
  if (document.hidden) return onScreen.disconnect()
  for (const head of pendingVerdicts.keys()) onScreen.observe(head)
})

function showVerdict(out, model, r, onDisplay) {
  const head = h("div", { class: "verdict-head", "data-kind": r.kind })
  const symbol = h("span", { class: "verdict-symbol", "aria-hidden": "true" }, icon(...SIGNALS[r.kind]))
  const caption = h("div", { class: "verdict-caption" }, h("strong", {}, r.label))
  if (r.kind === "family" || r.kind === "mismatch") {
    const fragments = [...model].map((ch, i) => {
      const shard = h("span", { class: "shard" }, ch)
      setVars(shard, { "--dx": (i % 5 - 2) * 7 + "px", "--dy": (i % 2 ? 20 : -16) + "px", "--rot": (i % 7 - 3) * 17 + "deg" })
      return shard
    })
    caption.append(h("span", { class: "fracture", "aria-hidden": "true" }, fragments))
  }
  if (["family", "mismatch", "unlisted"].includes(r.kind)) {
    caption.append(h("small", { class: "candidate", title: r.top }, `指纹最接近：${r.top}`))
  }
  if (r.kind === "likely" && r.claimedRank) caption.append(h("small", {}, `所选模型 · 第 ${r.claimedRank} 名`))
  const present = (manual = false) => {
    onScreen.unobserve(head)
    pendingVerdicts.delete(head)
    if (manual || !calm.matches) playVerdict(head)
    onDisplay()
  }
  const replay = h("button", {
    class: "icon-btn replay", type: "button", "aria-label": "播放动画", title: "播放动画，不重新检测",
    onclick: () => present(true),
  }, icon("M3 11a9 9 0 1 1 2 7M3 4v7h7", "M11 9l5 3-5 3z"))
  head.append(symbol, caption, replay)
  out.replaceChildren(h("small", {}, `检测模型：${model}`), head, h("small", { class: "reason" }, r.text))
  if (r.kind !== "inconclusive") {
    r.ranking.forEach((x, i) => {
      const selected = r.kind === "likely" && i + 1 === r.claimedRank
      out.append(h("div", { class: selected ? "rank requested" : "rank" },
        h("span", { title: x.model }, `${i + 1}. ${x.model}`),
        x.probability === null ? null : [bar(x.probability), h("small", {}, pct(x.probability))],
      ))
    })
  }
  if (r.elapsedMs != null) {
    const stats = `有效回答 ${r.used} 份 · 用时 ${(r.elapsedMs / 1000).toFixed(1)}s`
    const confidence = r.probability === null ? "未校准，建议复检" : `首位候选置信度 ${pct(r.probability)}`
    out.append(h("small", { class: "hint" }, r.kind === "inconclusive" ? stats : `${stats} · ${confidence} · 参考库内排序，不是身份证明`))
  }
  pendingVerdicts.set(head, present)
  if (!document.hidden) onScreen.observe(head)
}

// 每张卡片独立获取与检测模型，结果在操作区下方展开。
function providerTester(p) {
  const fetchBtn = h("button", { class: "mini" }, "获取模型")
  const pick = h("select", { "aria-label": `${p.name} 的模型` })
  const testBtn = h("button", { class: "mini primary" }, "测试")
  const toggle = h("button", { class: "icon-btn", type: "button", "aria-controls": `verdict-${p.id}` })
  pick.hidden = testBtn.hidden = true
  const out = h("div", { class: "verdict", "aria-live": "polite" })
  const item = h("div", { class: "tester", id: `verdict-${p.id}` }, out)
  let foldTimer
  const setExpanded = (open) => {
    clearTimeout(foldTimer)
    if (!open) {
      if (item.contains(document.activeElement)) toggle.focus({ preventScroll: true })
      out.classList.remove("playing")
      out.querySelector(".fx")?.remove()
    }
    item.hidden = !open
    toggle.title = open ? "收起检测结果" : "展开检测结果"
    toggle.setAttribute("aria-label", toggle.title)
    toggle.setAttribute("aria-expanded", String(open))
    toggle.replaceChildren(icon(open ? "M6 15l6-6 6 6" : "M6 9l6 6 6-6"))
  }
  toggle.addEventListener("click", () => setExpanded(item.hidden))
  const clear = () => {
    clearTimeout(foldTimer)
    const head = out.querySelector(".verdict-head")
    if (head) {
      onScreen.unobserve(head)
      pendingVerdicts.delete(head)
    }
    out.classList.remove("playing")
    out.replaceChildren()
    toggle.hidden = item.hidden = true
  }
  clear()
  pick.addEventListener("change", () => {
    pick.title = pick.value
    clear()
  })
  const say = (node) => {
    clear()
    out.replaceChildren(node)
    item.hidden = false
  }
  // 获取或检测期间锁住控件，避免重复发送或切换模型。
  const hold = (on) => {
    fetchBtn.disabled = pick.disabled = testBtn.disabled = on
  }
  fetchBtn.addEventListener("click", async () => {
    clear()
    hold(true)
    fetchBtn.classList.add("busy")
    try {
      const { models } = await api(`/api/provider-models?provider=${encodeURIComponent(p.id)}`)
      const was = pick.value
      pick.replaceChildren(...models.map(({ id, name }) => {
        const model = id.slice(id.indexOf("/") + 1)
        const label = name === id || name.toLowerCase() === model.toLowerCase() ? model : `${name}（${model}）`
        return h("option", { value: id, title: id }, label)
      }))
      if (models.some((m) => m.id === was)) pick.value = was
      pick.hidden = testBtn.hidden = !models.length
      pick.title = pick.value
      const label = models.length ? `重新获取（${models.length}）` : "获取模型"
      fetchBtn.title = label
      fetchBtn.setAttribute("aria-label", label)
      fetchBtn.className = models.length ? "icon-btn" : "mini"
      fetchBtn.replaceChildren(models.length ? icon("M21 12a9 9 0 1 1-2.64-6.36", "M21 3v6h-6") : label)
      if (!models.length) say(h("p", { class: "hint" }, "magpie 里这个供应商现在没有可用的模型。"))
    } catch (e) {
      say(h("p", { class: "error" }, `获取模型失败：${e.message}`))
    } finally {
      hold(false)
      fetchBtn.classList.remove("busy")
    }
  })
  const detect = async (previous) => {
    const model = pick.value
    const count = previous ? 3 - previous.used : 3
    const action = previous ? "补测" : "检测"
    const started = Date.now()
    hold(true)
    testBtn.classList.add("busy")
    testBtn.textContent = action + "中"
    const tick = setInterval(() => (testBtn.textContent = `${action}中 ${Math.round((Date.now() - started) / 1000)}s`), 1000)
    say(h("p", { class: "hint" }, `正在${action} ${model}：${count} 个生成请求。单份最多等待 180 秒，慢请求不影响已完成的回答。`))
    let result
    try {
      result = await api("/api/detect", { method: "POST", body: JSON.stringify({ model, retryId: previous?.retryId }) })
    } catch (e) {
      result = { kind: "inconclusive", label: "检测失败", text: e.message }
    } finally {
      clearInterval(tick)
      hold(false)
      testBtn.classList.remove("busy")
      testBtn.textContent = "测试"
    }
    if (!item.isConnected || pick.value !== model) return
    showVerdict(out, model, result, () => {
      toggle.hidden = false
      setExpanded(true)
      if (result.retryId) return
      foldTimer = setTimeout(() => {
        setExpanded(false)
        if (item.isConnected && filters.providers.verdict) currentUI.filter(filters.providers)
      }, 5000)
    })
    if (result.retryId) {
      const missing = 3 - result.used
      out.append(h("button", { class: "mini", type: "button", onclick: () => detect(result) },
        `补测 ${missing} 份（新增 ${missing} 次请求）`), h("small", { class: "hint" }, "有效回答保留 10 分钟。补测只请求缺少的份数，不会自动扣费重试。"))
    }
  }
  testBtn.addEventListener("click", () => detect())
  return [h("div", { class: "provider-tools" }, fetchBtn, pick, testBtn, toggle), item]
}

// —— API Key 页：管理操作都调本机 magpie gateway-key 命令行，每条要几秒 ——
const PLAN_LABEL = { off: "不限制", day: "每日", week: "每周", month: "每月" }
const CONCURRENCY = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]
const EYE_ICON = ["M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12Z", "M9 12a3 3 0 1 0 6 0a3 3 0 1 0-6 0"]

function icon(...paths) {
  const ns = "http://www.w3.org/2000/svg"
  const svg = document.createElementNS(ns, "svg")
  const attrs = { viewBox: "0 0 24 24", width: "16", height: "16", fill: "none", stroke: "currentColor", "stroke-width": "2", "stroke-linecap": "round", "stroke-linejoin": "round", "aria-hidden": "true" }
  for (const [k, v] of Object.entries(attrs)) svg.setAttribute(k, v)
  for (const d of paths) {
    const p = document.createElementNS(ns, "path")
    p.setAttribute("d", d)
    svg.append(p)
  }
  return svg
}

// 按钮执行期间禁用并转圈；成功后整页重读，失败提示在页面顶部
async function busy(btn, work) {
  btn.disabled = true
  btn.classList.add("busy")
  try {
    await work()
    await render()
  } catch (e) {
    showError(e, "操作失败")
  } finally {
    btn.disabled = false
    btn.classList.remove("busy")
  }
}

// 危险操作点两下：第一下变成「确认…？」，4 秒内再点才执行（面板可能嵌在不许弹 confirm 的 iframe 里）
function confirmBtn(label, work, cls = "mini") {
  let timer = 0
  const disarm = () => {
    clearTimeout(timer)
    timer = 0
    btn.textContent = label
    btn.classList.remove("armed")
  }
  const btn = h(
    "button",
    {
      class: cls,
      onclick: () => {
        if (timer) {
          disarm()
          busy(btn, work)
          return
        }
        btn.textContent = `确认${label}？`
        btn.classList.add("armed")
        timer = setTimeout(disarm, 4000)
      },
    },
    label,
  )
  return btn
}

const flash = (btn, text) => {
  const old = btn.textContent
  btn.textContent = text
  setTimeout(() => (btn.textContent = old), 1200)
}
// 非 localhost 的 http 页面没有 navigator.clipboard，放进 then 里一并走失败分支
const copy = (text, btn) =>
  Promise.resolve()
    .then(() => navigator.clipboard.writeText(text))
    .then(
      () => flash(btn, "已复制"),
      () => flash(btn, "复制失败"),
    )

function quotaCell(q, limit) {
  if (q.plan === "off") return chip("不限", "dim")
  if (q.plan === "custom") return h("small", {}, limit)
  return h(
    "div",
    { class: "quota" },
    h("small", {}, PLAN_LABEL[q.plan]),
    q.tokens === null ? null : [h("small", {}, `${num(q.tokensUsed)} / ${num(q.tokens)} tokens`), bar(Math.min(1, q.tokensUsed / q.tokens))],
    q.cost === null ? null : [h("small", {}, `$${q.costUsed.toFixed(2)} / $${q.cost.toFixed(2)}`), bar(Math.min(1, q.costUsed / q.cost))],
  )
}

// 完整 Key 只在创建后显示这一次，面板不保存
function newKeyDialog() {
  const name = h("input", { class: "sensitive", maxlength: "64", placeholder: "不含空格，如 team-a", "aria-label": "名称" })
  const readOnly = h("input", { type: "checkbox" })
  const reveal = h("div", { class: "reveal" })
  const err = h("p", { class: "error" })
  const create = h("button", { class: "primary" }, "创建")
  let made = false
  const dlg = h(
    "dialog",
    { class: "glass" },
    h("h3", {}, "新建网关 Key"),
    h("label", {}, "名称", name),
    h("label", { class: "check" }, readOnly, "只读 Key（magpie --read-only）"),
    reveal,
    err,
    h("div", { class: "actions" }, h("button", { onclick: () => dlg.close() }, "关闭"), create),
  )
  reveal.hidden = true
  name.addEventListener("keydown", (e) => e.key === "Enter" && create.click())
  create.addEventListener("click", async () => {
    create.disabled = true
    create.classList.add("busy")
    err.textContent = ""
    try {
      const { key } = await api("/api/keys", { method: "POST", body: JSON.stringify({ name: name.value.trim(), readOnly: readOnly.checked }) })
      made = true
      const out = h("input", { class: "sensitive", readonly: "", "aria-label": "完整 Key" })
      out.value = key
      const cp = h("button", { onclick: () => copy(key, cp) }, "复制")
      reveal.replaceChildren(h("small", {}, "完整 Key 只显示这一次，关掉就看不到了："), h("span", { class: "inline" }, out, cp))
      reveal.hidden = false
      create.hidden = true
      name.disabled = readOnly.disabled = true
      out.select()
    } catch (e) {
      err.textContent = e.message
    } finally {
      create.disabled = false
      create.classList.remove("busy")
    }
  })
  dlg.addEventListener("close", () => {
    dlg.remove()
    if (made) render()
  })
  document.body.append(dlg)
  dlg.showModal()
}

// 筛选条共用入口，只有调用方 Key 在三个用量视图间共享。查询条件只保留在当前面板会话。
const filterAdd = document.getElementById("filter-add")
const filterPanel = document.getElementById("filter-panel")
const filterChips = document.getElementById("filter-chips")
const privacy = document.getElementById("privacy")
const pageMenu = document.getElementById("page-menu")
const auto = document.getElementById("auto-refresh")
const keyPages = ["overview", "requests", "errors"]
const filters = { keys: {}, overview: {}, requests: {}, errors: {}, accounts: {}, providers: {}, settings: {} }
const sensitive = (text) => h("span", { class: "sensitive" }, text)
const contains = (text, word) => !word || String(text ?? "").toLowerCase().includes(word.toLowerCase())
const optionsOf = (values) => Object.fromEntries([...new Set(values.filter(Boolean))].sort().map((v) => [v, v]))
const keyOptions = (d) => Object.fromEntries([...d.keys, ...d.other].map((k) =>
  [k.id, k.id === "none" ? "未绑定网关 Key" : [k.name, k.note, k.id].filter(Boolean).join(" · ")]))
let callerLabels = {}
let currentUI = {}
let refreshTimer
let filterTimer

const eventFields = [
  ["provider", "供应商"], ["model", "请求模型"], ["actualModel", "实际模型"], ["effort", "请求思考强度"],
  ["account", "认证账号", "按脱敏显示值"], ["agent", "Agent"], ["status", "HTTP 状态码", "例如 429"],
  ["change", "替换情况", { model: "模型有变化", effort: "仅思考强度", both: "两者均变化", same: "未替换", unknown: "证据不足" }],
]

function filterFields(ui) {
  const caller = ["callerKey", "API Key", callerLabels]
  switch (tab) {
    case "keys": return [
      ["q", "关键词", "名称 / ID / 备注 / 预览"], ["state", "状态", ui.states],
      ["plan", "订阅计划", { ...PLAN_LABEL, custom: "自定义" }],
      ["access", "访问权限", { full: "完整访问", "read-only": "只读" }],
      ["concurrency", "并发限制", { limited: "已限制", free: "不限制" }],
      ["route", "路由规则", { all: "全部开放", models: "指定模型", accounts: "指定账号" }],
    ]
    case "overview": return [caller]
    case "requests": return [caller, ...eventFields, ["result", "请求结果", { ok: "成功", failed: "失败" }]]
    case "errors": return [caller, ...eventFields, ["errorType", "错误类型", "例如 usage_limit"]]
    case "accounts": return [
      ["q", "关键词", "供应商 / 账号 / 计划"], ["provider", "供应商", ui.providers],
      ["kind", "类别", ui.kinds], ["state", "启用状态", { on: "已启用", off: "未启用", unknown: "未知" }],
      ["health", "额度查询", { ok: "正常", error: "有异常" }],
    ]
    case "providers": return [
      ["q", "关键词", "供应商名称 / ID"], ["state", "状态", { on: "已启用", off: "未启用" }],
      ["type", "接入方式", { key: "仅 API Key", account: "仅订阅账号", mixed: "混合接入", none: "未配置账号" }],
      ["model", "模型", ui.models], ["usage", "调用情况", { used: "有调用", idle: "无调用", failed: "有失败" }],
      ["verdict", "本次检测结果", { match: "匹配", likely: "进入前三", family: "同家族", mismatch: "不匹配", uncertain: "证据不足", unlisted: "未收录", inconclusive: "无法判定", pending: "未检测" }],
    ]
    default: return []
  }
}

function drawChips() {
  const values = filters[tab]
  const chips = []
  for (const [key, label, choices] of filterFields(currentUI)) {
    const val = values[key]
    if (!val) continue
    const name = typeof choices === "object" && Object.hasOwn(choices, val) ? choices[val] : val
    const hide = ["callerKey", "account", "q"].includes(key)
    chips.push(h("button", {
      type: "button", "aria-label": `移除筛选：${label}`,
      onclick: () => {
        const next = { ...values }
        delete next[key]
        applyFilters(next)
      },
    }, label + "：", h("span", { class: hide ? "sensitive" : "" }, name), icon("M6 6l12 12M18 6 6 18")))
  }
  filterChips.hidden = !chips.length
  filterChips.replaceChildren(...chips, h("button", { onclick: () => applyFilters({}) }, "清除全部筛选"))
}

function closeFilters() {
  clearTimeout(filterTimer)
  filterPanel.hidden = true
  filterAdd.setAttribute("aria-expanded", "false")
  filterPanel.replaceChildren()
}

function applyFilters(next, editing = false) {
  if (!editing) closeFilters()
  const previous = filters[tab]
  filters[tab] = next
  if (keyPages.includes(tab)) {
    for (const name of keyPages) {
      if (next.callerKey) filters[name].callerKey = next.callerKey
      else delete filters[name].callerKey
    }
  }
  drawChips()
  if (currentUI.filter) currentUI.filter(next)
  else if (view.querySelector(".error") || Object.keys({ ...previous, ...next }).some((key) => previous[key] !== next[key])) {
    render({ keepFilters: editing })
  }
}

function formValues() {
  const next = Object.fromEntries([...new FormData(filterPanel)].map(([k, v]) => [k, v.trim()]).filter(([, v]) => v))
  // 读取 Key 目录期间禁用的下拉框不会进入 FormData，保留当前 Key 的范围。
  if (filterPanel.elements.namedItem("callerKey")?.disabled && filters[tab].callerKey) next.callerKey = filters[tab].callerKey
  return next
}

// Magpie 的 iframe 只允许脚本，浏览器会在触发 submit 事件之前拦截表单提交。
function finishFilters() {
  if (!filterPanel.reportValidity()) return
  applyFilters(formValues())
  filterAdd.focus()
}

filterAdd.addEventListener("click", async () => {
  if (!filterPanel.hidden) return closeFilters()
  pageMenu.open = false
  filterPanel.hidden = false
  filterAdd.setAttribute("aria-expanded", "true")
  const local = Boolean(currentUI.filter)
  const values = filters[tab]
  const fields = filterFields(currentUI)
  const keyOption = ([value, title], i) => h("option", { value },
    root.classList.contains("masked") && value !== "none" ? "Key " + (i + 1) : title)
  for (const [key, label, choices] of fields) {
    const attrs = { name: key, "aria-label": "筛选：" + label }
    if (["callerKey", "account", "q"].includes(key)) attrs.class = "sensitive"
    const input = typeof choices === "object"
      ? h("select", attrs, h("option", { value: "" }, "全部"), Object.entries(choices).map(key === "callerKey" ? keyOption : ([value, title]) => h("option", { value }, title)))
      : h("input", { ...attrs, type: "search", autocomplete: "off", maxlength: 160, placeholder: choices || "输入关键词" })
    if (key === "status") input.pattern = "[0-9]{3}"
    if (input.tagName === "SELECT" && values[key] && !Object.hasOwn(choices, values[key])) {
      input.append(key === "callerKey" ? keyOption([values[key], values[key]], input.length - 1) : h("option", { value: values[key] }, values[key]))
    }
    input.value = values[key] || ""
    filterPanel.append(h("label", {}, label, input))
  }
  filterPanel.append(h("div", { class: "filter-actions" },
    h("button", { type: "button", class: "mini", onclick: () => applyFilters({}) }, "清空"),
    h("button", { class: "mini primary", type: "button", onclick: finishFilters }, local ? "完成" : "应用筛选")))
  const select = filterPanel.elements.namedItem("callerKey")
  if (!select) return filterPanel.querySelector("input,select").focus()
  select.disabled = true
  select.options[0].textContent = "正在读取 Key…"
  try {
    const data = await api(`/api/keys?period=${period}`)
    if (!select.isConnected) return
    callerLabels = keyOptions(data)
    const current = values.callerKey
    if (current && !Object.hasOwn(callerLabels, current)) callerLabels[current] = current
    select.replaceChildren(h("option", { value: "" }, "全部"), ...Object.entries(callerLabels).map(keyOption))
    select.value = current || ""
    drawChips()
  } catch (e) {
    if (select.isConnected) filterPanel.append(h("p", { class: "error" }, "读取 Key 列表失败：" + e.message))
  } finally {
    select.options[0].textContent = "全部"
    select.disabled = false
    if (select.isConnected && document.activeElement === filterAdd) select.focus()
  }
})
filterPanel.addEventListener("input", (event) => {
  clearTimeout(filterTimer)
  if (event.isComposing || !filterPanel.checkValidity()) return
  if (currentUI.filter || event.target.matches("select")) applyFilters(formValues(), true)
  else filterTimer = setTimeout(() => applyFilters(formValues(), true), 300)
})
filterPanel.addEventListener("keydown", (event) => {
  if (event.key !== "Enter" || event.isComposing || !event.target.matches("input")) return
  event.preventDefault()
  finishFilters()
})
document.addEventListener("keydown", (event) => {
  // 第一次 Escape 交给展开的选项列表，不连带收起整个筛选面板。
  if (event.key !== "Escape" || document.querySelector(":is(select:open)")) return
  if (pageMenu.open) {
    pageMenu.open = false
    pageMenu.querySelector("summary").focus()
  } else if (!filterPanel.hidden) {
    closeFilters()
    filterAdd.focus()
  }
})

privacy.append(icon(...EYE_ICON))
privacy.addEventListener("click", () => {
  const masked = root.classList.toggle("masked")
  privacy.setAttribute("aria-pressed", String(masked))
  privacy.replaceChildren(icon(...EYE_ICON, ...(masked ? ["M4 4l16 16"] : [])))
  closeFilters()
})

// 定时刷新只读视图，不打断编辑、正在进行的检测或已展开的分页。
const refreshBlocked = () => pageMenu.open || !filterPanel.hidden || currentUI.edited ||
  document.querySelector("dialog[open], .busy, .armed, .keys input:checked, .tester:not([hidden]), .provider-tools select:not([hidden]), .more[data-loaded]")

function scheduleRefresh() {
  clearTimeout(refreshTimer)
  if (reconnecting() || currentUI.offline) return
  if (auto.hidden || !Number(auto.value) || document.hidden || reloadEl.classList.contains("spin")) return
  refreshTimer = setTimeout(() => {
    if (refreshBlocked()) {
      scheduleRefresh()
    } else render()
  }, Number(auto.value) * 1000)
}
auto.addEventListener("change", () => {
  auto.classList.toggle("active", auto.value !== "0")
  scheduleRefresh()
})
document.addEventListener("visibilitychange", scheduleRefresh)

function exportJSON(name, data) {
  const json = JSON.stringify(data, null, 2)
  // 宿主的 iframe 可能禁用下载，保留可手动复制的 JSON。
  if (window.self !== window.top) {
    const output = h("textarea", { readonly: "", class: "sensitive", "aria-label": "导出内容", rows: 10 })
    output.value = json
    const cp = h("button", { onclick: () => copy(json, cp) }, "复制")
    const dlg = h("dialog", { class: "glass" }, h("h3", {}, `mitok-${name}.json`), output,
      h("div", { class: "actions" }, cp, h("button", { onclick: () => dlg.close() }, "关闭")))
    dlg.addEventListener("close", () => dlg.remove())
    document.body.append(dlg)
    dlg.showModal()
    output.select()
    return
  }
  const url = URL.createObjectURL(new Blob([json], { type: "application/json" }))
  const link = h("a", { href: url, download: `mitok-${name}.json` })
  link.click()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

function menuAction(label, work) {
  return h("button", { type: "button", onclick: () => { pageMenu.open = false; work() } }, label)
}

function drawMenu() {
  const items = currentUI.menu || []
  pageMenu.hidden = !items.length
  pageMenu.querySelector(".pop").replaceChildren(...items)
}
document.addEventListener("click", (event) => {
  if (!pageMenu.contains(event.target)) pageMenu.open = false
})

function providerMark(id, provider) {
  const mark = h("span", { class: "provider-icon", "data-brand": id.toLowerCase(), "aria-hidden": "true" })
  const initial = (Array.from(id)[0] || "·").toUpperCase()
  if (!provider) { // 排行只提供 ID，保留原来的单字母。
    mark.textContent = initial
    return mark
  }
  // 按单词、驼峰、数字和汉字取缩写；改显示名、排序或刷新都不改变颜色。
  const words = (provider.name || id).match(/[A-Z]+(?=[A-Z][a-z])|[A-Z]?[a-z]+|[A-Z]+|\d+|[\p{L}\p{N}]/gu) ?? []
  const initials = words.length === 1 && /^[A-Z]+$/.test(words[0]) ? words[0].slice(0, 2)
    : words.slice(0, 2).map((word) => Array.from(word)[0]).join("")
  mark.textContent = initials.toUpperCase() || initial
  let hue = 0
  for (const char of id) hue = (hue * 29 + char.codePointAt(0)) % 360
  setVars(mark, { "--hue": hue })

  // 只在图片确实加载成功后替换缩写，下载失败或图片损坏都不影响卡片。
  const show = (url) => {
    if (url) h("img", { alt: "", onload: (event) => mark.replaceChildren(event.target), src: serviceUrl(url) })
  }
  if (provider.iconUrl) show(provider.iconUrl)
  else if (provider.hasFavicon) api(`/api/provider-icon?provider=${encodeURIComponent(id)}`).then((d) => show(d.iconUrl), () => {})
  return mark
}

const PAGES = {
  async keys(period, ui) {
    const d = await api(`/api/keys?period=${period}`)
    const keyApi = (id, action, method, body) => api(`/api/keys/${id}${action ? `/${action}` : ""}`, { method, body: JSON.stringify(body) })
    const unrestricted = (v) => v === "-" || v === "all"
    const shown = (v) => (unrestricted(v) ? "全部" : v)
    const words = (v) => {
      const rules = v.split(/[\s,，]+/).filter(Boolean)
      return rules.length === 1 && rules[0] === "all" ? [] : rules
    }

    const rows = d.keys.map((k, i) => {
      const pick = h("input", { type: "checkbox", "aria-label": `选择 ${k.name}` })
      const preview = h("code", { class: "sensitive" }, k.preview)
      const note = h("small", { class: "note sensitive" }, k.note)
      note.hidden = !k.note
      const copyId = h("button", { class: "mini sensitive", title: "复制 ID", onclick: () => copy(k.id, copyId) }, k.id)

      // 订阅计划：一个按日/周/月的额度；magpie 里配了别的写法就显示原文，选了别的计划才覆盖
      const plan = h(
        "select",
        { "aria-label": "订阅计划" },
        Object.entries(PLAN_LABEL).map(([v, l]) => h("option", { value: v }, l)),
        k.quota.plan === "custom" ? h("option", { value: "custom", disabled: "" }, "自定义") : null,
      )
      plan.value = k.quota.plan
      const tokens = h("input", { type: "number", min: "1", step: "1", placeholder: "Token", "aria-label": "Token 上限" })
      const cost = h("input", { type: "number", min: "0", step: "any", placeholder: "$", "aria-label": "费用上限（美元）" })
      tokens.value = k.quota.tokens ?? ""
      cost.value = k.quota.cost ?? ""
      const savePlan = h(
        "button",
        {
          class: "mini primary",
          onclick: () => {
            const off = plan.value === "off"
            const value = (el) => (off || el.value === "" ? null : Number(el.value))
            busy(savePlan, () => keyApi(k.id, "limit", "PUT", { plan: plan.value, tokens: value(tokens), cost: value(cost) }))
          },
        },
        "保存",
      )
      const syncPlan = () => {
        tokens.disabled = cost.disabled = plan.value === "off" || plan.value === "custom"
        savePlan.disabled = plan.value === "custom"
      }
      plan.addEventListener("change", syncPlan)
      syncPlan()

      // 路由规则：可用模型和账号，空着就是全部
      const models = h("input", { placeholder: "全部，或 供应商/模型、供应商/*", "aria-label": "可用模型" })
      const accounts = h("input", { class: "sensitive", placeholder: "全部，或 供应商/账号", "aria-label": "可用账号" })
      const fields = { models, accounts }
      for (const [name, input] of Object.entries(fields)) {
        input.defaultValue = unrestricted(k[name]) ? "" : k[name]
        // 表格里的未知格式或截断文本只展示，不能当作空列表写回。
        input.readOnly = input.defaultValue !== "" && !input.defaultValue.split(/,\s*/).every(
          (v) => /^(?!-)(?!.*\.\.\.)[\w./*:@!+\[\]-]+$/.test(v),
        )
        if (input.readOnly) input.title = "无法解析此规则，请在 Magpie 中修改"
      }
      const routeView = h("div", { class: "route" }, h("small", {}, `模型：${shown(k.models)}`), h("small", { class: "sensitive" }, `账号：${shown(k.accounts)}`))
      const actions = h("span", { class: "inline" })
      const routeEdit = h("div", { class: "route" }, models, accounts, actions)
      const updateSave = () => {
        const changes = {}
        for (const [name, input] of Object.entries(fields)) {
          if (input.readOnly) continue
          const next = words(input.value)
          if (next.join(",") !== words(input.defaultValue).join(",")) changes[name] = next
        }
        const save = () => keyApi(k.id, "routing", "PUT", changes)
        const button = Object.values(changes).some((rules) => !rules.length)
          ? confirmBtn("保存并取消限制", save, "mini primary")
          : h("button", { class: "mini primary", onclick: () => busy(button, save) }, "保存")
        button.disabled = !Object.keys(changes).length
        actions.replaceChildren(button, h("button", { class: "mini", onclick: () => editRoute(false) }, "取消"))
      }
      routeEdit.addEventListener("input", updateSave)
      const clearRoute = confirmBtn("清空", () => keyApi(k.id, "routing", "PUT", { models: [], accounts: [] }))
      clearRoute.disabled = models.readOnly || accounts.readOnly || (!models.defaultValue && !accounts.defaultValue)
      const routeBtns = h(
        "span",
        { class: "inline" },
        clearRoute,
        h("button", { class: "mini", onclick: () => editRoute(true) }, "编辑"),
      )
      const editRoute = (on) => {
        routeView.hidden = routeBtns.hidden = on
        routeEdit.hidden = !on
        if (on) {
          for (const input of Object.values(fields)) input.value = input.defaultValue
          updateSave()
          models.focus()
        }
      }
      editRoute(false)

      // 并发限制：选了就立即生效；「自定义…」再填数字
      const conc = h(
        "select",
        { "aria-label": "并发限制" },
        h("option", { value: "" }, "不限制"),
        CONCURRENCY.map((n) => h("option", { value: n }, n)),
        k.concurrency > 10 ? h("option", { value: k.concurrency }, k.concurrency) : null,
        h("option", { value: "custom" }, "自定义…"),
      )
      conc.value = k.concurrency ?? ""
      const concN = h("input", { type: "number", min: "1", max: "1000", step: "1", placeholder: "1–1000", "aria-label": "自定义并发上限" })
      concN.hidden = true
      const setConc = (n) => busy(conc, () => keyApi(k.id, "concurrency", "PUT", { n }))
      conc.addEventListener("change", () => {
        concN.hidden = conc.value !== "custom"
        if (conc.value === "custom") concN.focus()
        else setConc(conc.value === "" ? null : Number(conc.value))
      })
      concN.addEventListener("change", () => concN.value && setConc(Number(concN.value)))

      const noteIn = h("input", { class: "sensitive", maxlength: "200", placeholder: "备注（200 字内）", "aria-label": "备注" })
      noteIn.value = k.note
      const noteSave = h("button", { class: "mini primary", onclick: () => busy(noteSave, () => keyApi(k.id, "note", "PUT", { note: noteIn.value })) }, "保存")
      const noteBox = h("span", { class: "inline" }, noteIn, noteSave)
      noteBox.hidden = true
      const toggleNote = () => {
        noteBox.hidden = !noteBox.hidden
        if (!noteBox.hidden) noteIn.focus()
      }

      const cells = [
        pick,
        i + 1,
        h("div", { class: "keycell" }, h("b", { class: "sensitive" }, k.name), preview, copyId, note, noteBox),
        h("div", { class: "inline" }, plan, tokens, cost, savePlan, k.quota.plan === "custom" ? h("small", {}, k.limit) : null),
        h("div", { class: "inline" }, routeView, routeEdit, routeBtns),
        h("div", { class: "inline" }, conc, concN),
        quotaCell(k.quota, k.limit),
        [chip(k.state, /disabled|revoked|expired|exhausted|blocked|paused/i.test(k.state) ? "bad" : ""), k.access && k.access !== "-" ? chip(k.access, "dim") : null],
        h(
          "div",
          { class: "inline" },
          k.quota.plan === "off" ? null : confirmBtn("重置额度", () => keyApi(k.id, "reset", "POST")),
          d.canNote ? h("button", { class: "mini", onclick: toggleNote }, "备注") : null,
          confirmBtn("删除", () => keyApi(k.id, "", "DELETE"), "mini danger"),
        ),
      ]
      return { k, pick, row: h("tr", {}, cells.map((c) => h("td", {}, c))) }
    })

    const all = h("input", { type: "checkbox", "aria-label": "全选" })
    const batch = h("div", { class: "batch" })
    const count = h("small")
    const heading = h("div", { class: "section-head" }, h("h3", {}, "API Key", count),
      d.manageError ? null : h("button", { class: "primary", onclick: newKeyDialog }, "+ 新建 Key"))
    const grid = table([all, "#", "API Key", "订阅计划", "路由规则", "并发限制", "订阅额度", "状态", "操作"], [], h("tbody", {}, rows.map((r) => r.row)))
    grid.classList.add("keys")
    const noMatch = h("p", { class: "glass empty" }, "没有符合条件的 Key。")
    const usage = h("div", { class: "key-usage" })
    const file = h("input", { type: "file", accept: ".json,application/json", hidden: "" })
    const importBtn = h("button", { onclick: () => file.click() }, "导入备注文件")
    file.addEventListener("change", () => {
      const f = file.files[0]
      file.value = ""
      if (f) busy(importBtn, async () => api("/api/notes", { method: "POST", body: JSON.stringify({ notes: JSON.parse(await f.text()) }) }))
    })
    const notes = Object.fromEntries(d.keys.filter((k) => k.note).map((k) => [k.id, k.note]))
    const exportBtn = menuAction("导出备注文件", () => exportJSON("key-notes", notes))
    exportBtn.disabled = !Object.keys(notes).length
    const actions = d.canNote ? [importBtn, exportBtn, file] : []
    const visible = () => rows.filter((r) => !r.row.hidden)
    let resetting = false
    const resetButton = (scope, list) => {
      const ids = list.filter(({ k }) => k.quota.plan !== "off").map(({ k }) => k.id)
      const button = confirmBtn(`重置${scope}额度（${ids.length}）`, async () => {
        resetting = true
        try {
          for (const id of ids) await keyApi(id, "reset", "POST")
        } finally {
          resetting = false
          if (currentUI === ui) syncSelection()
        }
      }, "mini danger")
      button.disabled = resetting || !ids.length
      button.title = ids.length ? "仅重置有额度限制的 Key，不清除历史用量" : "没有可重置额度的 Key"
      return button
    }
    const syncSelection = () => {
      const shown = visible()
      const selected = shown.filter((r) => r.pick.checked)
      all.disabled = !shown.length
      all.checked = shown.length > 0 && selected.length === shown.length
      all.indeterminate = selected.length > 0 && !all.checked
      batch.hidden = !selected.length
      // 勾选与筛选变化时重建二次确认，隐藏的行永远不进入操作范围。
      batch.replaceChildren(h("span", {}, `已选 ${selected.length} 个 Key`), resetButton("选中", selected),
        h("button", { class: "mini", onclick: () => { all.checked = false; all.onchange() } }, "取消选择"))
      const scoped = Object.keys(filters.keys).length > 0
      ui.menu = [...actions]
      if (rows.length && !selected.length) ui.menu.push(resetButton(scoped ? "筛选结果" : "全部", shown))
      if (currentUI === ui) drawMenu()
    }
    all.onchange = () => {
      for (const r of visible()) r.pick.checked = all.checked
      syncSelection()
    }
    for (const r of rows) r.pick.addEventListener("change", syncSelection)
    ui.states = optionsOf(d.keys.map((k) => k.state))
    ui.filter = (f) => {
      for (const { k, row, pick } of rows) {
        const anyModel = unrestricted(k.models)
        const anyAccount = unrestricted(k.accounts)
        row.hidden = !contains([k.name, k.id, k.note, k.preview].join(" "), f.q) ||
          Boolean(f.state && k.state !== f.state || f.plan && k.quota.plan !== f.plan ||
            f.access && k.access !== f.access || f.concurrency && (k.concurrency != null) !== (f.concurrency === "limited") ||
            f.route === "all" && !(anyModel && anyAccount) || f.route === "models" && anyModel || f.route === "accounts" && anyAccount)
        if (row.hidden) pick.checked = false
      }
      const shown = visible()
      count.textContent = shown.length === rows.length ? num(rows.length) : `${shown.length} / ${rows.length}`
      noMatch.hidden = !rows.length || shown.length > 0
      grid.hidden = !shown.length
      const other = Object.keys(f).some((k) => k !== "q") ? [] : d.other.filter((u) =>
        contains([u.id, u.name, u.id === "none" ? "未绑定网关 Key" : ""].join(" "), f.q))
      const used = [...shown.filter(({ k }) => k.usage).map(({ k }) => ({ ...k.usage, id: k.id, name: k.name })), ...other]
      usage.replaceChildren(used.length ? table(
        ["Key", "ID", "调用", "失败", "输入", "输出", "网关费用", "网关未定价调用"],
        used.map((u) => [u.id === "none" ? "未绑定网关 Key" : sensitive(u.name || "—"), sensitive(u.id),
          num(u.calls), num(u.errors), num(u.input), num(u.output), usd(u.cost), num(u.unpriced)]),
      ) : h("p", { class: "glass empty" }, "当前时段和筛选条件下没有用量。"))
      syncSelection()
    }
    return [
      heading, batch,
      d.manageError
        ? h("p", { class: "glass error" }, `读不到 Magpie 的 Key 列表：${d.manageError}。请检查插件选项中的 magpie 程序路径。下面的用量不受影响。`)
        : rows.length ? grid : h("p", { class: "glass" }, "Magpie 里还没有网关 Key，点右上角「+ 新建 Key」创建。"),
      noMatch, h("h3", {}, "用量", h("small", {}, "所选时段")), usage,
    ]
  },

  async overview(period, ui) {
    const d = await api(`/api/overview?${new URLSearchParams({ period, ...filters.overview })}`)
    ui.menu = [menuAction("导出分析数据（JSON）", () => exportJSON("overview", d))]
    const max = Math.max(1, ...d.categories.map((c) => c.tokens ?? 0))
    const top = d.models.toSorted((a, b) => b.calls - a.calls).slice(0, 5)
    return [
      h(
        "div",
        { class: "cards" },
        card("调用次数", d.totals.calls, int, "M4 19V9m5 10V4m6 15v-7m5 7V7"),
        card("失败请求", d.totals.errors, int, "M12 8v5m0 3h.01M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0"),
        card("估算费用", d.cost, usd, "M12 2v20m5-15H9a3 3 0 0 0 0 6h6a3 3 0 0 1 0 6H6", "自定价优先"),
        card("未定价调用", d.unpricedCalls, int, "M3 3h9l10 10-9 9L3 12zM8 8h.01", "默认放行，费用计 0"),
      ),
      h(
        "div",
        { class: "breakdown" },
        h("section", { class: "glass bars" },
          h("h3", {}, "Token 用量", h("small", {}, "按类别")),
          d.categories.map((c) =>
            h("div", { class: "row" }, h("span", {}, c.label), c.tokens === null ? h("small", {}, "magpie 未上报（未分类）") : [bar(c.tokens / max), h("b", {}, num(c.tokens))]),
          ),
        ),
        h("section", { class: "glass leaders" },
          h("h3", {}, "模型排行", h("small", {}, "按调用次数")),
          top.length ? top.map((m, i) =>
            h("div", { class: "leader" },
              h("span", {}, i + 1),
              providerMark(m.id.split("/")[0]),
              h("div", { class: "leader-name" }, h("b", { title: m.id }, m.id), h("small", {}, `输入 ${num(m.input)} · 输出 ${num(m.output)}`)),
              h("strong", {}, num(m.calls), h("small", {}, " 次")),
            )
          ) : h("p", { class: "empty" }, "这个时段暂无模型调用"),
        ),
      ),
      h("h3", {}, "模型明细", h("small", {}, num(d.models.length))),
      d.models.length ? table(
        ["模型", "调用", "失败", "输入", "输出", "其中推理", "缓存读", "缓存写", "估算费用", "计价", "未分类"],
        d.models.map((m) => [
          m.id,
          num(m.calls),
          num(m.errors),
          num(m.input),
          num(m.output),
          num(m.reasoning),
          num(m.cacheRead),
          num(m.cacheWrite),
          usd(m.cost),
          chip(SOURCE[m.source], m.source === "custom" || m.source === "magpie" ? "" : "warn"),
          m.unclassified.map((u) => `${u.kind}${u.tokens === null ? "" : ` ${num(u.tokens)}`}：${u.why}`).join("；") || "—",
        ]),
      ) : h("p", { class: "glass empty" }, "这个时段暂无模型明细"),
    ]
  },

  requests: (period, ui) => eventList(period, ui, false),
  errors: (period, ui) => eventList(period, ui, true),

  async accounts(period, ui) {
    const d = await api("/api/accounts")
    ui.providers = optionsOf(d.accounts.map((a) => a.provider))
    ui.kinds = optionsOf(d.accounts.map((a) => a.kind))
    const grid = h("div", { class: "accounts" })
    const empty = h("p", { class: "glass empty" }, d.accounts.length ? "没有匹配的认证文件。" : "Magpie 上还没有登录的订阅账号。")
    const count = h("small")
    const state = (a) => a.enabled == null ? "unknown" : a.enabled ? "on" : "off"
    for (const a of d.accounts) {
      grid.append(h("div", { class: a.error ? "glass account bad" : "glass account" },
        h("b", {}, a.name, " · ", sensitive(a.user || "—")),
        h("small", {}, [a.plan, a.kind, { on: "已启用", off: "未启用", unknown: "状态未知" }[state(a)],
          a.lastServedAt ? `最近使用 ${time(a.lastServedAt)}` : ""].filter(Boolean).join(" · ")),
        a.error ? h("p", { class: "error sensitive" }, a.error) : null,
        a.windows.map((w) => h("div", { class: "window" },
          h("span", {}, w.name), h("span", {}, w.display || (w.remaining === null ? "—" : `剩 ${w.remaining}`)),
          h("small", {}, w.resetsAt ? `${time(w.resetsAt)} 重置` : ""))),
      ))
    }
    ui.menu = [menuAction("仅看额度查询异常", () => applyFilters({ ...filters.accounts, health: "error" }))]
    ui.filter = (f) => {
      const hits = d.accounts.filter((a, i) => {
        const match = contains([a.name, a.provider, a.plan, a.user].join(" "), f.q) && (!f.provider || f.provider === a.provider) &&
          (!f.kind || f.kind === a.kind) && (!f.state || f.state === state(a)) && (!f.health || (f.health === "error") === Boolean(a.error))
        grid.children[i].hidden = !match
        return match
      })
      count.textContent = num(hits.length)
      empty.hidden = hits.length > 0
    }
    return [h("h3", {}, "认证文件", count), ...(d.statusError ? [h("p", { class: "error" }, "账号状态读取失败：" + d.statusError)] : []), grid, empty]
  },

  async providers(period, ui) {
    const d = await api(`/api/providers?period=${period}`)
    const count = h("small")
    const empty = h("p", { class: "glass empty" }, d.providers.length ? "没有匹配的供应商。" : "Magpie 中暂无供应商。")
    const modelName = (id) => id.slice(id.indexOf("/") + 1)
    ui.models = optionsOf(d.providers.flatMap((p) => (p.modelIds || []).map(modelName)))
    const grid = h("div", { class: "providers" }, d.providers.map((p) =>
      h("article", { class: "glass provider" },
        h("div", { class: "provider-heading" },
          providerMark(p.id, p),
          h("div", {}, h("b", {}, p.name), h("small", {}, p.id)),
          h("span", { class: p.enabled ? "enabled" : "inactive" }, p.enabled ? [icon("M5 12l4 4L19 6"), `已启用 ${num(p.enabled)}`] : "未启用"),
        ),
        h("div", { class: "provider-meta" }, `订阅账号 ${num(p.accounts)} · API Key ${num(p.keys)} · 模型 ${num(p.models)}`),
        h("dl", {}, [["调用", num(p.calls)], ["失败", num(p.errors)], ["网关费用", usd(p.cost)], ["网关未定价", num(p.unpriced)]].map(
          ([label, value]) => h("div", {}, h("dt", {}, label), h("dd", {}, value)),
        )),
        providerTester(p),
      )
    ))
    ui.menu = [menuAction("仅看有失败的供应商", () => applyFilters({ ...filters.providers, usage: "failed" }))]
    ui.filter = (f) => {
      let hits = 0
      d.providers.forEach((p, i) => {
        const card = grid.children[i]
        const type = p.keys ? (p.accounts ? "mixed" : "key") : p.accounts ? "account" : "none"
        const result = card.querySelector(".verdict-head")?.dataset.kind || "pending"
        const match = contains([p.name, p.id].join(" "), f.q) && (!f.state || Boolean(p.enabled) === (f.state === "on")) &&
          (!f.type || f.type === type) && (!f.model || p.modelIds?.some((id) => modelName(id) === f.model)) &&
          (!f.usage || (f.usage === "failed" ? p.errors > 0 : (p.calls > 0) === (f.usage === "used"))) &&
          (!f.verdict || result === f.verdict)
        card.hidden = !match
        if (match) hits++
      })
      count.textContent = num(hits)
      empty.hidden = hits > 0
    }
    return [
      h("h3", {}, "供应商", count),
      h("p", { class: "hint" }, "每次测试发送 3 个生成请求并消耗模型额度。慢模型最多等待 4 分钟；回答不足时可只补测缺少的份数。"),
      grid, empty,
    ]
  },

  async settings(_period, ui) {
    const [d, models] = await Promise.all([
      api("/api/settings"),
      // magpie 没开时读不到模型列表，价格表照样能改，模型名手填
      api("/api/models").then((r) => r.models, (e) => e),
    ])
    if (models instanceof PanelSessionExpired) throw models
    const body = h("tbody")
    const addRow = (model = "", price = {}) => {
      const name = h("input", { list: "mitok-models", placeholder: "选择或输入模型", "aria-label": "模型" })
      name.value = model
      const nums = d.priceFields.map((f) => {
        const el = h("input", { type: "number", min: "0", step: "any", placeholder: PRICE_HINT[f], "aria-label": PRICE_LABEL[f] })
        el.dataset.field = f
        if (price[f] !== undefined) el.value = price[f]
        return el
      })
      const remove = h("button", { onclick: () => {
        ui.edited = true
        row.remove()
      } }, "移除")
      const row = h("tr", {}, h("td", {}, name), nums.map((el) => h("td", {}, el)), h("td", {}, remove))
      body.append(row)
      return name
    }
    const fill = (prices) => {
      body.replaceChildren()
      for (const [m, p] of Object.entries(prices)) addRow(m, p)
      if (!body.rows.length) addRow()
    }
    fill(d.prices)
    // 没填模型名的行跳过；数字留空就不写这个字段，按默认处理
    const collect = () => {
      const prices = {}
      for (const row of body.rows) {
        const [name, ...nums] = row.querySelectorAll("input")
        if (!name.value.trim()) continue
        prices[name.value.trim()] = Object.fromEntries(nums.filter((el) => el.value !== "").map((el) => [el.dataset.field, Number(el.value)]))
      }
      return prices
    }
    const status = h("span", { class: "hint" })
    const save = async () => {
      try {
        const r = await api("/api/settings", { method: "PUT", body: JSON.stringify({ prices: collect() }) })
        fill(r.prices)
        ui.edited = false
        status.textContent = "已保存"
      } catch (e) {
        status.textContent = `保存失败：${e.message}`
      }
    }
    return [
      table(["项目", "值"], [
        ["magpie 网关", d.gateway],
        ["网关 Key", d.gatewayKey ? sensitive(d.gatewayKey) : "未设置（本机网关不需要）"],
        ["面板端口", d.port],
        ["未定价模型", "默认放行：费用计 0，标「未定价」"],
      ]),
      h("p", { class: "hint" }, `网关地址、网关 Key 和端口在插件选项里改，例如 magpie plugin options mitok '{"port":3516,"gateway":"http://127.0.0.1:3425","gatewayKey":"<只读网关 Key>"}'，改完 magpie plugin off mitok 再 on。`),
      h("h3", {}, "自定价（美元 / 百万 token）"),
      h("p", { class: "hint" }, "模型从 magpie 的模型列表里选（也可以手填），再填每百万 token 的美元价。输入、输出必填，其余留空按框里提示的默认处理。自定价优先于 magpie 计价。"),
      models instanceof Error
        ? h("p", { class: "error" }, `读不到 magpie 的模型列表：${models.message}；模型名可以手填。`)
        : h("datalist", { id: "mitok-models" }, models.map((m) => h("option", { value: m.id }, m.name === m.id ? "" : m.name))),
      h("div", { class: "glass scroll prices" }, h("table", {}, h("thead", {}, h("tr", {}, ["模型", ...d.priceFields.map((f) => PRICE_LABEL[f]), ""].map((x) => h("th", {}, x)))), body)),
      d.canSave
        ? h("p", {}, h("button", { onclick: () => addRow().focus() }, "添加模型"), " ", h("button", { class: "primary", onclick: save }, "保存价格表"), " ", status)
        : h("p", { class: "error" }, "magpie 没有给插件数据目录，价格表存不了。"),
    ]
  },
}

const TABS = [
  ["keys", "API Key", "M15 8a5 5 0 1 1-10 0 5 5 0 0 1 10 0M13.5 11.5 22 20m-4-4 3-3m-6 0 2-2"],
  ["overview", "分析", "M4 18v-7m5 7V4m6 14V8m5 10v-5"],
  ["requests", "请求事件", "M3 6h16l-3-3m5 15H5l3 3M3 12h18"],
  ["errors", "错误事件", "M10.3 4a2 2 0 0 1 3.4 0l8 14A2 2 0 0 1 20 21H4a2 2 0 0 1-1.7-3ZM12 9v4m0 4h.01"],
  ["accounts", "认证文件", "M5 4h8l5 5v5M13 4v6h5M5 4v16h7m2-3 2.5 2.5L22 14M8 9h1m-1 4h4"],
  ["providers", "AI 供应商", "M8 3v5m8-5v5M5 8h14v3a7 7 0 0 1-14 0ZM12 18v4"],
  ["settings", "设置", "M3 6h3m4 0h11M3 18h11m4 0h3M10 6a2 2 0 1 1-4 0 2 2 0 0 1 4 0M18 18a2 2 0 1 1-4 0 2 2 0 0 1 4 0"],
]

// 沙盒重载时会丢失 history.state。片段只带视图选项，不带口令、筛选或表单内容。
const reconnecting = () => location.hash.startsWith("#mitok=")
function reconnect() {
  const state = new URLSearchParams({ mitok: tab, period, auto: auto.value, masked: privacy.getAttribute("aria-pressed") })
  history.replaceState(null, "", "#" + state)
  location.reload()
}

// API Key 等页面即使关闭了数据刷新，也要能发现服务交接。只在空闲时换页取新口令。
view.addEventListener("input", (event) => {
  if (tab === "settings" || (tab === "keys" && event.target.type !== "checkbox")) currentUI.edited = true
})
let checkingSession = false
async function checkSession() {
  const mine = seq
  const idle = () => mine === seq && !document.hidden && !reloadEl.classList.contains("spin") &&
    !refreshBlocked() && (!reconnecting() || currentUI.offline)
  if (checkingSession || !idle()) return
  checkingSession = true
  try {
    await api("/api/session", { signal: AbortSignal.timeout(3000) })
  } catch (e) {
    // 服务未接手或其他错误时保留原页面；只有专用 401 才允许自动重载一次。
    if (e instanceof PanelSessionExpired && !reconnecting() && idle()) reconnect()
    return
  } finally {
    checkingSession = false
  }
  if (currentUI.offline && idle()) render({ recovering: true })
}
setInterval(checkSession, 15000)
document.addEventListener("visibilitychange", checkSession)

async function render({ keepFilters = false, recovering = false } = {}) {
  const mine = ++seq
  const ui = {}
  clearTimeout(refreshTimer)
  onScreen.disconnect()
  pendingVerdicts.clear()
  if (!keepFilters) closeFilters()
  pageMenu.open = false
  pageMenu.hidden = true
  if (!keepFilters) filterChips.hidden = filterAdd.disabled = true
  filterAdd.hidden = tab === "settings"
  auto.hidden = tab === "keys" || tab === "settings"
  for (const button of tabsEl.children) {
    const active = button.dataset.tab === tab
    button.setAttribute("aria-selected", String(active))
    button.tabIndex = active ? 0 : -1
    if (active) document.getElementById("section").textContent = button.textContent
  }
  for (const button of periodEl.children) button.setAttribute("aria-pressed", String(button.dataset.period === period))
  periodEl.hidden = tab === "accounts" || tab === "settings"
  view.replaceChildren(...skeleton())
  reloadEl.classList.add("spin")
  try {
    const nodes = await PAGES[tab](period, ui)
    if (mine !== seq) return
    view.replaceChildren(...nodes)
    ui.filter?.(filters[tab])
    currentUI = ui
    drawMenu()
    if (reconnecting()) history.replaceState(null, "", location.href.split("#")[0])
  } catch (e) {
    if (mine !== seq) return
    currentUI = {}
    if (e instanceof PanelOffline) {
      currentUI.offline = true
      view.replaceChildren(h("p", { class: "glass", role: "status" }, "面板服务暂时断开，正在重新连接… ",
        h("button", { class: "mini", onclick: () => render() }, "立即重试")))
      // 服务每秒尝试接手一次；首次断开后尽快探测，之后沿用常规检查间隔。
      if (!recovering) setTimeout(() => { if (mine === seq) checkSession() }, 1500)
      return
    }
    // 只有页面读取失败时自动重载一次，写操作和模型检测不重放。
    if (e instanceof PanelSessionExpired) {
      if (reconnecting()) {
        view.replaceChildren(h("p", { class: "glass", role: "alert" }, "暂时未能恢复面板连接。 ",
          h("button", { class: "mini primary", onclick: reconnect }, "重新连接")))
      } else {
        view.replaceChildren(h("p", { class: "glass", role: "status" }, "面板已更新，正在重新连接…"))
        reconnect()
      }
      return
    }
    view.replaceChildren(h("p", { class: "glass error" }, `读取失败：${e.message}`))
  } finally {
    if (mine === seq) {
      reloadEl.classList.remove("spin")
      filterAdd.disabled = !currentUI.filter && !keyPages.includes(tab)
      drawChips()
      scheduleRefresh()
    }
  }
}

for (const [id, label, glyph] of TABS) {
  const button = h("button", { role: "tab", "data-tab": id, "aria-controls": "view" }, icon(glyph), label)
  button.addEventListener("click", () => {
    if (tab === id) return
    tab = id
    button.scrollIntoView({ block: "nearest", inline: "nearest" })
    render()
  })
  tabsEl.append(button)
}
tabsEl.addEventListener("keydown", (event) => {
  const buttons = [...tabsEl.children]
  const index = buttons.indexOf(event.target)
  const next = { ArrowLeft: (index + buttons.length - 1) % buttons.length, ArrowRight: (index + 1) % buttons.length, Home: 0, End: buttons.length - 1 }[event.key]
  if (next === undefined) return
  event.preventDefault()
  buttons[next].focus()
  buttons[next].click()
})
for (const button of periodEl.children) {
  button.addEventListener("click", () => {
    if (period === button.dataset.period) return
    period = button.dataset.period
    render()
  })
}
reloadEl.addEventListener("click", () => reconnecting() ? reconnect() : render())
if (reconnecting()) {
  const resume = new URLSearchParams(location.hash.slice(1))
  if (TABS.some(([id]) => id === resume.get("mitok"))) tab = resume.get("mitok")
  if (["today", "7d", "30d"].includes(resume.get("period"))) period = resume.get("period")
  auto.value = resume.get("auto") || "0"
  auto.classList.toggle("active", auto.value !== "0")
  if (resume.get("masked") === "true") privacy.click()
}
render()
