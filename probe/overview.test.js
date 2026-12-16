import { test } from "node:test"
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { profile } from "./profile.js"
import { processMedia, readMedia } from "../src/media.js"
import { wire } from "./trace.js"

const render = (...args) => execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", ...args])
async function timeline(file, input = {}, options, signal) {
  const { content } = await readMedia(file, "overview", input, signal, options)
  assert.deepEqual(content.map(p => p.type), ["text"])
  return JSON.parse(content[0].text)
}

test("one explicit local analysis, absolute cuts and pauses, followed by selected media only", async t => {
  const { cwd, cleanup } = profile()
  t.after(cleanup)
  const file = join(cwd, "clip.mkv")
  render("color=black:s=64x64:r=4:d=6,drawbox=color=white:t=fill:enable='gte(t,3)'",
    "-f", "lavfi", "-i", "sine=d=2,adelay=2000,apad=whole_dur=6", "-c:v", "ffv1", "-c:a", "pcm_s16le", file)
  const commands = []
  const options = { cache: new Map(), run(...args) { commands.push(args[1]); return processMedia(...args) } }
  await readMedia(file, "info", {}, null, options)
  assert.equal(commands.length, 1)
  const view = await timeline(file, { start: 1, end: 5 }, options)
  assert.equal(commands.length, 2)
  assert.deepEqual(view.sceneChanges, [3])
  assert.equal(view.activeAudio.length, 1)
  assert.ok(Math.abs(view.activeAudio[0][0] - 2) < 0.01 && Math.abs(view.activeAudio[0][1] - 4) < 0.01)
  const clip = await readMedia(file, "audio", { start: 2, end: 4 }, null, options)
  const trace = wire({ input: [{ type: "function_call_output", call_id: "one", output: [{ type: "input_text", text: JSON.stringify(view) }] },
    { type: "function_call_output", call_id: "two", output: clip.content }] })
  assert.deepEqual(trace.rows.map(r => r.parts), [["input_text"], ["text", "audio"]])
  assert.equal(Buffer.from(clip.content[1].uri.split(",")[1], "base64").length, 64044)
  assert.equal((await timeline(file, { kind: "audio" }, options)).sceneChanges, null)
  assert.ok(commands.at(-1).includes("-vn") && !commands.at(-1).join().includes("scdet"))
})

test("overview clips activity to each track and skips tracks outside the window", async t => {
  const { cwd, cleanup } = profile()
  t.after(cleanup)
  for (const ext of ["mp4", "mkv"]) {
    const file = join(cwd, `short.${ext}`)
    render("color=s=64x64:r=4:d=20", "-f", "lavfi", "-i", "sine=d=5",
      ...(ext === "mkv" ? ["-c:a", "pcm_s16le"] : []), file)
    assert.deepEqual((await timeline(file)).activeAudio, [[0, 5]])
    assert.deepEqual((await timeline(file, { start: 10 })).activeAudio, [])
    assert.deepEqual((await timeline(file, { start: 10, kind: "audio" })).activeAudio, [])
  }
  const file = join(cwd, "long.mp4")
  render("color=s=64x64:r=4:d=5", "-f", "lavfi", "-i", "sine=d=20", file)
  const tail = await timeline(file, { start: 10 })
  assert.deepEqual(tail.activeAudio, [[10, 20]])
  assert.deepEqual(tail.sceneChanges, [])
})

test("early overview continues past a completed audio or video track", async t => {
  const { cwd, cleanup } = profile()
  t.after(cleanup)
  // Use real detector and timing logs from the first ten seconds of the window.
  const run = async (program, args, ...rest) => {
    if (program !== "ffmpeg") return processMedia(program, args, ...rest)
    args[args.indexOf("-t") + 1] = "10"
    return { ...await processMedia(program, args, ...rest), stopped: true }
  }
  for (const [video, audio] of [[5, 20], [20, 5]]) {
    const file = join(cwd, `tail${video}.mp4`)
    render(`color=s=64x64:r=10:d=${video}`, "-f", "lavfi", "-i", `sine=d=${audio}`, file)
    for (const start of [0, 4.097551]) {
      const first = await timeline(file, { start }, { run })
      assert.equal(first.partial, true)
      assert.ok(first.nextStart > start + 8 && first.nextStart <= start + 10)
      assert.equal(first.activeAudio.at(-1)[1], Math.min(first.end, audio))
      const next = await timeline(file, { start: first.nextStart })
      assert.equal(next.end, 20)
      if (audio === 5) assert.deepEqual(next.activeAudio, [])
    }
    const window = { start: 10, end: 12 }
    const read = kind => readMedia(file, kind ?? "both", { ...window, kind }, null, { operation: "video" })
    if (video === 5) {
      await assert.rejects(read(), /No video frames.*audio only/)
      await assert.rejects(read("frames"), /No video frames.*audio only/)
      assert.equal((await read("audio")).content.at(-1).mime, "audio/wav")
    } else {
      assert.equal((await read()).content.at(-1).mime, "image/jpeg")
      await assert.rejects(read("both"), /No audio in this interval/)
    }
  }
})

