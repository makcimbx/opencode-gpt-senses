import { execFileSync, spawnSync } from "node:child_process"
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { answer, generate, video } from "./fixtures.js"
import { cli, profile } from "./profile.js"

const route = process.argv[2]
if (!["direct", "sleev", "cx", "codex"].includes(route)) throw Error("Choose direct, sleev, cx or codex")
const modelFor = name => (["direct", "sleev"].includes(name) ? "openai" : `opencode-omniroute/${name}`) + "/gpt-6.3-astra"
const model = modelFor(route)
const switching = process.argv[4] === "switch"
const plain = process.argv[4] === "plain"
const { cwd, env, cleanup } = profile()
// Let OpenCode manage the signed-in profile. Only direct uses an empty config.
for (const key of ["XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_STATE_HOME", "XDG_CONFIG_HOME"]) {
  if (key === "XDG_CONFIG_HOME" && route === "direct") continue
  if (process.env[key]) env[key] = process.env[key]
  else delete env[key]
}

const prompts = [
  "Report the three spoken English words in the attached audio. Do not call tools.",
  "Call senses_probe once with sample first. Report the image color then the three spoken English words.",
  "Call senses_probe once with sample second. Report its image color then its three spoken English words.",
  "Without tools, repeat the two tool answers in order, first then second. Omit the attachment.",
]

