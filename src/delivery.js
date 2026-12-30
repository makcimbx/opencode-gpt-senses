import { createHash, createHmac, randomBytes } from "node:crypto"
import { animation } from "./animation.js"

export const audioLimit = 2 ** 21
const overBudget = "Audio exceeds 2 MiB Base64 for this request. Shorten the interval or request frames only."

const guidance = new Map([
  ["context_length_exceeded", "Shorten the conversation or reduce the selected media."],
  ["request_too_large", "Request a shorter interval or smaller frames."],
  ["unsupported_media_type", "Check the selected input format or request frames only."],
  ["subscription_sharing_unsupported_capability", "ChatGPT token sharing prohibits audio. Use overview or frames only."],
])

export async function diagnose(response) {
  if (![400, 413, 415, 422].includes(response?.status) ||
      !response.headers?.get("content-type")?.includes("application/json")) return
  try {
    const { error } = await response.clone().json()
    const hint = guidance.get(error?.code)
    if (hint) console.warn(`GPT Senses: HTTP ${response.status} (${error.code}). ${hint}`)
  } catch {
    // Even malformed provider responses belong to the existing SDK.
  }
}

const marker = /gpt-senses:v1:([a-f0-9]{64}):([a-f0-9]{64})/g

export function markers() {
  const key = randomBytes(32)
  const sign = id => createHmac("sha256", key).update(id).digest("hex")
  return {
    make(binding, data) {
      const id = createHash("sha256").update(JSON.stringify(binding)).update(data).digest("hex")
      return `gpt-senses:v1:${id}:${sign(id)}`
    },
    check(text) {
      for (const [, id, signature] of text.matchAll(marker)) {
        if (sign(id) === signature) throw Error("Unresolved GPT Senses media marker. Check the route and request the segment again.")
      }
    },
  }
}
const probeMarkers = markers()

function wav(part) {
  if (part.type === "file" && /^data:audio\/(?:x-)?wav;base64,/i.test(part.uri)) return part.uri
  if (part.type !== "media" || !/^audio\/(?:x-)?wav$/i.test(part.media.mediaType)) return
  const { type, data } = part.media.source
  if (type !== "bytes" && type !== "base64") throw Error("Expected inline WAV")
  return "data:audio/wav;base64," + (type === "bytes" ? Buffer.from(data).toString("base64") : data)
}

// Stable within a session so the Responses driver can reuse its previous input prefix.
export function prepare(event, selected = "responses", signer = probeMarkers) {
  if (typeof selected === "string") selected = { protocol: selected, audio: "compat", attachment: "compat" }
  const { protocol, via, audio, attachment } = selected
  const refs = new Map()
  const textParts = new Set()
  for (const message of event.messages) {
    if (message.role !== "user") continue
    const text = message.content.filter(p => p.type === "text").map(p => p.text).join("")
    for (const [key] of text.matchAll(marker)) textParts.add(key)
  }
  function add(message, call, index, ref, data) {
    const binding = [event.sessionID, event.model?.providerID, event.model?.id, selected.modelID, protocol, via, selected.driver,
      selected.endpoint, message, call, index]
    let text = signer.make(binding, data)
    while (textParts.has(text)) {
      binding.push(1)
      text = signer.make(binding, data)
    }
    if (refs.has(text)) throw Error("Duplicate media result. Check tool call IDs.")
    refs.set(text, { call, ...ref })
    return text
  }
  function encode(parts, message, call, mode) {
    if (mode === "native") return parts
    return parts.map((part, index) => {
      const url = wav(part)
      if (!url) return part
      if (mode !== "compat") return { type: "text", text: selected.reason ?? "Audio unavailable on this route." }
      return { type: "text", text: add(message, call, index, { url }, url) }
    })
  }
  event.messages = event.messages.map((m, message) => {
    if (m.role === "user") return { ...m, content: encode(m.content, m.id ?? message, undefined, attachment) }
    if (m.role !== "tool") return m
    return { ...m, content: m.content.map(p => {
      if (p.result?.type !== "content") return p
      if (protocol === "chat" && audio === "compat" && p.result.value.some(wav)) {
        const key = add(m.id ?? message, p.id, "result", { parts: p.result.value }, JSON.stringify(p.result.value))
        return { ...p, result: { type: "text", value: key } }
      }
      return { ...p, result: { ...p.result, value: encode(p.result.value, m.id ?? message, p.id, audio) } }
    }) }
  })
  // Without a send hook, conservatively account for the entire native request.
  if (selected.fullBudget) {
    const items = []
    for (const message of event.messages) {
      if (message.role === "tool") {
        for (const p of message.content) {
          if (p.result?.type === "content") items.push({ content: p.result.value = [...p.result.value] })
        }
      } else if (message.role === "user") items.push({ content: message.content = [...message.content] })
      else if (message.role === "assistant") items.push({ role: "assistant" })
    }
    budget({ messages: items }, true)
  }
  return refs
}

