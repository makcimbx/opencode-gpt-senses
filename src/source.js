import { mkdtemp, realpath, rm, stat, writeFile } from "node:fs/promises"
import { createHash, randomUUID } from "node:crypto"
import { tmpdir } from "node:os"
import { fileURLToPath } from "node:url"
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path"
import { processing } from "./processing.js"
import { animation } from "./animation.js"
import { audioLimit, sleevAudioLimit } from "./delivery.js"

// Exclude playlist, manifest and image-sequence demuxers even when the extension lies.
export const localInput = ["-protocol_whitelist", "file", "-format_whitelist",
  "mov,mp4,m4a,3gp,3g2,mj2,matroska,webm,avi,mpeg,mpegts,flv,ogg,wav,flac,mp3,aac,aiff,asf,gif,apng,webp_anim"]

function local(path) {
  if (typeof path !== "string" || !path.trim() || /[\0\r\n]|^[\\/]{2}/.test(path)
    || path.replace(/^[a-z]:[\\/]/i, "").includes(":")) {
    throw Error("Use a local file path, not a URL, network path or device.")
  }
  if (/\.(m3u8?|mpd|pls|ffconcat|sdp)$/i.test(path)) throw Error("Playlists are not supported. Select a local media file.")
}

export async function authorized(ctx, call, source) {
  local(source)
  const requested = resolve(ctx.location.directory, source)
  const file = await realpath(requested)
  local(file)
  const { sessionID, agent, messageID, id } = call
  const check = async (action, resources) => {
    call.signal?.throwIfAborted()
    const request = ctx.permission.assert({ sessionID, agent, action, resources, source: { type: "tool", messageID, id } })
    if (!call.signal) return request
    let cancel
    try {
      await Promise.race([request, new Promise((_, reject) => {
        cancel = () => reject(call.signal.reason)
        call.signal.addEventListener("abort", cancel, { once: true })
      })])
    } finally {
      call.signal.removeEventListener("abort", cancel)
    }
  }
  const paths = [...new Set([requested, file])]
  for (const path of paths) {
    const rel = relative(ctx.location.project.canonical, path)
    if (rel === ".." || rel.startsWith(".." + sep) || isAbsolute(rel)) {
      await check("external_directory", [join(dirname(path), "*")])
    }
  }
  await check("read", paths)
  if (await realpath(requested) !== file || !(await stat(file)).isFile()) {
    throw Error("Source changed or is not a regular file. Select the local file again.")
  }
  return file
}

function shortWav(b) {
  if (b.length > 512 * 1024 || b.length < 44 || b.toString("ascii", 8, 12) !== "WAVE") return false
  const rate = b.readUInt32LE(28)
  return b.toString("ascii", 12, 16) === "fmt " && rate > 0 && b.length <= rate * 12 + 44
}

export const lifetime = 15 * 60 * 1000
const digest = data => `sha256:${createHash("sha256").update(data).digest("hex")}`

function release(entry) {
  if (!entry?.memory || !entry.data) return
  entry.memory.used -= entry.data.length
  entry.data = undefined
}

export function idle(state) {
  state.cache?.clear()
  for (const entry of state.sources?.values() ?? []) {
    if (!entry.timer) release(entry)
  }
}

function forget(sources, key) {
  const entry = sources.get(key)
  clearTimeout(entry?.timer)
  release(entry)
  sources.delete(key)
}

function suspend(sources, key, entry) {
  entry.visible = false
  release(entry)
  if (entry.timer) return
  entry.expiresAt = Date.now() + lifetime
  entry.timer = setTimeout(() => forget(sources, key), lifetime).unref()
}

export function hide(state) {
  for (const [key, entry] of state.sources ?? []) suspend(state.sources, key, entry)
}

export function dispose(state) {
  clearTimeout(state.timer)
  for (const key of state.sources?.keys() ?? []) forget(state.sources, key)
  state.cache?.clear()
}

function assertLive(sources, key, entry, sessionID) {
  if (!entry || sources.get(key) !== entry || (sessionID && sessionID !== entry.sessionID) ||
      entry.expiresAt <= Date.now() || entry.visible === false) {
    throw Error("Unknown or expired media reference. Attach the file again or use a local path.")
  }
}

