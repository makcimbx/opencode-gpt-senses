import { spawn } from "node:child_process"
import { stat } from "node:fs/promises"
import { localInput } from "./source.js"
import { processing, pool } from "./processing.js"
import { overlaps, overview } from "./overview.js"
import { requireMedia } from "./route.js"

const maxResult = 2 * 1024 * 1024
// Keep timing data private and tied to the same lifetime and invalidation as metadata.
const timelines = new WeakMap()

export function interval(info, start, end, limit) {
  const tolerance = Math.min(1e-9, 4 * Number.EPSILON * end)
  if (![start, end].every(Number.isFinite) || start < 0 || end <= start || end - start < 0.001 - tolerance ||
    end - start > limit + tolerance || end > info.duration || end > 1e9) {
    throw Error(`Choose [start,end) in seconds within the file (duration: ${info.duration}), 0.001 to ${limit} seconds long.`)
  }
  return end - start
}

export function selection(info, kind, { start, end, fps, size = 640, crop }, operation = kind) {
  if (!["audio", "frames", "both"].includes(kind)) throw Error("Select audio, frames or both.")
  const duration = interval(info, start, end, operation === "audio" ? 30 : 12)
  if (fps === undefined) fps = Math.min(2, 16 / duration)
  if (kind !== "frames" && !info.audio) throw Error("No audio track. Request frames only or choose another file.")
  if (kind !== "audio" && !info.video) throw Error("No video track. Request audio only.")
  if (kind !== "audio" && !overlaps(info.videoRange, start, end)) {
    throw Error("No video frames in this interval. Select another interval or request audio only.")
  }
  if (kind !== "frames" && !overlaps(info.audioRange, start, end)) {
    throw Error("No audio in this interval. Select another interval or request frames only.")
  }
  if (!Number.isFinite(fps) || fps < 0.1 || fps > 8) throw Error("Choose FPS between 0.1 and 8.")
  if (!Number.isInteger(size) || size < 16 || size > 1024) throw Error("Choose an integer size from 16 to 1024 pixels.")
  if (crop !== undefined) {
    const { x, y, width, height } = crop ?? {}
    if (![x, y, width, height, info.width, info.height].every(Number.isSafeInteger) ||
      x < 0 || y < 0 || width < 1 || height < 1 || x + width > info.width || y + height > info.height) {
      throw Error(`Choose a positive integer crop inside ${info.width} x ${info.height} source pixels.`)
    }
  }
  const frames = kind === "audio" ? 0 : Math.ceil(duration * fps - 1e-9)
  if (frames > 16) throw Error("At most 16 frames. Reduce FPS or shorten the interval.")
  const estimate = frames * size ** 2 / 10 + (kind === "frames" ? 0 : 32000 * duration)
  if (estimate * 4 / 3 > maxResult) throw Error("Estimated result exceeds 2 MiB. Reduce FPS, size or duration.")
  return { start, end, duration, fps, size, crop, frames }
}

export function processMedia(program, args, signal, maxBytes = 256 * 1024, stopAt) {
  signal.throwIfAborted()
  return new Promise((resolve, reject) => {
    const child = spawn(program, args, { stdio: [stopAt ? "pipe" : "ignore", "pipe", "pipe"], windowsHide: true })
    const output = []
    let log = "", size = 0, failure, timer, stopped = false
    if (stopAt) {
      child.stdin.on("error", () => {}) // The decoder may already have reached EOF.
      timer = setTimeout(() => {
        stopped = true
        child.stdin.end("q\n")
      }, Math.max(0, stopAt - Date.now()))
    }
    function stop(error) {
      if (failure) return
      failure = error
      child.kill("SIGKILL")
    }
    const abort = () => stop(signal.reason)
    signal.addEventListener("abort", abort, { once: true })
    child.on("error", err => {
      failure ??= Error(`Cannot start ${program} (${err.code}). Install FFmpeg and FFprobe on the server PATH.`)
    })
    child.stdout.on("data", data => {
      size += data.length
      if (size > maxBytes) stop(Error("Media byte limit exceeded. Reduce interval, FPS or size."))
      else output.push(data)
    })
    child.stderr.setEncoding("utf8").on("data", data => {
      if (log.length + data.length > (stopAt ? maxResult : 256 * 1024)) stop(Error("Excessive decoder diagnostics. Shorten the interval or check the source file."))
      else log += data
    })
    child.on("close", code => {
      clearTimeout(timer)
      signal.removeEventListener("abort", abort)
      if (failure) reject(failure)
      else if (code !== 0 && stopped && /Could not open encoder before EOF|streams received no packets/.test(log)) {
        reject(Error("No reliable overview progress before stopping. Shorten the window or choose another start."))
      } else if (code !== 0) reject(Error(`${program}: unreadable, corrupt or unsupported media or filter. Update FFmpeg and FFprobe or convert to MP4 or WAV.`))
      else resolve({ data: Buffer.concat(output), log, stopped })
    })
  })
}

