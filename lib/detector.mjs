// 定位并以无头模式调用上游 Dubias 检测器（npm 包 lmfpd）。
// 不直接 import "lmfpd"：magpie 以文件夹加载插件、没有 node_modules 时，Bun 会尝试在线自动安装依赖并卡住加载。
import fs from "node:fs"
import path from "node:path"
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
export function runDetection({ bin, bank, baseUrl, apiKey, model, protocol, rounds, deadlineMs }) {
  const args = [
    bin, "detect", "--json", "--no-update-check",
    "-b", baseUrl, "-m", model, "-a", API[protocol], "-n", String(rounds),
    // 单个样本的上游时限短于整段预算，让卡住的样本以样本错误的形式回到 JSON 里
    "--timeout", "40",
    ...(bank ? ["--bank", bank] : []),
  ]
  const started = Date.now()
  return new Promise((resolve) => {
    // 密钥只经环境变量传入，不出现在命令行参数里
    const child = spawn(process.execPath, args, {
      env: { ...process.env, API_KEY: apiKey, FPD_NO_UPDATE_CHECK: "1" },
      windowsHide: true,
    })
    let stdout = ""
    let stderr = ""
    const finish = (result) => {
      clearTimeout(timer)
      resolve({ ...result, elapsedMs: Date.now() - started })
    }
    // SSE 模式下上游 --timeout 只约束首字节、生成阶段没有上限，所以自带整段预算；到点直接返回，不等管道关闭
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
        const detail = stderr.trim().split(apiKey).join("***").slice(0, 300)
        finish({ ok: false, error: `检测进程退出码 ${code}${detail ? "：" + detail : ""}` })
      }
    })
  })
}
