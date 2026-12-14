// 定位并以无头模式调用上游 Dubias 检测器（npm 包 lmfpd）。
// 不直接 import "lmfpd"：magpie 以文件夹加载插件、没有 node_modules 时，Bun 会尝试在线自动安装依赖并卡住加载。
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { randomUUID } from "node:crypto"
import { spawn } from "node:child_process"

const API = { chat: "chatcompletion", anthropic: "message", responses: "responses" }

// 从 startDir 向上查找 node_modules/lmfpd（兼容依赖被提升到上层目录）
export function findLmfpd(startDir) {
  for (let dir = startDir; ; dir = path.dirname(dir)) {
    const root = path.join(dir, "node_modules", "lmfpd")
    if (fs.existsSync(path.join(root, "bin", "fpd.js"))) {
      const readJson = (name) => JSON.parse(fs.readFileSync(path.join(root, name), "utf8"))
      const { version } = readJson("package.json")
      // 随包参考库的生成时间与模型数，用来和在线更新的缓存比新旧
      const { built_at, models } = readJson(path.join("data", "unified_bank.json"))
      return { bin: path.join(root, "bin", "fpd.js"), version, builtAt: built_at, models: models.length }
    }
    if (path.dirname(dir) === dir) return null
  }
}

// 跑一次检测。返回 {ok:true, data, elapsedMs} 或 {ok:false, error, timedOut?, elapsedMs}
export function runDetection({ bin, bank, baseUrl, apiKey, model, protocol, rounds, deadlineMs, jsonTimeoutSec, count = 3 }) {
  const args = [
    "-b", baseUrl, "-m", model, "-a", API[protocol], "-n", String(rounds),
    "--count", String(count),
    // 面板按完整 JSON 响应限时，避免 SSE 心跳解除单份超时。check 工具仍用原来的流式预算。
    ...(jsonTimeoutSec ? ["--no-stream", "--timeout", String(jsonTimeoutSec)] : ["--timeout", "40"]),
  ]
  return runCli({ bin, bank, args, apiKey, deadlineMs })
}

// 补测只用 lmfpd 接受的输出重新评分。--input 需要本地文件，不传密钥、不再次请求模型。
export async function scoreOutputs({ bin, bank, outputs, deadlineMs }) {
  const file = path.join(os.tmpdir(), `mitok-score-${randomUUID()}.json`)
  fs.writeFileSync(file, JSON.stringify(outputs), { flag: "wx", mode: 0o600 })
  try {
    return await runCli({ bin, bank, args: ["--input", file], apiKey: "", deadlineMs })
  } finally {
    fs.unlinkSync(file)
  }
}

function runCli({ bin, bank, args, apiKey, deadlineMs }) {
  const started = Date.now()
  return new Promise((resolve) => {
    // 密钥只经环境变量传入，不出现在命令行参数里
    const child = spawn(process.execPath, [bin, "detect", "--json", "--no-update-check", ...args, ...(bank ? ["--bank", bank] : [])], {
      env: { ...process.env, API_KEY: apiKey, FPD_NO_UPDATE_CHECK: "1" },
      windowsHide: true,
    })
    let stdout = ""
    let stderr = ""
    const finish = (result) => {
      clearTimeout(timer)
      resolve({ ...result, elapsedMs: Date.now() - started })
    }
    // 整段时限也覆盖进程启动、参考库加载和评分。
    const timer = setTimeout(() => {
      child.kill("SIGKILL")
      finish({ ok: false, timedOut: true, error: `超过 ${deadlineMs / 1000}s 预算被中止，端点响应过慢或网络不通` })
    }, deadlineMs)
    child.stdout.on("data", (d) => { stdout += d })
    child.stderr.on("data", (d) => { stderr += d })
    child.on("error", (e) => finish({ ok: false, error: `无法启动检测进程：${e.message}` }))
    child.on("close", (code) => {
      try {
        finish({ ok: true, data: JSON.parse(stdout) })
      } catch {
        const detail = (apiKey ? stderr.replaceAll(apiKey, "***") : stderr).trim().slice(0, 300)
        finish({ ok: false, error: `检测进程退出码 ${code}${detail ? "：" + detail : ""}` })
      }
    })
  })
}
