import { test } from "node:test"
import assert from "node:assert/strict"
import { existsSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { profile } from "./profile.js"
import { processMedia, readMedia } from "../src/media.js"
import { pool, processing } from "../src/processing.js"
import { withSource } from "../src/source.js"
import { execFileSync } from "node:child_process"

const range = { start: 0, end: 1 }
const probe = { data: JSON.stringify({ streams: [{ codec_type: "video" }, { codec_type: "audio" }], format: { duration: 2 } }) }
const image = { data: Buffer.from([255, 216, 255, 217]), log: "Parsed_showinfo_1 @ test] n: 0 pts: 0" }
const wav = Buffer.alloc(46)
wav.write("data", 36)

test("authorized metadata cache is session-local, bounded and invalidated by changes", async t => {
  const { cwd, cleanup } = profile()
  t.after(cleanup)
  let allowed = true, count = 0
  const ctx = { location: { directory: cwd, project: { canonical: cwd } },
    permission: { assert() { if (!allowed) throw Error("denied") } } }
  const cache = new Map(), file = join(cwd, "audio.wav")
  const render = d => execFileSync("ffmpeg", ["-y", "-v", "error", "-f", "lavfi", "-i", `sine=d=${d}`, file])
  const run = (program, ...args) => {
    if (program === "ffprobe") count++
    return processMedia(program, ...args)
  }
  const read = (kind = "info", options) => withSource(ctx, {}, null, file, (path, job) =>
    readMedia(path, kind, range, null, { job, cache, run, ...options }))
  render(2)
  await read()
  await read("audio")
  assert.equal(count, 1)
  allowed = false
  await assert.rejects(read(), /denied/)
  allowed = true
  await read("info", { cache: new Map() })
  assert.equal(count, 2)
  render(0.5)
  await assert.rejects(read("audio"), /within the file/)
  assert.equal(count, 3)
  writeFileSync(file, "bad")
  for (let i = 0; i < 2; i++) await assert.rejects(read(), /corrupt/)
  assert.equal(count, 5)
  await assert.rejects(read("info", { run() { writeFileSync(file, "changed"); return probe } }), /changed during/)
  render(2)
  await read()
  for (let i = 0; i < 32; i++) await read("info", { fingerprint: `inline:${i}`, run: () => probe })
  assert.equal(cache.size, 32)
  await read()
  assert.equal(count, 7)
})

test("two slots per instance, concurrent tracks and deterministic ordering", async t => {
  const schedule = pool()
  let active = 0, peak = 0
  const order = []
  const started = Promise.withResolvers(), release = Promise.withResolvers()
  const run = async (program, args) => {
    if (program === "ffprobe") return probe
    peak = Math.max(peak, ++active)
    if (active === 2) started.resolve()
    const audio = args.includes("wav")
    if (!audio) await release.promise
    order.push(audio)
    active--
    return audio ? { data: Buffer.from(wav) } : image
  }
  const read = () => readMedia(import.meta.filename, "both", range, t.signal, { run, schedule })
  const first = read()
  await started.promise
  const more = [read(), read()]
  release.resolve()
  for (const result of await Promise.all([first, ...more])) {
    assert.deepEqual(result.content.filter(p => p.mime).map(p => p.mime), ["image/jpeg", "audio/wav"])
  }
  assert.equal(order[0], true)
  assert.equal(peak, 2)
})

test("track failure cancels sibling and waits for close before temporary cleanup; combined size is checked", async () => {
  const sources = new Map([["media:x", { type: "bytes", data: wav }]])
  let file, closed = false
  const run = async (program, args, signal) => {
    if (program === "ffprobe") return probe
    if (args.includes("wav")) throw Error("track failed")
    await new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }))
    await new Promise(resolve => setImmediate(resolve))
    closed = existsSync(file)
    return image
  }
  await assert.rejects(withSource({}, {}, sources, "media:x", (path, job) => {
    file = path
    return readMedia(file, "both", range, null, { run, job })
  }), /track failed/)
  assert.ok(closed && !existsSync(file))
  const huge = (program, args) => program === "ffprobe" ? probe : args.includes("wav")
    ? { data: Buffer.concat([wav, Buffer.alloc(900000)]) }
    : { ...image, data: Buffer.concat([Buffer.alloc(900000), image.data]) }
  await assert.rejects(readMedia(import.meta.filename, "both", range, null, { run: huge }), /Encoded result/)
})

test("one deadline after permission covers queue and processing and user cancellation", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] })
  const tick = n => t.mock.timers.tick(n)
  const location = { directory: import.meta.dirname, project: { canonical: import.meta.dirname } }
  const read = (assert, work, signal) => withSource({ location, permission: { assert } }, { signal }, null, import.meta.filename, work)
  const schedule = pool()
  await assert.rejects(read(() => tick(25000), async (_, job) => {
    job.check()
    await schedule(job, () => tick(19000))
    await schedule(job, () => tick(1000))
  }), /processing exceeded/)
  const cancel = new AbortController()
  await assert.rejects(read(async () => { await Promise.resolve(); cancel.abort() }, () => assert.fail(), cancel.signal),
    { name: "AbortError" })
  const release = Promise.withResolvers()
  const holds = [1, 2].map(() => processing(null, job => schedule(job, () => release.promise)))
  const waiting = signal => processing(signal, job => schedule(job, () => assert.fail("late start")))
  const user = new AbortController()
  const stopped = waiting(user.signal)
  user.abort()
  await assert.rejects(stopped, { name: "AbortError" })
  const late = waiting()
  tick(20000)
  await assert.rejects(late, /queue busy/)
  release.resolve()
  for (const task of holds) await assert.rejects(task, /processing exceeded/)
})
