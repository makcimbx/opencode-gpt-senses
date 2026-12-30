import { dispose, hide, idle, lifetime } from "./source.js"
import { reserve } from "./delivery.js"

const source = { type: "string", description: "Local file path or media: reference from this session." }
const segment = limit => ({
  source,
  start: { type: "number", minimum: 0, description: "Inclusive start in seconds from the beginning of the file." },
  end: { type: "number", description: `Exclusive end in seconds. Read 0.001 to ${limit} seconds.` },
  replay: { type: "boolean", description: "Only for intentional re-listening to the same selection when prior observations are insufficient. Do not retry automatically." },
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
  ["read_audio", "Listen to up to 30 seconds of a local recording or video. Record findings before moving on; older audio can leave the replay window.", segment(30), "audio"],
  ["read_video", "Inspect up to 12 seconds as timestamped frames, audio or both. Use frames for silent clips. GIF, APNG and animated WebP: one cycle if supported by local FFmpeg and FFprobe. Record findings before moving on.", video, "video"],
]

// Only successful results still in this user turn can suppress a read. Never
// derive a cache hit from user text, an assistant's arguments or a summary.
function activeReads(state, event, selected) {
  const { messages = [], model } = event
  const user = messages.findLastIndex(m => m.role === "user")
  const turn = JSON.stringify([messages[user]?.id ?? user, model?.providerID, model?.id,
    selected.via, selected.driver, selected.audio])
  const prior = state.reads
  state.claimed = new Set()
  state.reads = new Map()
  if (turn === state.turn && prior?.size) {
    const visible = new Set()
    for (let i = user + 1; i < messages.length; i++) {
      if (messages[i].role !== "tool") continue
      for (const p of messages[i].content) {
        if (p.result?.type === "content" && p.result.value.some(v => /^data:audio\//i.test(v.uri))) visible.add(p.id)
      }
    }
    for (const [key, id] of prior) if (visible.has(id)) state.reads.set(key, id)
  }
  state.turn = turn
}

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
          const { reads, claimed } = state
          let key
          function claim(selection) {
            const interval = `[${input.start}, ${input.end}) s`
            if (claimed.has(selection)) return `Another call covers ${interval} in this step. Use its result.`
            if (reads.has(selection) && input.replay !== true) {
              return `Already read ${interval} in this turn. No new media. Use prior observations; do not repeat this call.`
            }
            // Claim after authorization and validation, before starting FFmpeg.
            claimed.add(selection)
            key = selection
          }
          try {
            const result = await run(state, kind, input, call, operation, claim)
            call.signal?.throwIfAborted()
            reserve(state, result.content)
            if (key) reads.set(key, call.id)
            state.touch()
            return result
          } catch (error) {
            if (key) claimed.delete(key)
            throw error
          }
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
        state.reads.clear()
        state.claimed.clear()
        hide(state)
        state.touch()
      }
      for (const name of added) delete event.tools[name]
      return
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
    state.reserved = 0
    activeReads(state, event, selected)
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
