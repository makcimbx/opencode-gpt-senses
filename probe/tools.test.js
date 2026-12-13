import { test } from "node:test"
import assert from "node:assert/strict"
import { register } from "../src/tools.js"

test("a continuation counts earlier calls, a new turn resets the limit", async () => {
  const tools = {}
  const scope = await register({ tool: { transform: fn => fn({
    get: key => tools[key], add: t => { tools[t.name] = t },
  }) } }, () => "ok")
  const event = { sessionID: "one", messages: [{ role: "user" }, { role: "tool",
    content: Array(11).fill({ name: "read_video" }) }] }
  const call = () => tools.get_media_info.execute({}, event)
  scope(event, {})
  assert.equal(await call(), "ok")
  await assert.rejects(call(), /12 media calls/)
  event.messages.push({ role: "user" })
  scope(event, {})
  assert.equal(await call(), "ok")
})

test("tools follow the route, avoid collisions and leave read unchanged", async () => {
  for (const collision of [false, true]) {
    const tools = { read: { original: true } }
    if (collision) tools.read_audio = { original: true }
    const scope = await register({ tool: { transform: fn => fn({
      get: key => tools[key], add: t => { tools[t.name] = t },
    }) } }, (_state, kind) => kind)
    const event = { sessionID: "one", tools: { ...tools } }
    scope(event, { frames: true, audio: "unavailable" })
    assert.deepEqual(Object.keys(event.tools).sort(), ["get_media_info", "read", "read_audio", "read_video"])
    assert.equal(await tools.read_video.execute({ kind: "frames" }, event), "frames")
    await assert.rejects(tools.read_video.execute({}, event), /Audio delivery unavailable/)
    scope(event, undefined)
    assert.deepEqual(event.tools, collision ? { read: { original: true }, read_audio: { original: true } } : { read: { original: true } })
    await assert.rejects(tools.get_media_info.execute({}, event), /inactive/)
  }
})
