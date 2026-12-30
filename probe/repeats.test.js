import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { test } from "node:test"
import plugin from "../src/index.js"
import { audioLimit } from "../src/delivery.js"
import { profile } from "./profile.js"

const model = { providerID: "omni", id: "codex/gpt-6.3-astra", package: "aisdk:@ai-sdk/openai-compatible",
  settings: { baseURL: "http://localhost:9000/v1" }, capabilities: { input: ["image"] } }
const audio = result => result.some(p => p.mime === "audio/wav")
const user = id => ({ id, role: "user", content: [] })
const output = (id, value) => ({ role: "tool", content: [{ id, result: { type: "content", value } }] })

async function fixture(t) {
  const { cwd, cleanup } = profile()
  t.after(cleanup)
  const hooks = {}, tools = {}
  const host = { hook(name, fn) { hooks[name] = fn; return { dispose() {} } } }
  const permission = { assert() {} }
  t.after(await plugin.setup({
    model: { list: () => ({ data: [model] }) }, session: host, aisdk: host,
    location: { directory: cwd, project: { canonical: cwd } }, permission,
    tool: { transform: fn => fn({ get() {}, add(tool) { tools[tool.name] = tool } }) },
  }))
  async function context(messages, sessionID = "s") {
    const event = { sessionID, model, tools, messages }
    await hooks.context(event)
    return event.messages
  }
  const read = async (id, args, sessionID = "s", name = "read_audio") =>
    (await tools[name].execute({ source: "sample.wav", start: 0, end: 1, ...args }, { id, sessionID })).content
  const render = frequency => execFileSync("ffmpeg", ["-y", "-nostdin", "-v", "error", "-f", "lavfi",
    "-i", `sine=f=${frequency}:d=60`, "sample.wav"], { cwd })
  render(440)
  return { context, read, render, permission, cwd }
}

test("232 interleaved calls for 34 intervals add just 34 WAVs, even across context rebuilds", async t => {
  const { context, read, permission } = await fixture(t)
  const access = t.mock.method(permission, "assert")
  const history = [user("u")]
  let bytes = 0
  for (let i = 0; i < 232; i++) {
    await context(history)
    const start = (i * 13) % 34
    const result = await read(String(i), { start, end: start + 2 })
    if (i < 34) {
      assert.ok(audio(result))
      bytes += result[1].uri.split(",")[1].length
    } else {
      assert.equal(result.length, 1)
      assert.match(result[0].text, /Already read/)
    }
    history.push({ role: "assistant", content: [] }, output(String(i), result))
  }
  assert.equal(history.filter(m => m.role === "tool" && audio(m.content[0].result.value)).length, 34)
  assert.ok(bytes > audioLimit)
  assert.equal(access.mock.callCount(), 232)
})

test("repeat detection respects permissions, source revisions, session, user and visible results", async t => {
  const { context, read, render, permission } = await fixture(t)
  const history = [user("1")]
  await context(history)
  const original = await read("a")
  history.push(output("a", original))
  await context(history)
  assert.equal(audio(await read("b", { source: "./sample.wav", kind: "audio" }, "s", "read_video")), false)
  permission.assert = () => { throw Error("denied") }
  await assert.rejects(read("c"), /denied/)
  permission.assert = () => {}
  await context(history, "other")
  assert.ok(audio(await read("d", {}, "other")))
  await context([user("1")]) // Original result removed by compaction.
  const again = await read("e")
  assert.ok(audio(again))
  await context([user("1"), output("e", again), user("2")])
  assert.ok(audio(await read("f")))
  render(880)
  const changed = await read("g")
  assert.ok(audio(changed))
  assert.ok(changed[1].uri !== original[1].uri)
})

test("parallel duplicates reserve once; failed reservations do not suppress a later retry", async t => {
  const { context, read } = await fixture(t)
  await context([user("1")])
  const pair = await Promise.all(["a", "b"].map(id => read(id, { end: 30 })))
  assert.equal(pair.filter(audio).length, 1)
  const other = { start: 30, end: 60 }
  await assert.rejects(read("c", other), /2 MiB/)
  await assert.rejects(read("retry", other), /2 MiB/)
  await context([user("1"), output("a", pair[0]), output("b", pair[1])])
  assert.ok(audio(await read("d", other)))
})

test("inline source identity survives temporary files; mixed selections and frames remain independent", async t => {
  const { context, read, cwd } = await fixture(t)
  const file = join(cwd, "sample.mp4")
  execFileSync("ffmpeg", ["-nostdin", "-v", "error", "-f", "lavfi", "-i", "color=s=64x64:r=2:d=1",
    "-f", "lavfi", "-i", "sine=d=1", "-c:v", "mpeg4", "-c:a", "aac", file])
  const message = { ...user("1"), content: [{ type: "media", media: { mediaType: "video/mp4",
    source: { type: "bytes", data: readFileSync(file) } } }] }
  const [attachment] = await context([message])
  const source = attachment.content[0].text.match(/media:\w+/)[0]
  const video = args => read("v", { source, ...args }, "s", "read_video")
  assert.ok(audio(await video({})))
  assert.equal(audio(await video({ kind: "both", size: 640, fps: 2 })), false)
  assert.ok(audio(await video({ kind: "both", fps: 1 })))
  for (let i = 0; i < 2; i++) assert.equal((await video({ kind: "frames" }))[1].mime, "image/jpeg")
})
