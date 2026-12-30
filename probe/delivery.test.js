import assert from "node:assert/strict"
import { test } from "node:test"
import { budget, chat, prepare, responses } from "../src/delivery.js"
import plugin from "../src/index.js"
import { requireMedia } from "../src/route.js"
import { attachments, withSource, dispose } from "../src/source.js"
import { readFile } from "node:fs/promises"
import { profile } from "./profile.js"
import { animationFixture } from "./fixtures.js"

const sound = { type: "file", mime: "audio/wav", uri: "data:audio/wav;base64,QUJD" }
const attachment = { type: "media", media: { mediaType: "audio/wav", source: { type: "base64", data: "REVG" } } }
const tool = id => ({ id, result: { type: "content", value: [
  { type: "text", text: "0s" }, { type: "file", mime: "image/png", uri: "data:image/png;base64,AAAA" },
  { type: "text", text: "sound" }, sound,
] } })

test("user-supplied copies, foreign sessions and wrong calls cannot restore audio", () => {
  const messages = [{ role: "user", content: [attachment] }]
  const refs = prepare({ sessionID: "one", messages })
  const [key] = refs.keys()
  const foreign = prepare({ sessionID: "two", messages })
  const body = { input: [{ role: "user", content: key }] }
  assert.equal(responses(body, foreign), 0)
  const forged = prepare({ sessionID: "one", messages: [...messages, { role: "user", content: [{ type: "text", text: key }] }] })
  assert.equal(responses(body, forged), 0)
  assert.equal(body.input[0].content, key)
  assert.throws(() => responses({ input: [{ type: "function_call_output", call_id: "x", output: key }] }, refs))
})

test("plugin isolates parallel sessions and leaves plain fetches untouched", async t => {
  const hooks = {}
  const model = { providerID: "custom", id: "astra", package: "aisdk:@ai-sdk/openai-compatible", capabilities: { input: ["image"] } }
  const register = { hook(key, fn) {
    hooks[key] = fn
    return { dispose() {} }
  } }
  t.after(await plugin.setup({
    model: { list: () => ({ data: [model] }) }, session: register, aisdk: register,
    tool: { transform() {} }, options: { routes: { "custom/astra": { profile: "chat", mode: "compat" } } },
  }))
  const options = { fetch: (_url, init) => init }
  hooks.sdk({ model, options })
  const sessions = await Promise.all(["a", "b"].map(async sessionID => {
    const e = { sessionID, model, messages: [{ role: "tool", content: [tool(sessionID)] }] }
    await hooks.context(e)
    return { headers: { "x-opencode-session-id": sessionID }, body: JSON.stringify({ messages: [
      { role: "tool", tool_call_id: sessionID, content: e.messages[0].content[0].result.value },
    ] }) }
  }))
  for (const init of sessions) {
    const sent = await options.fetch("test", init)
    assert.match(sent.body, /input_audio/)
    assert.deepEqual(await options.fetch("test", init), sent)
    const plain = { ...init, body: '{"messages":[{"role":"user","content":"hey"}]}' }
    assert.equal(await options.fetch("test", plain), plain)
  }
  const attempts = []
  const rejected = { fetch: url => {
    attempts.push(url)
    return new Response("Unsupported audio", { status: 415 })
  } }
  hooks.sdk({ model, options: rejected })
  const response = await rejected.fetch("original", sessions[0])
  assert.equal(response.status, 415)
  assert.equal(await response.text(), "Unsupported audio")
  assert.deepEqual(attempts, ["original"])
})

const direct = { providerID: "openai", id: "gpt-6.3-astra", package: "@opencode/ai/providers/openai/responses",
  settings: { baseURL: "https://chatgpt.com/backend-api/codex" }, capabilities: { input: ["audio", "image"] } }
const omni = { ...direct, providerID: "opencode-omniroute", id: "cx/gpt-6.3-astra",
  settings: { baseURL: "http://localhost:9000/v1" }, package: "aisdk:@ai-sdk/openai-compatible" }

const builtin = { ...omni, id: "local", modelID: omni.id, package: "@opencode/ai/providers/openai-compatible" }

