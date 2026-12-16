import { execFileSync, spawnSync } from "node:child_process"
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { answer, generate, recallPrompt, thirty, thirtyPrompt, video, videoPrompt } from "./fixtures.js"
import { digest, exactMedia, videoStatus } from "./trace.js"
import { cli, profile } from "./profile.js"

const route = process.argv[2]
if (!["direct", "sleev", "cx", "codex"].includes(route)) throw Error("Choose direct, sleev, cx or codex")
const modelFor = name => (["direct", "sleev"].includes(name) ? "openai" : `opencode-omniroute/${name}`) + "/gpt-6.3-astra"
const model = modelFor(route)
const switching = process.argv[4] === "switch"
const plain = process.argv[4] === "plain"
const { cwd, env, cleanup } = profile()
// An explicit provider list keeps a globally installed Senses out of the comparison.
if (route !== "direct") {
  if (env.SENSES_PROVIDER_CONFIG) {
    const config = JSON.parse(env.OPENCODE_CONFIG_CONTENT)
    const { plugins = [], provider, providers } = JSON.parse(env.SENSES_PROVIDER_CONFIG)
    config.plugins.unshift(...plugins)
    Object.assign(config, { provider, providers })
    env.OPENCODE_CONFIG_CONTENT = JSON.stringify(config)
    delete env.SENSES_PROVIDER_CONFIG
  } else if (process.env.XDG_CONFIG_HOME) env.XDG_CONFIG_HOME = process.env.XDG_CONFIG_HOME
  else delete env.XDG_CONFIG_HOME
}

const prompts = [
  "Report the three spoken English words in the attached audio. Do not call tools.",
  "Call senses_probe once with sample first. Report the image color then the three spoken English words.",
  "Call senses_probe once with sample second. Report its image color then its three spoken English words.",
  "Without tools, repeat the two tool answers in order, first then second. Omit the attachment.",
]

