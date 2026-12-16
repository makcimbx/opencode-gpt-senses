import { localInput } from "./source.js"

const round = value => Math.round(value * 1e6) / 1e6

export function overlaps(range, start, end) {
  return (range?.start ?? 0) < end && (range?.end ?? Infinity) > start
}

function sample(range, start, end) {
  // Keep the last blocks of a short track so we can verify its decoded end.
  const tail = range?.end < end ? `+gte(t,${range.end - start - 0.5})` : ""
  return `'isnan(prev_selected_t)+gte(t-prev_selected_t,0.5)${tail}'`
}

function completed(range, time, duration) {
  // Matroska timestamps can be quantized to milliseconds.
  return duration > 0 && time + duration >= range?.end - 0.001
}

function activity(events, start, end) {
  const active = []
  let from = start
  for (const [type, time] of events) {
    if (time >= end) break
    if (type === "start") {
      if (time > from && from !== null) active.push([from, time])
      from = null
    } else from = Math.max(start, time)
  }
  if (from !== null && from < end) active.push([from, end])
  return active
}

export async function overview(file, info, input, job, interval) {
  const { start = 0, kind } = input
  if (kind !== undefined && kind !== "audio") throw Error("Omit kind or select audio only.")
  if (kind === "audio" && !info.audio) throw Error("No audio track. Omit kind to inspect scenes.")
  const scenesRequested = info.video && kind !== "audio"
  const limit = scenesRequested ? 300 : 1800
  const known = Number.isFinite(info.duration)
  const requested = input.end === undefined ? Math.min(start + limit, known ? info.duration : Infinity) : input.end
  const duration = interval(info, start, requested, limit)
  const video = scenesRequested && overlaps(info.videoRange, start, requested)
  const audio = info.audio && overlaps(info.audioRange, start, requested)
  const videoStart = Math.max(start, info.videoRange?.start ?? 0)
  const audioStart = Math.max(start, info.audioRange?.start ?? 0)
  const filters = [], maps = []
  // An encoder for a late stream fails at shutdown if it hasn't received a
  // packet yet. Its detector only needs a sink; map the earlier stream.
  function branch(graph, label, late) {
    if (late) filters.push(graph + (label === "a" ? ",anullsink" : ",nullsink"))
    else {
      filters.push(`${graph}[${label}]`)
      maps.push("-map", `[${label}]`)
    }
  }
  if (video) {
    const trim = info.animation ? `trim=start=${start}:end=${requested},setpts=PTS-${start}/TB,` : ""
    branch(`[0:V:0]${trim}scale='min(iw,320)':'min(ih,320)':force_original_aspect_ratio=decrease,scdet=threshold=10,select=${sample(info.videoRange, start, requested)},showinfo=checksum=false`,
      "v", audio && videoStart > audioStart)
  }
  if (audio) {
    branch(`[0:a:0]silencedetect=n=-35dB:d=0.5,aselect=${sample(info.audioRange, start, requested)},ashowinfo`,
      "a", video && audioStart > videoStart)
  }
  const seek = info.animation ? ["-ignore_loop", "1", "-t", requested.toFixed(6)]
    : ["-ss", start.toFixed(6), "-t", duration.toFixed(6)]
  const { log, stopped } = !filters.length ? { log: "" } : await job.run("ffmpeg", ["-hide_banner", "-nostats", "-xerror",
    ...localInput, ...seek, ...(!video ? ["-vn"] : []), ...(!audio ? ["-an"] : []), "-noautorotate", "-i", file,
    "-filter_complex", filters.join(";"), ...maps, "-f", "null", "-"], job.signal, 0, job.deadline - 2000)
  job.check()
  const scenes = [], pauses = []
  let visual = -Infinity, sound = -Infinity
  for (const line of log.split(/\r?\n/)) {
    const match = /^\[Parsed_(scdet|silencedetect|a?showinfo)_\d+ [^\]]*\].*?(lavfi\.scd\.time|silence_start|silence_end|pts_time):\s*([^\s,]+)/.exec(line)
    if (!match) continue
    const time = round(start + Number(match[3]))
    if (!Number.isFinite(time)) throw Error("Unreliable timeline. Choose a shorter window.")
    if (match[1] === "showinfo") {
      const duration = Number(/duration_time:(\S+)/.exec(line)?.[1])
      visual = completed(info.videoRange, time, duration) ? Infinity : Math.max(visual, time)
    } else if (match[1] === "ashowinfo") {
      const duration = Number(/nb_samples:(\d+)/.exec(line)?.[1]) / Number(/rate:(\d+)/.exec(line)?.[1])
      sound = completed(info.audioRange, time, duration) ? Infinity : Math.max(sound, time)
    } else if (match[1] === "scdet") scenes.push(time)
    else pauses.push([match[2].slice(8), time])
    if (scenes.length + pauses.length > 8192) throw Error("Too many timeline events. Choose a shorter window.")
  }
  // A pause is only reported once 0.5s of silence has elapsed. A shutdown
  // silence_end is not evidence that the video branch caught up.
  const progress = Math.min(video ? Math.max(videoStart, visual) : Infinity,
    audio ? Math.max(audioStart, round(sound - 0.5)) : Infinity)
  const end = stopped || !known ? Math.min(requested, progress) : requested
  if (end <= start || (video && visual < start && end > videoStart) || (audio && sound < start && end > audioStart)
      || (filters.length && visual < start && sound < start)) {
    throw Error("No reliable overview progress. Shorten the window or choose another start.")
  }
  const more = !known || end < info.duration
  return { start, end, more, ...(more && { nextStart: end }),
    partial: end < requested, ...(end < requested && { reason: stopped ? "time budget" : "unknown duration" }),
    sceneChanges: scenesRequested ? scenes.filter(time => time >= start && time < end) : null,
    activeAudio: !info.audio ? null : !audio || end <= audioStart ? [] : activity(pauses,
      audioStart, Math.min(end, info.audioRange?.end ?? end)) }
}
