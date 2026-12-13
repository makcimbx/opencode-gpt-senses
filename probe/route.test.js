import { test } from "node:test"
import assert from "node:assert/strict"
import { route, routes } from "../src/route.js"

const direct = {
  id: "gpt-6.3-astra", providerID: "openai", package: "@opencode/ai/providers/openai/responses",
  settings: { baseURL: "https://chatgpt.com/backend-api/codex" }, capabilities: { input: ["audio", "image"] },
}
const omni = {
  ...direct, providerID: "opencode-omniroute", id: "cx/gpt-6.3-astra",
  settings: { baseURL: "http://localhost:9000/v1" }, package: "aisdk:@ai-sdk/openai-compatible",
}
const stable = "2.5.1", dev = "0.0.0-dev-1441"

test("overrides are exact, validated and reevaluated on a model switch", () => {
  const custom = { ...omni, providerID: "test" }
  const entries = routes({ routes: {
    "openai/gpt-6.3-astra": { mode: "compat" },
    "test/cx/gpt-6.3-astra": { mode: "auto", profile: "chat" },
    "opencode-omniroute/cx/gpt-6.3-astra": { mode: "off" },
  } })
  assert.equal(route(direct, dev, entries).audio, "compat")
  assert.equal(route(omni, dev, entries), undefined)
  assert.equal(route(custom, dev, entries).audio, "compat")
  assert.equal(route({ ...custom, id: "another" }, dev, entries), undefined)
  assert.equal(route(direct, stable, { "openai/gpt-6.3-astra": { mode: "native" } }).audio, "unavailable")
  assert.throws(() => route({ ...custom, package: direct.package }, stable, entries), /Incompatible adapter/)
  for (const config of [{ mode: "bad" }, { profile: "bad" }, { mod: "off" }]) {
    assert.throws(() => routes({ routes: { "test/model": config } }), /Invalid GPT Senses route/)
  }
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