try {
  const version = execFileSync(cli, ["--version"], { cwd, env, encoding: "utf8" }).trim()
  const home = version.includes("-dev-") ? "SENSES_DEV_HOME" : "SENSES_STABLE_HOME"
  if (!env[home] || !existsSync(join(env[home], "opencode")) || env.SENSES_DEV_HOME === env.SENSES_STABLE_HOME)
    throw Error(`Set ${home} to a separate signed-in test profile`)
  env.XDG_DATA_HOME = env[home]
  const mode = process.argv[3] ?? "native"
  if (!["native", "compat", "auto", "trial", "off"].includes(mode)) throw Error("Choose native, compat, auto, trial or off")
  const active = mode === "auto" || mode === "trial"
  if (switching && (route !== "sleev" || mode !== "auto")) throw Error("Use sleev auto switch")
  env.SENSES_COMPAT = mode !== "compat" ? "" : model.startsWith("openai/") ? "responses" : "chat"
  const baseConfig = env.OPENCODE_CONFIG_CONTENT
  console.log(JSON.stringify({ version, route, model, mode }))
  const expected = generate(cwd)
  const wav = digest(readFileSync(join(cwd, "attachment.wav")))
  expected.push([...expected[1], ...expected[2]])
  if (route === "sleev" && active) {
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
    prompts.splice(0, 4, videoPrompt, recallPrompt)
    const reply = [...colors, ...expected[0]]
    expected.splice(0, 4, reply, reply)
  }
  if (process.argv[4] === "thirty") {
    env.SENSES_SCENARIO = "thirty"
    attachment = thirty(cwd)
    prompts.splice(0, 4, thirtyPrompt, recallPrompt)
    expected.splice(0, 4, expected[0], expected[0])
  }
  if (process.argv[4] === "overview") {
    env.SENSES_SCENARIO = "overview"
    attachment = "timeline.wav"
    execFileSync("ffmpeg", ["-v", "error", "-i", "attachment.wav", "-af",
      "adelay=10000:all=1,apad=whole_dur=20", attachment], { cwd })
    prompts.splice(0, 4, "Call get_media_overview on the attachment, then read_audio once for the five seconds beginning at the integer second containing the first sound. Report the three spoken English words.")
    expected.length = 1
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
    if (active || mode === "off") {
      const config = JSON.parse(baseConfig)
      const routes = switching ? { [modelFor("codex")]: { mode: "off" } }
        : mode === "trial" ? { [current]: { mode: ws ? "native" : "compat" } }
        : mode === "off" ? { [current]: { mode } } : {}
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
      console.log(JSON.stringify({ step, trace, reason, upload: target ? videoStatus(events) : undefined }))
      process.exitCode = 1
      break
    }
    session = id
    const text = stream.filter(e => e.type === "text").map(e => e.part.text).join(" ")
    const actual = env.SENSES_SCENARIO === "sources" ? text.match(/\d+/g) ?? [] : answer(text)
    let passed = actual.join() === expected[i].join()
    if (target && i === 0) {
      const tools = trace.filter(e => e.tool)
      const [, intro, clip] = tools
      passed &&= tools.map(e => e.tool).join() === "get_media_info,read_audio,read_video"
        && tools.every(e => e.source === "attached") && tools[0].parts.join() === "text"
        && intro.start === 0 && intro.end === 3 && intro.parts.join() === "text,audio"
        && clip.start === target && clip.end === target + 4
        && clip.parts.join() === "text,image,".repeat(8) + "text,audio"
    }
    const packets = trace.filter(e => e.transport)
    const destination = route === "direct" ? "chatgpt" : "loopback"
    if (!packets.length || (ws ? !trace.some(e => e.ws === destination) :
      !packets.every(e => e.transport === "sdk" && e.endpoint === destination))) {
      console.log(JSON.stringify({ step, trace, reason: "unconfirmed probe destination" }))
      process.exitCode = 1
      break
    }
    if (!env.SENSES_SCENARIO && packets.some(p => p.readers !== (active ? 4 : 0))) {
      console.log(JSON.stringify({ step, trace, reason: "unexpected media tools; isolate provider configuration" }))
      process.exitCode = 1
      break
    }
    if (target || env.SENSES_SCENARIO === "thirty") {
      const tools = events.filter(e => e.tool)
      const current = trace.filter(e => e.tool)
      if (target) passed &&= videoStatus(events) !== "violation"
      else passed &&= tools.length === 1 && tools[0].tool === "read_audio" && tools[0].source === "attached"
        && tools[0].start === 0 && tools[0].end === 30 && tools[0].parts.join() === "text,audio"
      passed &&= (!i || !current.length) && packets.length === current.length + 1
        && packets.every((p, index) => {
          const replies = p.incremental ? current.slice(Math.max(0, index - 1), index) : tools.slice(0, i ? tools.length : index)
          return exactMedia(p, replies.flatMap(r => r.media)) &&
            p.rows.filter(r => r.result).map(r => r.result).join() === replies.map(r => r.result).join()
        })
    }
    if (env.SENSES_SCENARIO === "overview") {
      const tools = trace.filter(e => e.tool)
      passed &&= tools.map(e => e.tool).join() === "get_media_overview,read_audio"
        && tools.every(e => e.source === "attached") && tools[0].parts.join() === "text"
        && tools[1].start === 10 && tools[1].end === 15 && tools[1].parts.join() === "text,audio"
        && packets.length === 3 && packets.slice(0, 2).every(e => e.rows.every(r =>
          (r.parts ?? r.user ?? []).every(p => ["input_text", "text"].includes(p))))
        && packets[2].rows.flatMap(r => r.parts ?? r.user ?? []).filter(p => p.startsWith("input_audio")).length === 1
    }
    if (active || plain) {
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
        const enabled = active && step !== "codex"
        passed &&= packets.every(p => p.readers === (enabled ? 4 : 0))
        if (plain) passed &&= audio === 0 && images === 0 && packets.length === i + 1
          && (i === 0 ? !completed.length : calls.length === 1
            && ["read", "read,execute"].includes(completed.map(e => e.tool).join())
            && completed.every(e => e.parts.join() === "text"))
        if (switching) passed &&= audio === [1, 3, 0, 2][i] && calls.length === Math.min(i + 1, 2)
      }
      passed &&= !!last && (!ws || packets.every(e => e.transport === "ws" && e.intact !== false))
        && calls.every(c => rows.some(r => r.result === c.result) || (last.incremental && !trace.includes(c)))
        && packets.every(e => {
          const replies = e.rows.filter(r => r.result).map(r => r.result)
          return new Set(replies).size === replies.length && replies.every(id => calls.some(c => c.result === id))
        })
      if (target && i === 0) {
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
        const byId = new Map(calls.map(c => [c.result, c.media]))
        const delivered = last?.rows.flatMap(r => byId.get(r.result) ?? []) ?? []
        if (attached && route !== "sleev") delivered.unshift(wav)
        passed &&= exactMedia(last, delivered)
          && lastParts.filter(p => p.startsWith("input_audio")).length === sent + Number(attached)
          && lastParts.filter(p => ["image_url", "input_image"].includes(p)).length === sent
          && calls.filter(e => e.parts.includes("image")).length === count
      }
    }
    console.log(JSON.stringify({ step, trace, target, expected: expected[i], actual, passed,
      upload: target ? videoStatus(events) : undefined }))
    if (!passed) process.exitCode = 1
  }
} finally {
  cleanup()
}