async function setup(t, { ws, sdk, http, mode = "auto", app } = {}) {
  const hooks = {}
  const register = { hook(name, fn) {
    const status = { "experimental.ws.send": ws, sdk, "http.request": http }[name]
    if (status === "fail") throw Error("not supported")
    if (status === "missing") return
    hooks[name] = fn
    return { dispose() {} }
  } }
  const models = [direct, omni, builtin]
  const close = await plugin.setup({
    app, model: { list: () => ({ data: models }) }, session: register, aisdk: register,
    options: { routes: { "openai/gpt-6.3-astra": { mode } } },
    tool: { transform() {} },
  })
  t.after(close)
  async function context(model, sessionID = "s") {
    const e = { model, sessionID, tools: {}, messages: [{ role: "tool", content: [tool("id")] }] }
    await hooks.context(e)
    return e.messages[0].content[0].result.value
  }
  return { hooks, models, context }
}

test("compaction filters originals and budgets native tool history without a primary context", async t => {
  const { cwd, cleanup } = profile()
  t.after(cleanup)
  const gif = async single => ({ type: "media", media: { mediaType: "image/gif", source: {
    type: "base64", data: (await readFile(animationFixture(cwd, "gif", single))).toString("base64"),
  } } })
  const text = { type: "text", text: "keep me" }
  const video = { type: "media", media: { mediaType: "video/mp4", source: { type: "url", url: "file:///unread.mp4" } } }
  const user = { role: "user", content: [text, await gif(true), await gif(false), attachment, video] }
  const results = ["a", "b", "c"].map(id => {
    const p = tool(id)
    p.result.value[3] = { ...sound, uri: `data:audio/wav;base64,${id.repeat(1280060)}` }
    return p
  })
  const messages = [user, { role: "tool", content: results }]
  const saved = structuredClone(messages)
  const { hooks } = await setup(t)
  const event = { model: direct, sessionID: "compact", messages }
  await hooks.compaction(event)
  assert.deepEqual(event.messages[0].content.slice(0, 2), user.content.slice(0, 2))
  for (const part of event.messages[0].content.slice(2)) assert.match(part.text, /attachment .*omitted/)
  const kept = event.messages[1].content
  assert.deepEqual(kept.map(p => p.id), ["a", "b", "c"])
  for (const p of kept) assert.deepEqual(p.result.value.slice(0, 3), tool("").result.value.slice(0, 3))
  assert.ok(kept.slice(0, 2).every(p => /omitted/.test(p.result.value[3].text)))
  assert.equal(kept[2].result.value[3].uri, results[2].result.value[3].uri)
  assert.deepEqual(messages, saved)
})

test("compaction uses its own route and leaves pending primary markers, off and foreign models alone", async t => {
  const { hooks, context, models } = await setup(t, { mode: "compat" })
  const output = (await context(direct))[3].text
  const messages = [{ role: "user", content: [attachment] }, { role: "tool", content: [tool("x")] }]
  for (const model of [direct, omni]) {
    const e = { model, sessionID: "s", messages }
    await hooks.compaction(e)
    assert.doesNotMatch(JSON.stringify(e.messages), /gpt-senses:|media:|QUJD|REVG/)
    assert.match(e.messages[1].content[0].result.value[3].text, /omitted/)
  }
  const event = { model: direct, sessionID: "s", kind: "primary",
    frame: JSON.stringify({ input: [{ type: "function_call_output", call_id: "id", output }] }) }
  hooks["experimental.ws.send"](event)
  assert.match(event.frame, /QUJD/)
  const foreign = { ...direct, id: "other" }
  models.push(foreign)
  const off = await setup(t, { mode: "off" })
  for (const [model, handler] of [[foreign, hooks], [direct, off.hooks]]) {
    const e = { model, sessionID: "s", messages }
    await handler.compaction(e)
    assert.equal(e.messages, messages)
  }
})

test("attachment and tool positions can take different routes", () => {
  for (const [audio, attachmentMode] of [["native", "compat"], ["compat", "native"]]) {
    const e = { messages: [{ role: "user", content: [attachment] }, { role: "tool", content: [tool("x")] }] }
    const refs = prepare(e, { protocol: "responses", audio, attachment: attachmentMode })
    assert.equal(refs.size, 1)
    assert.equal(e.messages[0].content[0] === attachment, attachmentMode === "native")
    assert.equal(e.messages[1].content[0].result.value[3] === sound, audio === "native")
  }
})

test("auto ignores the host version and reevaluates audio support on every request", async t => {
  for (const app of [undefined, { version: "future-dev" }, { get version() { throw Error("version read") } }]) {
    const { context, models } = await setup(t, { app })
    assert.equal((await context(direct))[3], sound)
    assert.match(await context(omni), /^gpt-senses:v1:/)
    models[0] = { ...direct, capabilities: { input: ["image"] } }
    assert.match((await context(direct))[3].text, /^gpt-senses:v1:/)
  }
})

