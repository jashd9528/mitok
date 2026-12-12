// mitok 面板前端：数据都走同源 /api/*，带页面里的口令认证；上游给的文本一律按纯文本渲染。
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

async function api(url, init = {}) {
  const res = await fetch(url, { ...init, headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" } })
  const body = await res.json()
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
  r.account || "—",
  modelCell(r),
  chip(r.status, r.status >= 400 ? "bad" : ""),
  `${num(r.ms)} ms`,
  `${num(r.input)} / ${num(r.output)}`,
  `${num(r.cacheRead)} / ${num(r.cacheWrite)}`,
  r.priced ? usd(r.cost) : chip("未定价", "warn"),
]

// 明细类页面：先读一页，「加载更多」接着往后读
async function pagedList(head, load) {
  const body = h("tbody")
  const info = h("p", { class: "hint" })
  const more = h("button", { class: "more" }, "加载更多")
  let offset = 0
  const next = async () => {
    const page = await load(offset)
    body.append(...page.rows.map(tr))
    offset = page.offset
    info.textContent = page.info
    more.hidden = page.done
  }
  more.addEventListener("click", () => next().catch(showError))
  await next()
  return [info, table(head, [], body), more]
}

// 只有校准后独占首位才放烟花。指纹只能比较参考库内的候选。
const OUTCOME = { match: "ok", likely: "unsure", uncertain: "unsure", family: "off", mismatch: "off", unlisted: "unsure", inconclusive: "unsure" }
const pct = (p) => (p >= 0.9995 ? "≈100%" : p >= 0.001 ? `${(p * 100).toFixed(1)}%` : "<0.1%")

function fireworks(anchor, bursts) {
  if (calm.matches) return
  const r = anchor.getBoundingClientRect()
  const fx = h("div", { class: "fx", "aria-hidden": "true" })
  for (let b = 0; b < bursts; b++) {
    const x = r.left + r.width / 2 + (b - (bursts - 1) / 2) * 110 + (Math.random() - 0.5) * 40
    const y = Math.max(70, r.top - 120 - Math.random() * 80)
    const hue = Math.floor(Math.random() * 360)
    const launch = b * 0.3
    const up = 0.45
    const d = `${launch + up}s`
    const rocket = h("s")
    setVars(rocket, { "--x": `${x}px`, "--y0": `${r.top}px`, "--rise": `${y - r.top}px`, "--c": `hsl(${hue} 95% 70%)`, "--d0": `${launch}s`, "--up": `${up}s` })
    const ring = h("b")
    setVars(ring, { "--x": `${x}px`, "--y": `${y}px`, "--c": `hsl(${hue} 95% 70%)`, "--d": d })
    fx.append(rocket, ring)
    for (let i = 0; i < 30; i++) {
      const a = (i / 30) * Math.PI * 2 + Math.random() * 0.2
      const dist = 60 + Math.random() * 55
      const spark = h("i")
      setVars(spark, {
        "--x": `${x}px`,
        "--y": `${y}px`,
        "--dx": `${Math.cos(a) * dist}px`,
        "--dy": `${Math.sin(a) * dist}px`,
        "--c": `hsl(${hue + Math.random() * 60 - 30} 95% ${60 + Math.random() * 20}%)`,
        "--d": d,
      })
      fx.append(spark)
    }
  }
  document.body.append(fx)
  setTimeout(() => fx.remove(), 3200)
  return fx
}

// 所填模型名拆成一个个字，各自往下掉、转一下、变淡
const shards = (text) =>
  [...text].map((ch) => {
    const s = h("span", { class: "shard" }, ch === " " ? "\u00a0" : ch)
    setVars(s, { "--dx": `${(Math.random() - 0.5) * 24}px`, "--dy": `${14 + Math.random() * 22}px`, "--rot": `${(Math.random() - 0.5) * 80}deg` })
    return s
  })

function showVerdict(item, out, model, r) {
  const kind = OUTCOME[r.kind]
  const head = h("div", { class: "verdict-head" })
  if (kind === "ok") {
    head.append(chip(r.label), h("span", {}, r.text))
  } else if (kind === "off") {
    head.append(chip(r.label, "bad"), h("span", { class: "claimed" }, shards(model)), h("b", { class: "actual" }, `指纹最接近：${r.top}`))
    item.classList.remove("glitch")
    void item.offsetWidth
    item.classList.add("glitch")
  } else {
    head.append(h("span", { class: "huh" }, "?"), chip(r.label, "warn"))
  }
  item.classList.add(kind)
  out.replaceChildren(
    h("small", {}, `检测模型：${model}`),
    head,
    ...(kind === "ok" ? [] : [h("small", {}, r.text)]),
    ...r.ranking.map((x, i) => h("div", { class: "rank" }, h("span", { title: x.model }, `${i + 1}. ${x.model}`), x.probability === null ? null : [bar(x.probability), h("small", {}, pct(x.probability))])),
    h("small", { class: "hint" }, `有效回答 ${r.used} 份 · 用时 ${(r.elapsedMs / 1000).toFixed(1)}s · ${r.probability === null ? "未校准，建议复检" : `首位候选置信度 ${pct(r.probability)}`} · 参考库内排序，不是身份证明`),
  )
  out.hidden = false
}

// 每张卡片独立获取与检测模型，结果在操作区下方展开。
function providerTester(p) {
  const fetchBtn = h("button", { class: "mini" }, "获取模型")
  const pick = h("select", { "aria-label": `${p.name} 的模型` })
  const testBtn = h("button", { class: "mini primary" }, "测试")
  pick.hidden = testBtn.hidden = true
  const out = h("div", { class: "verdict", "aria-live": "polite" })
  const item = h("div", { class: "tester" }, out)
  let fx
  const clear = () => {
    fx?.remove()
    item.classList.remove("ok", "off", "unsure", "glitch")
    out.replaceChildren()
    item.hidden = true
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
  // 每步都要几秒到一分钟，期间三个控件都锁住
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
      pick.replaceChildren(...models.map((m) => h("option", { value: m.id }, m.name === m.id ? m.id : `${m.name}（${m.id}）`)))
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
  testBtn.addEventListener("click", async () => {
    const model = pick.value
    const started = Date.now()
    hold(true)
    testBtn.classList.add("busy")
    testBtn.textContent = "检测中"
    const tick = setInterval(() => (testBtn.textContent = `检测中 ${Math.round((Date.now() - started) / 1000)}s`), 1000)
    say(h("p", { class: "hint" }, `正在对 ${model} 跑指纹检测：3 个生成请求，约半分钟到一分钟。`))
    try {
      const result = await api("/api/detect", { method: "POST", body: JSON.stringify({ model }) })
      if (!item.isConnected || pick.value !== model) return
      showVerdict(item, out, model, result)
      if (result.kind === "match") fx = fireworks(testBtn, 3)
    } catch (e) {
      say(h("p", { class: "error" }, `检测失败：${e.message}`))
    } finally {
      clearInterval(tick)
      hold(false)
      testBtn.classList.remove("busy")
      testBtn.textContent = "测试"
    }
  })
  return [h("div", { class: "provider-tools" }, fetchBtn, pick, testBtn), item]
}

// —— API Key 页：管理操作都调本机 magpie gateway-key 命令行，每条要几秒 ——
const PLAN_LABEL = { off: "不限制", day: "每日", week: "每周", month: "每月" }
const CONCURRENCY = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]
const keyView = { filter: "", hide: false } // 筛选词和「隐藏预览」跨刷新保留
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
  const name = h("input", { maxlength: "64", placeholder: "不含空格，如 team-a", "aria-label": "名称" })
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
      const out = h("input", { readonly: "", "aria-label": "完整 Key" })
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

// 「⋯」菜单点外面收起
document.addEventListener("click", (e) => {
  for (const m of document.querySelectorAll("details.menu[open]")) if (!m.contains(e.target)) m.open = false
})

// 排行与供应商使用同一个本地字标，不向外部图标服务发送模型或供应商 ID。
function providerMark(id) {
  const initial = Array.from(id)[0] || "·"
  return h("span", { class: "provider-icon", "data-brand": id.toLowerCase(), "aria-hidden": "true" }, initial.toUpperCase())
}

const PAGES = {
  async keys(period) {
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
      const preview = h("code")
      const note = h("small", { class: "note" }, k.note)
      note.hidden = !k.note
      const copyId = h("button", { class: "mini", title: "复制 ID", onclick: () => copy(k.id, copyId) }, k.id)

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
      const accounts = h("input", { placeholder: "全部，或 供应商/账号", "aria-label": "可用账号" })
      const fields = { models, accounts }
      for (const [name, input] of Object.entries(fields)) {
        input.defaultValue = unrestricted(k[name]) ? "" : k[name]
        // 表格里的未知格式或截断文本只展示，不能当作空列表写回。
        input.readOnly = input.defaultValue !== "" && !input.defaultValue.split(/,\s*/).every(
          (v) => /^(?!-)(?!.*\.\.\.)[\w./*:@!+\[\]-]+$/.test(v),
        )
        if (input.readOnly) input.title = "无法解析此规则，请在 Magpie 中修改"
      }
      const routeView = h("div", { class: "route" }, h("small", {}, `模型：${shown(k.models)}`), h("small", {}, `账号：${shown(k.accounts)}`))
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

      const noteIn = h("input", { maxlength: "200", placeholder: "备注（200 字内）", "aria-label": "备注" })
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
        h("div", { class: "keycell" }, h("b", {}, k.name), preview, copyId, note, noteBox),
        h("div", { class: "inline" }, plan, tokens, cost, savePlan, k.quota.plan === "custom" ? h("small", {}, k.limit) : null),
        h("div", { class: "inline" }, routeView, routeEdit, routeBtns),
        h("div", { class: "inline" }, conc, concN),
        quotaCell(k.quota, k.limit),
        [chip(k.state, /disabled|revoked|expired|exhausted|blocked|paused/i.test(k.state) ? "bad" : ""), k.access && k.access !== "-" ? chip(k.access, "dim") : null],
        h(
          "div",
          { class: "inline" },
          confirmBtn("重置", () => keyApi(k.id, "reset", "POST")),
          d.canNote ? h("button", { class: "mini", onclick: toggleNote }, "备注") : null,
          confirmBtn("删除", () => keyApi(k.id, "", "DELETE"), "mini danger"),
        ),
      ]
      return { k, pick, preview, row: h("tr", {}, cells.map((c) => h("td", {}, c))) }
    })

    // 筛选（名称 / ID / 备注）和隐藏预览都在本地做，不重读
    const filterIn = h("input", { type: "search", placeholder: "名称 / ID / 备注", "aria-label": "筛选" })
    filterIn.value = keyView.filter
    filterIn.hidden = !keyView.filter
    const applyView = () => {
      const q = keyView.filter.trim().toLowerCase()
      for (const r of rows) {
        r.row.hidden = Boolean(q) && ![r.k.name, r.k.id, r.k.note].some((s) => s.toLowerCase().includes(q))
        r.preview.textContent = keyView.hide ? "••••••••" : r.k.preview
      }
      syncSelection()
    }
    filterIn.addEventListener("input", () => {
      keyView.filter = filterIn.value
      applyView()
    })
    const filterBtn = h(
      "button",
      {
        onclick: () => {
          if (filterIn.hidden || filterIn.value) {
            filterIn.hidden = false
            filterIn.focus()
          } else filterIn.hidden = true
        },
      },
      "+ 筛选",
    )
    const eyeIcon = () => icon(...EYE_ICON, ...(keyView.hide ? ["M4 4l16 16"] : []))
    const eye = h(
      "button",
      {
        class: "icon-btn",
        title: "显示 / 隐藏 Key 预览",
        "aria-label": "显示 / 隐藏 Key 预览",
        onclick: () => {
          keyView.hide = !keyView.hide
          eye.replaceChildren(eyeIcon())
          applyView()
        },
      },
      eyeIcon(),
    )

    // ⋯ 菜单：导入备注、重置可见范围内的额度。
    const file = h("input", { type: "file", accept: ".json,application/json" })
    file.hidden = true
    const importBtn = h("button", { onclick: () => file.click() }, "导入备注")
    file.addEventListener("change", () => {
      const f = file.files[0]
      if (f) busy(importBtn, async () => api("/api/notes", { method: "POST", body: JSON.stringify({ notes: JSON.parse(await f.text()) }) }))
    })
    const pop = h("div", { class: "glass pop" })
    const syncSelection = () => {
      const visible = rows.filter((r) => !r.row.hidden)
      const selected = visible.filter((r) => r.pick.checked)
      all.disabled = !visible.length
      all.checked = visible.length > 0 && selected.length === visible.length
      all.indeterminate = selected.length > 0 && !all.checked
      // 筛选或勾选改变时重建确认按钮，第二次点击只作用于第一次提示的那一批。
      const targets = selected.length ? selected : visible
      const scope = selected.length ? "选中" : keyView.filter.trim() ? "筛选结果" : "全部"
      const reset = confirmBtn(`重置${scope}（${targets.length}）`, async () => {
        for (const r of targets) await keyApi(r.k.id, "reset", "POST")
      }, "")
      reset.disabled = !targets.length
      pop.replaceChildren(...(d.canNote ? [importBtn] : []), reset)
    }
    const menu = h("details", { class: "menu" }, h("summary", { title: "更多", "aria-label": "更多" }, "⋯"), pop, file)

    const toolbar = h(
      "div",
      { class: "glass toolbar" },
      filterBtn,
      filterIn,
      h("span", { class: "grow" }),
      eye,
      menu,
      d.manageError ? null : h("button", { class: "primary", onclick: newKeyDialog }, "+ 新建 Key"),
    )
    const all = h("input", {
      type: "checkbox",
      "aria-label": "全选",
      onchange: () => {
        for (const r of rows) if (!r.row.hidden) r.pick.checked = all.checked
        syncSelection()
      },
    })
    for (const r of rows) r.pick.addEventListener("change", syncSelection)
    const body = h("tbody", {}, rows.map((r) => r.row))
    applyView()
    const grid = table([all, "#", "API Key", "订阅计划", "路由规则", "并发限制", "订阅额度", "状态", "操作"], [], body)
    grid.classList.add("keys")
    const used = [...d.keys.filter((k) => k.usage).map((k) => ({ ...k.usage, id: k.id, name: k.name })), ...d.other]
    return [
      toolbar,
      d.manageError
        ? h("p", { class: "glass error" }, `读不到 magpie 的 Key 列表：${d.manageError}。如果是找不到 magpie 命令，把插件选项 magpie 设成 magpie 程序的完整路径，再重载插件。下面的用量不受影响。`)
        : rows.length
          ? grid
          : h("p", { class: "glass" }, "magpie 里还没有网关 Key，点右上角「+ 新建 Key」创建。"),
      h("h3", {}, "用量（所选时段）"),
      used.length
        ? table(
            ["Key", "ID", "调用", "失败", "输入", "输出", "网关费用", "网关未定价调用"],
            used.map((u) => [u.name || "—", u.id, num(u.calls), num(u.errors), num(u.input), num(u.output), usd(u.cost), num(u.unpriced)]),
          )
        : h("p", { class: "glass" }, "这段时间没有按网关 Key 记下的调用。"),
    ]
  },

  async overview(period) {
    const d = await api(`/api/overview?period=${period}`)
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

  requests: (period) =>
    pagedList(REQUEST_HEAD, async (offset) => {
      const d = await api(`/api/requests?period=${period}&offset=${offset}&limit=100`)
      const end = offset + d.rows.length
      return { rows: d.rows.map(requestCells), offset: end, done: end >= d.total || !d.rows.length, info: `共 ${num(d.total)} 条，已显示 ${num(end)} 条` }
    }),

  errors(period) {
    let found = 0
    return pagedList(["错误类型", "说明", ...REQUEST_HEAD], async (offset) => {
      const d = await api(`/api/errors?period=${period}&offset=${offset}`)
      found += d.rows.length
      return {
        rows: d.rows.map((r) => [chip(r.errType || "—", "bad"), r.err || "—", ...requestCells(r)]),
        offset: d.scanned,
        done: d.scanned >= d.total,
        info: `已扫描 ${num(d.scanned)} / ${num(d.total)} 条请求，找到 ${num(found)} 条失败`,
      }
    })
  },

  async accounts() {
    const d = await api("/api/accounts")
    if (!d.accounts.length) return [h("p", { class: "glass" }, "magpie 上还没有登录的订阅账号。")]
    return [
      h(
        "div",
        { class: "accounts" },
        d.accounts.map((a) =>
          h(
            "div",
            { class: a.error ? "glass account bad" : "glass account" },
            h("b", {}, `${a.name} · ${a.user || "—"}`),
            h("small", {}, [a.plan, a.kind, a.lastServedAt ? `最近使用 ${time(a.lastServedAt)}` : ""].filter(Boolean).join(" · ")),
            a.error ? h("p", { class: "error" }, a.error) : null,
            a.windows.map((w) =>
              h(
                "div",
                { class: "window" },
                h("span", {}, w.name),
                h("span", {}, w.display || (w.remaining === null ? "—" : `剩 ${w.remaining}`)),
                h("small", {}, w.resetsAt ? `${time(w.resetsAt)} 重置` : ""),
              ),
            ),
          ),
        ),
      ),
    ]
  },

  async providers(period) {
    const d = await api(`/api/providers?period=${period}`)
    return [
      h("h3", {}, "供应商", h("small", {}, num(d.providers.length))),
      h("p", { class: "hint" }, "从 magpie 获取模型后可测试指纹。每次测试会发送 3 个生成请求，约需 30–60 秒，并消耗少量模型额度。"),
      d.providers.length ? h("div", { class: "providers" }, d.providers.map((p) =>
        h("article", { class: "glass provider" },
          h("div", { class: "provider-heading" },
            providerMark(p.id),
            h("div", {}, h("b", {}, p.name), h("small", {}, p.id)),
            h("span", { class: p.enabled ? "enabled" : "inactive" }, p.enabled ? [icon("M5 12l4 4L19 6"), `已启用 ${num(p.enabled)}`] : "未启用"),
          ),
          h("div", { class: "provider-meta" }, `订阅账号 ${num(p.accounts)} · API Key ${num(p.keys)} · 模型 ${num(p.models)}`),
          h("dl", {}, [["调用", num(p.calls)], ["失败", num(p.errors)], ["网关费用", usd(p.cost)], ["网关未定价", num(p.unpriced)]].map(
            ([label, value]) => h("div", {}, h("dt", {}, label), h("dd", {}, value)),
          )),
          providerTester(p),
        )
      )) : h("p", { class: "glass empty" }, "magpie 中暂无供应商。"),
    ]
  },

  async settings() {
    const [d, models] = await Promise.all([
      api("/api/settings"),
      // magpie 没开时读不到模型列表，价格表照样能改，模型名手填
      api("/api/models").then((r) => r.models, (e) => e),
    ])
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
      const row = h("tr", {}, h("td", {}, name), nums.map((el) => h("td", {}, el)), h("td", {}, h("button", { onclick: () => row.remove() }, "移除")))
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
        status.textContent = "已保存"
      } catch (e) {
        status.textContent = `保存失败：${e.message}`
      }
    }
    return [
      table(["项目", "值"], [
        ["magpie 网关", d.gateway],
        ["网关 Key", d.gatewayKey || "未设置（本机网关不需要）"],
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

async function render() {
  for (const fx of document.querySelectorAll(".fx")) fx.remove()
  const mine = ++seq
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
    const nodes = await PAGES[tab](period)
    if (mine !== seq) return
    view.replaceChildren(...nodes)
  } catch (e) {
    if (mine === seq) view.replaceChildren(h("p", { class: "glass error" }, `读取失败：${e.message}`))
  } finally {
    if (mine === seq) reloadEl.classList.remove("spin")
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
reloadEl.addEventListener("click", render)
render()
