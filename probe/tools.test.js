import { test } from "node:test"
import assert from "node:assert/strict"
import { register } from "../src/tools.js"

test("parallel long reads reserve once before history; a later step can proceed", async t => {
  const tools = {}
  const sound = { type: "file", uri: "data:audio/wav;base64," + "Q".repeat(1280104) }
  const scope = await register({ tool: { transform: fn => fn({
    get: key => tools[key], add: t => { tools[t.name] = t },
  }) } }, async () => ({ content: [sound] }))
  t.after(scope.close)
  const event = { sessionID: "s", messages: [] }
  const run = () => tools.read_audio.execute({ start: 0, end: 30 }, event)
  scope(event, { audio: "native" })
  const [first, second] = await Promise.allSettled([run(), run()])
  assert.equal(first.value.content[0], sound)
  assert.match(second.reason.message, /2 MiB.*Shorten/)
  scope(event, { audio: "native" })
  assert.equal((await run()).content[0], sound)
})

test("Sleev limits fresh audio to four clips per step without counting frames", async t => {
  const tools = {}
  const scope = await register({ tool: { transform: fn => fn({
    get: key => tools[key], add: t => { tools[t.name] = t },
  }) } }, (_, kind) => ({ content: [{ type: "file", uri: kind === "frames" ? "data:image/jpeg;base64,AAAA" : "data:audio/wav;base64,QUJD" }] }))
  t.after(scope.close)
  const event = { sessionID: "s", messages: [] }
  const selected = { via: "sleev", audio: "compat", frames: true }
  const read = () => tools.read_audio.execute({ start: 0, end: 1 }, event)
  scope(event, selected)
  await Promise.all(Array.from({ length: 4 }, read))
  await tools.read_video.execute({ kind: "frames" }, event)
  await assert.rejects(read(), /four audio segments/)
  scope(event, selected)
  await read()
})

test("operation stays distinct from requested tracks", async () => {
  const tools = {}
  const scope = await register({ tool: { transform: fn => fn({
    get: key => tools[key], add: t => { tools[t.name] = t },
  }) } }, (_, kind, input, call, operation) => [operation, kind])
  const call = { sessionID: "one" }
  scope(call, { audio: "native" })
  const args = { source: "clip.mp4", start: 0, end: 1 }
  assert.deepEqual(tools.get_media_info.input.required, ["source"])
  assert.deepEqual(tools.get_media_overview.input.required, ["source"])
  assert.deepEqual(await tools.get_media_overview.execute({ source: args.source, kind: "audio" }, call), ["overview", "overview"])
  for (const name of ["read_audio", "read_video"]) assert.deepEqual(tools[name].input.required, Object.keys(args))
  assert.deepEqual(await tools.read_audio.execute(args, call), ["audio", "audio"])
  assert.deepEqual(await tools.read_video.execute({ ...args, kind: "audio" }, call), ["video", "audio"])
})

test("comparing many references can continue in the same turn", async t => {
  const tools = {}
  const scope = await register({ tool: { transform: fn => fn({
    get: key => tools[key], add: t => { tools[t.name] = t },
  }) } }, (_, kind, input) => ({ content: [{ type: "text", text: input.source }] }))
  t.after(scope.close)
  const event = { sessionID: "one", messages: [{ role: "user" }] }
  for (const name of ["get_media_info", "get_media_overview", "read_video", "read_audio"]) {
    scope(event, { frames: true, audio: "native" })
    const content = []
    for (let i = 0; i < 16; i++) {
      const source = `ref-${i}.mp4`
      const result = await tools[name].execute({ source, start: 0, end: 1 }, event)
      assert.equal(result.content[0].text, source)
      content.push({ name, result })
    }
    event.messages.push({ role: "tool", content })
  }
})

test("tools follow the route, avoid collisions and leave read unchanged", async () => {
  for (const collision of [false, true]) {
    const tools = { read: { original: true } }
    if (collision) tools.read_audio = tools.get_media_overview = { original: true }
    const scope = await register({ tool: { transform: fn => fn({
      get: key => tools[key], add: t => { tools[t.name] = t },
    }) } }, (_state, kind) => kind)
    const event = { sessionID: "one", tools: { ...tools } }
    scope(event, { frames: true, audio: "unavailable" })
    assert.deepEqual(Object.keys(event.tools).sort(), ["get_media_info", "get_media_overview", "read", "read_audio", "read_video"])
    if (!collision) assert.equal(await tools.get_media_overview.execute({ source: "a" }, event), "overview")
    assert.equal(await tools.read_video.execute({ kind: "frames" }, event), "frames")
    assert.equal(await tools.read_video.execute({}, event), "both") // default resolved after inspection
    scope(event, undefined)
    assert.deepEqual(event.tools, collision ? { read: { original: true }, read_audio: { original: true }, get_media_overview: { original: true } } : { read: { original: true } })
    await assert.rejects(tools.get_media_info.execute({}, event), /inactive/)
  }
})
