// 运行时跟进上游参考库：从 Dubias 官方数据源下载最新的 lmfpd-data，校验并自检通过后缓存在插件数据目录；
// 检测时若缓存比随包数据新，就经 --bank 交给锁定版本的 lmfpd。检测器代码本身只随插件发版更新。
import fs from "node:fs"
import path from "node:path"
import zlib from "node:zlib"
import crypto from "node:crypto"
import { execFile } from "node:child_process"
import { promisify } from "node:util"

// 与上游 SDK 的 DEFAULT_DATA_URLS（sdk/ts/src/types.ts）一致
export const DATA_SOURCES = ["https://lm.ikale.io/data/", "https://cdn.jsdmirror.com/npm/lmfpd-data@latest/"]
export const TTL_MS = 6 * 60 * 60 * 1000
const SELFTEST_SAMPLES = path.join(import.meta.dirname, "selftest-samples.json")
const DETECTOR = "shared_detector.bin"
const execFileAsync = promisify(execFile)

const bankDir = (dir) => path.join(dir, "mitok", "bank")
const stateFile = (dir) => path.join(bankDir(dir), "state.json")
const sha256 = (bytes) => crypto.createHash("sha256").update(bytes).digest("hex")

function readState(dir) {
  return fs.existsSync(stateFile(dir)) ? JSON.parse(fs.readFileSync(stateFile(dir), "utf8")) : null
}

function writeState(dir, state) {
  const tmp = `${stateFile(dir)}.${process.pid}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(state))
  fs.renameSync(tmp, stateFile(dir))
}

async function download(url, timeoutMs) {
  const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) })
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  return Buffer.from(await res.arrayBuffer())
}

// 本次检测用哪份参考库：在线缓存比随包数据新就用缓存
export function currentBank(dir, lmfpd) {
  const state = dir ? readState(dir) : null
  if (state && Date.parse(state.built_at) > Date.parse(lmfpd.builtAt)) {
    return { file: path.join(bankDir(dir), state.sha256, "unified_bank.json"), builtAt: state.built_at, models: state.models, source: "在线更新" }
  }
  return { file: null, builtAt: lmfpd.builtAt, models: lmfpd.models, source: "随包" }
}

// 检查并下载最新参考库。返回 "fresh"（未到检查间隔）/ "unchanged" / "updated"；所有数据源都失败时抛错
export async function refreshBank({ dir, bin, sources, now = Date.now() }) {
  const state = readState(dir)
  if (state && now - state.checkedAt < TTL_MS) return "fresh"
  const failures = []
  for (const source of sources) {
    try {
      const bundleBytes = await download(`${source}bundle.json`, 10_000)
      const bundle = JSON.parse(bundleBytes.toString("utf8"))
      if (bundle.schema !== "lmfpd-data-v1" || bundle.detector_schema !== "shared-detector-v2") {
        throw new Error(`数据格式 ${bundle.schema}/${bundle.detector_schema} 不受支持，需要升级插件`)
      }
      const file = bundle.files[DETECTOR]
      if (file.sha256 === state?.sha256) {
        writeState(dir, { ...state, checkedAt: now })
        return "unchanged"
      }
      const parts = []
      for (const part of file.parts) parts.push(await download(`${source}chunks/${part}`, 120_000))
      const detector = zlib.zstdDecompressSync(Buffer.concat(parts))
      if (sha256(detector) !== file.sha256) throw new Error("检测器数据 SHA-256 校验不通过")

      const target = path.join(bankDir(dir), file.sha256)
      fs.mkdirSync(target, { recursive: true })
      // 上游 SDK 同样直接用 bundle.json 代替 unified_bank.json：评分只读其中的 built_at 与模型列表
      fs.writeFileSync(path.join(target, "unified_bank.json"), bundleBytes)
      fs.writeFileSync(path.join(target, DETECTOR), detector)
      // 自检：锁定版本的 lmfpd 能用这份数据离线评分，才切换过去
      const { stdout } = await execFileAsync(process.execPath, [
        bin, "detect", "--input", SELFTEST_SAMPLES, "--json", "--no-update-check", "--bank", path.join(target, "unified_bank.json"),
      ], { timeout: 60_000, windowsHide: true })
      if (JSON.parse(stdout).analysis.results.length !== bundle.models.length) throw new Error("自检失败：评分结果与参考库模型数不一致")

      writeState(dir, { sha256: file.sha256, built_at: bundle.built_at, models: bundle.models.length, checkedAt: now })
      for (const name of fs.readdirSync(bankDir(dir))) {
        if (name === file.sha256 || name.startsWith("state.json")) continue
        // 旧版本清理尽力而为：Windows 上文件正被检测进程读取时删不掉，下次更新再清
        try { fs.rmSync(path.join(bankDir(dir), name), { recursive: true, force: true }) } catch {}
      }
      return "updated"
    } catch (e) {
      failures.push(`${source}（${e.message}）`)
    }
  }
  throw new Error(`参考库在线更新失败：${failures.join("；")}`)
}

let lastAttempt = 0
let lastError = ""
export const refreshError = () => lastError

// 后台更新：同一进程每 TTL 最多尝试一次，不占检测预算；失败只记下原因，检测照常用现有数据。
// MITOK_DATA_SOURCES 可替换数据源（逗号分隔），设为空字符串则关闭在线更新。
export function refreshInBackground({ dir, bin }) {
  const sources = (process.env.MITOK_DATA_SOURCES ?? DATA_SOURCES.join(","))
    .split(",").map((s) => s.trim()).filter(Boolean).map((s) => (s.endsWith("/") ? s : s + "/"))
  if (!sources.length || Date.now() - lastAttempt < TTL_MS) return
  lastAttempt = Date.now()
  refreshBank({ dir, bin, sources }).then(() => { lastError = "" }, (e) => { lastError = e.message })
}
