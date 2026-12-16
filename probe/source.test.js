import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdir, symlink, unlink, writeFile, readFile, stat } from "node:fs/promises"
import { join } from "node:path"
import { spawnSync } from "node:child_process"
import { profile } from "./profile.js"
import { attachments, authorized, dispose, localInput, withSource } from "../src/source.js"
import { register } from "../src/tools.js"
import { animationFixture, generate } from "./fixtures.js"
import { animation } from "../src/animation.js"
import { pathToFileURL } from "node:url"

test("attachment identity, expiry, short WAV pass-through and temporary file cleanup", async t => {
  const { cwd, cleanup } = profile()
  t.after(cleanup)
  generate(cwd)
  const path = join(cwd, "attachment.wav")
  const wav = await readFile(path)
  const part = (mediaType, source) => ({ type: "media", filename: "same", media: { mediaType, source } })
  const messages = [{ role: "user", content: [
    part("audio/wav", { type: "base64", data: wav.toString("base64") }),
    part("video/mp4", { type: "bytes", data: wav }),
    part("video/mp4", { type: "url", url: pathToFileURL(path).href }),
    part("audio/wav", { type: "bytes", data: Buffer.concat(Array(20).fill(wav)) }),
  ] }]
  const state = { selected: { attachment: "native" } }
  const event = { sessionID: "one", messages }
  await attachments(event, state)
  assert.deepEqual(event.messages[0].content.filter(p => p.type === "media"), [messages[0].content[0]])
  const keys = [...state.sources.keys()]
  assert.equal(keys.length, 4)
  const foreign = { selected: { attachment: "unavailable" } }
  const other = { sessionID: "two", messages }
  await attachments(other, foreign)
  assert.ok(other.messages[0].content.every(p => p.type === "text"))
  await assert.rejects(withSource({}, {}, foreign.sources, keys[0], readFile), /expired/)
  for (const key of keys.slice(0, 2)) {
    let temp
    await assert.rejects(withSource({}, {}, state.sources, key, async file => {
      temp = file
      assert.deepEqual(await readFile(file), wav)
      throw Error("cancelled")
    }), /cancelled/)
    await assert.rejects(stat(temp), /ENOENT/)
  }
  const ctx = { location: { directory: cwd, project: { canonical: cwd } }, permission: { assert() { throw Error("denied") } } }
  await assert.rejects(withSource(ctx, {}, state.sources, keys[2], readFile), /denied/)
  state.sources.get(keys[2]).expiresAt = Date.now()
  await assert.rejects(withSource(ctx, {}, state.sources, keys[2], readFile), /expired/)
})

const sessionID = "s", messageID = "m"
const part = (source = { type: "bytes", data: Buffer.from("abc") }) =>
  ({ type: "media", filename: "same", media: { mediaType: "video/mp4", source } })
const input = (...content) => ({ sessionID, tools: {}, messages: [{ id: messageID, role: "user", content }] })
const summary = () => ({ sessionID, messages: [{ role: "user", id: "new", content: [{ type: "text", text: "summary" }] }] })
const keys = e => JSON.stringify(e.messages).match(/media:[a-f0-9]{32}/g) ?? []

test("container bounds distinguish extensionless animations; no filesystem reads in context", async t => {
  const { cwd, cleanup } = profile()
  t.after(cleanup)
  const cache = new WeakMap()
  const unrelated = { data: "A".repeat(1024) }
  assert.equal(animation(unrelated, cache), false)
  assert.equal(cache.has(unrelated), false)
  for (const format of ["gif", "apng", "webp"]) {
    const file = animationFixture(cwd, format)
    const data = await readFile(file)
    const still = await readFile(animationFixture(cwd, format === "apng" ? "png" : format, true))
    const mediaType = `image/${format === "apng" ? "png" : format}`
    const image = source => ({ type: "media", media: { mediaType, source } })
    const source = { type: "base64", data: data.toString("base64") }
    assert.equal(animation(source, cache), true)
    const saved = cache.get(source)
    assert.ok(animation(source, cache))
    assert.equal(cache.get(source), saved)
    assert.equal(animation({ data: data.subarray(0, -3) }, cache), false)
    const normal = image({ type: "bytes", data: still })
    const e = input(normal, image(source))
    const state = { selected: {} }
    await attachments(e, state)
    assert.equal(e.messages[0].content[0], normal)
    assert.equal(keys(e).length, 1)
    assert.ok(!JSON.stringify(e).includes(source.data))
    const url = pathToFileURL(file).href
    const local = input(image({ type: "url", url }))
    await attachments(local, { selected: {} })
    assert.deepEqual(local.messages[0].content, [image({ type: "url", url })])
    const ctx = { location: { directory: cwd, project: { canonical: cwd } }, permission: { assert() { throw Error("denied") } } }
    await assert.rejects(withSource(ctx, {}, state.sources, file, readFile), /denied/)
  }
  assert.doesNotMatch(localInput.at(-1), /image2|concat|hls/)
})