const omitted = "Older audio omitted from replay. Use prior observations."

// Compaction may run without a primary request or after its markers expire.
// Only already extracted audio on a native route can be replayed as sound.
export function compact(event, selected) {
  const images = new WeakMap()
  const results = []
  function attachment(part) {
    const { mediaType, source } = part.media ?? {}
    if (/^image\//i.test(mediaType)) {
      if (!["bytes", "base64"].includes(source?.type) || !animation(source, images)) return part
    } else if (!/^(audio|video)\//i.test(mediaType)) return part
    return { type: "text", text: `${mediaType} attachment ${JSON.stringify(part.filename ?? "")} omitted from summary input.` }
  }
  function result(part) {
    if (part.result?.type !== "content") return part
    const value = part.result.value.map(p => {
      if (!/^audio\//i.test(p.mime ?? p.media?.mediaType) && !/^data:audio\//i.test(p.uri)) return p
      if (selected.audio === "native" && p.type === "file" && wav(p)) return p
      return { type: "text", text: "Audio omitted from summary input." }
    })
    results.push({ content: value })
    return { ...part, result: { ...part.result, value } }
  }
  event.messages = event.messages.map(m => {
    if (m.role === "user") return { ...m, content: m.content.map(attachment) }
    if (m.role === "tool") return { ...m, content: m.content.map(result) }
    return m
  })
  // Every result here is historical, even if the last turn ends with a tool.
  limitAudio(results, results.length, true)
}

function bytes(data) {
  return data?.startsWith("data:") ? data.length - data.indexOf(",") - 1 : data?.length ?? 0
}

// Called synchronously after decoding, before the tool can append its result.
export function reserve(state, parts) {
  const size = parts?.reduce((n, p) => n + bytes(wav(p)), 0) ?? 0
  if (state.reserved + size > audioLimit) throw Error(overBudget)
  state.reserved += size
}

// Budget the actual request, not the complete pre-serialization session. A WS
// continuation may contain only one tool output and no prior assistant.
export function budget(body, context = false) {
  const items = body.input ?? body.messages
  if (!Array.isArray(items)) return false
  const last = items.findLastIndex(m => m.role === "assistant" || m.type === "function_call" || m.type === "custom_tool_call")
  return limitAudio(items, last, context, body.input ? "input_text" : "text")
}

function limitAudio(items, last, context, textType = "text") {
  let total = 0
  const clips = []
  let group
  for (const [i, m] of items.entries()) {
    if (m.role === "assistant") group = undefined
    const parts = m.output ?? m.content
    if (!Array.isArray(parts)) continue
    for (const [index, part] of parts.entries()) {
      const size = context ? bytes(wav(part)) : part.type === "input_audio" ? bytes(part.audio_url ?? part.input_audio?.data) : 0
      if (!size) continue
      total += size
      group ??= parts
      clips.push({ parts, index, size, old: i < last, group, role: m.role })
    }
  }
  if (total <= audioLimit) return false
  let first = 0
  while (total > audioLimit) {
    if (!clips[first].old) throw Error(overBudget)
    total -= clips[first++].size
  }

  // Full Chat has no previous_response_id. Once history overflows, keep the
  // same numbered text at every earlier position, even while the clip still
  // fits. Otherwise each eviction changes a different old user message and
  // Sleev renumbers subsequent media. Anchor replay to the newest audio
  // message so text-only continuations leave the entire prefix untouched.
  const tail = !context && textType === "text" && clips.every(c => c.role === "user") ? clips.at(-1).group : undefined
  const replay = []
  for (const [n, { parts, index, group }] of clips.entries()) {
    if (tail && group !== tail) {
      const label = `Audio #${n + 1}`
      if (n >= first) replay.push({ type: "text", text: `${label}:` }, parts[index])
      parts[index] = { type: "text", text: ` [${label}; omitted unless listed in replay.]` }
    } else if (n < first) {
      parts[index] = { type: textType, text: omitted }
    }
  }
  if (replay.length) tail.unshift({ type: "text", text: "Replay of earlier clips:" }, ...replay,
    { type: "text", text: "End of replay." })
  return true
}

function chatAudio(url) {
  return { type: "input_audio", input_audio: { data: url.slice(url.indexOf(",") + 1), format: "wav" } }
}

// Serializers may join text parts or wrap a result in tags. Match only
// references issued for this request, in their original role and tool call.
function references(refs) {
  const seen = new Set()
  function get(key, call) {
    const ref = refs.get(key)
    if (!ref) return
    if (call === null || ref.call !== call || seen.has(key)) throw Error("Unexpected audio reference")
    seen.add(key)
    return ref
  }
  return { seen, get }
}

function inline(content, type, resolve) {
  function restore(part) {
    if (part.type !== type || !part.text?.includes("gpt-senses:")) return [part]
    const parts = []
    let start = 0
    for (const match of part.text.matchAll(marker)) {
      const audio = resolve(match[0])
      if (!audio) continue
      if (match.index > start) parts.push({ ...part, text: part.text.slice(start, match.index) })
      parts.push(audio)
      start = match.index + match[0].length
    }
    if (!start) return [part]
    if (start < part.text.length) parts.push({ ...part, text: part.text.slice(start) })
    return parts
  }
  if (typeof content === "string") {
    const part = { type, text: content }
    const parts = restore(part)
    return parts[0] === part ? content : parts
  }
  return Array.isArray(content) ? content.flatMap(restore) : content
}

export function chat(body, refs) {
  if (!refs.size) return 0
  const messages = []
  const { seen, get } = references(refs)
  let pending = []
  for (const [i, m] of body.messages.entries()) {
    messages.push(m)
    if (m.role === "user") {
      m.content = inline(m.content, "text", key => {
        const ref = get(key)
        return ref && chatAudio(ref.url)
      })
    }
    if (m.role !== "tool") continue
    const restore = text => text.replace(marker, key => {
      const ref = get(key, m.tool_call_id ?? null)
      if (!ref) return key
      pending.push({ type: "text", text: `Tool result ${ref.call}:` })
      for (const part of ref.parts) {
        if (part.type === "text") pending.push({ type: "text", text: part.text })
        else if (wav(part)) pending.push(chatAudio(wav(part)))
        else if (part.mime?.startsWith("image/") && part.uri.startsWith("data:image/")) {
          pending.push({ type: "image_url", image_url: { url: part.uri } })
        } else throw Error("Unsupported Chat media part")
      }
      return "Media attached in the following user message."
    })
    if (typeof m.content === "string") m.content = restore(m.content)
    else if (Array.isArray(m.content)) m.content = m.content.map(p =>
      p.type === "text" && typeof p.text === "string" ? { ...p, text: restore(p.text) } : p)
    if (pending.length && body.messages[i + 1]?.role !== "tool") {
      messages.push({ role: "user", content: pending })
      pending = []
    }
  }
  if (seen.size) body.messages = messages
  return seen.size
}

export function responses(body, refs) {
  if (!refs.size) return 0
  const { seen, get } = references(refs)
  for (const item of body.input ?? []) {
    const tool = item.type === "function_call_output"
    if (!tool && item.role !== "user") continue
    const field = tool ? "output" : "content"
    item[field] = inline(item[field], "input_text", key => {
      const ref = get(key, tool ? item.call_id ?? null : undefined)
      if (ref) return { type: "input_audio", audio_url: ref.url }
    })
  }
  return seen.size
}
