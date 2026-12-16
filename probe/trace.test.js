import assert from "node:assert/strict"
import { test } from "node:test"
import { auditVideo, digest, exactMedia, trace, videoStatus, wire } from "./trace.js"
import { profile } from "./profile.js"
import { join } from "node:path"
import { readFileSync, writeFileSync } from "node:fs"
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

test("separate non-primary Core upload before context is detected and never logged verbatim", async t => {
  const { cwd, cleanup } = profile()
  t.after(cleanup)
  const previous = process.env.SENSES_SCENARIO
  t.after(() => {
    if (previous === undefined) delete process.env.SENSES_SCENARIO
    else process.env.SENSES_SCENARIO = previous
  })
  process.env.SENSES_SCENARIO = "video"
  const original = Buffer.from("private-original-movie")
  writeFileSync(join(cwd, "clip.mp4"), original)
  const hooks = {}
  await trace({ session: { hook(name, fn) { hooks[name] = fn } }, tool: { hook() {} }, aisdk: { hook() {} } }, cwd)
  const url = "https://example.test/v1/files"
  const request = new Request(url, { method: "POST", body: original })
  await assert.rejects(hooks["http.request"]({ kind: "secondary", request }), /video transfer/)
  const log = readFileSync(join(cwd, "trace.jsonl"), "utf8")
  assert.doesNotMatch(log, /private|example/)
  assert.deepEqual(JSON.parse(log), { observed: "core", audit: "upload" })
  assert.equal(videoStatus([JSON.parse(log)]), "violation")
  assert.equal(videoStatus([{ observed: "ws", audit: "clear" }]), "unconfirmed")
  const check = bytes => auditVideo(original, "https://example.test/v1/responses", bytes)
  assert.equal(check(Buffer.concat([Buffer.from("multipart"), original])), "original")
  assert.equal(check(Buffer.from(original.toString("base64"))), "original")
  assert.equal(check(Buffer.from('{"input":[{"type":"input_video_reference"}]}')), "hosted")
  assert.equal(check(Buffer.from('{"tools":[{"type":"video_read"}]}')), "video_read")
  assert.equal(check(Buffer.from('{"input":[{"type":"input_image","image_url":"data:image/jpeg;base64,AQ=="}]}')), "preview")
})

test("full and incremental media comparisons catch a missing, duplicated or swapped recording", () => {
  const expected = ["one", "two"].map(digest)
  for (const protocol of ["chat", "responses"]) {
    const packet = (...samples) => {
      const content = samples.map(s => {
        const data = Buffer.from(s).toString("base64")
        return protocol === "chat" ? { type: "input_audio", input_audio: { data, format: "wav" } }
          : { type: "input_audio", audio_url: "data:audio/wav;base64," + data }
      })
      return wire(protocol === "chat" ? { messages: [{ role: "user", content }] }
        : { previous_response_id: "r", input: [{ type: "function_call_output", output: content }] })
    }
    assert.ok(exactMedia(packet("one", "two"), expected))
    for (const samples of [["one"], ["two", "one"], ["one", "two", "two"], ["one", "one"]]) {
      assert.equal(exactMedia(packet(...samples), expected), false)
    }
  }
})
