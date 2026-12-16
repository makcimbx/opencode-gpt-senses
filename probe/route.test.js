import { test } from "node:test"
import assert from "node:assert/strict"
import { connection, requireMedia, route, routes } from "../src/route.js"
import { attachments } from "../src/source.js"
import { readFileSync } from "node:fs"

const direct = {
  id: "gpt-6.3-astra", providerID: "openai", package: "@opencode/ai/providers/openai/responses",
  settings: { baseURL: "https://chatgpt.com/backend-api/codex" }, capabilities: { input: ["audio", "image"] },
}
const omni = {
  ...direct, providerID: "opencode-omniroute", id: "cx/gpt-6.3-astra",
  settings: { baseURL: "http://localhost:9000/v1" }, package: "aisdk:@ai-sdk/openai-compatible",
}
const stable = "2.5.1", dev = "0.0.0-dev-1441"

test("README installation options are accepted exactly as printed", () => {
  const examples = [...readFileSync(new URL("../README.md", import.meta.url), "utf8").matchAll(/```json\n([^`]+)```/g)]
  assert.equal(examples.length, 2)
  const [, entries] = examples.map(([, text]) => routes(JSON.parse(text).plugins[0].options))
  assert.equal(route({ ...omni, providerID: "my-provider", id: direct.id }, "2.5.2", entries).audio, "compat")
  assert.equal(route(omni, stable, entries), undefined)
})

test("overrides are exact, validated and reevaluated on a model switch", () => {
  const custom = { ...omni, providerID: "test" }
  const entries = routes({ routes: {
    "openai/gpt-6.3-astra": { mode: "compat" },
    "test/cx/gpt-6.3-astra": { mode: "auto", profile: "chat" },
    "opencode-omniroute/cx/gpt-6.3-astra": { mode: "off" },
  } })
  assert.equal(route(direct, dev, entries).audio, "compat")
  assert.equal(route(omni, dev, entries), undefined)
  assert.equal(route(custom, dev, entries).audio, "unavailable")
  assert.equal(route({ ...custom, id: "another" }, dev, entries), undefined)
  assert.equal(route(direct, stable, { "openai/gpt-6.3-astra": { mode: "native" } }).audio, "unavailable")
  assert.throws(() => route({ ...custom, package: direct.package }, stable, entries), /Incompatible adapter/)
  for (const config of [{ mode: "bad" }, { profile: "bad" }, { mod: "off" }]) {
    assert.throws(() => routes({ routes: { "test/model": config } }), /Invalid GPT Senses route/)
  }
})

test("exact builds, independent aliases and unknown WAV fallback", async () => {
  for (const model of [direct, omni, { ...omni, id: "codex/gpt-6.3-astra" }]) {
    assert.equal(route(model, "v2.5.1").attachment, "compat")
    for (const build of ["2.5.2", "0.0.0-dev-1442", "0.0.0-dev-1468", "", undefined, "2.5.1+other"]) {
      const selected = route(model, build)
      assert.throws(() => requireMedia(selected, "audio"), /unverified/)
      requireMedia(selected, "frames")
      const data = Buffer.alloc(48)
      data.write("WAVEfmt ", 8)
      data.writeUInt32LE(32000, 28)
      const part = { type: "media", media: { mediaType: "audio/wav", source: { type: "bytes", data } } }
      const e = { messages: [{ role: "user", content: [part] }] }
      await attachments(e, { selected })
      assert.equal(e.messages[0].content.length, 1)
      assert.match(e.messages[0].content[0].text, /media:.*unverified.*get_media_overview/)
    }
  }
})

test("token sharing is not an API key, or an absent legacy modality", async () => {
  const api = { ...direct, settings: { baseURL: "https://api.openai.com/v1", transport: "http" } }
  const methodFor = (...names) => connection({ integration: { get: () => ({ data: {
    connections: names.map(method => ({ type: "credential", method })),
  } }) } }, api)
  const method = await methodFor("oauth")
  for (const mode of ["native", "compat", "auto", "off"]) {
    const options = { "openai/gpt-6.3-astra": { mode } }
    const selected = route(api, dev, options, { method })
    if (mode === "off") assert.equal(selected, undefined)
    else {
      assert.throws(() => requireMedia(selected, "audio"), /token sharing prohibits/)
      requireMedia(selected, "frames")
      assert.equal(selected.attachment, "unavailable")
    }
  }
  const native = { "openai/gpt-6.3-astra": { mode: "native" } }
  assert.equal(route(api, dev, native, { method: await methodFor("key") }).audio, "native")
  assert.equal(route(api, dev, {}, { method: "key" }).audio, "unavailable")
  assert.equal(route(api, dev, native, { method: await methodFor("key", "oauth") }).audio, "unavailable")
  assert.equal(route({ ...direct, capabilities: { input: ["image"] } }, stable).audio, "compat")
  assert.equal(route({ ...direct, settings: { ...direct.settings, transport: "http" } }, stable).audio, "unavailable")
})

test("the active OpenAI sign-in wins over other available methods and is resolved on each request", async () => {
  const api = { ...direct, settings: { baseURL: "https://api.openai.com/v1" } }
  const key = { type: "env" }, oauth = { type: "credential", method: "oauth" }
  let active = key, lists = 0
  const ctx = { integration: {
    get() { lists++; return { data: { connections: [oauth, key] } } },
    connection: { async active(id) {
      assert.equal(id, "openai")
      if (active instanceof Error) throw active
      return active
    } },
  } }
  const select = async () => route(api, dev, { "openai/gpt-6.3-astra": { mode: "native" } },
    { method: await connection(ctx, api) })
  assert.equal((await select()).audio, "native")
  active = oauth
  assert.match((await select()).reason, /token sharing prohibits/)
  for (active of [undefined, new Error("offline")]) assert.equal((await select()).via, "unknown")
  assert.equal(lists, 0)
  delete ctx.integration.connection
  assert.equal((await select()).via, "unknown")
  assert.equal(lists, 1)
})

test("dev-1467 follows the blind comparison only on its verified connections", () => {
  const build = "v0.0.0-dev-1467"
  const sleev = { ...direct, settings: omni.settings, headers: { "sleeve-provider": "codex" } }
  const api = { ...direct, settings: { baseURL: "https://api.openai.com/v1" } }
  for (const [model, attachment, audio] of [
    [direct, "native", "native"], [sleev, "unavailable", "native"],
    [omni, "compat", "compat"], [{ ...omni, id: "codex/gpt-6.3-astra" }, "compat", "compat"],
  ]) {
    const selected = route(model, build)
    assert.deepEqual([selected.attachment, selected.audio], [attachment, audio])
  }
  for (const method of ["oauth", "key", undefined]) {
    assert.equal(route(api, build, {}, { method }).audio, "unavailable")
  }
  assert.equal(route({ ...sleev, headers: {} }, build), undefined)
})

test("native support is specific to adapter, build, modality and origin", () => {
  for (const [model, build, audio, attachment = audio] of [
    [direct, stable, "compat"], [direct, dev, "native"], [omni, stable, "compat"], [omni, dev, "compat"],
    [{ ...omni, id: "codex/gpt-6.3-astra" }, dev, "compat"],
    [{ ...direct, settings: omni.settings, headers: { "sleeve-provider": "codex" } }, dev, "native", "unavailable"],
    [{ ...direct, capabilities: { input: ["image"] } }, dev, "unavailable"],
    [direct, "unknown", "unavailable"],
  ]) {
    const r = route(model, build)
    assert.deepEqual([r.audio, r.attachment, r.frames], [audio, attachment, true])
  }
  for (const edit of [{ package: omni.package }, { providerID: "test" }, { id: "other" },
    { settings: { baseURL: "https://example.org" } }]) assert.equal(route({ ...direct, ...edit }, stable), undefined)
})
