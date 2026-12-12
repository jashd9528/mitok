// mitok：magpie 工具插件，把上游 Dubias（github.com/Ikaleio/dubias，npm 包 lmfpd）的模型指纹检测
// 暴露为 check / history 两个工具。lmfpd 版本由 .github/workflows/sync-upstream.yml 自动跟进上游。
// 入口只导出 default 插件对象：magpie 会把入口导出的每个函数都当插件调用。
import { findLmfpd, runDetection } from "./lib/detector.mjs"
import { verdictOf, formatReport, confidenceOf } from "./lib/report.mjs"
import { appendHistory, readHistory, formatHistory } from "./lib/history.mjs"
import { currentBank, refreshInBackground, refreshError } from "./lib/data.mjs"
import { startPanel } from "./lib/panel.mjs"
import { useDir } from "./lib/asked.mjs"

const DEADLINE_MS = 50_000 // 宿主单次工具调用上限约 55s，留余量收尾
let panel = null // magpie 可能多次调用 server()，面板服务只起一次

export default {
  id: "mitok",
  server: async (input, options) => {
    const dir = input?.directory
    // 网关钩子记下的请求思考程度存到数据目录，插件重载后请求事件页还能对照
    useDir(dir)
    const lmfpd = findLmfpd(import.meta.dirname)
    if (dir && lmfpd) refreshInBackground({ dir, bin: lmfpd.bin })
    // 面板起不来不影响检测工具：记下原因，下次 server() 再试
    panel ??= startPanel({
      port: Number(options?.port) || 3516,
      gateway: options?.gateway || "http://127.0.0.1:3425",
      gatewayKey: options?.gatewayKey ?? "",
      // API Key 页调用的 magpie 程序；不在 PATH 里时在插件选项写完整路径
      magpie: [options?.magpie || "magpie"],
      // 供应商页的「测试」按钮用同一个检测器
      lmfpd,
      dir,
    }).catch((e) => {
      panel = null
      console.error("[mitok] 面板服务没有启动：", e.message)
    })
    await panel
    return {
      tool: {
        check: {
          description:
            "模型指纹检测：查验 API 端点背后真正的大语言模型。向端点发 3 个生成请求（每个让模型凭第一反应写约 300 个 1–355 的整数），" +
            "把取值分布与上游 Dubias 参考库比对，给出最接近的候选、排名与置信度。apiKey 必须向用户索取，不要猜测或自行搜索。" +
            "单次调用有 50 秒预算，慢模型可能超时；要更稳的结论就固定参数多跑几次，再用 history 工具汇总。" +
            "检测 magpie 自己的供应商时，baseUrl 填网关地址（如 http://127.0.0.1:<端口>/v1），apiKey 填网关密钥，model 填 <供应商>/<模型>。" +
            "结果是参考库内的封闭集合排序，不是身份证明。",
          args: {
            type: "object",
            properties: {
              baseUrl: { type: "string", description: "目标端点基地址，如 https://api.example.com/v1" },
              apiKey: { type: "string", description: "该端点的 API key（向用户索取；只经环境变量传给检测进程，不写入结果或历史）" },
              model: { type: "string", description: "要查验的模型 id（API 请求里的 model 名）" },
              protocol: {
                type: "string",
                enum: ["chat", "anthropic", "responses"],
                description: "API 协议：chat=OpenAI Chat Completions（默认）、anthropic=Anthropic Messages、responses=OpenAI Responses",
              },
              rounds: { type: "integer", minimum: 1, maximum: 3, description: "检测轮数，默认 1；多轮串行执行，50 秒预算内可能完不成" },
            },
            required: ["baseUrl", "apiKey", "model"],
          },
          async execute({ baseUrl, apiKey, model, protocol = "chat", rounds = 1 }) {
            baseUrl = baseUrl.trim()
            model = model.trim()
            if (!baseUrl || !apiKey || !model) return "错误：baseUrl、apiKey、model 都不能为空（apiKey 请向用户索取）。"
            if (!URL.canParse(baseUrl) || !/^https?:$/.test(new URL(baseUrl).protocol)) {
              return "错误：baseUrl 必须是 http:// 或 https:// 开头的地址。"
            }
            if (!lmfpd) return "错误：找不到检测器依赖 lmfpd。请用 npm 包名安装本插件，或在插件目录执行 npm install 后重开插件。"

            if (dir) refreshInBackground({ dir, bin: lmfpd.bin })
            const bank = currentBank(dir, lmfpd)
            const res = await runDetection({ bin: lmfpd.bin, bank: bank.file, baseUrl, apiKey, model, protocol, rounds, deadlineMs: DEADLINE_MS })
            if (!res.ok) return `错误：检测未完成 —— ${res.error}`

            const host = new URL(baseUrl).host
            const analysis = res.data.analysis
            const verdict = verdictOf(model, analysis)
            const report = formatReport(res, { claimed: model, host, protocol, lmfpdVersion: lmfpd.version, verdict, bank, refreshError: refreshError() })
            if (!dir) return report
            try {
              appendHistory(dir, {
                ts: new Date().toISOString(),
                host,
                claimed: model,
                protocol,
                verdict: verdict.kind,
                prediction: analysis?.prediction ?? "",
                probability: confidenceOf(analysis),
                used: analysis?.used_outputs ?? 0,
                lmfpd: lmfpd.version,
                bankModels: res.data.bank.models,
                bankSource: bank.source,
                bankBuiltAt: bank.builtAt,
              })
            } catch (e) {
              return `${report}\n（检测历史写入失败：${e.message}）`
            }
            return report
          },
        },

        history: {
          description: "读取最近的模型指纹检测记录（新→旧），用于汇总多次 check 的结论。记录只含主机名和结论，不含密钥。",
          args: {
            type: "object",
            properties: {
              limit: { type: "integer", minimum: 1, maximum: 50, description: "返回最近多少条，默认 10" },
            },
            required: [],
          },
          async execute({ limit = 10 } = {}) {
            if (!dir) return "宿主没有提供插件数据目录，检测历史不可用。"
            return formatHistory(readHistory(dir, limit))
          },
        },
      },
    }
  },
}
