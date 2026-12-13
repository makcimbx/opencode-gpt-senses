import { createHash } from "node:crypto"
import { appendFileSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { chat, prepare, responses } from "../src/delivery.js"

const call = id => id && createHash("sha256").update(id).digest("hex").slice(0, 12)

function parts(content) {
  if (typeof content === "string") return ["text"]
  return (content ?? []).map(p => {
    if (p.type === "file" || p.type === "media") {
      const mime = p.mime ?? p.media?.mediaType ?? p.mediaType ?? ""
      return mime.startsWith("audio/") ? "audio" : mime.startsWith("image/") ? "image" : "file"
    }
    if (p.type === "input_audio") {
      if (p.audio_url?.startsWith("data:audio/")) return "input_audio.audio_url"
      if (p.input_audio?.data && p.input_audio.format) return "input_audio.data+format"
      return "input_audio.invalid"
    }
    return ["text", "input_text", "input_image", "image_url", "input_file"].includes(p.type) ? p.type : "other"
  })
}

// Project onto a closed vocabulary. Never log the body, headers, URL or model-supplied IDs.
export function wire(body) {
  const rows = []
  for (const item of body.input ?? body.messages ?? []) {
    if (item.type === "function_call" || item.type === "custom_tool_call") rows.push({ invoke: call(item.call_id) })
    for (const tool of item.tool_calls ?? []) rows.push({ invoke: call(tool.id) })
    if (item.type === "function_call_output" || item.type === "custom_tool_call_output" || item.role === "tool") {
      rows.push({ result: call(item.call_id ?? item.tool_call_id), parts: parts(item.output ?? item.content) })
    }
    if (item.role === "user") rows.push({ user: parts(item.content) })
  }
  const readers = (body.tools ?? []).filter(t => ["read_audio", "read_video", "get_media_info"].includes(t.name ?? t.function?.name)).length
  return { protocol: body.input ? "responses" : "chat", incremental: !!body.previous_response_id, readers, rows }
}

function endpoint(url) {
  const { hostname, pathname } = new URL(url)
  if (hostname === "chatgpt.com" && pathname.startsWith("/backend-api/codex")) return "chatgpt"
  if (["localhost", "127.0.0.1", "[::1]"].includes(hostname)) return "loopback"
  return "other"
}

export async function trace(ctx, dir) {
  const sessions = new Map()
  const log = record => appendFileSync(join(dir, "trace.jsonl"), JSON.stringify(record) + "\n")
  await ctx.tool.hook("execute.after", e => {
    if (e.tool === "senses_probe") log({ result: call(e.id), parts: parts(e.result?.content) })
    if (["get_media_info", "read_audio", "read_video", "read", "glob", "execute"].includes(e.tool)) {
      const { source = "", start, end, kind } = e.input
      const file = source.startsWith("media:") ? "attached" : source.split(/[\\/]/).pop()
      log({ tool: e.tool, result: call(e.id), parts: parts(e.result?.content),
        source: ["attached", "named clip.wav", "hidden.flac", "clip.mp4"].includes(file) ? file : "other",
        start, end, kind: ["frames", "audio", "both"].includes(kind) ? kind : undefined })
    }
  })
  await ctx.session.hook("context", e => {
    const allowed = process.env.SENSES_SCENARIO === "plain" ? [e.tools.read ? "read" : "execute", "get_media_info", "read_audio", "read_video"] :
      process.env.SENSES_SCENARIO === "sources" ? ["get_media_info", "glob"] :
      process.env.SENSES_SCENARIO === "video" ? ["get_media_info", "read_audio", "read_video"] :
      ["senses_probe", "get_media_info", "read_audio", "read_video"]
    for (const key of Object.keys(e.tools)) if (!allowed.includes(key)) delete e.tools[key]
    log({ context: e.messages.flatMap(m => {
      if (m.role === "user") return [{ user: parts(m.content) }]
      if (m.role !== "tool") return []
      return m.content.map(p => ({ result: call(p.id), parts: parts(p.result?.value) }))
    }) })
    if (process.env.SENSES_COMPAT) sessions.set(e.sessionID, prepare(e, process.env.SENSES_COMPAT))
  })
  await ctx.session.hook("experimental.ws.handshake", e => {
    if (e.kind === "primary") log({ ws: endpoint(e.url) })
  })
  await ctx.session.hook("experimental.ws.send", e => {
    if (e.kind !== "primary") return
    const body = JSON.parse(e.frame)
    const refs = sessions.get(e.sessionID)
    if (refs && responses(body, refs)) e.frame = JSON.stringify(body)
    const inline = body.input?.filter(m => m.role === "user" && Array.isArray(m.content))
      .flatMap(m => m.content).filter(p => p.type === "input_audio")
    const intact = inline?.length ? inline.length === 1 &&
      inline[0].audio_url?.split(",")[1] === readFileSync(join(dir, "attachment.wav"), "base64") : undefined
    log({ transport: "ws", intact, ...wire(body) })
  })
  await ctx.session.hook("http.request", async e => {
    if (e.kind !== "primary" || e.request.method !== "POST") return
    log({ transport: "http", endpoint: endpoint(e.request.url), ...wire(await e.request.clone().json()) })
  })
  await ctx.aisdk.hook("sdk", e => {
    const send = e.options.fetch ?? fetch
    e.options.fetch = async (url, init) => {
      if (typeof init?.body === "string") {
        const body = JSON.parse(init.body)
        if (body.messages || body.input) {
          if (process.env.SENSES_COMPAT === "chat" && body.messages) {
            const refs = sessions.get(new Headers(init.headers).get("x-opencode-session-id"))
            if (!refs && sessions.size) throw Error("Missing session association")
            if (refs && chat(body, refs)) init = { ...init, body: JSON.stringify(body) }
          }
          log({ transport: "sdk", endpoint: endpoint(url.url ?? url), ...wire(body) })
        }
      }
      return send(url, init)
    }
  }, { providerID: "opencode-omniroute" })
}