test("missing WebSocket hooks deactivate only Responses adaptation", async t => {
  for (const ws of ["missing", "fail"]) {
    const { context, models } = await setup(t, { ws })
    assert.equal((await context(direct))[3], sound)
    models[0] = { ...direct, capabilities: { input: ["image"] } }
    const value = await context(direct)
    assert.match(value[3].text, /WebSocket interception unavailable/)
    assert.equal(value[1].mime, "image/png")
    assert.match(await context(omni), /^gpt-senses:v1:/)
  }
})

test("missing SDK hooks deactivate only SDK Chat adaptation and preserve images", async t => {
  for (const sdk of ["missing", "fail"]) {
    const { context } = await setup(t, { sdk })
    const value = await context(omni)
    assert.match(value[3].text, /SDK interception unavailable/)
    assert.equal(value[1].mime, "image/png")
    assert.match(await context(builtin), /^gpt-senses:v1:/)
    assert.equal((await context(direct))[3], sound)
  }
})

test("missing HTTP hooks leave SDK Chat, Responses and built-in frames available", async t => {
  for (const http of ["missing", "fail"]) {
    const { context } = await setup(t, { http })
    const value = await context(builtin)
    assert.match(value[3].text, /HTTP interception unavailable/)
    assert.equal(value[1].mime, "image/png")
    assert.match(await context(omni), /^gpt-senses:v1:/)
    assert.equal((await context(direct))[3], sound)
  }
})

test("built-in Chat only restores a primary POST to the selected endpoint, model, session and call", async t => {
  const { hooks, models, context } = await setup(t, { sdk: "missing", ws: "missing" })
  const model = { providerID: builtin.providerID, id: builtin.id }
  const key = await context(model)
  const target = `${builtin.settings.baseURL}/chat/completions`
  async function send({ url = target, id = builtin.modelID, call = "id", content = key, ...scope } = {}) {
    const body = JSON.stringify({ model: id, messages: [{ role: "tool", tool_call_id: call, content }] })
    const request = new Request(url, { method: "POST", body,
      headers: { "content-length": String(body.length), "x-test": "preserved" } })
    const e = { kind: "primary", sessionID: "s", model, request, ...scope }
    await hooks["http.request"](e)
    return { ...e, original: request }
  }
  const plain = await send({ content: "ordinary text mentioning input_audio" })
  assert.equal(plain.request, plain.original)
  assert.equal(plain.response, undefined)
  const sent = await send({ url: target + "?stream=true" })
  assert.equal(sent.response, undefined)
  assert.equal(sent.request.headers.get("x-test"), "preserved")
  assert.equal(sent.request.headers.has("content-length"), false)
  const text = await sent.request.text()
  assert.match(text, /input_audio.*QUJD/)
  assert.doesNotMatch(text, /gpt-senses:/)
  const wrapped = `<sleev-id-m0123>${key}</sleev-id-m0123>`
  const restored = await send({ content: wrapped })
  assert.equal(restored.response, undefined)
  const { messages } = await restored.request.json()
  assert.match(messages[0].content, /^<sleev-id-m0123>Media attached.*<\/sleev-id-m0123>$/)
  assert.equal(messages[1].content.at(-1).input_audio.data, "QUJD")
  assert.equal((await send({ content: wrapped, call: "other" })).response.status, 400)
  assert.equal((await send({ content: wrapped.repeat(2) })).response.status, 400)
  for (const change of [{ url: target.replace("9000", "9001") }, { url: target.replace("/v1/", "/v2/") },
    { url: target + "/other" }, { id: model.id }, { call: "other" }, { kind: "summary" },
    { model: { ...model, providerID: "other" } }, { model: omni }, { sessionID: "other" }]) {
    const blocked = await send(change)
    assert.equal(blocked.response.status, 400)
    assert.equal(blocked.request, blocked.original)
  }
  models[2] = { ...builtin, modelID: direct.id }
  assert.notEqual(await context(model), key)
  assert.equal((await send({ id: direct.id })).response.status, 400)
})

