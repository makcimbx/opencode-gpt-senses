import { test } from "node:test"
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { profile } from "./profile.js"
import { animationFixture } from "./fixtures.js"
import plugin from "../src/index.js"
import { withSource } from "../src/source.js"
import { inspect, interval, metadata, processMedia, readMedia, selection } from "../src/media.js"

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
  assert.equal(select({ start: 0 }).frames, 16)
  assert.throws(() => select({ start: 0, fps: 2 }), /16 frames/)
  assert.throws(() => select({ fps: 8, size: 1024 }), /2 MiB/)
})

test("decimal bounds tolerate subtraction error but not another millisecond", () => {
  for (const [start, end, limit] of [[4.1, 16.1, 12], [2.2, 32.2, 30], [4.1, 304.1, 300], [2.2, 1802.2, 1800]]) {
    assert.doesNotThrow(() => interval({}, start, end, limit))
    assert.throws(() => interval({}, start, end + 0.001, limit), /Choose/)
    assert.throws(() => interval({}, start, Infinity, limit), /Choose/)
  }
  assert.doesNotThrow(() => interval({}, 4.1, 4.101, 30))
  assert.throws(() => interval({}, 4.1, 4.10099, 30), /Choose/)
})

function render(file, ...args) {
  execFileSync("ffmpeg", ["-nostdin", "-v", "error", ...args, file], { timeout: 15000 })
}

test("installation check: an aliased local Chat route exposes all tools and sends JPEG and WAV", async t => {
  const { cwd, cleanup } = profile()
  t.after(cleanup)
  const source = "senses-check.mp4"
  render(join(cwd, source), "-n", "-f", "lavfi", "-i", "color=c=blue:s=160x96:r=2:d=2",
    "-f", "lavfi", "-i", "sine=f=660:d=2", "-c:v", "mpeg4", "-c:a", "aac")
  const model = { providerID: "omniroute-makcimbx", id: "codex/gpt-6.3-astra",
    package: "aisdk:@ai-sdk/openai-compatible", settings: { baseURL: "http://127.0.0.1:9000/v1" },
    capabilities: { input: ["image"] } }
  const hooks = {}, tools = {}
  const host = { hook(name, fn) { hooks[name] = fn; return { dispose() {} } } }
  t.after(await plugin.setup({
    model: { list: () => ({ data: [model] }) }, session: host, aisdk: host,
    location: { directory: cwd, project: { canonical: cwd } }, permission: { assert() {} },
    tool: { transform: fn => fn({ get() {}, add(tool) { tools[tool.name] = tool } }) },
  }))
  const event = { model, sessionID: "s", tools: { ...tools }, messages: [] }
  await hooks.context(event)
  const read = async (name, args) => (await event.tools[name].execute({ source, ...args }, event)).content
  const info = JSON.parse((await read("get_media_info"))[0].text)
  assert.ok(info.audio && info.video && Math.abs(info.duration - 2) < 0.1)
  const overview = JSON.parse((await read("get_media_overview"))[0].text)
  assert.ok(overview.activeAudio[0][1] > 1.9)
  const audio = await read("read_audio", { start: 0, end: 1 })
  const video = await read("read_video", { start: 1, end: 2, kind: "both", fps: 1 })
  event.messages = [{ role: "tool", content: [audio, video].map((value, i) =>
    ({ id: `call-${i}`, result: { type: "content", value } })) }]
  await hooks.context(event)
  const options = { fetch: (_, init) => JSON.parse(init.body) }
  hooks.sdk({ model, options })
  const messages = event.messages[0].content.map(p => ({ role: "tool", tool_call_id: p.id, content: p.result.value }))
  const sent = await options.fetch("test", { headers: { "x-opencode-session-id": event.sessionID },
    body: JSON.stringify({ model: model.id, messages }) })
  assert.equal(sent.model, model.id)
  const parts = sent.messages.at(-1).content.filter(p => p.type !== "text")
  assert.deepEqual(parts.map(p => p.type), ["input_audio", "image_url", "input_audio"])
  assert.match(parts[1].image_url.url, /^data:image\/jpeg;base64,/)
  for (const i of [0, 2]) assert.equal(parts[i].input_audio.format, "wav")
})

