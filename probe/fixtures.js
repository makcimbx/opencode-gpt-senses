import { execFileSync } from "node:child_process"
import { randomInt } from "node:crypto"
import { join } from "node:path"

const palette = ["red", "green", "blue", "yellow", "orange", "purple"]
const vocabulary = "apple banana tiger garden lemon mountain piano river sunshine window zebra ocean elephant rocket basket candle rabbit cookie".split(" ")

export function answer(text) {
  return (text.toLowerCase().match(/[a-z]+/g) ?? []).filter(w =>
    palette.includes(w) || vocabulary.includes(w) || w === "missing")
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
