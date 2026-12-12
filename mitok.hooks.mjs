// magpie 网关钩子，只读不改：请求时记下客户端要的思考程度，回复时按回复 id 存进 lib/asked.mjs，
// 请求事件页拿它和 magpie 实际发给上游的 effort 对照。两个钩子都返回 undefined，请求和回复原样通过。
import { remember } from "./lib/asked.mjs"

// 各协议放思考程度的位置：Responses 的 reasoning.effort、Chat 的 reasoning_effort、
// Anthropic 的 output_config.effort、Gemini 的 thinkingConfig.thinkingLevel
const effortOf = (b) =>
  b.reasoning?.effort ?? b.reasoning_effort ?? b.output_config?.effort ?? b.generationConfig?.thinkingConfig?.thinkingLevel ?? b.config?.thinkingConfig?.thinkingLevel

export function onRequest(body, ctx) {
  const effort = effortOf(body)
  if (effort) ctx.state.effort = String(effort)
  ctx.report?.("skipped")
}

export function onResponse(reply, ctx) {
  const id = reply?.id ?? reply?.response?.id
  if (ctx.state.effort && typeof id === "string" && id) remember(id, ctx.state.effort)
}
