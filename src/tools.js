import { dispose, hide, idle, lifetime } from "./source.js"
import { reserve } from "./delivery.js"

const source = { type: "string", description: "Local file path or media: reference from this session." }
const segment = limit => ({
  source,
  start: { type: "number", minimum: 0, description: "Inclusive start in seconds from the beginning of the file." },
  end: { type: "number", description: `Exclusive end in seconds. Read 0.001 to ${limit} seconds.` },
})
const video = {
  ...segment(12),
  kind: { type: "string", enum: ["frames", "audio", "both"], description: "Defaults to frames, plus audio if available in this interval and supported by this route." },
  fps: { type: "number", minimum: 0.1, maximum: 8, description: "At most 16 frames. Default: 2 fps, reduced to fit longer intervals." },
  size: { type: "integer", minimum: 16, maximum: 1024, description: "Maximum long side in pixels (default 640)." },
  crop: { type: "object", description: "Rectangle in original source pixels before scaling.",
    properties: { x: { type: "integer" }, y: { type: "integer" }, width: { type: "integer" }, height: { type: "integer" } },
    required: ["x", "y", "width", "height"], additionalProperties: false },
}
const definitions = [
  ["get_media_info", "Inspect duration, tracks, dimensions and FPS of a local media source before selecting segments.", { source }, "info"],
  ["get_media_overview", "Local timeline only: scene changes and non-silent ranges, not speech. Up to 300s with video, 1800s audio-only. Continue at nextStart.", {
    source, start: segment(300).start, end: { type: "number", description: "Exclusive end in seconds; defaults to window or file end." },
    kind: { type: "string", enum: ["audio"], description: "Skip video decoding; omit to analyze all available tracks." },
  }, "overview"],
  ["read_audio", "Listen to up to 30 seconds of a local recording or video.", segment(30), "audio"],
  ["read_video", "Inspect up to 12 seconds as timestamped frames, audio or both. Use frames for silent clips. GIF, APNG and animated WebP: one cycle if supported by local FFmpeg and FFprobe.", video, "video"],
]

export async function register(ctx, run) {
  const added = new Set()
  await ctx.tool.transform(editor => {
    added.clear()
    for (const [name, description, properties, operation] of definitions) {
      if (editor.get(name)) continue
      added.add(name)
      editor.add({
        name, description, options: { codemode: false },
        input: { type: "object", properties, additionalProperties: false,
          required: ["audio", "video"].includes(operation) ? ["source", "start", "end"] : ["source"] },
        async execute(input, call) {
          const kind = operation === "video" ? input.kind ?? "both" : operation
          const state = sessions.get(call.sessionID)
          if (!state?.selected) throw Error("Media tools inactive for this session.")
          if (++state.calls > 12) throw Error("Limit of 12 media calls per turn. Continue in the next user turn.")
          const result = await run(state, kind, input, call, operation)
          call.signal?.throwIfAborted()
          reserve(state, result.content)
          state.touch()
          return result
        },
      })
    }
  })
  const sessions = new Map()
  const memory = { used: 0 }
  function scope(event, selected) {
    const { sessionID } = event
    let state = sessions.get(sessionID)
    if (!selected) {
      if (state) {
        state.selected = undefined
        hide(state)
        state.touch()
      }
      for (const name of added) delete event.tools[name]
      return
    }
    let calls = 0
    for (const m of (event.messages ?? []).slice().reverse()) {
      if (m.role === "user") break
      if (m.role === "tool") calls += m.content.filter(p => added.has(p.name)).length
    }
    if (!state) {
      state = { memory, touch() {
        clearTimeout(state.timer)
        state.timer = setTimeout(() => {
          idle(state)
          if (state.sources?.size) {
            if ([...state.sources.values()].some(entry => entry.timer)) state.touch()
            return
          }
          dispose(state)
          sessions.delete(sessionID)
        }, lifetime).unref()
      } }
      sessions.set(sessionID, state)
    }
    state.calls = calls
    state.reserved = 0
    state.selected = selected
    state.touch()
    return state
  }
  scope.close = () => {
    for (const state of sessions.values()) dispose(state)
    sessions.clear()
  }
  return scope
}
