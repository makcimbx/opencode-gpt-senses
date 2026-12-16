import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { test } from "node:test"
import { answer, generate, recallPrompt, thirty, thirtyPrompt, video, videoPrompt } from "./fixtures.js"
import { probeTool } from "./plugin.js"
import { cli, profile } from "./profile.js"

test("isolated OpenCode loads the probe and its results do not give away the answers", async t => {
  const { cwd, env, cleanup } = profile()
  t.after(cleanup)
  // Standalone plugin list can exit before setup. An unavailable model boots the runner offline.
  const boot = spawnSync(cli, ["run", "--standalone", "--model", "missing/test", "check"], {
    cwd, env, timeout: 30000, encoding: "utf8",
  })
  assert.match(boot.stderr, /missing\/test/)
  assert.equal(readFileSync(join(cwd, "ready"), "utf8"), "senses_probe")
  const answers = generate(cwd)
  const start = video(cwd, answers[1][0], answers[2][0])
  const prompts = [thirtyPrompt, videoPrompt, recallPrompt].join(" ")
  assert.deepEqual(answer(prompts), [])
  assert.doesNotMatch(videoPrompt, new RegExp(`\\b${start}\\b`))
  for (const file of [thirty(cwd), "clip.mp4"]) {
    const info = JSON.parse(execFileSync("ffprobe", ["-v", "error", "-show_format", "-show_streams", "-of", "json", file], { cwd }))
    const tags = JSON.stringify([info.format.tags, ...info.streams.map(s => s.tags)])
    assert.deepEqual(answer(tags), [])
    if (file.endsWith(".wav")) {
      assert.equal(+info.format.duration, 30)
      const pcm = readFileSync(join(cwd, file)).subarray(44)
      assert.equal(pcm.subarray(0, 25 * 32000).some(Boolean), false)
      assert.ok(pcm.subarray(25 * 32000).some(Boolean))
    }
  }
  process.env.SENSES_FIXTURES = cwd
  for (const sample of ["first", "second"]) {
    const { content } = await probeTool.execute({ sample })
    assert.deepEqual(content.map(p => p.mime ?? p.type), ["text", "image/png", "text", "audio/wav"])
    const visible = JSON.stringify([probeTool, content], (key, value) => key === "uri" ? undefined : value)
    for (const answer of answers.flat()) assert.doesNotMatch(visible, new RegExp(`\\b${answer}\\b`, "i"))
  }
  for (const name of ["attachment.wav", "first.wav", "second.wav", "first.png", "second.png"]) {
    const info = JSON.parse(execFileSync("ffprobe", ["-v", "error", "-show_format", "-show_streams", "-of", "json", name], { cwd }))
    assert.equal(info.format.tags, undefined)
    assert.equal(info.streams[0].tags, undefined)
    assert.equal(info.streams[0].codec_name, name.endsWith(".wav") ? "pcm_s16le" : "png")
  }
})