try {
  const version = execFileSync(cli, ["--version"], { cwd, env, encoding: "utf8" }).trim()
  if (version.includes("-dev-")) {
    if (!env.SENSES_DEV_HOME) throw Error("Set SENSES_DEV_HOME to a separate signed-in dev profile")
    env.XDG_DATA_HOME = env.SENSES_DEV_HOME
    delete env.OPENCODE_DB
  }
  const mode = process.argv[3] ?? "native"
  if (!["native", "compat", "auto", "off"].includes(mode)) throw Error("Choose native, compat, auto or off")
  if (switching && (route !== "sleev" || mode !== "auto")) throw Error("Use sleev auto switch")
  env.SENSES_COMPAT = mode !== "compat" ? "" : model.startsWith("openai/") ? "responses" : "chat"
  const baseConfig = env.OPENCODE_CONFIG_CONTENT
  console.log(JSON.stringify({ version, route, model, mode }))
  const expected = generate(cwd)
  expected.push([...expected[1], ...expected[2]])
  if (route === "sleev" && mode === "auto") {
    prompts[0] = "Report the three spoken English words in the attached audio."
  }
  let attachment = "attachment.wav"
  let target
  if (switching) {
    env.SENSES_SCENARIO = "switch"
    attachment = undefined
    prompts.splice(0, 4, prompts[1], prompts[2], "Reply with only apple. Do not call tools.", prompts[3])
    expected.splice(0, 3, expected[1], expected[2], ["apple"])
  }
  if (plain) {
    env.SENSES_SCENARIO = "plain"
    attachment = undefined
    writeFileSync(join(cwd, "sample.txt"), expected[0].join(" "))
    prompts.splice(0, 4, "Reply with only apple. Do not call tools.", "Use read to read sample.txt and repeat its contents.")
    expected.splice(0, 4, ["apple"], expected[0])
  }
  if (process.argv[4] === "video") {
    env.SENSES_SCENARIO = "video"
    attachment = "clip.mp4"
    const colors = [expected[1][0], expected[2][0]]
    target = video(cwd, ...colors)
    prompts.splice(0, 4, "Use the attached video by its media: reference. First call get_media_info, then read_audio for [0,3). Listen to the spoken starting time. Call read_video with both tracks at 2 fps only for the four seconds beginning at that time. Report the two colors in order of appearance, then the three English words spoken in that segment.")
    expected.splice(0, 4, [...colors, ...expected[0]])
  }
  if (process.argv[4] === "large") {
    env.SENSES_SCENARIO = "large"
    attachment = undefined
    const name = "long recording.wav"
    execFileSync("ffmpeg", ["-v", "error", "-i", "attachment.wav", "-af",
      "adelay=655500:all=1,apad=whole_dur=660", name], { cwd })
    if (statSync(join(cwd, name)).size <= 20 * 1024 ** 2) throw Error("Small fixture")
    prompts.splice(0, 4, "Inspect `long recording.wav` with get_media_info, then use read_audio for only its last five seconds. Report the three spoken English words.")
    expected.length = 1
  }
  if (process.argv[4] === "sources") {
    env.SENSES_SCENARIO = "sources"
    attachment = "clip.mp4"
    for (const [name, source] of [[attachment, "color=black:s=64x64:d=3"], ["named clip.wav", "sine=d=5"], ["hidden.flac", "sine=d=7"]]) {
      execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", source, name], { cwd })
    }
    prompts.splice(0, 4, "Call get_media_info for the attached video by its media: reference and the path `named clip.wav`. Find the only FLAC in the working directory via glob and inspect it too. Output only their durations in seconds as three integers, in that order.")
    expected.splice(0, 4, ["3", "5", "7"])
  }
  if (process.argv[4] === "group") {
    prompts.splice(1, 2, "Call senses_probe twice in parallel in a single turn: sample first and sample second. For each, report the image color then three spoken English words, first then second.")
    expected.splice(1, 2, expected[3])
  }
  let session, offset = 0
  for (const [i, prompt] of prompts.entries()) {
    const step = switching ? ["sleev", "cx", "codex", "sleev"][i] : plain ? ["text", "read"][i] :
      env.SENSES_SCENARIO || (prompts.length === 3 ? ["attachment", "group", "recall"] : ["attachment", "first", "second", "recall"])[i]
    const current = switching ? modelFor(step) : model
    const ws = current.startsWith("openai/")
    if (mode === "auto" || mode === "off") {
      const config = JSON.parse(baseConfig)
      const routes = switching ? { [modelFor("codex")]: { mode: "off" } } : mode === "off" ? { [current]: { mode } } : {}
      const plugin = { package: fileURLToPath(new URL("../", import.meta.url)), options: { routes } }
      // SDK fetch wrappers run in reverse registration order; observe the restored body.
      if (ws) config.plugins.unshift(plugin)
      else config.plugins.push(plugin)
      env.OPENCODE_CONFIG_CONTENT = JSON.stringify(config)
    }
    const args = ["run", "--standalone", "--archived", "--format", "json", "--model", current,
      ...(session ? ["--session", session] : ["--title", "Media probe"]),
      ...(!session && attachment ? ["--file", attachment] : []),
      prompt + " Output only the requested words in order. Use MISSING for unavailable media. Never guess."]
    const result = spawnSync(cli, args, { cwd, env, encoding: "utf8", timeout: 120000, maxBuffer: 8 << 20 })
    const path = join(cwd, "trace.jsonl")
    const events = existsSync(path) ? readFileSync(path, "utf8").trim().split("\n").map(JSON.parse) : []
    const trace = events.slice(offset)
    offset = events.length
    const stream = []
    for (const line of (result.stdout ?? "").split(/\r?\n/)) {
      if (!line.trim()) continue
      try {
        stream.push(JSON.parse(line))
      } catch {
        throw Error("Unexpected CLI output (redacted)")
      }
    }
    const id = stream.find(e => e.sessionID)?.sessionID
    const error = stream.find(e => e.type === "error")?.error
    if (result.status !== 0 || !id || (session && session !== id) || error || !trace.length) {
      const message = error?.message ?? result.stderr
      const reason = /model unavailable/i.test(message) ? "model unavailable" :
        /auth|login|401/i.test(message) ? "authentication" : result.error?.code ?? "probe failed"
      console.log(JSON.stringify({ step, trace, reason }))
      process.exitCode = 1
      break
    }
    session = id
    const text = stream.filter(e => e.type === "text").map(e => e.part.text).join(" ")
    const actual = env.SENSES_SCENARIO === "sources" ? text.match(/\d+/g) ?? [] : answer(text)
    let passed = actual.join() === expected[i].join()
    if (target) {
      const tools = trace.filter(e => e.tool)
      const [, intro, clip] = tools
      passed &&= tools.map(e => e.tool).join() === "get_media_info,read_audio,read_video"
        && tools.every(e => e.source === "attached") && tools[0].parts.join() === "text"
        && intro.start === 0 && intro.end === 3 && intro.parts.join() === "text,audio"
        && clip.start === target && clip.end === target + 4
        && clip.parts.join() === "text,image,".repeat(8) + "text,audio"
    }
    const packets = trace.filter(e => e.transport)
    if (mode === "auto" || plain) {
      const destination = route === "direct" ? "chatgpt" : "loopback"
      const completed = events.filter(e => e.result)
      // In Code Mode the nested read is local; only execute has a wire result.
      const calls = plain && completed.some(e => e.tool === "execute")
        ? completed.filter(e => e.tool !== "read") : completed
      const last = packets.at(-1)
      const rows = packets.flatMap(e => e.rows)
      const parts = rows.flatMap(r => r.parts ?? r.user ?? [])
      const audio = parts.filter(p => p.startsWith("input_audio")).length
      const images = parts.filter(p => ["image_url", "input_image"].includes(p)).length
      if (plain || switching) {
        const enabled = mode === "auto" && step !== "codex"
        passed &&= packets.every(p => p.readers === (enabled ? 3 : 0))
        if (plain) passed &&= audio === 0 && images === 0 && packets.length === i + 1
          && (i === 0 ? !completed.length : calls.length === 1
            && ["read", "read,execute"].includes(completed.map(e => e.tool).join())
            && completed.every(e => e.parts.join() === "text"))
        if (switching) passed &&= audio === [1, 3, 0, 2][i] && calls.length === Math.min(i + 1, 2)
      }
      passed &&= !!last && packets.every(e => ws ? e.transport === "ws" && e.intact !== false :
        e.transport === "sdk" && e.endpoint === destination)
        && (!ws || trace.some(e => e.ws === destination))
        && calls.every(c => rows.some(r => r.result === c.result))
        && packets.every(e => {
          const replies = e.rows.filter(r => r.result).map(r => r.result)
          return new Set(replies).size === replies.length && replies.every(id => calls.some(c => c.result === id))
        })
      if (target) {
        passed &&= packets.length === 4 && images === 8 &&
          audio === (packets[3].incremental ? 2 : 3) &&
          packets.slice(0, 2).every(e => e.rows.every(r =>
            (r.parts ?? r.user ?? []).every(p => ["input_text", "text"].includes(p))))
      }
      if (!env.SENSES_SCENARIO) {
        const group = prompts.length === 3
        const count = i === 0 ? 0 : group ? 2 : Math.min(i, 2)
        const lastParts = last?.rows.flatMap(r => r.parts ?? r.user ?? []) ?? []
        const fresh = trace.filter(e => e.result && e.parts.includes("image")).length
        const sent = last?.incremental ? fresh : count
        const attached = !last?.incremental || i === 0
        passed &&= lastParts.filter(p => p.startsWith("input_audio")).length === sent + Number(attached)
          && lastParts.filter(p => ["image_url", "input_image"].includes(p)).length === sent
          && calls.filter(e => e.parts.includes("image")).length === count
      }
    }
    console.log(JSON.stringify({ step, trace, target, expected: expected[i], actual, passed }))
    if (!passed) process.exitCode = 1
  }
} finally {
  cleanup()
}
