import assert from "node:assert/strict"
import { test } from "node:test"
import { wire } from "./trace.js"
import { answer } from "./fixtures.js"

test("protocol traces retain order and call association without raw content", () => {
  const secret = "never-include-this"
  const responses = wire({ headers: { authorization: secret }, input: [
    { type: "function_call", call_id: secret },
    { type: "function_call_output", call_id: secret, output: [
      { type: "input_text", text: secret }, { type: "input_image", image_url: secret },
      { type: "input_audio", audio_url: "data:audio/wav;base64," + secret },
    ] },
  ] })
  const chat = wire({ messages: [
    { role: "assistant", tool_calls: [{ id: secret }, { id: "another" }] },
    { role: "tool", tool_call_id: "another", content: secret },
    { role: "tool", tool_call_id: secret, content: secret },
    { role: "user", content: [{ type: "image_url", image_url: { url: secret } },
      { type: "input_audio", input_audio: { data: secret, format: "wav" } }] },
  ] })
  assert.ok(responses.rows[0].invoke)
  assert.equal(responses.rows[0].invoke, responses.rows[1].result)
  assert.deepEqual(responses.rows[1].parts, ["input_text", "input_image", "input_audio.audio_url"])
  assert.equal(chat.rows[0].invoke, chat.rows[3].result)
  assert.notEqual(chat.rows[0].invoke, chat.rows[2].result)
  assert.deepEqual(chat.rows.at(-1).user, ["image_url", "input_audio.data+format"])
  assert.doesNotMatch(JSON.stringify([responses, chat]), /never-include-this|authorization|base64/)
  assert.deepEqual(answer(`Blue, MISSING. ${secret}`), ["blue", "missing"])
})
