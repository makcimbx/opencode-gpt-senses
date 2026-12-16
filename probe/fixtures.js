import { execFileSync } from "node:child_process"
import { randomInt } from "node:crypto"
import { join } from "node:path"

const palette = ["red", "green", "blue", "yellow", "orange", "purple"]
const vocabulary = "apple banana tiger garden lemon mountain piano river sunshine window zebra ocean elephant rocket basket candle rabbit cookie".split(" ")

export function animationFixture(dir, format, single = false) {
  const file = join(dir, `${single ? "still" : "loop"}.${format}`)
  const source = "color=black:s=64x64:r=4:d=1,drawbox=x=0:w=32:h=64:color=white:t=fill:enable='gte(n,1)'," +
    "drawbox=x=32:w=32:h=64:color=white:t=fill:enable='gte(n,3)',select='not(eq(n,2))'"
  const codec = format === "webp" ? (single ? "libwebp" : "libwebp_anim") : format
  execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", source, "-fps_mode", "vfr", "-c:v", codec,
    ...(single ? ["-frames:v", "1"] : format === "apng" ? ["-plays", "0", "-final_delay", "1/4"] : ["-loop", "0"]), file])
  return file
}

export function answer(text) {
  return (text.toLowerCase().match(/[a-z]+/g) ?? []).filter(w =>
    palette.includes(w) || vocabulary.includes(w) || w === "missing")
}

export const thirtyPrompt = "Call read_audio exactly once on the attachment for [0,30). Report the three spoken English words near the end."
export const videoPrompt = "Use the attached video by its media: reference. First call get_media_info, then read_audio for [0,3). Listen to the spoken starting time. Call read_video with both tracks at 2 fps only for the four seconds beginning at that time. Report the two colors in order of appearance, then the three English words spoken in that segment."
export const recallPrompt = "Repeat your previous answer in the same order without calling tools."

export function thirty(dir) {
  const file = "recording.wav"
  execFileSync("ffmpeg", ["-nostdin", "-v", "error", "-i", "attachment.wav", "-af",
    "adelay=25500:all=1,apad=whole_dur=30", "-t", "30", "-map_metadata", "-1", "-fflags", "+bitexact", file], { cwd: dir })
  return file
}

export function video(dir, first, second) {
  const start = randomInt(6, 20)
  const paint = (color, t) => `drawbox=color=${color}:t=fill:enable='gte(t,${t})*lt(t,${t + 2})'`
  execFileSync("ffmpeg", ["-nostdin", "-v", "error", "-f", "lavfi", "-i",
    `color=black:s=320x180:r=8:d=24,${paint(first, start)},${paint(second, start + 2)}`,
    "-f", "lavfi", "-i", `flite=text='Start at ${start} seconds.':voice=slt`,
    "-i", "attachment.wav", "-filter_complex",
    `[1:a]atrim=end=3,apad=whole_dur=24[a];[2:a]adelay=${start * 1000 + 300}:all=1[b];[a][b]amix=normalize=0`,
    "-map_metadata", "-1", "-c:v", "libx264", "-c:a", "aac", "clip.mp4"], { cwd: dir, timeout: 10000 })
  return start
}

export function generate(dir) {
  const colors = [...palette]
  const words = [...vocabulary]
  const take = items => items.splice(randomInt(items.length), 1)[0]
  function render(source, ...args) {
    execFileSync("ffmpeg", ["-nostdin", "-v", "error", "-f", "lavfi", "-i", source,
      "-map_metadata", "-1", "-fflags", "+bitexact", ...args], { timeout: 10000 })
  }

  // Only the parent process holds the answer key.
  return ["attachment", "first", "second"].map(slot => {
    const speech = [take(words), take(words), take(words)]
    render(`flite=text='${speech.join(", ")}':voice=slt`, "-ac", "1", "-ar", "16000", join(dir, `${slot}.wav`))
    if (slot === "attachment") return speech
    const color = take(colors)
    render(`color=c=${color}:s=128x128`, "-frames:v", "1", join(dir, `${slot}.png`))
    return [color, ...speech]
  })
}