export function metadata({ streams = [], format }) {
  const audio = streams.find(s => s.codec_type === "audio")
  const video = streams.find(s => s.codec_type === "video" && !s.disposition?.attached_pic)
  if (!audio && !video) throw Error("No usable audio or video track. Choose another file.")
  const [num, den] = (video?.avg_frame_rate ?? "").split("/")
  const known = n => Number.isFinite(n) && n > 0 ? n : "unknown"
  const bounds = {}
  for (const stream of [audio, video]) {
    if (!stream) continue
    const origin = Number(format?.start_time) || 0
    const start = Number.isFinite(Number(stream.start_time)) ? stream.start_time - origin : 0
    // Matroska often reports the end timestamp in DURATION instead of stream.duration.
    const tag = /^(\d+):(\d+):([\d.]+)$/.exec(stream.tags?.DURATION)
    const end = stream.duration > 0 ? start + Number(stream.duration)
      : tag ? tag[1] * 3600 + tag[2] * 60 + Number(tag[3]) - origin : undefined
    if (start > 0 || (end > 0 && end < Number(format?.duration))) {
      bounds[stream.codec_type + "Range"] = { start: Math.max(0, start), end }
    }
  }
  return {
    duration: known(Number(format?.duration)), audio: !!audio, video: !!video,
    ...bounds,
    ...(["gif", "apng", "webp_anim"].includes(format?.format_name) && { animation: format.format_name }),
    ...(video && { width: known(video.width), height: known(video.height), fps: known(num / den) }),
  }
}

export async function inspect(file, signal, run = processMedia) {
  const { data } = await run("ffprobe", ["-v", "error", ...localInput, "-show_entries",
    "format=format_name,start_time,duration:stream=codec_type,start_time,duration,width,height,avg_frame_rate:stream_tags=DURATION:stream_disposition=attached_pic",
    "-of", "json", "-i", file], signal)
  const probe = JSON.parse(data)
  const info = metadata(probe)
  const audio = probe.streams?.find(s => s.codec_type === "audio")
  if (audio?.tags?.DURATION && !audio.duration && info.audioRange?.end < info.duration) {
    // A muxer's end tag may include encoder padding. Check the decoded tail
    // once per cached source before starting a graph with a possibly empty input.
    const origin = Number(probe.format.start_time) || 0
    const end = info.audioRange.end + origin
    const tail = await run("ffprobe", ["-v", "error", ...localInput, "-select_streams", "a:0",
      "-read_intervals", `${Math.max(0, end - 2).toFixed(6)}%${(end + 1).toFixed(6)}`,
      "-show_entries", "frame=pts_time,nb_samples:stream=sample_rate", "-of", "json", "-i", file], signal, maxResult)
    const { frames, streams } = JSON.parse(tail.data)
    const last = frames?.at(-1)
    const actual = Number(last?.pts_time) + last?.nb_samples / streams?.[0]?.sample_rate
    if (!tail.log && actual > end - 1 && actual < end - 0.001) info.audioRange.end = actual - origin
  }
  if (info.animation && info.duration === "unknown") {
    // An extra packet acts as a sentinel: reaching the cap doesn't prove EOF.
    const { data, log } = await run("ffprobe", ["-v", "error", ...localInput, "-ignore_loop", "1",
      "-read_intervals", "%+#4097", "-show_entries", "frame=pts_time,duration_time", "-of", "json", "-i", file],
    signal, maxResult)
    const frames = JSON.parse(data).frames ?? []
    const last = frames.at(-1)
    const end = Number(last?.pts_time) + Number(last?.duration_time)
    if (!log && frames.length < 4097 && Number.isFinite(end) && last.duration_time > 0) {
      info.duration = Math.round(end * 1e6) / 1e6
      timelines.set(info, { starts: frames.map(f => Number(f.pts_time)), end: info.duration })
    }
  }
  return info
}

