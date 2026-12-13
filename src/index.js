import { chat, prepare, responses } from "./delivery.js"
import { route, routes } from "./route.js"
import { register } from "./tools.js"
import { attachments, withSource } from "./source.js"
import { readMedia } from "./media.js"

export default {
  id: "opencode-gpt-senses",
  async setup(ctx) {
    const entries = routes(ctx.options)
    const pending = new Map()
    const choose = model => route(model, ctx.app.version, entries)
    const match = (a, b) => a.providerID === b.providerID && a.id === b.id
    const scope = await register(ctx, async (state, kind, input, call) => {
      return withSource(ctx, call, state.sources, input.source, file => readMedia(file, kind, input, call.signal))
    })

    await ctx.session.hook("context", async e => {
      pending.delete(e.sessionID)
      const { data } = await ctx.model.list()
      const model = data.find(m => match(m, e.model))
      const selected = model && choose(model)
      const current = scope(e, selected)
      if (current) attachments(e, current)
      if (selected?.audio !== "compat") return
      const refs = prepare(e, selected.protocol)
      if (!refs.size) return
      const state = { model: e.model, refs, protocol: selected.protocol }
      pending.set(e.sessionID, state)
      setTimeout(() => {
        if (pending.get(e.sessionID) === state) pending.delete(e.sessionID)
      }, 120000).unref()
    })

    await ctx.session.hook("experimental.ws.send", e => {
      const state = pending.get(e.sessionID)
      if (e.kind !== "primary" || state?.protocol !== "responses" || !match(state.model, e.model)) return
      const body = JSON.parse(e.frame)
      if (responses(body, state.refs)) e.frame = JSON.stringify(body)
    })
    await ctx.session.hook("http.request", e => {
      const state = pending.get(e.sessionID)
      if (e.kind === "primary" && state?.protocol === "responses" && match(state.model, e.model)) {
        e.response = new Response("GPT Senses: audio compatibility requires OpenAI Responses over WebSocket.", { status: 400 })
      }
    })

    await ctx.aisdk.hook("sdk", e => {
      const selected = choose(e.model)
      if (selected?.protocol !== "chat" || selected.audio !== "compat") return
      const send = e.options.fetch ?? fetch
      e.options.fetch = async (url, init) => {
        const session = new Headers(init?.headers).get("x-opencode-session-id")
        const state = pending.get(session)
        if (state?.protocol === "chat" && match(state.model, e.model) && typeof init.body === "string") {
          const body = JSON.parse(init.body)
          if (body.messages && chat(body, state.refs)) {
            const result = await send(url, { ...init, body: JSON.stringify(body) })
            if ([400, 413, 415, 422].includes(result?.status)) {
              return new Response(JSON.stringify({ error: {
                message: `GPT Senses: provider rejected the media request (${result.status}). Try a shorter segment or frames only.`,
              } }), { status: result.status, headers: { "content-type": "application/json" } })
            }
            return result
          }
        }
        return send(url, init)
      }
    })
  },
}