test("joined Chat attachment text preserves order and rejects duplicate or copied markers", () => {
  const messages = [{ role: "user", content: [attachment, attachment] }]
  const refs = prepare({ messages }, "chat")
  const [a, b] = refs.keys()
  const joined = `left${a}middle${b}right`
  const body = content => ({ messages: [{ role: "user", content }] })
  for (const content of [joined, [{ type: "text", text: joined }]]) {
    const request = body(content)
    assert.equal(chat(request, refs), 2)
    assert.deepEqual(request.messages[0].content.map(p => p.text ?? p.input_audio.data),
      ["left", "REVG", "middle", "REVG", "right"])
    assert.equal(chat(request, refs), 0)
  }
  assert.throws(() => chat(body(a + a), refs), /Unexpected/)
  const copied = prepare({ messages: [...messages, { role: "user", content: [
    { type: "text", text: "prefix" + a.slice(0, 40) }, { type: "text", text: a.slice(40) + "suffix" },
  ] }] }, "chat")
  assert.equal(chat(body(`prefix${a}suffix`), copied), 0)
  const toolRefs = prepare({ messages: [{ role: "tool", content: [tool("id")] }] }, "chat")
  const [toolKey] = toolRefs.keys()
  assert.throws(() => chat(body(`prefix${toolKey}`), toolRefs), /Unexpected/)
})

test("wrapped Chat tool results keep their text and restore only the original call once", () => {
  const refs = prepare({ messages: [{ role: "tool", content: [tool("id")] }] }, "chat")
  const [key] = refs.keys()
  const wrap = text => `<sleev-id-m0123>\n${text}\n</sleev-id-m0123>`
  const request = (content, id = "id") => ({ messages: [{ role: "tool", tool_call_id: id, content }] })
  for (const array of [false, true]) {
    const format = text => array ? [{ type: "text", text }] : text
    const body = request(format(wrap(key)))
    assert.equal(chat(body, refs), 1)
    assert.deepEqual(body.messages[0].content, format(wrap("Media attached in the following user message.")))
    assert.deepEqual(body.messages[1].content.map(p => p.type), ["text", "text", "image_url", "text", "input_audio"])
    assert.equal(chat(body, refs), 0)
    assert.throws(() => chat(request(format(wrap(key)), "other"), refs), /Unexpected/)
    assert.throws(() => chat(request(format(wrap(key + key))), refs), /Unexpected/)
  }
  const ordinary = request(wrap(key.slice(0, -1)))
  assert.equal(chat(ordinary, refs), 0)
  assert.equal(ordinary.messages[0].content, wrap(key.slice(0, -1)))
})

test("Responses restores wrapped tool and attachment markers in place without crossing roles", () => {
  const refs = prepare({ messages: [{ role: "user", content: [attachment] },
    { role: "tool", content: [tool("id")] }] })
  const [user, result] = refs.keys()
  const output = text => ({ type: "function_call_output", call_id: "id", output: `<sleev-id-m1>${text}</sleev-id-m1>` })
  const body = { input: [{ role: "user", content: [{ type: "input_text", text: `before${user}after` }] }, output(result)] }
  assert.equal(responses(body, refs), 2)
  assert.deepEqual(body.input[0].content.map(p => p.text ?? p.audio_url), ["before", "data:audio/wav;base64,REVG", "after"])
  assert.deepEqual(body.input[1].output.map(p => p.text ?? p.audio_url), ["<sleev-id-m1>", sound.uri, "</sleev-id-m1>"])
  assert.equal(responses(body, refs), 0)
  assert.throws(() => responses({ input: [output(user)] }, refs), /Unexpected/)
  assert.throws(() => responses({ input: [output(result + result)] }, refs), /Unexpected/)
  assert.throws(() => responses({ input: [{ ...output(result), call_id: "other" }] }, refs), /Unexpected/)
})

test("Sleev sends short user WAVs once over WS or HTTP and keeps excess attachments readable", async t => {
  const { hooks, models } = await setup(t)
  const model = models[0] = { ...direct, settings: omni.settings, headers: { "sleeve-provider": "codex" } }
  const event = { model, sessionID: "s", kind: "primary" }
  const content = Array.from({ length: 7 }, (_, i) => {
    const data = Buffer.alloc(240 * 1024, i)
    data.write("WAVEfmt ", 8)
    data.writeUInt32LE(32000, 28)
    return { type: "media", media: { mediaType: "audio/wav", source: { type: "bytes", data } } }
  })
  const e = { ...event, tools: {}, messages: [{ role: "user", id: "m", content }] }
  await hooks.context(e)
  const parts = e.messages[0].content
  assert.match(parts.at(-1).text, /media:\w+.*budget.*read_audio/)
  const body = JSON.stringify({ model: model.id, input: [{ role: "user",
    content: parts.map(p => ({ type: "input_text", text: p.text })) }] })
  const ws = { ...event, frame: body }
  hooks["experimental.ws.send"](ws)
  assert.doesNotMatch(ws.frame, /gpt-senses:|omitted/)
  const sent = JSON.parse(ws.frame)
  assert.deepEqual(sent.input[0].content.filter(p => p.type === "input_audio").map(p => p.audio_url),
    content.slice(0, 6).map(p => `data:audio/wav;base64,${p.media.source.data.toString("base64")}`))
  const http = { ...event, request: new Request(`${model.settings.baseURL}/responses`, { method: "POST", body }) }
  await hooks["http.request"](http)
  assert.equal(http.response, undefined)
  assert.deepEqual(await http.request.json(), sent)
})