test("one cycle with unequal delays and composited pixels, paths and inline files on an image-only route", async t => {
  const { cwd, cleanup } = profile()
  t.after(cleanup)
  const hooks = {}, tools = {}
  const model = { providerID: "openai", id: "gpt-6.3-astra", package: "@opencode/ai/providers/openai/responses",
    settings: { baseURL: "https://chatgpt.com/backend-api/codex" }, capabilities: { input: ["image"] } }
  t.after(await plugin.setup({ app: { version: "unknown" }, model: { list: () => ({ data: [model] }) },
    location: { directory: cwd, project: { canonical: cwd } }, permission: { assert() {} },
    tool: { transform: fn => fn({ get() {}, add(tool) { tools[tool.name] = tool } }) },
    session: { hook(name, fn) { hooks[name] = fn } }, aisdk: { hook() {} } }))
  for (const format of ["gif", "apng", "webp"]) {
    const file = animationFixture(cwd, format)
    const call = { sessionID: format, model, tools, messages: [{ role: "user", content: [{ type: "media",
      media: { mediaType: `image/${format}`, source: { type: "bytes", data: readFileSync(file) } } }] }] }
    const original = { ...call }
    await hooks.context(call)
    await hooks.compaction(original)
    assert.match(original.messages[0].content[0].text, /omitted/)
    for (const source of [file, call.messages[0].content[0].text.match(/media:\w+/)[0]]) {
      const read = async (name, args) => (await tools[name].execute({ source, ...args }, call)).content
      const info = JSON.parse((await read("get_media_info"))[0].text)
      assert.equal(info.duration, format === "webp" ? 1.125 : 1)
      const view = JSON.parse((await read("get_media_overview"))[0].text)
      assert.equal(view.activeAudio, null)
      assert.equal(view.more, false)
      assert.ok(view.sceneChanges.includes(0.25))
      const args = { start: 0.25, end: 1, fps: 4, crop: { x: 8, y: 8, width: 48, height: 48 } }
      const parts = await read("read_video", args)
      assert.deepEqual(parts.filter(p => p.type === "text").map(p => p.text), ["Frame at 0.25 s", "Frame at 0.75 s"])
      for (const i of [1, 3]) {
        const pixels = execFileSync("ffmpeg", ["-v", "error", "-i", "-", "-f", "rawvideo", "-pix_fmt", "gray", "-"],
          { input: Buffer.from(parts[i].uri.split(",")[1], "base64") })
        assert.equal(pixels.length, 48 * 48)
        assert.ok(pixels[8] > 220 && (i === 1 ? pixels[40] < 30 : pixels[40] > 220))
      }
      // Reuse the pixel-checked JPEGs to distinguish the held frame from its successor.
      for (const [start, end, expected] of [
        [0.4, 0.6, [[0.4, 1]]],
        [0.4, 0.95, [[0.4, 1], [0.75, 3]]],
        [0.5, 0.75, [[0.5, 1]]],
        [0.749, 0.75, [[0.749, 1]]],
        [0.75, 0.751, [[0.75, 3]]],
        [0.75, 1, [[0.75, 3]]],
        [0.9, 1, [[0.9, 3]]],
      ]) {
        const actual = await read("read_video", { ...args, start, end })
        assert.deepEqual(actual, expected.flatMap(([time, i]) =>
          [{ type: "text", text: `Frame at ${time} s` }, parts[i]]), `${format} [${start},${end})`)
      }
      await assert.rejects(read("read_video", { ...args, kind: "both" }), /No audio/)
      await assert.rejects(read("read_video", { ...args, end: 2 }), /within the file/)
    }
    await assert.rejects(readMedia(file, "info", {}, AbortSignal.abort()), /aborted/)
    await assert.rejects(inspect(file, t.signal, (p, args, signal) =>
      processMedia(p, ["-f", "missing_decoder", ...args], signal)), /Update FFmpeg/)
  }
  const fake = async (_, args) => ({ data: JSON.stringify(args.includes("-read_intervals")
    ? { frames: [{ pts_time: 0 }] } : { format: { format_name: "apng" }, streams: [{ codec_type: "video" }] }) })
  assert.equal((await inspect("unknown", t.signal, fake)).duration, "unknown")
  const movie = join(cwd, "clip.mp4")
  render(movie, "-f", "lavfi", "-i", "color=d=1", "-f", "lavfi", "-i", "sine=d=1")
  const call = { sessionID: "video", model, tools, messages: [{ role: "user", content: [{ type: "media",
    media: { mediaType: "video/mp4", source: { type: "bytes", data: readFileSync(movie) } } }] }] }
  await hooks.context(call)
  assert.deepEqual(call.messages[0].content.map(p => p.type), ["text"])
  assert.ok(!tools.video_read)
  for (const source of [movie, call.messages[0].content[0].text.match(/media:\w+/)[0]]) {
    const result = await tools.read_video.execute({ source, start: 0, end: 1 }, call)
    assert.deepEqual(result.content.map(p => p.mime ?? p.type), ["text", "image/jpeg", "text", "image/jpeg"])
    for (const kind of ["audio", "both"]) {
      await assert.rejects(tools.read_video.execute({ source, start: 0, end: 1, kind }, call), /Audio delivery unavailable/)
    }
  }
})

test("30s WAV from speech and video; video reads keep the 12s limit and sample the full window", async t => {
  const { cwd, cleanup } = profile()
  t.after(cleanup)
  const audio = join(cwd, "speech.wav"), clip = join(cwd, "speech.mkv")
  render(audio, "-f", "lavfi", "-i", "flite=text='Hello world':voice=slt,apad=whole_dur=33", "-ar", "16000", "-fflags", "+bitexact")
  render(clip, "-f", "lavfi", "-i", "color=black:s=64x64:r=24:d=33", "-i", audio, "-c:a", "copy")
  const expected = readFileSync(audio).subarray(44, 44 + 960000)
  for (const file of [audio, clip]) {
    const { content } = await readMedia(file, "audio", { start: 0, end: 30 })
    const data = Buffer.from(content[1].uri.split(",")[1], "base64")
    assert.equal(data.readUInt32LE(40), 960000)
    assert.ok(data.subarray(44).equals(expected))
    await assert.rejects(readMedia(file, "audio", { start: 0, end: 30.001 }), /to 30/)
  }
  await assert.rejects(readMedia(clip, "audio", { start: 0, end: 13 }, t.signal, { operation: "video" }), /to 12/)
  for (const [end, fps, count, last] of [[13, undefined, 16, 12.5], [17, undefined, 16, 16.25], [17, 1, 12, 16]]) {
    const { content } = await readMedia(clip, "frames", { start: 5, end, fps })
    assert.equal(content.length, count * 2)
    assert.equal(content.at(-2).text, `Frame at ${last} s`)
  }
})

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
  const video = input => readMedia(silent, "both", { start: 0, end: 1, ...input }, null, { operation: "video" })
  assert.equal((await video()).content.filter(p => p.mime === "image/jpeg").length, 2)
  await assert.rejects(video({ kind: "both" }), /No audio track/)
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
