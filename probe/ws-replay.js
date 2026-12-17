// Run with Bun. The real OpenCode CLI talks only to a loopback Responses fixture.
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { fileURLToPath } from "node:url"
import { cli, profile } from "./profile.js"

const { cwd, env, cleanup } = profile()
const mode = process.argv[2] ?? "auto"
const model = "gpt-6.3-astra"
const requests = []

// Each pair contributes two WAVs and one JPEG. The third pair crosses
// OpenCode 2.6.1's four-item audio/video history threshold.
function reply(ws, frame) {
  const body = JSON.parse(frame)
  const n = requests.length + 1
  const output = n <= 3 ? ["read_audio", "read_video"].map((name, i) => ({
    id: `fc_${n}_${i}`, call_id: `call_${n}_${i}`, type: "function_call", status: "completed", name,
    arguments: JSON.stringify({ source: "clip.mp4", start: n - 1, end: n, ...(i ? { kind: "both", fps: 1 } : {}) }),
  })) : [{ id: "msg_done", type: "message", role: "assistant", status: "completed",
    content: [{ type: "output_text", text: "OK", annotations: [] }] }]
  const response = { id: `resp_${n}`, object: "response", model, created_at: 1700000000, status: "in_progress", output: [] }
  requests.push(body)
  let sequence_number = 0
  function emit(type, data) {
    ws.send(JSON.stringify({ type: `response.${type}`, sequence_number: sequence_number++, ...data }))
  }
  emit("created", { response })
  for (const [output_index, item] of output.entries()) {
    const ref = { output_index, item_id: item.id }
    const tool = item.type === "function_call"
    emit("output_item.added", { ...ref, item: { ...item, status: "in_progress", ...(tool ? { arguments: "" } : { content: [] }) } })
    if (tool) {
      emit("function_call_arguments.delta", { ...ref, delta: item.arguments })
      emit("function_call_arguments.done", { ...ref, arguments: item.arguments })
    } else {
      emit("content_part.added", { ...ref, content_index: 0, part: { ...item.content[0], text: "" } })
      emit("output_text.delta", { ...ref, content_index: 0, delta: "OK" })
      emit("output_text.done", { ...ref, content_index: 0, text: "OK" })
      emit("content_part.done", { ...ref, content_index: 0, part: item.content[0] })
    }
    emit("output_item.done", { ...ref, item })
  }
  emit("completed", { response: { ...response, output, status: "completed",
    usage: { input_tokens: 100, output_tokens: 10, total_tokens: 110 } } })
}

const server = Bun.serve({
  hostname: "127.0.0.1", port: 0,
  fetch(req, server) {
    if (!server.upgrade(req)) return new Response("Expected WebSocket", { status: 400 })
  },
  websocket: { message: reply },
})
try {
  execFileSync("ffmpeg", ["-nostdin", "-v", "error", "-f", "lavfi", "-i", "color=c=blue:s=64x64:r=2:d=3",
    "-f", "lavfi", "-i", "sine=f=660:d=3", "-c:v", "mpeg4", "-c:a", "aac", "clip.mp4"], { cwd })
  const baseURL = `http://127.0.0.1:${server.port}`
  env.OPENAI_API_KEY = "offline"
  env.OPENAI_BASE_URL = baseURL
  env.OPENCODE_CONFIG_CONTENT = JSON.stringify({
    plugins: [{ package: fileURLToPath(new URL("../", import.meta.url)), options: { routes: { [`openai/${model}`]: { mode } } } }],
    providers: { openai: { settings: { baseURL, transport: "websocket" },
      headers: { "sleeve-provider": "codex", "sleeve-harness": "opencode" },
      models: { [model]: { capabilities: { input: ["text", "audio", "image"], tools: true } } } } },
  })
  const child = Bun.spawn({ cmd: [cli, "run", "--standalone", "--format", "json", "--model", `openai/${model}`,
    "--title", "Local replay test", "Inspect clip.mp4"], cwd, env, timeout: 30000, stdout: "pipe", stderr: "pipe" })
  const [exit, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()])
  console.table(requests.map(r => ({ mode, previous: r.previous_response_id ?? "full", items: r.input.length,
    audio: r.input.flatMap(x => x.output ?? []).filter(p => p.type === "input_audio").length,
    removed: JSON.stringify(r.input).match(/This audio was removed/g)?.length ?? 0 })))
  assert.ok(exit === 0 && requests.length === 4, `${exit} ${out.slice(-300)} ${err.slice(-300)}`)
  for (const [i, body] of requests.entries()) {
    assert.ok(!JSON.stringify(body).includes("gpt-senses:v1:"))
    if (!i) continue
    assert.equal(body.previous_response_id, `resp_${i}`)
    assert.deepEqual(body.input.map(x => x.call_id), [`call_${i}_0`, `call_${i}_1`])
    for (const [j, item] of body.input.entries()) {
      const audio = item.output.filter(p => p.type === "input_audio")
      assert.equal(audio.length, 1)
      assert.match(audio[0].audio_url, /^data:audio\/wav;base64,UklGR/)
      assert.equal(item.output.filter(p => p.type === "input_image").length, j)
    }
  }
} finally {
  await server.stop(true)
  cleanup()
}
