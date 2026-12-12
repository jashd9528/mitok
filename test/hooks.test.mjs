import { test } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { onRequest, onResponse } from "../mitok.hooks.mjs"
import { askedEffort, useDir } from "../lib/asked.mjs"

const roundTrip = (body, reply) => {
  const ctx = { state: {} }
  assert.equal(onRequest(body, ctx), undefined)
  assert.equal(onResponse(reply, ctx), undefined)
}

test("网关钩子：按回复 id 记下各协议请求的思考程度，不改请求", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mitok-hooks-"))
  useDir(dir)
  roundTrip({ model: "m", reasoning: { effort: "xhigh", summary: "detailed" } }, { id: "resp-a" })
  roundTrip({ model: "m", reasoning_effort: "low" }, { id: "chatcmpl-b" })
  roundTrip({ model: "m", output_config: { effort: "max" } }, { response: { id: "msg-c" } })
  roundTrip({ model: "m" }, { id: "resp-none" })
  assert.deepEqual([askedEffort("resp-a"), askedEffort("chatcmpl-b"), askedEffort("msg-c"), askedEffort("resp-none")], ["xhigh", "low", "max", undefined])
  const saved = fs.readFileSync(path.join(dir, "mitok", "asked.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l))
  assert.deepEqual(saved.map((r) => r.id), ["resp-a", "chatcmpl-b", "msg-c"])
  fs.rmSync(dir, { recursive: true })
})