test("stable source across positions and encodings; hidden keys give no access and expire", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] })
  const tick = n => t.mock.timers.tick(n * 60000)
  const scope = await register({ tool: { transform() {} } })
  t.after(scope.close)
  const first = input(part())
  const state = scope(first, { profile: "sleev" })
  await attachments(first, state)
  const [key] = keys(first)
  tick(60)
  assert.equal(state.memory.used, 0)
  const shifted = input({ type: "text", text: "x" }, part({ type: "base64", data: "YWJj" }))
  shifted.messages.unshift({ role: "user", content: [] })
  await attachments(shifted, scope(shifted, { profile: "cx" }))
  assert.deepEqual(keys(shifted), [key])
  assert.equal(state.memory.used, 3)
  scope(input(), undefined)
  tick(2)
  const back = input(part())
  await attachments(back, scope(back, { profile: "sleev" }))
  assert.deepEqual(back.messages, first.messages)
  const next = summary()
  next.messages[0].content[0].text = key
  attachments(next, state)
  const read = () => withSource({}, { sessionID }, state.sources, key, readFile)
  assert.equal(state.memory.used, 0)
  tick(14)
  await assert.rejects(read(), /Attach the file again/)
  const returned = input(part())
  attachments(returned, state)
  assert.deepEqual(keys(returned), [key])
  assert.equal((await read()).toString(), "abc")
  attachments(summary(), state)
  tick(14)
  attachments(summary(), state)
  await assert.rejects(read(), /expired/)
  tick(1)
  assert.equal(state.memory.used, 0)
  assert.equal(state.sources.size, 0)
  const again = input(part())
  again.messages.push({ role: "user", id: "more", content: [] })
  attachments(again, state)
  assert.deepEqual(again.messages[0], first.messages[0])
  assert.match(again.messages[1].content[0].text, /"same"/)
  assert.notEqual(keys(again).at(-1), key)
  await assert.rejects(read(), /expired/)
  dispose(state)
  assert.equal(state.memory.used, 0)
})

test("evict inaccessible bytes immediately and restore visible bytes without changing the label", async () => {
  const state = { selected: {} }, original = input(part())
  await attachments(original, state)
  await attachments(summary(), state)
  assert.equal(state.memory.used, 0)
  const again = input(part())
  await attachments(again, state)
  assert.deepEqual(keys(again), keys(original))
  assert.equal(state.memory.used, 3)
  dispose(state)
})

test("per-instance and per-session attachment memory are bounded", async () => {
  const state = { selected: {}, memory: { used: 256 * 1024 ** 2 } }
  const full = input(part())
  await attachments(full, state)
  assert.match(JSON.stringify(full), /memory limit/)
  state.memory.used = 0
  const large = Buffer.alloc(1024 ** 2 * 32 + 1)
  const e = input(part({ type: "bytes", data: large }), { ...part({ type: "bytes", data: large }), id: "other" })
  await attachments(e, state)
  assert.equal(keys(e).length, 1)
  assert.equal(state.memory.used, large.length)
  const compact = summary()
  attachments(compact, state)
  assert.equal(state.memory.used, 0)
  assert.deepEqual(keys(compact), [])
  dispose(state)
})

test("file attachments require original target, current visibility and permissions", async t => {
  const { cwd, cleanup } = profile()
  t.after(cleanup)
  const path = join(cwd, "current"), original = join(cwd, "a"), other = join(cwd, "b")
  for (const file of [original, other]) {
    await mkdir(file)
    await writeFile(join(file, "same"), file)
  }
  await symlink(original, path, "junction")
  const file = join(path, "same")
  const state = { selected: {} }
  t.after(() => dispose(state))
  const e = input(part({ type: "url", url: pathToFileURL(file).href }))
  let allow = true, permissions = 0
  const ctx = { location: { directory: cwd, project: { canonical: cwd } },
    permission: { assert() { permissions++; if (!allow) throw Error("denied") } } }
  await attachments(e, state)
  const read = (id = sessionID) => withSource(ctx, { sessionID: id }, state.sources, keys(e)[0], readFile)
  await assert.rejects(read("other"), /expired/)
  assert.equal((await read()).toString(), original)
  attachments(summary(), state)
  await assert.rejects(read(), /expired/)
  attachments(input(part({ type: "url", url: pathToFileURL(file).href })), state)
  assert.equal(permissions, 1)
  assert.equal((await read()).toString(), original)
  allow = false
  await assert.rejects(read(), /denied/)
  allow = true
  await unlink(path)
  await symlink(other, path, "junction")
  await assert.rejects(read(), /changed/)
  attachments(input(), state)
  await assert.rejects(read(), /expired/)
  assert.equal(state.sources.size, 0)
})

test("check both the requested and actual local file before every operation", async t => {
  const { cwd, cleanup } = profile()
  t.after(cleanup)
  const directory = join(cwd, "project")
  await mkdir(directory)
  const calls = []
  const ctx = {
    location: { directory, project: { canonical: directory } },
    permission: { assert(e) {
      calls.push(e.action)
      if (e.resources.includes(join(cwd, "private.wav"))) throw Error("permission denied")
    } },
  }
  const file = join(directory, "found audio.wav")
  await writeFile(file, "#EXTM3U\n#EXTINF:4,\nhttps://example.invalid/audio.ts")
  assert.equal(await authorized(ctx, {}, "found audio.wav"), file)
  assert.equal(await authorized(ctx, {}, file), file)
  await writeFile(join(cwd, "private.wav"), "private")
  await symlink(cwd, join(directory, "outside"), "junction")
  await assert.rejects(authorized(ctx, {}, "outside/private.wav"), /permission denied/)
  assert.deepEqual(calls, ["read", "read", "external_directory", "read"])
  for (const bad of ["https://example.org/a", "\\\\host\\x", "//host/x", "file:///foo", "a.m3u8"]) {
    await assert.rejects(authorized(ctx, {}, bad), /local/)
  }
  const probe = spawnSync("ffprobe", ["-v", "error", ...localInput, file], { timeout: 5000, encoding: "utf8" })
  assert.equal(probe.status, 1)
  assert.doesNotMatch(probe.stderr, /example\.invalid/)
})
