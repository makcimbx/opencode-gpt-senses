import { createHash, randomUUID } from "node:crypto"

const nonce = randomUUID()

function wav(part) {
  if (part.type === "file" && /^data:audio\/(?:x-)?wav;base64,/i.test(part.uri)) return part.uri
  if (part.type !== "media" || !/^audio\/(?:x-)?wav$/i.test(part.media.mediaType)) return
  const { type, data } = part.media.source
  if (type !== "bytes" && type !== "base64") throw Error("Expected inline WAV")
  return "data:audio/wav;base64," + (type === "bytes" ? Buffer.from(data).toString("base64") : data)
}

// Stable within a session so the Responses driver can reuse its previous input prefix.
export function prepare(event, protocol = "responses") {
  const refs = new Map()
  const textParts = new Set(event.messages.flatMap(m => m.role === "user"
    ? m.content.filter(p => p.type === "text").map(p => p.text) : []))
  function encode(parts, message, call) {
    return parts.map((part, index) => {
      const url = wav(part)
      if (!url) return part
      let text = createHash("sha256").update(JSON.stringify([nonce, event.sessionID, message, call, index])).update(url).digest("hex")
      while (textParts.has(text)) text = randomUUID()
      refs.set(text, { call, url })
      return { type: "text", text }
    })
  }
  event.messages = event.messages.map((m, message) => {
    if (m.role === "user") return { ...m, content: encode(m.content, message) }
    if (m.role !== "tool") return m
    return { ...m, content: m.content.map(p => {
      if (p.result?.type !== "content") return p
      if (protocol === "chat" && p.result.value.some(part => wav(part) ||
        (p.name === "read_video" && part.mime?.startsWith("image/")))) {
        const key = randomUUID()
        refs.set(key, { call: p.id, parts: p.result.value })
        return { ...p, result: { type: "text", value: key } }
      }
      return { ...p, result: { ...p.result, value: encode(p.result.value, message, p.id) } }
    }) }
  })
  // References are invisible to OpenCode's later audio budget. Keep only recent recordings.
  const recordings = [...refs].filter(([, ref]) => ref.url || ref.parts.some(wav))
  if (recordings.length > 4) {
    for (const [key] of recordings.slice(0, -2)) refs.set(key, { call: refs.get(key).call, omitted: true })
  }
  return refs
}

const omitted = "Older media omitted to fit the request. Request that segment again if needed."

function chatAudio(url) {
  return { type: "input_audio", input_audio: { data: url.slice(url.indexOf(",") + 1), format: "wav" } }
}

export function chat(body, refs) {
  const messages = []
  const seen = new Set()
  let pending = []
  function get(key, call) {
    const ref = refs.get(key)
    if (!ref) return
    if (ref.call !== call || seen.has(key)) throw Error("Unexpected audio reference in Chat")
    seen.add(key)
    return ref
  }
  for (const [i, m] of body.messages.entries()) {
    messages.push(m)
    if (m.role === "user" && typeof m.content === "string" && refs.has(m.content)) {
      m.content = [{ type: "text", text: m.content }]
    }
    if (m.role === "user" && Array.isArray(m.content)) {
      m.content = m.content.map(p => {
        const ref = p.type === "text" && get(p.text)
        if (ref?.omitted) return { type: "text", text: omitted }
        return ref ? chatAudio(ref.url) : p
      })
    }
    if (m.role !== "tool") continue
    const ref = get(m.content, m.tool_call_id)
    if (ref?.omitted) m.content = omitted
    else if (ref) {
      m.content = "Media attached in the following user message."
      pending.push({ type: "text", text: `Tool result ${ref.call}:` })
      for (const part of ref.parts) {
        if (part.type === "text") pending.push({ type: "text", text: part.text })
        else if (wav(part)) pending.push(chatAudio(part.uri))
        else if (part.mime?.startsWith("image/") && part.uri.startsWith("data:image/")) {
          pending.push({ type: "image_url", image_url: { url: part.uri } })
        } else throw Error("Unsupported Chat media part")
      }
    }
    if (pending.length && body.messages[i + 1]?.role !== "tool") {
      messages.push({ role: "user", content: pending })
      pending = []
    }
  }
  if (seen.size) body.messages = messages
  return seen.size
}

export function responses(body, refs) {
  const seen = new Set()
  for (const item of body.input ?? []) {
    const tool = item.type === "function_call_output"
    if (!tool && item.role !== "user") continue
    const field = tool ? "output" : "content"
    if (typeof item[field] === "string" && refs.has(item[field])) {
      item[field] = [{ type: "input_text", text: item[field] }]
    }
    const parts = item[field]
    if (!Array.isArray(parts)) continue
    for (const [i, part] of parts.entries()) {
      const ref = part.type === "input_text" && refs.get(part.text)
      if (!ref) continue
      if (ref.call !== (tool ? item.call_id : undefined) || seen.has(part.text)) {
        throw Error("Unexpected audio reference in Responses")
      }
      seen.add(part.text)
      parts[i] = ref.omitted ? { type: "input_text", text: omitted } : { type: "input_audio", audio_url: ref.url }
    }
  }
  return seen.size
}
