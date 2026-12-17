import { budget, chat, compact, diagnose, markers, prepare, responses } from "./delivery.js"
import { connection, route, routes } from "./route.js"
import { register } from "./tools.js"
import { attachments, withSource } from "./source.js"
import { readMedia } from "./media.js"
import { pool } from "./processing.js"

function endpoint(model) {
  const url = URL.parse(model.settings?.baseURL)
  return url && url.origin + url.pathname
}

export default {
  id: "opencode-gpt-senses",
  async setup(ctx) {
    const entries = routes(ctx.options)
    const pending = new Map()
    const schedule = pool()
    const signer = markers()
    let ws = false, sdk = false
    const choose = (model, method) => route(model, entries, { method, ws, sdk })
    const match = (a, b) => a.providerID === b.providerID && a.id === b.id
    const scope = await register(ctx, async (state, kind, input, call, operation) => {
      return withSource(ctx, call, state.sources, input.source, (file, job, fingerprint) =>
        readMedia(file, kind, input, call.signal, { operation, job, schedule, fingerprint, selected: state.selected, cache: state.cache ??= new Map() }))
    })

    function clear(id) {
      clearTimeout(pending.get(id)?.timer)
      pending.delete(id)
    }
    function current(id, model, protocol) {
      const state = pending.get(id)
      if (state && state.until > Date.now() && state.protocol === protocol && match(state.model, model)) return state
    }
    async function resolve(ref) {
      const { data } = await ctx.model.list()
      const model = data.find(m => match(m, ref))
      const selected = model && choose(model, await connection(ctx, model))
      return { model, selected }
    }
    await ctx.session.hook("compaction", async e => {
      // Core rebuilds this request from stored history, not the primary context.
      const { selected } = await resolve(e.model)
      if (selected) compact(e, selected)
    })
    await ctx.session.hook("context", async e => {
      clear(e.sessionID)
      const { model, selected } = await resolve(e.model)
      const current = scope(e, selected)
      if (!current) return
      attachments(e, current)
      const fullBudget = selected.audio === "native" && !ws
      const refs = prepare(e, { ...selected, endpoint: endpoint(model), fullBudget }, signer)
      const state = { model: e.model, refs, protocol: selected.protocol, via: selected.via,
        endpoint: endpoint(model), until: Date.now() + 120000 }
      clear(e.sessionID)
      pending.set(e.sessionID, state)
      state.timer = setTimeout(() => clear(e.sessionID), 120000).unref()
    })

    // Install each transport independently so one missing hook cannot disable the other.
    try {
      const hook = await ctx.session.hook("experimental.ws.send", e => {
        const state = e.kind === "primary" && current(e.sessionID, e.model, "responses")
        if (state && (e.frame.includes("gpt-senses:") || e.frame.includes("input_audio"))) {
          const body = JSON.parse(e.frame)
          const restored = responses(body, state.refs)
          if (budget(body) || restored) e.frame = JSON.stringify(body)
        }
        signer.check(e.frame)
      })
      ws = typeof hook?.dispose === "function"
    } catch {
      // Other transports and local operations do not require this experimental hook.
    }
    await ctx.session.hook("http.request", async e => {
      if (e.request.method !== "POST") return
      const state = e.kind === "primary" && current(e.sessionID, e.model, "responses")
      const text = await e.request.clone().text()
      try {
        signer.check(text)
      } catch {
        e.response = new Response("GPT Senses: cannot restore audio over HTTP. Use Responses over WebSocket or request frames only.", { status: 400 })
        return
      }
      if (state && text.includes("input_audio")) {
        const body = JSON.parse(text)
        if (budget(body)) {
          const headers = new Headers(e.request.headers)
          headers.delete("content-length")
          e.request = new Request(e.request, { headers, body: JSON.stringify(body) })
        }
      }
    })

    function wrapChat(e) {
      const selected = choose(e.model)
      const send = e.options.fetch ?? fetch
      e.options.fetch = async (url, init) => {
        const text = typeof init?.body === "string" ? init.body : undefined
        if (!text || (!text.includes("gpt-senses:") && !text.includes("input_audio"))) return send(url, init)
        const session = new Headers(init.headers).get("x-opencode-session-id")
        const state = current(session, e.model, "chat")
        if (state && selected?.via === state.via && endpoint(e.model) === state.endpoint) {
          const body = JSON.parse(text)
          if (Array.isArray(body.messages)) {
            const restored = chat(body, state.refs)
            if (budget(body) || restored) init = { ...init, body: JSON.stringify(body) }
          }
        }
        signer.check(init.body)
        const result = await send(url, init)
        if (state && init.body.includes('"input_audio"')) await diagnose(result)
        return result
      }
    }
    try {
      const hook = await ctx.aisdk.hook("sdk", wrapChat)
      sdk = typeof hook?.dispose === "function"
    } catch {
      // Responses and local operations do not require the SDK hook.
    }
    return () => {
      for (const id of pending.keys()) clear(id)
      scope.close()
    }
  },
}