function extract(file, range, args, job) {
  const seek = range.indices ? ["-ignore_loop", "1"]
    : ["-ss", range.start.toFixed(6), "-t", range.duration.toFixed(6)]
  return job.run("ffmpeg", ["-nostdin", "-hide_banner", "-nostats", "-xerror",
    ...localInput, ...seek,
    "-noautorotate", "-i", file, "-map_metadata", "-1", "-fflags", "+bitexact", ...args, "pipe:1"],
  job.signal, maxResult * 3 / 4)
}

function media(mime, data) {
  return { type: "file", mime, uri: `data:${mime};base64,${data.toString("base64")}` }
}

async function sound(file, range, job) {
  const { data } = await extract(file, range,
    ["-map", "0:a:0", "-ac", "1", "-ar", "16000", "-c:a", "pcm_s16le", "-f", "wav"], job)
  // A non-seekable WAV output leaves both RIFF sizes unset.
  if (data.length <= 44 || data.toString("ascii", 36, 40) !== "data") {
    throw Error("No usable sound in this interval. Select a different audio interval.")
  }
  data.writeUInt32LE(data.length - 8, 4)
  data.writeUInt32LE(data.length - 44, 40)
  return [{ type: "text", text: `Audio [${range.start}, ${range.end}) s` }, media("audio/wav", data)]
}

async function animationSelection(file, info, range, job) {
  let timeline = timelines.get(info)
  if (!timeline || timeline.end < range.end) {
    // These demuxers emit one packet per frame. Read timing, not decoded pixels.
    const { data, log } = await job.run("ffprobe", ["-v", "error", ...localInput, "-ignore_loop", "1",
      "-read_intervals", `%${range.end.toFixed(6)}`, "-show_entries", "packet=pts_time,duration_time",
      "-of", "csv=p=0", "-i", file], job.signal, maxResult)
    const starts = []
    let end = 0
    for (const row of data.toString().trim().split(/\r?\n/)) {
      const [pts, duration] = row.split(",").map(Number)
      if (!Number.isFinite(pts) || pts <= starts.at(-1)) throw Error("Invalid animation timestamps. Convert to MP4.")
      starts.push(pts)
      end = pts + duration
    }
    if (log || !(end > range.start)) throw Error("No reliable animation timing. Check the interval or convert to MP4.")
    timeline = { starts, end }
    if (starts.length <= 4096) timelines.set(info, timeline)
  }

  // Sample the frame on screen, not the next frame to start. A hold can cover
  // several samples, but its composited image only needs to be sent once.
  const { starts, end } = timeline
  const indices = new Set()
  let index = 0
  for (let i = 0; i < range.frames; i++) {
    const time = range.start + i / range.fps
    if (time >= end) break
    const tolerance = 2 * Number.EPSILON * time
    while (starts[index + 1] <= time + tolerance) index++
    if (starts[index] <= time) indices.add(index)
  }
  if (!indices.size) throw Error("No animation frames in this interval. Select another interval.")
  return [...indices]
}

