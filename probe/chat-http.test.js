import assert from "node:assert/strict"
import { execFile, execFileSync } from "node:child_process"
import { createServer } from "node:http"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import { cli, profile } from "./profile.js"

// Use the actual OpenCode serializer. The local Chat server requests one tool
// call, then records exactly what a gateway would receive on the next turn.
test("built-in Chat without declared audio: HTTP adaptation", t => check(t))
test("built-in Chat with declared audio still needs HTTP adaptation", t => check(t, { audio: true }))
test("built-in OpenAI Chat with a local model alias", t => check(t, { adapter: "openai/chat", alias: "local-astra" }))
test("built-in Chat on a nonstandard base path accepts an exact opt-in", t => check(t, { custom: true }))

async function check(t, { adapter = "openai-compatible", audio, alias, custom } = {}) {
  const { cwd, env, cleanup } = profile()
  t.after(cleanup)
  const id = "codex/gpt-6.3-astra"
  const name = alias ?? id
  const provider = "omniroute-makcimbx"
  const path = custom ? "/proxy/team" : "/v1"
  const source = "check.mp4"
  execFileSync("ffmpeg", ["-nostdin", "-v", "error", "-f", "lavfi", "-i", "color=c=blue:s=64x64:r=2:d=1",
    "-f", "lavfi", "-i", "sine=f=660:d=1", "-c:v", "mpeg4", "-c:a", "aac", source], { cwd })
  execFileSync("ffmpeg", ["-nostdin", "-v", "error", "-f", "lavfi", "-i", "sine=f=440:d=0.25", "short.wav"], { cwd })
  const requests = []
  const server = createServer(async (req, res) => {
    if (req.url !== `${path}/chat/completions`) return res.writeHead(404).end()
    let text = ""
    req.setEncoding("utf8")
    for await (const chunk of req) text += chunk
    const body = JSON.parse(text)
    const tools = body.tools?.map(tool => tool.function?.name) ?? []
    const run = tools.includes("read_video") && !requests.length
    if (tools.length) requests.push({ tools, body })
    const args = { source, start: 0, end: 1, kind: "both", fps: 1 }
    const delta = run ? { tool_calls: [{ index: 0, id: "call_1", type: "function",
      function: { name: "read_video", arguments: JSON.stringify(args) } }] } : { content: "ok" }
    res.writeHead(200, { "content-type": "text/event-stream" })
    for (const [part, finish] of [[{ role: "assistant", ...delta }, null], [{}, run ? "tool_calls" : "stop"]]) {
      const event = { id: "chatcmpl-test", object: "chat.completion.chunk", created: 1, model: id,
        choices: [{ index: 0, delta: part, finish_reason: finish }] }
      res.write(`data: ${JSON.stringify(event)}\n\n`)
    }
    res.end("data: [DONE]\n\n")
  })
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve))
  t.after(() => server.close())
  env.SENSES_TEST_KEY = "local-test"
  const plugin = fileURLToPath(new URL("../", import.meta.url))
  const options = { routes: { [`${provider}/${name}`]: { mode: "compat", profile: "chat" } } }
  env.OPENCODE_CONFIG_CONTENT = JSON.stringify({
    plugins: [custom ? { package: plugin, options } : plugin],
    providers: { [provider]: {
      env: ["SENSES_TEST_KEY"], package: `@opencode/ai/providers/${adapter}`,
      settings: { baseURL: `http://127.0.0.1:${server.address().port}${path}` },
      models: { [name]: { modelID: id, capabilities: { input: audio ? ["text", "image", "audio"] : ["text", "image"], tools: true } } },
    } },
  })
  const run = promisify(execFile)(cli, ["run", "--standalone", "--format", "json", "--title", "Local test",
    "--file", "short.wav", "--model", `${provider}/${name}`, "Inspect check.mp4"], { cwd, env, timeout: 30000 })
  run.child.stdin.end()
  const { stdout, stderr } = await run.catch(e => { t.diagnostic(e.stdout.slice(-500)); throw e })
  assert.equal(requests.length, 2, `${stdout.slice(-500)}\n${stderr.slice(-500)}`)
  for (const name of ["read_audio", "read_video", "get_media_info", "get_media_overview"]) {
    assert.ok(requests[0].tools.includes(name))
  }
  for (const [i, { body }] of requests.entries()) {
    assert.equal(body.model, id)
    assert.ok(!JSON.stringify(body).includes("gpt-senses:v1:"))
    const parts = body.messages.flatMap(m => m.role === "user" && Array.isArray(m.content) ? m.content : [])
    assert.ok(parts.some(p => p.text?.includes("Inspect check.mp4")))
    const types = parts.filter(p => p.type !== "text").map(p => p.type)
    assert.deepEqual(types, i ? ["input_audio", "image_url", "input_audio"] : ["input_audio"])
    if (i) assert.match(parts.find(p => p.image_url).image_url.url, /^data:image\/jpeg;base64,/)
    for (const { input_audio: wav } of parts.filter(p => p.input_audio)) {
      assert.equal(wav.format, "wav")
      assert.equal(Buffer.from(wav.data, "base64").toString("ascii", 0, 4), "RIFF")
    }
  }
}