export function attachments(event, state) {
  const sources = state.sources ??= new Map()
  const labels = state.labels ??= new Map()
  const memory = state.memory ??= { used: 0 }
  let bytes = 0
  const previous = new Map()
  for (const [key, entry] of sources) {
    if (entry.expiresAt <= Date.now()) forget(sources, key)
    else {
      entry.visible = false
      bytes += entry.data?.length ?? 0
      previous.set(entry.identity, key)
    }
  }
  const seen = new Set()
  const maxClips = state.selected.via === "sleev" && state.selected.attachment === "compat" ? sleevAudioLimit : Infinity
  let clips = 0
  let remaining = audioLimit
  event.messages = event.messages.map(m => {
    if (m.role === "assistant") {
      remaining = audioLimit
      clips = 0
    }
    if (m.role !== "user") return m
    const content = m.content.flatMap(part => {
      const { source, mediaType } = part.media ?? {}
      const image = /^image\//.test(mediaType)
      if (!image && !/^(audio|video)\//.test(mediaType)) return [part]
      const inline = source.type === "bytes" || source.type === "base64"
      if (image && inline && !animation(source, state.images ??= new WeakMap())) return [part]
      if (image && !inline) return [part]
      if (!inline && !(source.type === "url" && /^file:/i.test(source.url))) {
        return [{ type: "text", text: "Media unavailable. Ask for a local file path on the OpenCode server." }]
      }
      const data = inline && Buffer.from(source.data, "base64")
      const fingerprint = inline ? digest(data) : source.url
      const identity = JSON.stringify([event.sessionID, m.id, part.id, mediaType, fingerprint])
      if (seen.has(identity)) return [{ type: "text", text: "Repeated attachment (same local source)." }]
      seen.add(identity)
      const key = previous.get(identity) ?? `media:${randomUUID().replaceAll("-", "")}`
      if (!sources.has(key) || (inline && !sources.get(key).data)) {
        if (inline && (bytes + data.length > 64 * 1024 ** 2 || memory.used + data.length > 256 * 1024 ** 2)) {
          return [{ type: "text", text: "Attachment memory limit. Ask for a local path instead." }]
        }
        const entry = sources.get(key) ?? { sessionID: event.sessionID, messageID: m.id, identity, fingerprint, mediaType,
          filename: part.filename, ...(inline ? { type: "bytes", memory } : { type: "url", url: source.url }) }
        if (inline) {
          entry.data = data
          memory.used += data.length
          bytes += data.length
        }
        sources.set(key, entry)
      }
      const current = sources.get(key)
      clearTimeout(current.timer)
      Object.assign(current, { visible: true, expiresAt: Infinity, timer: undefined })
      if (!labels.has(identity)) labels.set(identity, key)
      const direct = inline && state.selected.attachment !== "unavailable"
        && /^audio\/(x-)?wav$/i.test(mediaType) && shortWav(data)
      const encoded = direct ? 4 * Math.ceil(data.length / 3) : 0
      const send = direct && clips < maxClips && encoded <= remaining
      if (send) {
        remaining -= encoded
        clips++
      }
      const hint = send ? "Audio included. Use this reference only for another read."
        : direct ? "Audio budget reached. Use read_audio on this reference in a separate step."
        : image ? "Animation. Use get_media_info, then read_video for selected frames."
        : state.selected.audio === "unavailable" ? `${state.selected.reason} Use get_media_info, get_media_overview or available frames only.`
        : "Use get_media_info, then read_audio or read_video for selected intervals."
      const label = { type: "text", text: `${mediaType} attachment ${JSON.stringify(part.filename ?? "")}: ${labels.get(identity)}. ${hint}` }
      return send ? [label, part] : [label]
    })
    return { ...m, content }
  })
  const messages = new Set(event.messages.map(m => m.id))
  for (const [key, entry] of sources) {
    if (entry.visible) continue
    if (entry.messageID && messages.has(entry.messageID)) forget(sources, key)
    else suspend(sources, key, entry)
  }
  const mentioned = new Set(event.messages.flatMap(m => m.content?.flatMap(p => p.text?.match(/media:[a-f0-9]{32}/g) ?? []) ?? []))
  for (const [key, entry] of sources) {
    if (!entry.visible || mentioned.has(key) || entry.expiresAt <= Date.now()) continue
    // Keep an announcement on its original new input as the conversation grows.
    const user = event.messages.find(m => m.id && m.id === entry.announced && m.role === "user") ??
      event.messages.findLast(m => m.role === "user")
    if (!user) continue
    entry.announced = user.id
    user.content.push({ type: "text", text: `Current ${entry.mediaType} attachment ${JSON.stringify(entry.filename ?? "")}: ${key}.` })
  }
}

export async function withSource(ctx, call, sources, key, read) {
  call.signal?.throwIfAborted()
  if (typeof key !== "string" || !key.startsWith("media:")) {
    const file = await authorized(ctx, call, key)
    return processing(call.signal, job => read(file, job))
  }
  const source = sources.get(key)
  const check = () => assertLive(sources, key, source, call.sessionID)
  check()
  let result
  if (source.type === "url") {
    const file = await authorized(ctx, call, fileURLToPath(source.url))
    check()
    if (source.file && source.file !== file) throw Error("Source changed. Attach the file again.")
    source.file = file
    result = await processing(call.signal, job => read(file, job))
  } else {
    if (!source.data) throw Error("Attachment bytes unavailable. Refresh the context or use a local path.")
    result = await processing(call.signal, job => temporary(source, job, read))
  }
  check()
  call.signal?.throwIfAborted()
  return result
}

async function temporary(source, job, read) {
  const dir = await mkdtemp(join(tmpdir(), "gpt-senses-"))
  try {
    const file = join(dir, "media")
    await writeFile(file, source.data, { encoding: "base64", mode: 0o600, signal: job.signal })
    job.check()
    return await read(file, job, source.fingerprint)
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 3 })
  }
}