test("Sleev keeps the Responses prefix stable and replays all six clips within budget", async t => {
  const { hooks, models } = await setup(t)
  const model = models[0] = { ...direct, settings: omni.settings, headers: { "sleeve-provider": "codex" } }
  const event = { model, sessionID: "s", kind: "primary" }
  const history = Array.from({ length: 3 }, (_, i) => [
    { role: "assistant", content: [] },
    { role: "tool", content: [tool(`a${i}`), tool(`v${i}`)] },
  ]).flat()
  async function request(messages) {
    const e = { ...event, messages, tools: {} }
    await hooks.context(e)
    const input = e.messages.filter(m => m.role === "tool").flatMap(m => m.content.map(p => ({
      type: "function_call_output", call_id: p.id, output: p.result.value.map(part => part.type === "file"
        ? { type: "input_image", image_url: part.uri } : { type: "input_text", text: part.text }),
    })))
    return { model: model.id, input }
  }
  const before = await request(history.slice(0, 4))
  const after = await request(history)
  assert.deepEqual(after.input.slice(0, 4), before.input)
  assert.match(after.input[0].output.at(-1).text, /^gpt-senses:v1:/)
  function send(body) {
    const ws = { ...event, frame: JSON.stringify(body) }
    hooks["experimental.ws.send"](ws)
    assert.doesNotMatch(ws.frame, /gpt-senses:/)
    return JSON.parse(ws.frame).input
  }
  const full = send(after)
  assert.deepEqual(full.map(p => p.output.at(-1).audio_url), Array(6).fill(sound.uri))
  assert.ok(full.every(p => p.output[1].type === "input_image"))
  assert.deepEqual(send({ previous_response_id: "prior", input: after.input.slice(-2) }), full.slice(-2))
  assert.equal(history[1].content[0].result.value.at(-1), sound)

  const url = `${model.settings.baseURL}/responses`
  async function post(target, body) {
    const e = { ...event, request: new Request(target, { method: "POST", body: JSON.stringify(body) }) }
    await hooks["http.request"](e)
    return e
  }
  const fallback = await post(url, after)
  assert.equal(fallback.response, undefined)
  assert.deepEqual((await fallback.request.json()).input, full)
  assert.equal((await post(`${url}/other`, after)).response.status, 400)
  assert.equal((await post(url, { ...after, model: "other" })).response.status, 400)
  assert.equal((await post("https://example.org/v1/responses", after)).response.status, 400)
})

test("explicit Responses compat requires a registered WS hook even with native audio", async t => {
  for (const ws of ["missing", "fail"]) {
    const disabled = await setup(t, { ws, mode: "compat" })
    assert.match((await disabled.context(direct))[3].text, /WebSocket interception unavailable/)
  }
  const { hooks, context } = await setup(t, { mode: "compat" })
  const output = (await context(direct))[3].text
  assert.match(output, /^gpt-senses:v1:/)
  const event = { model: direct, sessionID: "s", kind: "primary",
    frame: JSON.stringify({ input: [{ type: "function_call_output", call_id: "id", output }] }) }
  hooks["experimental.ws.send"](event)
  assert.match(event.frame, /input_audio/)
  assert.doesNotMatch(event.frame, /gpt-senses:/)
})