test("early stop before a delayed track, then continuation through its first packet", async t => {
  const { cwd, cleanup } = profile()
  t.after(cleanup)
  const file = join(cwd, "late.mp4")
  render("color=s=64x64:r=10:d=20", "-itsoffset", "12", "-f", "lavfi", "-i", "sine=d=5", file)
  const run = async (program, args, ...rest) => {
    if (program !== "ffmpeg") return processMedia(program, args, ...rest)
    args[args.indexOf("-t") + 1] = "6"
    return { ...await processMedia(program, args, ...rest), stopped: true }
  }
  const first = await timeline(file, { start: 2 }, { run })
  assert.ok(first.partial && first.nextStart > 7 && first.nextStart <= 8)
  assert.deepEqual(first.activeAudio, [])
  const boundary = await timeline(file, {}, { run: async (p, ...args) => p === "ffmpeg"
    ? { stopped: true, log: "[Parsed_showinfo_1 @ x] pts_time:15" }
    : processMedia(p, ...args) })
  assert.ok(boundary.end > 11.95 && boundary.end <= 12)
  assert.deepEqual(boundary.activeAudio, [])
  const next = await timeline(file, { start: first.nextStart })
  assert.equal(next.end, 20)
  assert.equal(next.activeAudio.length, 1)
  assert.ok(Math.abs(next.activeAudio[0][0] - 12) < 0.05 && Math.abs(next.activeAudio[0][1] - 17) < 0.05)
})

test("Matroska end tag including padding does not create an empty audio branch", async t => {
  const { cwd, cleanup } = profile()
  t.after(cleanup)
  const file = join(cwd, "padded.mkv")
  render("color=s=64x64:r=10:d=20", "-f", "lavfi", "-i", "sine=d=5", "-c:a", "pcm_s16le", file)
  const data = readFileSync(file)
  const pos = data.indexOf("00:00:05.000")
  assert.ok(pos >= 0)
  data.write("00:00:05.038", pos)
  writeFileSync(file, data)
  const options = { cache: new Map() }
  assert.deepEqual((await timeline(file, { start: 5.02, end: 20 }, options)).activeAudio, [])
  const window = { start: 5.02, end: 7 }
  const frames = await readMedia(file, "both", window, null, { ...options, operation: "video" })
  assert.equal(frames.content.at(-1).mime, "image/jpeg")
  await assert.rejects(readMedia(file, "audio", window, null, options), /No audio in this interval/)
})

test("video and audio-only windows, cover art, missing filters, overflow and cancellation", async t => {
  const { cwd, cleanup } = profile()
  t.after(cleanup)
  const film = join(cwd, "still.mkv"), song = join(cwd, "hour.flac"), cover = join(cwd, "cover.png")
  render("color=s=32x32:r=1:d=400", "-c:v", "ffv1", film)
  render("color=s=32x32", "-frames:v", "1", cover)
  render("anullsrc=r=8000:cl=mono:d=3600", "-i", cover, "-c:v", "copy", "-disposition:v", "attached_pic", song)
  assert.deepEqual(await timeline(film), { start: 0, end: 300, nextStart: 300, more: true, partial: false, sceneChanges: [], activeAudio: null })
  assert.deepEqual(await timeline(film, { start: 300 }), { start: 300, end: 400, more: false, partial: false, sceneChanges: [], activeAudio: null })
  await assert.rejects(timeline(film, { kind: "audio" }), /No audio/)
  for (const input of [{ end: 300.001 }, { start: -1 }, { start: 401 }, { start: 300, end: 401 }, { end: null }]) {
    await assert.rejects(timeline(film, input), /within the file/)
  }
  await assert.rejects(timeline(song, { end: 1800.001 }), /within the file/)
  assert.deepEqual(await timeline(song), { start: 0, end: 1800, nextStart: 1800, more: true, partial: false, sceneChanges: null, activeAudio: [] })
  assert.deepEqual(await timeline(song, { start: 1800 }), { start: 1800, end: 3600, more: false, partial: false, sceneChanges: null, activeAudio: [] })
  const cancel = new AbortController()
  for (const mode of ["missing", "overflow", "cancel"]) {
    const run = (program, args, ...rest) => {
      if (program === "ffmpeg") {
        if (mode === "overflow") return { log: "[Parsed_scdet_0 @ x] lavfi.scd.time: 1\n".repeat(8193) }
        if (mode === "cancel") cancel.abort()
        else args = args.map(a => a.replace("scdet", "nonexistent"))
      }
      return processMedia(program, args, ...rest)
    }
    await assert.rejects(timeline(film, {}, { run }, cancel.signal), /filter|Too many|aborted/i)
  }
  assert.equal((await readMedia(film, "frames", { start: 0, end: 1 })).content.length, 2)
})

test("early stop trusts the common prefix, including silence detector delay; hard failures return nothing", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] })
  const cancel = new AbortController()
  const info = { streams: [{ codec_type: "video" }, { codec_type: "audio" }], format: { duration: 100 } }
  let log = "[Parsed_showinfo_1 @ x] pts_time:8\n[Parsed_ashowinfo_2 @ x] pts_time:5.5\n"
  const run = async (program, args, signal, max, stopAt) => {
    if (program === "ffprobe") return { data: JSON.stringify(info) }
    assert.equal(stopAt, Date.now() + 18000)
    if (log === "timeout") t.mock.timers.tick(20000)
    if (log === "cancel") cancel.abort()
    return { log, stopped: !!info.format }
  }
  const view = (start = 10) => timeline(import.meta.filename, { start }, { run }, cancel.signal)
  assert.deepEqual(await view(), { start: 10, end: 15, more: true, partial: true, reason: "time budget",
    nextStart: 15, sceneChanges: [], activeAudio: [[10, 15]] })
  log += "[Parsed_silencedetect_2 @ x] silence_start: 2\n[Parsed_scdet_1 @ x] lavfi.scd.time: 6"
  assert.deepEqual((await view(15)).activeAudio, [[15, 17]])
  assert.deepEqual((await view()).sceneChanges, [])
  delete info.format
  assert.equal((await view()).reason, "unknown duration")
  info.format = { duration: 100 }
  log = "[Parsed_ashowinfo_2 @ x] pts_time:5.5"
  await assert.rejects(view(), /progress/)
  log = "timeout"
  await assert.rejects(view(), /processing exceeded/)
  log = "cancel"
  await assert.rejects(view(), /aborted/i)
})
