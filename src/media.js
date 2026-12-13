import { spawn } from "node:child_process"
import { localInput } from "./source.js"

const maxResult = 2 * 1024 * 1024

export function selection(info, kind, { start, end, fps = 2, size = 640, crop }) {
  if (!["audio", "frames", "both"].includes(kind)) throw Error("Select audio, frames or both.")
  if (![start, end].every(Number.isFinite) || start < 0 || end <= start || end - start < 0.001 ||
    end - start > 12 || end > info.duration || end > 1e9) {
    throw Error(`Choose [start,end) in seconds within the file (duration: ${info.duration}), 0.001 to 12 seconds long.`)
  }
  if (kind !== "frames" && !info.audio) throw Error("No audio track. Request frames only or choose another file.")
  if (kind !== "audio" && !info.video) throw Error("No video track. Request audio only.")
  if (!Number.isFinite(fps) || fps < 0.1 || fps > 8) throw Error("Choose FPS between 0.1 and 8.")
  if (!Number.isInteger(size) || size < 16 || size > 1024) throw Error("Choose an integer size from 16 to 1024 pixels.")
  if (crop !== undefined) {
    const { x, y, width, height } = crop ?? {}
    if (![x, y, width, height, info.width, info.height].every(Number.isSafeInteger) ||
      x < 0 || y < 0 || width < 1 || height < 1 || x + width > info.width || y + height > info.height) {
      throw Error(`Choose a positive integer crop inside ${info.width} x ${info.height} source pixels.`)
    }
  }
  const duration = end - start
  const frames = kind === "audio" ? 0 : Math.ceil(duration * fps - 1e-9)
  if (frames > 16) throw Error("At most 16 frames. Reduce FPS or shorten the interval.")
  const estimate = frames * size ** 2 / 10 + (kind === "frames" ? 0 : 32000 * duration)
  if (estimate * 4 / 3 > maxResult) throw Error("Estimated result exceeds 2 MiB. Reduce FPS, size or duration.")
  return { start, end, duration, fps, size, crop, frames }
}

export function processMedia(program, args, signal, maxBytes = 256 * 1024) {
  signal.throwIfAborted()
  return new Promise((resolve, reject) => {
    const child = spawn(program, args, { stdio: ["ignore", "pipe", "pipe"], windowsHide: true })
    const output = []
    let log = "", size = 0, failure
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
      if (log.length + data.length > 256 * 1024) stop(Error("Excessive decoder diagnostics. Check the source file."))
      else log += data
    })
    child.on("close", code => {
      signal.removeEventListener("abort", abort)
      if (failure) reject(failure)
      else if (code !== 0) reject(Error(`${program}: unreadable, corrupt or unsupported media. Check the file or convert to MP4 or WAV.`))
      else resolve({ data: Buffer.concat(output), log })
    })
  })
}

export function metadata({ streams = [], format }) {
  const audio = streams.find(s => s.codec_type === "audio")
  const video = streams.find(s => s.codec_type === "video" && !s.disposition?.attached_pic)
  if (!audio && !video) throw Error("No usable audio or video track. Choose another file.")
  const [num, den] = (video?.avg_frame_rate ?? "").split("/")
  const known = n => Number.isFinite(n) && n > 0 ? n : "unknown"
  return {
    duration: known(Number(format?.duration)), audio: !!audio, video: !!video,
    ...(video && { width: known(video.width), height: known(video.height), fps: known(num / den) }),
  }
}

export async function inspect(file, signal) {
  const { data } = await processMedia("ffprobe", ["-v", "error", ...localInput, "-show_entries",
    "format=duration:stream=codec_type,width,height,avg_frame_rate:stream_disposition=attached_pic",
    "-of", "json", "-i", file], signal)
  return metadata(JSON.parse(data))
}

function extract(file, range, args, signal) {
  return processMedia("ffmpeg", ["-nostdin", "-hide_banner", "-nostats", "-xerror",
    ...localInput, "-ss", range.start.toFixed(6), "-t", range.duration.toFixed(6),
    "-noautorotate", "-i", file, "-map_metadata", "-1", "-fflags", "+bitexact", ...args, "pipe:1"],
  signal, maxResult * 3 / 4)
}

function media(mime, data) {
  return { type: "file", mime, uri: `data:${mime};base64,${data.toString("base64")}` }
}

async function sound(file, range, signal) {
  const { data } = await extract(file, range,
    ["-map", "0:a:0", "-ac", "1", "-ar", "16000", "-c:a", "pcm_s16le", "-f", "wav"], signal)
  // A non-seekable WAV output leaves both RIFF sizes unset.
  if (data.length <= 44 || data.toString("ascii", 36, 40) !== "data") {
    throw Error("No usable sound in this interval. Select a different audio interval.")
  }
  data.writeUInt32LE(data.length - 8, 4)
  data.writeUInt32LE(data.length - 44, 40)
  return [{ type: "text", text: `Audio [${range.start}, ${range.end}) s` }, media("audio/wav", data)]
}

async function pictures(file, range, signal) {
  const { start, end, size, fps, crop, frames } = range
  const filters = [
    "settb=AVTB",
    `select='lt(t,${range.duration.toFixed(6)})*(isnan(prev_selected_t)+gte(t-prev_selected_t,${1 / fps}-0.0000001))'`,
    ...(crop ? [`crop=${crop.width}:${crop.height}:${crop.x}:${crop.y}:exact=1`] : []),
    `scale='min(iw,${size})':'min(ih,${size})':force_original_aspect_ratio=decrease`,
    "showinfo=checksum=false",
  ]
  const { data, log } = await extract(file, range, ["-map", "0:V:0", "-vf", filters.join(","),
    "-frames:v", String(frames), "-fps_mode", "passthrough", "-c:v", "mjpeg", "-q:v", "4", "-f", "image2pipe"], signal)
  const content = []
  let pos = 0, last = -1
  for (const match of log.matchAll(/Parsed_showinfo_\d+ .+?\] n:\s*\d+ pts:\s*(-?\d+)/g)) {
    if (pos === data.length) break
    const time = Math.round(start * 1e6 + Number(match[1])) / 1e6
    const stop = data.indexOf(Buffer.from([0xff, 0xd9]), pos)
    if (stop < 0 || time < start || time >= end || time <= last) break
    content.push({ type: "text", text: `Frame at ${time} s` }, media("image/jpeg", data.subarray(pos, stop + 2)))
    last = time
    pos = stop + 2
  }
  if (!pos || pos !== data.length) throw Error("No reliable timestamped frames. Try another interval or convert to MP4.")
  return content
}

export async function readMedia(file, kind, input, cancel) {
  const timeout = AbortSignal.timeout(20000)
  const signal = cancel ? AbortSignal.any([cancel, timeout]) : timeout
  const info = await inspect(file, signal)
  signal.throwIfAborted()
  if (kind === "info") return { content: [{ type: "text", text: JSON.stringify(info) }] }
  const range = selection(info, kind, input)
  const content = []
  if (kind !== "audio") content.push(...await pictures(file, range, signal))
  if (kind !== "frames") content.push(...await sound(file, range, signal))
  signal.throwIfAborted()
  if (Buffer.byteLength(JSON.stringify({ content })) > maxResult) {
    throw Error("Encoded result exceeds 2 MiB. Reduce FPS, size or duration.")
  }
  return { content }
}