async function pictures(file, range, job) {
  const { start, end, size, fps, crop, frames, indices } = range
  const filters = [
    "settb=AVTB",
    ...(indices ? [
      `trim=end_frame=${indices.at(-1) + 1}`,
      `select='${indices.map(n => `eq(n,${n})`).join("+")}'`,
    ] : [
      `trim=start=0:end=${range.duration.toFixed(6)}`,
      `select='isnan(prev_selected_t)+gte(t-prev_selected_t,${1 / fps}-0.0000001)'`,
    ]),
    ...(crop ? [`crop=${crop.width}:${crop.height}:${crop.x}:${crop.y}:exact=1`] : []),
    `scale='min(iw,${size})':'min(ih,${size})':force_original_aspect_ratio=decrease`,
    "showinfo=checksum=false",
  ]
  const { data, log } = await extract(file, range, ["-map", "0:V:0", "-vf", filters.join(","),
    "-frames:v", String(indices?.length ?? frames), "-fps_mode", "passthrough", "-c:v", "mjpeg", "-q:v", "4", "-f", "image2pipe"], job)
  const content = []
  let pos = 0, last = -1
  for (const match of log.matchAll(/Parsed_showinfo_\d+ .+?\] n:\s*\d+ pts:\s*(-?\d+)/g)) {
    if (pos === data.length) break
    const time = indices ? Math.max(start, Number(match[1]) / 1e6)
      : Math.round(start * 1e6 + Number(match[1])) / 1e6
    const stop = data.indexOf(Buffer.from([0xff, 0xd9]), pos)
    if (stop < 0 || time < start || time >= end || time <= last) break
    content.push({ type: "text", text: `Frame at ${time} s` }, media("image/jpeg", data.subarray(pos, stop + 2)))
    last = time
    pos = stop + 2
  }
  if (!pos || pos !== data.length || (indices && content.length !== indices.length * 2)) {
    throw Error("No reliable timestamped frames. Try another interval or convert to MP4.")
  }
  return content
}

async function stamp(file) {
  const s = await stat(file, { bigint: true })
  return [file, s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join("\0")
}

async function tracks(file, kind, input, operation, info, job, options, source) {
  const { selected, claim } = options
  if (operation === "video" && input.kind === undefined && info.video &&
      (!info.audio || !overlaps(info.audioRange, input.start, input.end) || selected?.audio === "unavailable")) kind = "frames"
  const range = selection(info, kind, input, operation)
  if (selected) requireMedia(selected, kind)
  if (claim && kind !== "frames") {
    // Use the effective selection and the same seek precision as extract().
    // Files use their verified stamp, inline media their content fingerprint.
    const { start, duration, fps, size, crop } = range
    const visual = kind === "both" ? [fps, size, crop?.x, crop?.y, crop?.width, crop?.height] : null
    const text = claim(JSON.stringify([source, start.toFixed(6), duration.toFixed(6), visual]))
    if (text) return [{ type: "text", text }]
  }
  if (info.animation) range.indices = await animationSelection(file, info, range, job)
  const readers = kind === "both" ? [pictures, sound] : [kind === "frames" ? pictures : sound]
  const results = await Promise.allSettled(readers.map(read => read(file, range, job).catch(job.abort)))
  job.check()
  return results.flatMap(r => r.value)
}

const standalone = pool()

export async function readMedia(file, kind, input, cancel, options = {}) {
  const { job, operation = kind, schedule = standalone, run = processMedia, cache, fingerprint } = options
  if (!job) return processing(cancel, job => readMedia(file, kind, input, cancel, { ...options, job }))
  job.run = (...args) => schedule(job, () => run(...args))
  const before = await stamp(file)
  const key = fingerprint ?? before
  const info = cache?.get(key) ?? await inspect(file, job.signal, job.run)
  job.check()
  const content = kind === "info" ? [{ type: "text", text: JSON.stringify(info) }]
    : kind === "overview" ? [{ type: "text", text: JSON.stringify(await overview(file, info, input, job, interval)) }]
    : await tracks(file, kind, input, operation, info, job, options, key)
  if (Buffer.byteLength(JSON.stringify({ content })) > maxResult) {
    throw Error("Encoded result exceeds 2 MiB. Reduce FPS, size or duration.")
  }
  if (await stamp(file) !== before) throw Error("Source changed during processing. Select the file again.")
  job.check()
  if (cache) {
    cache.delete(key)
    cache.set(key, info)
    if (cache.size > 32) cache.delete(cache.keys().next().value)
  }
  return { content }
}
