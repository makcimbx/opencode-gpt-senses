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
const sleev = { ...direct, settings: omni.settings, headers: { "sleeve-provider": "codex" } }
const legacy = { ...direct, capabilities: { input: ["image"] } }

test("README installation options are accepted exactly as printed", () => {
  const examples = [...readFileSync(new URL("../README.md", import.meta.url), "utf8").matchAll(/```json\n([^`]+)```/g)]
  assert.equal(examples.length, 2)
  const [, entries] = examples.map(([, text]) => routes(JSON.parse(text).plugins[0].options))
  assert.equal(route({ ...omni, providerID: "my-provider", id: direct.id }, entries).audio, "compat")
  assert.equal(route(omni, entries), undefined)
})

test("Astra aliases use the last model segment, while overrides use the entire route", () => {
  const alias = { ...omni, providerID: "omniroute-makcimbx", id: "codex/gpt-6.3-astra" }
  const entries = routes({ routes: {
    "omniroute-makcimbx/codex/gpt-6.3-astra": { mode: "off" },
  } })
  assert.equal(route(alias).audio, "compat")
  assert.equal(route(alias, entries), undefined)
  assert.equal(route({ ...alias, providerID: "other" }, entries).audio, "compat")
  for (const id of [direct.id, "cx/gpt-6.3-astra", "team/another/gpt-6.3-astra"]) {
    const model = { ...alias, id }
    assert.equal(route(model, entries).audio, "compat")
    assert.equal(route(model, entries, { sdk: false }).audio, "unavailable")
  }
  for (const id of ["codex/not-gpt-6.3-astra", "gpt-6.3-astra-mini", "gpt-6.3-astra/other", "gpt-6.3-astra/"]) {
    assert.equal(route({ ...alias, id }), undefined)
  }
})

test("Astra on an unverified endpoint retains metadata and supported frames", () => {
  const alias = { providerID: "custom", id: "team/gpt-6.3-astra" }
  assert.equal(route({ ...direct, ...alias }).audio, "native")
  assert.equal(route({ ...sleev, ...alias }).attachment, "compat")
  assert.equal(route({ ...omni, ...alias, headers: sleev.headers }).protocol, "chat")
  for (const baseURL of ["https://example.org/v1", "http://localhost:9000/v2", undefined]) {
    const selected = route({ ...omni, ...alias, settings: { baseURL } })
    requireMedia(selected, "frames")
    assert.throws(() => requireMedia(selected, "both"), /unverified/)
    assert.equal(selected.attachment, "unavailable")
  }
  for (const baseURL of ["file://localhost/v1", "invalid"]) {
    assert.equal(route({ ...omni, ...alias, settings: { baseURL } }), undefined)
  }
  assert.equal(route({ ...omni, ...alias, package: direct.package }).audio, "unavailable")
  assert.equal(route({ ...omni, ...alias, settings: { ...omni.settings, transport: "websocket" } }).audio, "unavailable")
})

test("Chat drivers select their own hook even with audio declared and a local model name", () => {
  const model = { ...omni, id: "local", modelID: "codex/gpt-6.3-astra", settings: { baseURL: "http://[::1]:8000/proxy/v1/" } }
  const off = { "opencode-omniroute/local": { mode: "off" } }
  for (const name of ["openai-compatible", "openai/chat"]) {
    const builtin = { ...model, package: `@opencode/ai/providers/${name}` }
    assert.equal(route(builtin, off), undefined)
    assert.equal(route(builtin, {}, { sdk: false, ws: false }).audio, "compat")
    assert.match(route(builtin, {}, { http: false }).reason, /http.request/)
    assert.match(route(builtin, { "opencode-omniroute/local": { mode: "native" } }).reason, /Native audio unsupported/)
  }
  assert.equal(route(model, {}, { http: false }).audio, "compat")
  assert.equal(route({ ...model, modelID: "other" }), undefined)
  assert.equal(route({ ...sleev, headers: { "Sleeve-Provider": "codex" } }).via, "sleev")
})

test("a custom adapter needs an exact package, route and explicit delivery mode", () => {
  const model = { ...omni, package: "custom/chat", settings: { baseURL: "https://example.org/proxy" } }
  const config = { profile: "chat", adapter: model.package }
  const entries = options => routes({ routes: { "opencode-omniroute/cx/gpt-6.3-astra": options } })
  const enabled = entries({ ...config, mode: "compat" })
  assert.match(route(model).reason, /Unknown media adapter/)
  assert.equal(route(model, entries(config)).audio, "unavailable")
  assert.equal(route(model, enabled).audio, "compat")
  assert.equal(route(model, enabled, { http: false }).audio, "unavailable")
  assert.equal(route({ ...model, providerID: "other" }, enabled).audio, "unavailable")
  assert.throws(() => route(omni, enabled), /Incompatible adapter/)
  assert.throws(() => route(omni, entries({ profile: "responses", adapter: omni.package })), /Incompatible adapter/)
  assert.throws(() => entries({ adapter: "custom/chat" }), /Invalid GPT Senses route/)
  assert.throws(() => entries({ profile: "chat", adapter: " " }), /Invalid GPT Senses route/)
})

test("overrides are exact, validated and reevaluated on a model switch", () => {
  const custom = { ...omni, providerID: "test", settings: { baseURL: "https://example.org/v1" } }
  const entries = routes({ routes: {
    "openai/gpt-6.3-astra": { mode: "compat" },
    "test/cx/gpt-6.3-astra": { mode: "auto", profile: "chat" },
    "opencode-omniroute/cx/gpt-6.3-astra": { mode: "off" },
  } })
  assert.equal(route(direct, entries).audio, "compat")
  assert.equal(route(omni, entries), undefined)
  assert.equal(route(custom, entries).audio, "unavailable")
  assert.equal(route({ ...custom, id: "another" }, entries), undefined)
  for (const model of [legacy, omni]) {
    const native = { [`${model.providerID}/${model.id}`]: { mode: "native" } }
    assert.equal(route(model, native).audio, "unavailable")
  }
  assert.throws(() => route({ ...custom, package: direct.package }, entries), /Incompatible adapter/)
  for (const config of [{ mode: "bad" }, { profile: "bad" }, { mod: "off" }]) {
    assert.throws(() => routes({ routes: { "test/model": config } }), /Invalid GPT Senses route/)
  }
})

test("unverified connections keep WAV references and frames without sending audio", () => {
  const api = { ...direct, settings: { baseURL: "https://api.openai.com/v1" } }
  const selected = route(api, {}, { method: "key" })
  assert.throws(() => requireMedia(selected, "audio"), /unverified/)
  requireMedia(selected, "frames")
  const data = Buffer.alloc(48)
  data.write("WAVEfmt ", 8)
  data.writeUInt32LE(32000, 28)
  const part = { type: "media", media: { mediaType: "audio/wav", source: { type: "bytes", data } } }
  const e = { messages: [{ role: "user", content: [part] }] }
  attachments(e, { selected })
  assert.equal(e.messages[0].content.length, 1)
  assert.match(e.messages[0].content[0].text, /media:.*unverified.*get_media_overview/)
})

test("token sharing is not an API key, or an absent legacy modality", async () => {
  const api = { ...direct, settings: { baseURL: "https://api.openai.com/v1", transport: "http" } }
  const methodFor = (...names) => connection({ integration: { get: () => ({ data: {
    connections: names.map(method => ({ type: "credential", method })),
  } }) } }, api)
  const method = await methodFor("oauth")
  for (const mode of ["native", "compat", "auto", "off"]) {
    const options = { "openai/gpt-6.3-astra": { mode } }
    const selected = route(api, options, { method })
    if (mode === "off") assert.equal(selected, undefined)
    else {
      assert.throws(() => requireMedia(selected, "audio"), /token sharing prohibits/)
      requireMedia(selected, "frames")
      assert.equal(selected.attachment, "unavailable")
    }
  }
  const native = { "openai/gpt-6.3-astra": { mode: "native" } }
  assert.equal(route(api, native, { method: await methodFor("key") }).audio, "native")
  assert.equal(route(api, {}, { method: "key" }).audio, "unavailable")
  assert.equal(route(api, native, { method: await methodFor("key", "oauth") }).audio, "unavailable")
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
  const select = async () => route(api, { "openai/gpt-6.3-astra": { mode: "native" } },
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

test("an API alias cannot borrow another provider's sign-in or override token sharing", async () => {
  const alias = { ...direct, providerID: "custom", id: "team/gpt-6.3-astra", settings: { baseURL: "https://api.openai.com/v1" } }
  const ctx = { integration: { connection: { active: id => ({ method: id === alias.providerID ? "oauth" : "key" }) } } }
  const entries = { "custom/team/gpt-6.3-astra": { profile: "responses", mode: "native" } }
  const selected = route(alias, entries, { method: await connection(ctx, alias) })
  assert.throws(() => requireMedia(selected, "audio"), /token sharing prohibits/)
})

test("auto uses the adapter, input capabilities and verified connection for each position", () => {
  const api = { ...direct, settings: { baseURL: "https://api.openai.com/v1" } }
  for (const [model, attachment, audio] of [
    [direct, "native", "native"], [sleev, "compat", "compat"],
    [legacy, "compat", "compat"], [{ ...sleev, capabilities: legacy.capabilities }, "compat", "compat"],
    [omni, "compat", "compat"], [{ ...omni, id: "codex/gpt-6.3-astra" }, "compat", "compat"],
  ]) {
    const selected = route(model)
    assert.deepEqual([selected.attachment, selected.audio, selected.frames], [attachment, audio, true])
  }
  for (const method of ["oauth", "key", undefined]) {
    assert.equal(route(api, {}, { method }).audio, "unavailable")
  }
  assert.equal(route({ ...sleev, headers: {} }).audio, "unavailable")
})

test("Sleev auto defers native audio only with both send hooks, and honors explicit native", () => {
  for (const hooks of [{ ws: false }, { http: false }]) {
    const selected = route(sleev, {}, hooks)
    assert.deepEqual([selected.audio, selected.attachment], ["native", "native"])
  }
  for (const mode of ["native", "compat"]) {
    const selected = route(sleev, { "openai/gpt-6.3-astra": { profile: "sleev", mode } })
    assert.deepEqual([selected.audio, selected.attachment], [mode, mode])
  }
})

test("auto does not transfer support to another transport, adapter or origin", () => {
  assert.equal(route({ ...direct, settings: { ...direct.settings, transport: "http" } }).audio, "unavailable")
  assert.equal(route({ ...omni, settings: { ...omni.settings, transport: "websocket" } }).audio, "unavailable")
  assert.equal(route({ ...direct, id: "other" }), undefined)
  for (const edit of [{ package: omni.package }, { package: "@opencode/ai/providers/openai-compatible/responses" },
    { settings: { baseURL: "https://example.org" } }]) assert.equal(route({ ...direct, ...edit }).audio, "unavailable")
})
