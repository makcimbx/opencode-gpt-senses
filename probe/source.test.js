import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdir, symlink, writeFile, readFile, stat } from "node:fs/promises"
import { join } from "node:path"
import { spawnSync } from "node:child_process"
import { profile } from "./profile.js"
import { attachments, authorized, localInput, withSource } from "../src/source.js"
import { generate } from "./fixtures.js"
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
  attachments(event, state)
  assert.deepEqual(event.messages[0].content.filter(p => p.type === "media"), [messages[0].content[0]])
  const keys = [...state.sources.keys()]
  assert.equal(keys.length, 4)
  const foreign = { selected: { attachment: "unavailable" } }
  const other = { sessionID: "two", messages }
  attachments(other, foreign)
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
