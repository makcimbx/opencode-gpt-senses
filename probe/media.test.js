import { test } from "node:test"
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { profile } from "./profile.js"
import { withSource } from "../src/source.js"
import { inspect, metadata, processMedia, readMedia, selection } from "../src/media.js"

test("selection validates finite ranges, budgets and source crop", () => {
  const info = { duration: 12, width: 1920, height: 1080, video: true, audio: true }
  const select = args => selection(info, "both", { start: 10, end: 12, ...args })
  assert.equal(select({ fps: 8, size: 16, crop: { x: 1919, y: 0, width: 1, height: 1080 } }).frames, 16)
  assert.equal(select({ start: 0, fps: 0.1, size: 1024 }).duration, 12)
  for (const bad of [{ start: -1 }, { start: 12 }, { end: 9 }, { end: 13 }, { end: NaN }, { fps: Infinity },
    { fps: 0 }, { start: "1" }, { size: 1025 }, { size: 16.5 }, { crop: null },
    { crop: { x: 1, y: 1, width: 1920, height: 1080 } }, { crop: { x: 0, y: 0, width: 0, height: 1 } }]) {
    assert.throws(() => select(bad), /Choose/)
  }
  assert.throws(() => select({ start: 0 }), /16 frames/)
  assert.throws(() => select({ fps: 8, size: 1024 }), /2 MiB/)
})

function render(file, ...args) {
  execFileSync("ffmpeg", ["-nostdin", "-v", "error", ...args, file], { timeout: 15000 })
}

test("metadata is text only, missing parameters and broken inputs are explicit", async t => {
  const { cwd, cleanup } = profile()
  t.after(cleanup)
  const silent = join(cwd, "silent clip.mp4")
  const audio = join(cwd, "audio.wav")
  render(silent, "-f", "lavfi", "-i", "color=red:s=192x128:r=10:d=2")
  render(audio, "-f", "lavfi", "-i", "sine=d=1")
  const { content } = await readMedia(silent, "info")
  assert.equal(content.length, 1)
  assert.equal(content[0].type, "text")
  assert.deepEqual(JSON.parse(content[0].text), { duration: 2, video: true, audio: false, width: 192, height: 128, fps: 10 })
  await assert.rejects(readMedia(silent, "audio", { start: 0, end: 1 }), /No audio track/)
  assert.deepEqual(await inspect(audio, t.signal), { duration: 1, video: false, audio: true })
  assert.deepEqual(metadata({ streams: [{ codec_type: "video", avg_frame_rate: "0/0" }] }),
    { duration: "unknown", video: true, audio: false, width: "unknown", height: "unknown", fps: "unknown" })
  writeFileSync(audio, "invalid")
  await assert.rejects(inspect(audio, t.signal), /corrupt/)
  await assert.rejects(processMedia("missing-senses-ffprobe", [], t.signal), /Install FFmpeg/)
})

test("exact PCM samples at the end of a recording and the start of a video", async t => {
  const { cwd, cleanup } = profile()
  t.after(cleanup)
  const audio = join(cwd, "recording.wav")
  const clip = join(cwd, "clip.mkv")
  render(audio, "-f", "lavfi", "-i", "anoisesrc=seed=17:r=16000:d=660", "-fflags", "+bitexact", "-c:a", "pcm_s16le")
  render(clip, "-f", "lavfi", "-i", "color=black:s=64x64:r=25:d=4", "-i", audio, "-t", "4", "-c:a", "copy")
  const samples = readFileSync(audio).subarray(44)
  assert.ok(samples.length > 20 * 1024 ** 2)
  for (const [file, start, end] of [[audio, 655, 660], [clip, 0, 3]]) {
    const { content } = await readMedia(file, "audio", { start, end })
    assert.equal(content[0].text, `Audio [${start}, ${end}) s`)
    const wav = Buffer.from(content[1].uri.split(",")[1], "base64")
    assert.equal(wav.readUInt32LE(40), (end - start) * 32000)
    assert.ok(wav.subarray(44).equals(samples.subarray(start * 32000, end * 32000)))
  }
  const mixed = await readMedia(clip, "both", { start: 1, end: 2 })
  assert.deepEqual(mixed.content.map(p => p.mime ?? p.text),
    ["Frame at 1 s", "image/jpeg", "Frame at 1.52 s", "image/jpeg", "Audio [1, 2) s", "audio/wav"])
})

test("overflow, timeout and user cancellation close the decoder before removing the source", async t => {
  const { cwd, cleanup } = profile()
  t.after(cleanup)
  const file = join(cwd, "audio.wav")
  render(file, "-f", "lavfi", "-i", "sine=d=2")
  const sources = new Map([["media:test", { type: "bytes", data: readFileSync(file) }]])
  for (const mode of ["overflow", "timeout", "cancel"]) {
    const controller = new AbortController()
    let temp, delivered = false
    const op = withSource({}, { signal: t.signal }, sources, "media:test", async path => {
      temp = path
      const signal = mode === "timeout" ? AbortSignal.timeout(200) : controller.signal
      if (mode === "cancel") setTimeout(() => controller.abort(), 200)
      await processMedia("ffmpeg", ["-v", "error", "-re", "-stream_loop", "-1", "-i", path, "-f", "wav", "pipe:1"],
        signal, mode === "overflow" ? 32 : 1024 ** 2)
      delivered = true
    })
    await assert.rejects(op, mode === "overflow" ? /byte limit/ : { name: mode === "cancel" ? "AbortError" : "TimeoutError" })
    assert.ok(temp && !existsSync(temp))
    assert.equal(delivered, false)
  }
})

test("VFR reads use real source times, exclusive end and crop before scale", async t => {
  const { cwd, cleanup } = profile()
  t.after(cleanup)
  const file = join(cwd, "vfr.mp4")
  render(file, "-f", "lavfi", "-i", "color=red:s=320x160:r=10:d=15", "-vf",
    "drawbox=x=160:y=0:w=160:h=160:color=blue:t=fill,select='eq(mod(n,10),0)+eq(mod(n,10),6)'", "-fps_mode", "vfr")
  const range = { start: 10, end: 14 }
  const labels = r => r.content.filter(p => p.type === "text").map(p => p.text)
  const first = await readMedia(file, "frames", range)
  assert.deepEqual(labels(first), [10, 10.6, 11.6, 12.6, 13.6].map(t => `Frame at ${t} s`))
  const next = await readMedia(file, "frames", { ...range, fps: 1, size: 64,
    crop: { x: 160, y: 0, width: 160, height: 80 } })
  assert.deepEqual(labels(next), [10, 11, 12, 13].map(t => `Frame at ${t} s`))
  const images = next.content.filter(p => p.type === "file")
  assert.equal(images.length, 4)
  assert.ok(images.every(p => p.mime === "image/jpeg"))
  const rgb = execFileSync("ffmpeg", ["-v", "error", "-i", "pipe:0", "-pix_fmt", "rgb24", "-f", "rawvideo", "pipe:1"],
    { input: Buffer.from(images[0].uri.split(",")[1], "base64") })
  assert.equal(rgb.length, 64 * 32 * 3)
  assert.ok(rgb[2] > 230 && rgb[0] < 15)
})
