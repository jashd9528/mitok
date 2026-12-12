// 测试用的假 magpie 命令行：只实现面板用到的 gateway-key 子命令；状态和收到的参数记在 FAKE_MAGPIE_STATE 指向的文件里
import fs from "node:fs"

const file = process.env.FAKE_MAGPIE_STATE
const state = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : { keys: [], calls: [] }
const [cmd, id, ...rest] = process.argv.slice(3)
state.calls.push(process.argv.slice(3))
const key = state.keys.find((k) => k.id === id)
const save = () => fs.writeFileSync(file, JSON.stringify(state))
const flag = (name) => (rest.includes(name) ? rest[rest.indexOf(name) + 1] : undefined)

if (!["list", "add"].includes(cmd) && !key) {
  save()
  process.stderr.write(`magpie: no gateway key ${id}\n`)
  process.exit(1)
}
if (state.failNext === cmd && !(cmd === "limit" && rest[0] === "off")) {
  delete state.failNext
  save()
  process.stderr.write("magpie: rejected change\n")
  process.exit(1)
}
switch (cmd) {
  case "list": {
    const head = ["ID", "NAME", "STATE", "GATEWAY KEY", "LIMIT", "MODELS", "ACCOUNTS", "ACCESS"]
    const rows = [head, ...state.keys.map((k) => [k.id, k.name, "enabled", `sk-magpie-key-…${k.id.slice(-6)}`, k.limit ?? "-", k.models ?? "all", k.accounts ?? "all", k.access])]
    const width = head.map((_, i) => Math.max(...rows.map((r) => r[i].length)))
    console.log(rows.map((r) => r.map((c, i) => c.padEnd(width[i])).join("  ").trimEnd()).join("\n"))
    break
  }
  case "add":
    state.keys.push({ id: String(state.keys.length + 1).padStart(24, "0"), name: id, access: rest.includes("--read-only") ? "read-only" : "full" })
    console.log(`sk-magpie-key-${"x".repeat(40)}`)
    break
  case "remove":
    state.keys = state.keys.filter((k) => k !== key)
    break
  case "limit":
    if (rest[0] === "off") delete key.limit
    if (["day", "week", "month", "add"].includes(rest[0])) {
      const tokens = flag("--tokens")
      const cost = flag("--cost")
      key.limit = [tokens && `0/${tokens} tokens`, cost && `$0.00/$${Number(cost).toFixed(2)}`, `per ${rest[0] === "add" ? rest[1] : rest[0]}`].filter(Boolean).join(" ")
    }
    break
  case "concurrency":
    if (rest[0] === "off") delete key.concurrency
    else if (rest[0]) key.concurrency = Number(rest[0])
    console.log(key.concurrency ? `${key.name}: at most ${key.concurrency} requests at once, the rest wait their turn` : `${key.name}: no concurrency limit`)
    break
  case "models":
  case "accounts":
    key[cmd] = rest.join(",")
}
save()