test("expired, mismatched and reset markers never reach a transport", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] })
  const { hooks, context, models } = await setup(t, { mode: "compat" })
  const sent = []
  const options = { fetch: (_, init) => sent.push(init.body) }
  hooks.sdk({ model: omni, options })
  const make = async () => {
    const key = await context(omni)
    const wav = (await context(direct, "d"))[3].text
    const sdk = (id = "id") => options.fetch("test", { headers: { "x-opencode-session-id": "s" },
      body: JSON.stringify({ messages: [{ role: "tool", tool_call_id: id, content: key }] }) })
    const ws = (id = "id", model = direct) => {
      const e = { model, sessionID: "d", kind: "primary", frame: JSON.stringify({
        previous_response_id: "prior", input: [{ type: "function_call_output", call_id: id, output: wav }],
      }) }
      hooks["experimental.ws.send"](e)
      sent.push(e.frame)
    }
    return { sdk, ws, wav }
  }
  const first = await make()
  await first.sdk()
  first.ws()
  assert.equal(sent.length, 2)
  assert.ok(sent.every(s => s.includes("input_audio") && !s.includes("gpt-senses:")))
  sent.length = 0
  assert.throws(() => first.ws("other"), /Unexpected/)
  assert.throws(() => first.ws("id", omni), /Unresolved/)
  await assert.rejects(first.sdk("other"), /Unexpected/)
  t.mock.timers.tick(120001)
  assert.throws(() => first.ws(), /Unresolved/)
  await assert.rejects(first.sdk(), /Unresolved/)
  const http = { model: direct, sessionID: "d", kind: "primary",
    request: new Request("https://example.test", { method: "POST", body: first.wav }) }
  await hooks["http.request"](http)
  assert.equal(http.response.status, 400)
  assert.match(await http.response.text(), /WebSocket/)
  const next = await make()
  assert.equal(next.wav, first.wav)
  await hooks.context({ sessionID: "s", model: direct, messages: [], tools: {} })
  models[0] = { ...direct, settings: omni.settings, headers: { "sleeve-provider": "codex" } }
  await context(direct, "d")
  await assert.rejects(next.sdk(), /Unresolved/)
  assert.throws(() => next.ws(), /Unresolved/)
  assert.equal(sent.length, 0)
  const plain = { body: JSON.stringify({ messages: [{ role: "user", content:
    `gpt-senses:v1:${"a".repeat(64)}:${"0".repeat(64)} 40ab7174-0dd8-4efb-961d-1d7957089db5` }] }) }
  await options.fetch("test", plain)
  assert.deepEqual(sent, [plain.body])
})

test("provider refusals preserve status, code, type and opaque bodies with no retry", async t => {
  const { hooks, context } = await setup(t)
  const log = t.mock.method(console, "warn", () => {})
  const key = await context(omni)
  for (const [status, code] of [[400, "context_length_exceeded"], [413, "request_too_large"],
    [415, "unsupported_media_type"], [422, "subscription_sharing_unsupported_capability"]]) {
    const error = { code, type: "invalid_request_error", message: `Original ${code}` }
    const response = Response.json({ error }, { status })
    let attempts = 0
    const options = { fetch: () => { attempts++; return response } }
    hooks.sdk({ model: omni, options })
    const result = await options.fetch("test", { headers: { authorization: "secret", "x-opencode-session-id": "s" },
      body: JSON.stringify({ messages: [{ role: "tool", tool_call_id: "id", content: key }] }) })
    assert.equal(result.status, status)
    assert.deepEqual(await result.json(), { error })
    assert.equal(attempts, 1)
    const message = log.mock.calls.at(-1).arguments.join()
    assert.match(message, new RegExp(`${status}.*${code}`))
    assert.doesNotMatch(message, /secret|QUJD|Original|base64/)
  }
  assert.equal(log.mock.callCount(), 4)
})

test("three short WAVs exceed the wire budget by four bytes; the last stays readable", async t => {
  const content = [1, 2, 3].map(n => {
    const data = Buffer.alloc(512 * 1024, n)
    data.write("WAVEfmt ", 8)
    data.writeUInt32LE(48000, 28)
    return { type: "media", media: { mediaType: "audio/wav", source: { type: "bytes", data } } }
  })
  for (const protocol of ["chat", "responses", "native"]) {
    const state = { selected: { attachment: protocol === "native" ? "native" : "compat" } }
    t.after(() => dispose(state))
    const original = { role: "user", id: "m", content }
    const event = { sessionID: "one", messages: [original] }
    await attachments(event, state)
    const label = event.messages[0].content.at(-1).text
    assert.match(label, /budget/)
    const key = label.match(/media:\w+/)[0]
    assert.deepEqual(await withSource({}, { sessionID: "one" }, state.sources, key, readFile), content[2].media.source.data)
    if (protocol === "native") {
      assert.equal(budget(event, true), false)
      assert.equal(event.messages[0].content.filter(p => p.type === "media").length, 2)
    } else {
      const refs = prepare(event, protocol)
      const body = protocol === "chat" ? event : { input: [{ role: "user",
        content: event.messages[0].content.map(p => ({ type: "input_text", text: p.text })) }] }
      assert.equal((protocol === "chat" ? chat : responses)(body, refs), 2)
      assert.equal(budget(body), false)
    }
    const next = { sessionID: "one", messages: [original, { role: "assistant", content: [] }, { ...original, id: "later" }] }
    await attachments(next, state)
    assert.equal(next.messages[2].content.filter(p => p.type === "media").length, 2)
    assert.equal(budget(next, true), true)
  }
})

