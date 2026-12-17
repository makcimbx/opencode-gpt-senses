import assert from "node:assert/strict"
import { execFile, execFileSync } from "node:child_process"
import { createServer } from "node:http"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import { cli, profile } from "./profile.js"

// The local server asks the actual OpenCode CLI for one tool per turn.
test("built-in Chat without declared audio: HTTP adaptation", t => check(t))
test("built-in Chat with declared audio still needs HTTP adaptation", t => check(t, { audio: true }))
test("built-in OpenAI Chat with a local model alias", t => check(t, { adapter: "openai/chat", alias: "local-astra" }))
test("built-in Chat on a nonstandard base path accepts an exact opt-in", t => check(t, { custom: true }))
test("built-in Chat without attachments delivers WAV, video audio and a mixed result", t => check(t, { toolsOnly: true }))
if (process.env.SENSES_TEST_SLEEV === "1") {
  test("built-in Chat through local Sleev to the test server", t => check(t, { sleev: true, toolsOnly: true }))
}

async function check(t, { adapter = "openai-compatible", audio, alias, custom, sleev, toolsOnly } = {}) {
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
  const steps = []
  if (toolsOnly) {
    steps.push(["read_audio", { source: "short.wav", start: 0, end: 0.25 }, ["input_audio"]])
    steps.push(["read_video", { source, start: 0, end: 1, kind: "audio" }, ["input_audio"]])
  }
  steps.push(["read_video", { source, start: 0, end: 1, kind: "both", fps: 1 }, ["image_url", "input_audio"]])
  const requests = []
  const server = createServer(async (req, res) => {
    if (req.url !== `${path}/chat/completions`) return res.writeHead(404).end()
    let text = ""
    req.setEncoding("utf8")
    for await (const chunk of req) text += chunk
    const body = JSON.parse(text)
    const tools = body.tools?.map(tool => tool.function?.name) ?? []
    const [name, args] = steps[requests.length] ?? []
    const run = name && tools.includes(name)
    if (tools.length) requests.push({ tools, body })
    const delta = run ? { tool_calls: [{ index: 0, id: `call_${requests.length}`, type: "function",
      function: { name, arguments: JSON.stringify(args) } }] } : { content: "ok" }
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
  const local = `http://127.0.0.1:${server.address().port}${path}`
  const options = {}
  if (custom) options.routes = { [`${provider}/${name}`]: { mode: "compat", profile: "chat" } }
  if (toolsOnly) options.diagnostics = true
  env.OPENCODE_CONFIG_CONTENT = JSON.stringify({
    plugins: [custom || toolsOnly ? { package: plugin, options } : plugin],
    providers: { [provider]: {
      env: ["SENSES_TEST_KEY"], package: `@opencode/ai/providers/${adapter}`,
      settings: { baseURL: sleev ? `http://127.0.0.1:17321/sleev/opencode/${local}` : local },
      models: { [name]: { modelID: id, capabilities: { input: audio ? ["text", "image", "audio"] : ["text", "image"], tools: true } } },
    } },
  })
  const run = promisify(execFile)(cli, ["run", "--standalone", "--format", "json", "--title", "Local test",
    ...(toolsOnly ? ["--print-logs"] : ["--file", "short.wav"]), "--model", `${provider}/${name}`, "Inspect check.mp4"], { cwd, env, timeout: 30000 })
  run.child.stdin.end()
  const { stdout, stderr } = await run.catch(e => { t.diagnostic(e.stdout.slice(-500)); throw e })
  assert.equal(requests.length, steps.length + 1, `${stdout.slice(-500)}\n${stderr.slice(-500)}`)
  const logs = stderr.match(/GPT Senses: delivery [a-z0-9 =_-]+/gi) ?? []
  assert.deepEqual(logs, toolsOnly ? [1, 2, 3].flatMap(n => [
    `GPT Senses: delivery driver=http prepared=${n}`, `GPT Senses: delivery hook=http restored=${n}`,
  ]) : [])
  for (const name of ["read_audio", "read_video", "get_media_info", "get_media_overview"]) {
    assert.ok(requests[0].tools.includes(name))
  }
  for (const [i, { body }] of requests.entries()) {
    assert.equal(body.model, id)
    assert.ok(!JSON.stringify(body).includes("gpt-senses:v1:"))
    const parts = body.messages.flatMap(m => m.role === "user" && Array.isArray(m.content) ? m.content : [])
    assert.ok(JSON.stringify(body.messages).includes("Inspect check.mp4"))
    const types = parts.filter(p => p.type !== "text").map(p => p.type)
    if (sleev) t.diagnostic(JSON.stringify({ wrapped: JSON.stringify(body.messages).includes("<sleev-id-"), types }))
    const expected = steps.slice(0, i).flatMap(step => step[2])
    if (!toolsOnly) expected.unshift("input_audio")
    assert.deepEqual(types, expected)
    if (expected.includes("image_url")) assert.match(parts.find(p => p.image_url).image_url.url, /^data:image\/jpeg;base64,/)
    for (const { input_audio: wav } of parts.filter(p => p.input_audio)) {
      assert.equal(wav.format, "wav")
      assert.equal(Buffer.from(wav.data, "base64").toString("ascii", 0, 4), "RIFF")
    }
  }
}
