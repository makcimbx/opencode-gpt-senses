// Inspect container boundaries, not byte patterns in compressed pixels.
function gif(b) {
  const table = flags => flags & 128 ? 3 << ((flags & 7) + 1) : 0
  let frames = 0, i = 13 + table(b[10])
  while (i < b.length) {
    const tag = b[i++]
    if (tag === 0x3b) return frames > 1
    if (tag === 0x21) i++ // extension label
    else if (tag === 0x2c) {
      i += 9 + table(b[i + 8]) + 1 // descriptor, local palette, LZW code size
      frames++
    } else return false
    while (b[i]) i += 1 + b[i]
    i++
  }
  return false
}

function chunks(b, png) {
  let frames = 0, declared = 0
  const end = png ? b.length : b.readUInt32LE(4) + 8
  if (end > b.length) return false
  let i = png ? 8 : 12
  while (i + 8 <= end) {
    const tag = b.toString("latin1", i + (png ? 4 : 0), i + (png ? 8 : 4))
    const size = png ? b.readUInt32BE(i) : b.readUInt32LE(i + 4)
    const next = i + size + (png ? 12 : 8 + (size & 1))
    if (next > end) return false
    if (png) {
      if (tag === "acTL" && size === 8) declared = b.readUInt32BE(i + 8)
      if (tag === "fcTL" && size === 26) frames++
      if (tag === "IEND") return frames > 1 && frames === declared
    } else if (tag === "ANMF" && size > 16) frames++
    i = next
  }
  return !png && i === end && frames > 1
}

export function animation(source, cache) {
  const { data } = source
  const prefix = Buffer.from(data.slice(0, 16), "base64")
  const header = prefix.toString("latin1")
  const isGif = /^GIF8[79]a/.test(header)
  const png = header.startsWith("\x89PNG\r\n\x1a\n")
  if (!isGif && !png && !(header.startsWith("RIFF") && header.slice(8, 12) === "WEBP")) return false
  // Base64 is immutable. Mutable byte arrays require a content check.
  const prior = cache.get(source)
  if (prior && (typeof data === "string" ? prior.data === data : prior.data.equals(data))) return prior.result
  const bytes = Buffer.from(data, "base64")
  const result = isGif ? gif(bytes) : chunks(bytes, png)
  cache.set(source, { data: typeof data === "string" ? data : bytes, result })
  return result
}