test("count actual Base64 only; omit oldest audio without losing tool frames or IDs", () => {
  const size = 1280104
  const audio = n => ({ type: "input_audio", audio_url: "data:audio/wav;base64," + "A".repeat(n) })
  const fresh = { type: "function_call_output", call_id: "new", output: [audio(size)] }
  const previous = Array.from({ length: 4 }, (_, i) => ({ ...tool(String(i)), result: { type: "content",
    value: [...tool("").result.value.slice(0, 3), { ...sound, uri: audio(size).audio_url }] } }))
  const input = previous.map(p => ({ type: "function_call_output", call_id: p.id, output: [
    { type: "input_image" }, { type: "input_text", text: "timestamp" }, audio(size),
  ] }))
  input.push({ type: "function_call", call_id: "new" }, fresh)
  assert.equal(budget({ input }), true)
  assert.ok(input.slice(0, 4).every((p, i) => p.call_id === String(i) && p.output[0].type === "input_image"
    && p.output[1].text === "timestamp" && /omitted/.test(p.output[2].text)))
  assert.equal(budget({ previous_response_id: "1", input: [fresh] }), false)
  assert.equal(fresh.output[0].audio_url, audio(size).audio_url)
  const exact = { input: [{ role: "user", content: [audio(2 ** 21 - size)] }, fresh] }
  assert.equal(budget(exact), false)
  exact.input[0].content.push(audio(4))
  assert.throws(() => budget(exact), /Shorten/)
  const e = { messages: [{ role: "tool", content: previous }] }
  const native = { messages: [...e.messages, { role: "assistant" }, { role: "tool", content: [previous[0]] }] }
  prepare(native, { protocol: "responses", audio: "native", fullBudget: true })
  assert.ok(native.messages[0].content.every(p => p.result.value[3].text.includes("omitted")))
  assert.equal(native.messages[2].content[0].result.value[3].uri, audio(size).audio_url)
  assert.ok(previous.every(p => p.result.value[3].uri))
  const refs = prepare(e, "chat")
  const body = { messages: e.messages[0].content.map(p => ({ role: "tool", tool_call_id: p.id, content: p.result.value })) }
  body.messages.push({ role: "assistant", content: "ok" }, { role: "user", content: [
    { type: "input_audio", input_audio: { data: "B".repeat(size), format: "wav" } },
  ] })
  assert.equal(chat(body, refs), 4)
  assert.equal(budget(body), true)
  assert.deepEqual(body.messages.slice(0, 4).map(m => m.tool_call_id), ["0", "1", "2", "3"])
  const parts = body.messages[4].content
  assert.equal(parts.filter(p => p.type === "image_url").length, 4)
  assert.equal(parts.filter(p => /omitted/.test(p.text)).length, 4)
  assert.equal(body.messages.at(-1).content[0].input_audio.data.length, size)
})

