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

function httpTarget(state, url, body, path) {
  const target = URL.parse(url)
  return target && target.origin + target.pathname.replace(/\/$/, "") ===
    state.endpoint?.replace(/\/$/, "") + path && body.model === state.modelID
}

export default {
  id: "opencode-gpt-senses",
  async setup(ctx) {
    const entries = routes(ctx.options)
    const pending = new Map()
    const schedule = pool()
    const signer = markers()
    // Closed vocabulary only: no identifiers, request data, URLs or headers.
    function report(message) {
      if (ctx.options?.diagnostics === true) console.warn(`GPT Senses: delivery ${message}`)
    }
    function checked(driver, text, restored) {
      signer.check(text)
      if (restored) report(`hook=${driver} restored=${restored}`)
    }
    let ws = false, sdk = false, http = false
    const choose = (model, method) => route(model, entries, { method, ws, sdk, http })
    const match = (a, b) => a.providerID === b.providerID && a.id === b.id
    const scope = await register(ctx, async (state, kind, input, call, operation, claim) => {
      return withSource(ctx, call, state.sources, input.source, (file, job, fingerprint) =>
        readMedia(file, kind, input, call.signal, { operation, job, schedule, fingerprint, claim,
          selected: state.selected, cache: state.cache ??= new Map() }))
    })

    function clear(id) {
      clearTimeout(pending.get(id)?.timer)
      pending.delete(id)
    }
    function current(id, model, protocol) {
      const state = pending.get(id)
      if (state && state.until > Date.now() && (!protocol || state.protocol === protocol) && match(state.model, model)) return state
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
      const fullBudget = selected.audio === "native" && (!ws || !http)
      const state = { model: e.model, modelID: model.modelID ?? model.id, protocol: selected.protocol,
        driver: selected.driver, via: selected.via, httpFallback: selected.httpFallback,
        endpoint: endpoint(model), until: Date.now() + 120000 }
      state.refs = prepare(e, { ...selected, endpoint: state.endpoint, modelID: state.modelID, fullBudget }, signer)
      if (state.refs.size) report(`driver=${state.driver} prepared=${state.refs.size}`)
      clear(e.sessionID)
      pending.set(e.sessionID, state)
      state.timer = setTimeout(() => clear(e.sessionID), 120000).unref()
    })

    // Install each transport independently so one missing hook cannot disable the other.
    try {
      const hook = await ctx.session.hook("experimental.ws.send", e => {
        const state = e.kind === "primary" && current(e.sessionID, e.model, "responses")
        let restored = 0
        if (state && (e.frame.includes("gpt-senses:") || e.frame.includes("input_audio"))) {
          const body = JSON.parse(e.frame)
          restored = responses(body, state.refs)
          if (budget(body) || restored) e.frame = JSON.stringify(body)
        }
        checked("ws", e.frame, restored)
      })
      ws = typeof hook?.dispose === "function"
    } catch {
      // Other transports and local operations do not require this experimental hook.
    }
    async function onRequest(e) {
      if (e.request.method !== "POST") return
      const state = e.kind === "primary" && current(e.sessionID, e.model)
      const text = await e.request.clone().text()
      if (!text.includes("gpt-senses:") && !text.includes("input_audio")) return
      let output = text
      let restored = 0
      try {
        if (state && (state.protocol === "responses" || state.driver === "http") && text.trimStart().startsWith("{")) {
          const body = JSON.parse(text)
          if (state.driver === "http" && Array.isArray(body.messages) && httpTarget(state, e.request.url, body, "/chat/completions")) {
            restored = chat(body, state.refs)
          } else if (state.httpFallback && Array.isArray(body.input) && httpTarget(state, e.request.url, body, "/responses")) {
            restored = responses(body, state.refs)
          }
          if (budget(body) || restored) output = JSON.stringify(body)
        }
        checked("http", output, restored)
      } catch {
        report("hook=http blocked")
        e.response = new Response("GPT Senses: cannot safely deliver audio. Check the Chat endpoint, model, session and audio size. Use WebSocket for Responses or request frames only.", { status: 400 })
        return
      }
      if (output !== text) {
        const headers = new Headers(e.request.headers)
        headers.delete("content-length")
        e.request = new Request(e.request, { headers, body: output })
      }
    }
    try {
      const hook = await ctx.session.hook("http.request", onRequest)
      http = typeof hook?.dispose === "function"
    } catch {
      // Built-in Chat adaptation needs this hook; SDK Chat does not.
    }

    function wrapChat(e) {
      const selected = choose(e.model)
      const send = e.options.fetch ?? fetch
      e.options.fetch = async (url, init) => {
        const text = typeof init?.body === "string" ? init.body : undefined
        if (!text || (!text.includes("gpt-senses:") && !text.includes("input_audio"))) return send(url, init)
        const session = new Headers(init.headers).get("x-opencode-session-id")
        const state = current(session, e.model, "chat")
        let restored = 0
        if (state?.driver === "sdk" && selected?.driver === "sdk" && selected.via === state.via &&
            endpoint(e.model) === state.endpoint && (e.model.modelID ?? e.model.id) === state.modelID) {
          const body = JSON.parse(text)
          if (Array.isArray(body.messages)) {
            restored = chat(body, state.refs)
            if (budget(body) || restored) init = { ...init, body: JSON.stringify(body) }
          }
        }
        checked("sdk", init.body, restored)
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
