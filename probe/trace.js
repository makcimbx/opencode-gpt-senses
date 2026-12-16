import { createHash } from "node:crypto"
import { appendFileSync, existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { chat, prepare, responses } from "../src/delivery.js"

export const digest = id => id && createHash("sha256").update(id).digest("hex").slice(0, 12)
const call = digest
const mediaTools = ["get_media_info", "get_media_overview", "read_audio", "read_video"]

// Compare the synthetic bytes, not just counts: a duplicate can mask a missing part.
function media(content) {
  if (!Array.isArray(content)) return []
  return content.flatMap(p => {
    const url = p.uri ?? p.audio_url ?? p.image_url?.url ?? p.image_url
    const data = p.input_audio?.data ?? (typeof url === "string" && url.startsWith("data:") && url.split(",")[1])
    return data ? [call(Buffer.from(data, "base64"))] : []
  })
}

export function exactMedia(packet, expected) {
  return packet?.media?.length === expected.length && expected.every((id, i) => id === packet.media[i])
}

export function auditVideo(original, url, bytes, requested = []) {
  if (/\/(?:files|uploads)(?:\/|$)/i.test(new URL(url).pathname)) return "upload"
  if (bytes.includes(original) || bytes.includes(original.toString("base64"))) return "original"
  const text = bytes.toString("utf8")
  if (/"(?:type|name)"\s*:\s*"video_read"/.test(text)) return "video_read"
  if (/"(?:video_id|video_url|file_id)"\s*:|"(?:input_video(?:_reference)?|video_url|input_file)"|data:video\//.test(text)) return "hosted"
  if (/data:(?:image|audio)\/|"(?:input_image|image_url|input_audio)"/.test(text)) {
    let body
    try { body = JSON.parse(text) } catch { return "unobserved" }
    const ids = wire(body).media
    if (!ids.length || ids.some(id => !requested.includes(id))) return "preview"
  }
  if (bytes.length && !/^\s*\{/.test(text)) return "unobserved"
  return "clear"
}

export function videoStatus(events) {
  if (events.some(e => e.audit && !["clear", "unobserved"].includes(e.audit))) return "violation"
  // Session hooks cannot prove that *every* Core network request went through them.
  return "unconfirmed"
}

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
  const readers = (body.tools ?? []).filter(t => mediaTools.includes(t.name ?? t.function?.name)).length
  const ids = (body.input ?? body.messages ?? []).flatMap(m => media(m.output ?? m.content))
  return { protocol: body.input ? "responses" : "chat", incremental: !!body.previous_response_id, readers, rows, media: ids }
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
  const original = process.env.SENSES_SCENARIO === "video" && readFileSync(join(dir, "clip.mp4"))
  const history = join(dir, "trace.jsonl")
  const requested = original && existsSync(history) ? readFileSync(history, "utf8").trim().split("\n")
    .map(JSON.parse).flatMap(e => e.result ? e.media ?? [] : []) : []
  function audit(transport, url, bytes) {
    const status = auditVideo(original, url, bytes, requested)
    log({ observed: transport, audit: status })
    if (!["clear", "unobserved"].includes(status)) throw Error("Unexpected video transfer")
  }
  await ctx.tool.hook("execute.after", e => {
    const output = { result: call(e.id), parts: parts(e.result?.content), media: media(e.result?.content) }
    if (e.tool === "senses_probe") log(output)
    if ([...mediaTools, "read", "glob", "execute"].includes(e.tool)) {
      if (original) requested.push(...output.media)
      const { source = "", start, end, kind } = e.input
      const file = source.startsWith("media:") ? "attached" : source.split(/[\\/]/).pop()
      log({ tool: e.tool, ...output,
        source: ["attached", "named clip.wav", "hidden.flac", "clip.mp4"].includes(file) ? file : "other",
        start, end, kind: ["frames", "audio", "both"].includes(kind) ? kind : undefined })
    }
  })
  await ctx.session.hook("context", e => {
    const allowed = process.env.SENSES_SCENARIO === "plain" ? [e.tools.read ? "read" : "execute", ...mediaTools] :
      process.env.SENSES_SCENARIO === "thirty" ? ["read_audio"] :
      process.env.SENSES_SCENARIO === "overview" ? ["get_media_overview", "read_audio"] :
      process.env.SENSES_SCENARIO === "sources" ? ["get_media_info", "glob"] :
      process.env.SENSES_SCENARIO === "video" ? ["get_media_info", "read_audio", "read_video"] :
      ["senses_probe", ...mediaTools]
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
    if (original) audit("ws", "ws://localhost/", Buffer.from(e.frame))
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
    if (original) audit("core", e.request.url, Buffer.from(await e.request.clone().arrayBuffer()))
    if (e.kind !== "primary" || e.request.method !== "POST") return
    const body = await e.request.clone().json().catch(() => undefined)
    if (body?.messages || body?.input) log({ transport: "http", endpoint: endpoint(e.request.url), ...wire(body) })
  })
  await ctx.aisdk.hook("sdk", e => {
    const send = e.options.fetch ?? fetch
    e.options.fetch = async (url, init) => {
      if (original && typeof init?.body !== "string") {
        const request = url instanceof Request ? url.clone() : new Request(url, init)
        audit("sdk", request.url, Buffer.from(await request.arrayBuffer()))
      }
      if (typeof init?.body === "string") {
        if (original) audit("sdk", url.url ?? url, Buffer.from(init.body))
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
