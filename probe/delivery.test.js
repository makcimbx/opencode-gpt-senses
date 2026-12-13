import assert from "node:assert/strict"
import { test } from "node:test"
import { chat, prepare, responses } from "../src/delivery.js"
import plugin from "../src/index.js"
import { requireMedia } from "../src/route.js"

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

test("plugin isolates parallel sessions and leaves plain fetches untouched", async () => {
  const hooks = {}
  const model = { providerID: "custom", id: "astra", package: "aisdk:@ai-sdk/openai-compatible", capabilities: { input: ["image"] } }
  const register = { hook: (key, fn) => { hooks[key] = fn } }
  await plugin.setup({
    app: { version: "2.5.1" }, model: { list: () => ({ data: [model] }) }, session: register, aisdk: register,
    tool: { transform() {} }, options: { routes: { "custom/astra": { profile: "chat" } } },
  })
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
  assert.match(await response.text(), /provider rejected.*frames only/)
  assert.deepEqual(attempts, ["original"])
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