test("SDK Chat overflow keeps tool IDs, frames and stable clip labels while replay advances", async t => {
  const { hooks } = await setup(t)
  const options = { fetch: (_, init) => JSON.parse(init.body).messages }
  hooks.sdk({ model: omni, options })
  const messages = []
  async function send() {
    const e = { model: omni, sessionID: "s", messages }
    await hooks.context(e)
    const wire = e.messages.map(m => m.role !== "tool" ? m : {
      role: "tool", tool_call_id: m.content[0].id, content: `<sleev-id-m1>${m.content[0].result.value}</sleev-id-m1>`,
    })
    return options.fetch("test", { headers: { "x-opencode-session-id": "s" }, body: JSON.stringify({ messages: wire }) })
  }
  let prior
  for (const id of ["A", "B", "C", "D", "E"]) {
    const p = tool(id)
    p.result.value[3] = { ...sound, uri: `data:audio/wav;base64,${id.repeat(680000)}` }
    messages.push({ role: "assistant", content: [{ type: "text", text: "notes" }] }, { role: "tool", content: [p] })
    const sent = await send()
    const ids = sent.filter(m => m.role === "tool").map(m => m.tool_call_id)
    const parts = sent.filter(m => m.role === "user").flatMap(m => m.content)
    assert.equal(ids.join(""), "ABCDE".slice(0, messages.length / 2))
    assert.equal(parts.filter(p => p.image_url).length, ids.length)
    assert.deepEqual(parts.filter(p => p.input_audio).map(p => p.input_audio.data[0]), ids.slice(-3))
    if (id === "E") {
      assert.deepEqual(sent.slice(0, prior.length - 1), prior.slice(0, -1))
      assert.deepEqual(sent.at(-1).content.filter(p => /^Audio #/.test(p.text)).map(p => p.text), ["Audio #3:", "Audio #4:"])
      assert.match(sent[8].content.at(-1).text, /Audio #3/)
      assert.deepEqual(await send(), sent)
    }
    prior = sent
  }
  assert.ok(messages[1].content[0].result.value[3].uri)
})

test("Chat keeps separate fresh attachments in place and rejects an oversized step atomically", () => {
  const audio = data => ({ type: "input_audio", input_audio: { data, format: "wav" } })
  const user = clip => ({ role: "user", content: [clip] })
  const old = audio("A".repeat(1500000))
  const first = audio("B".repeat(1100000))
  const last = audio("C".repeat(1100000))
  const messages = [user(old), { role: "assistant" }, user(first), user(last)]
  assert.throws(() => budget({ messages }), /Shorten/)
  assert.equal(messages[0].content[0], old)
  last.input_audio.data = "AAAA"
  assert.equal(budget({ messages }), true)
  assert.equal(messages[2].content[0], first)
  assert.equal(messages[3].content[0], last)
  assert.equal(budget({ messages }), false)
})

test("frame-only selection remains available when the audio route is unavailable", () => {
  const selected = { frames: true, audio: "unavailable" }
  assert.throws(() => requireMedia(selected, "both"), /Audio delivery unavailable/)
  assert.throws(() => requireMedia(selected, "audio"), /frames only/)
  requireMedia(selected, "frames")
  assert.throws(() => requireMedia({ frames: false, audio: "native" }, "frames"), /Image input unavailable/)
})

test("Chat preserves a mixed tool group, then emits ordered media once", () => {
  const event = { messages: [{ role: "user", content: [attachment] },
    { role: "tool", content: [tool("b"), tool("a")] }] }
  const refs = prepare(event, "chat")
  const plain = { role: "tool", tool_call_id: "c", content: "unchanged" }
  const body = { model: "cx/gpt-6.3-astra", messages: [
    event.messages[0], ...event.messages[1].content.map(p => ({ role: "tool", tool_call_id: p.id, content: p.result.value })),
    plain, { role: "user", content: "next" },
  ] }
  assert.equal(chat(body, refs), 3)
  assert.equal(chat(body, refs), 0)
  assert.equal(body.model, "cx/gpt-6.3-astra")
  assert.deepEqual(body.messages.map(m => m.role), ["user", "tool", "tool", "tool", "user", "user"])
  assert.deepEqual(body.messages.slice(1, 4).map(m => m.tool_call_id), ["b", "a", "c"])
  assert.equal(plain.content, "unchanged")
  assert.equal(body.messages[0].content[0].input_audio.data, "REVG")
  const media = body.messages[4].content
  assert.deepEqual(media.map(p => p.type), Array(2).fill(["text","text","image_url","text","input_audio"]).flat())
  assert.deepEqual(media.filter(p => p.text).map(p => p.text), ["Tool result b:", "0s", "sound", "Tool result a:", "0s", "sound"])
  assert.deepEqual(media[4].input_audio, { data: "QUJD", format: "wav" })
})

test("Responses restores only present WAV parts, once, on full and incremental frames", () => {
  const saved = [{ role: "user", content: [attachment] }, { role: "tool", content: [tool("id1")] }]
  const event = { messages: saved }
  const refs = prepare(event)
  assert.deepEqual(prepare({ messages: saved }), refs)
  assert.equal(saved[1].content[0].result.value[3], sound)
  const text = p => ({ type: "input_text", text: p.text })
  const input = [
    { role: "user", content: event.messages[0].content.map(text) },
    { type: "function_call_output", call_id: "id1", output: event.messages[1].content[0].result.value.map(
      p => p.type === "file" ? { type: "input_image", image_url: p.uri } : text(p)) },
  ]
  const next = structuredClone({ input: input.slice(1), previous_response_id: "prior" })
  assert.equal(responses({ input }, refs), 2)
  assert.equal(responses({ input }, refs), 0)
  assert.equal(input[0].content[0].audio_url, "data:audio/wav;base64,REVG")
  assert.equal(responses(next, refs), 1)
  assert.deepEqual(next.input, [input[1]])
  assert.equal(input[1].call_id, "id1")
  assert.deepEqual(input[1].output.map(p => p.type), ["input_text","input_image","input_text","input_audio"])
  assert.equal(input[1].output[3].audio_url, sound.uri)
})
