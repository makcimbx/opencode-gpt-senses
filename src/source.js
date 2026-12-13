import { mkdtemp, realpath, rm, stat, writeFile } from "node:fs/promises"
import { createHash } from "node:crypto"
import { tmpdir } from "node:os"
import { fileURLToPath } from "node:url"
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path"

// Exclude playlist, manifest and image-sequence demuxers even when the extension lies.
export const localInput = ["-protocol_whitelist", "file", "-format_whitelist",
  "mov,mp4,m4a,3gp,3g2,mj2,matroska,webm,avi,mpeg,mpegts,flv,ogg,wav,flac,mp3,aac,aiff,asf"]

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
  const check = (action, resources) => ctx.permission.assert({
    sessionID, agent, action, resources, source: { type: "tool", messageID, id },
  })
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

function shortWav(source) {
  const b = Buffer.from(source.data, "base64")
  if (b.length > 512 * 1024 || b.length < 44 || b.toString("ascii", 8, 12) !== "WAVE") return false
  const rate = b.readUInt32LE(28)
  return b.toString("ascii", 12, 16) === "fmt " && rate > 0 && b.length <= rate * 12 + 44
}

export function attachments(event, state) {
  const sources = state.sources = new Map()
  event.messages = event.messages.map((m, i) => {
    if (m.role !== "user") return m
    const content = m.content.flatMap((part, j) => {
      const { source, mediaType } = part.media ?? {}
      if (!/^(audio|video)\//.test(mediaType)) return [part]
      const inline = source.type === "bytes" || source.type === "base64"
      if (!inline && !(source.type === "url" && /^file:/i.test(source.url))) {
        return [{ type: "text", text: "Media unavailable. Ask for a local file path on the OpenCode server." }]
      }
      const id = createHash("sha256").update(`${event.sessionID}:${i}:${j}:`)
        .update(inline ? source.data : source.url).digest("hex").slice(0, 24)
      const key = `media:${id}`
      sources.set(key, source)
      const send = inline && state.selected.attachment !== "unavailable"
        && /^audio\/(x-)?wav$/i.test(mediaType) && shortWav(source)
      const hint = send ? "Audio included. Use this reference only for another read."
        : "Use get_media_info, then read_audio or read_video for selected intervals."
      const label = { type: "text", text: `${mediaType} attachment ${JSON.stringify(part.filename ?? "")}: ${key}. ${hint}` }
      return send ? [label, part] : [label]
    })
    return { ...m, content }
  })
}

export async function withSource(ctx, call, sources, key, read) {
  if (typeof key !== "string" || !key.startsWith("media:")) return read(await authorized(ctx, call, key))
  const source = sources.get(key)
  if (!source || source.expiresAt <= Date.now()) throw Error("Unknown or expired media reference. Attach the file again.")
  if (source.type === "url") return read(await authorized(ctx, call, fileURLToPath(source.url)))
  const dir = await mkdtemp(join(tmpdir(), "gpt-senses-"))
  try {
    const file = join(dir, "media")
    await writeFile(file, source.data, { encoding: "base64", mode: 0o600, signal: call.signal })
    return await read(file)
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 3 })
  }
}
