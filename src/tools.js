import { requireMedia } from "./route.js"

const source = { type: "string", description: "Local file path or media: reference from this session." }
const segment = {
  source,
  start: { type: "number", minimum: 0, description: "Inclusive start in seconds from the beginning of the file." },
  end: { type: "number", description: "Exclusive end in seconds. At most 12 seconds per read." },
}
const video = {
  ...segment,
  kind: { type: "string", enum: ["frames", "audio", "both"], description: "Select tracks. Defaults to both." },
  fps: { type: "number", minimum: 0.1, maximum: 8, description: "Maximum sampled frames per second (default 2, at most 16 frames)." },
  size: { type: "integer", minimum: 16, maximum: 1024, description: "Maximum long side in pixels (default 640)." },
  crop: { type: "object", description: "Rectangle in original source pixels before scaling.",
    properties: { x: { type: "integer" }, y: { type: "integer" }, width: { type: "integer" }, height: { type: "integer" } },
    required: ["x", "y", "width", "height"], additionalProperties: false },
}
const definitions = [
  ["get_media_info", "Inspect duration, tracks, dimensions and FPS of a local media source before selecting segments.", { source }],
  ["read_audio", "Listen to a selected audio interval of a local recording or video.", segment],
  ["read_video", "Inspect a local video interval as timestamped frames, audio or both. Use frames for silent clips.", video],
]

export async function register(ctx, run) {
  const added = new Set()
  await ctx.tool.transform(editor => {
    added.clear()
    for (const [name, description, properties] of definitions) {
      if (editor.get(name)) continue
      added.add(name)
      editor.add({
        name, description, options: { codemode: false },
        input: { type: "object", properties, additionalProperties: false,
          required: name === "get_media_info" ? ["source"] : Object.keys(segment) },
        async execute(input, call) {
          const kind = name === "get_media_info" ? "info" : name === "read_audio" ? "audio" : input.kind ?? "both"
          const state = sessions.get(call.sessionID)
          if (!state) throw Error("Media tools inactive for this session.")
          if (++state.calls > 12) throw Error("Limit of 12 media calls per turn. Continue in the next user turn.")
          if (kind !== "info") requireMedia(state.selected, kind)
          const result = await run(state, kind, input, call)
          call.signal?.throwIfAborted()
          return result
        },
      })
    }
  })
  const sessions = new Map()
  return (event, selected) => {
    const { sessionID } = event
    clearTimeout(sessions.get(sessionID)?.timer)
    if (!selected) {
      sessions.delete(sessionID)
      for (const name of added) delete event.tools[name]
      return
    }
    let calls = 0
    for (const m of (event.messages ?? []).slice().reverse()) {
      if (m.role === "user") break
      if (m.role === "tool") calls += m.content.filter(p => added.has(p.name)).length
    }
    const state = { selected, calls, timer: setTimeout(() => sessions.delete(sessionID), 15 * 60 * 1000).unref() }
    sessions.set(sessionID, state)
    return state
  }
}
