// The same Chat wire format is produced by two independent OpenCode drivers.
const adapters = new Map([
  ["@opencode/ai/providers/openai/responses", "responses"],
  ["@opencode/ai/providers/openai-compatible", "http"],
  ["@opencode/ai/providers/openai/chat", "http"],
  ["aisdk:@ai-sdk/openai-compatible", "sdk"],
])

export function requireMedia(selected, kind) {
  if (!selected) throw Error("GPT Senses is disabled for this model.")
  if (kind !== "audio" && !selected.frames) throw Error("Image input unavailable. Request audio only.")
  if (kind !== "frames" && selected.audio === "unavailable") {
    throw Error(`Audio delivery unavailable. ${selected.reason ?? "Check the route mode."} Use overview or request frames only.`)
  }
}

function isAPI(url) {
  // Authentication restrictions apply even to manually configured model aliases.
  return url?.hostname.replace(/\.$/, "") === "api.openai.com"
}

function detect(model, url, driver) {
  if (isAPI(url)) return "api"
  if (!url || !["http:", "https:"].includes(url.protocol)) return
  if (url.origin === "https://chatgpt.com" && /^\/backend-api\/codex\/?$/.test(url.pathname)) return "responses"
  if (!["127.0.0.1", "[::1]", "localhost"].includes(url.hostname)) return
  if ((driver === "sdk" || driver === "http") && /\/v1\/?$/.test(url.pathname)) return "chat"
  if (Object.entries(model.headers ?? {}).some(([k, v]) => k.toLowerCase() === "sleeve-provider" && v)) return "sleev"
}

export function routes(options = {}) {
  const entries = options.routes ?? {}
  if (typeof entries !== "object" || Array.isArray(entries)) throw Error("Expected a routes object")
  for (const [key, config] of Object.entries(entries)) {
    if (!/^[^/]+\/.+$/.test(key) || !config || typeof config !== "object" || Array.isArray(config)
      || Object.keys(config).some(k => !["mode", "profile", "adapter"].includes(k))
      || (config.adapter !== undefined && (typeof config.adapter !== "string" || !config.adapter.trim() || !config.profile))
      || !["auto", "native", "compat", "off", undefined].includes(config.mode)
      || !["responses", "sleev", "chat", undefined].includes(config.profile)) {
      throw Error(`Invalid GPT Senses route ${key}: check provider/model, mode, profile and adapter`)
    }
  }
  return entries
}

export async function connection(ctx, model) {
  if (!isAPI(URL.parse(model.settings?.baseURL))) return
  const method = c => c?.type === "env" ? "key" : c?.method
  try {
    if (typeof ctx.integration.connection?.active === "function") {
      return method(await ctx.integration.connection.active(model.providerID))
    }
    // Older hosts may expose only the list. Never infer a choice from its order.
    const { data } = await ctx.integration.get({ integrationID: model.providerID })
    const methods = new Set(data.connections.map(method))
    if (methods.size === 1) return [...methods][0]
  } catch {
    // Not all plugin hosts expose the active connection.
  }
}

export function route(model, entries = {}, { ws = true, sdk = true, http = true, method } = {}) {
  const key = `${model.providerID}/${model.id}`
  const { mode = "auto", profile, adapter } = entries[key] ?? {}
  if (mode === "off") return
  const astra = [model.id, model.modelID].some(id => id?.split("/").at(-1) === "gpt-6.3-astra")
  const baseURL = model.settings?.baseURL
  const url = URL.parse(baseURL)
  const web = url && ["http:", "https:"].includes(url.protocol)
  if (!profile && (!astra || (baseURL != null && !web))) {
    if (entries[key]) throw Error(`Specify a GPT Senses profile for ${key}`)
    return
  }
  const known = adapters.get(model.package)
  // An unknown package can be opted into one exact route, never globally.
  let driver = known
  if (adapter) {
    if (adapter !== model.package) throw Error(`Incompatible adapter for ${key}: expected ${adapter}`)
    driver ??= profile !== "chat" ? "responses" : adapter.startsWith("aisdk:") ? "sdk" : "http"
  }
  const protocol = driver === "responses" ? "responses" : driver ? "chat" : "local"
  if (profile && (profile === "sleev" ? "responses" : profile) !== protocol) {
    throw Error(`Incompatible adapter for ${key}: check the ${profile} profile and adapter package`)
  }
  const detected = detect(model, url, known)
  const expected = detected === "sleev" || detected === "api" ? "responses" : detected
  if (!profile && mode !== "auto" && protocol !== expected) throw Error(`Specify a GPT Senses profile for ${key}`)
  const input = model.capabilities?.input ?? []
  const transport = model.settings?.transport
  const via = detected === "api" ? (method === "oauth" ? "token-sharing" : method === "key" ? "key" : "unknown")
    : detected ?? "custom"
  // Both Chat drivers can drop WAV before serialization even with declared audio.
  const native = protocol === "responses" && input.includes("audio")
  const verified = astra && known && detected !== "api" && protocol === expected && (!profile || profile === detected)
  // Core replaces earlier WAVs when a fifth clip arrives. That changes the
  // Responses prefix and makes Sleev process the entire history again.
  // Defer native WAVs only when we can also restore them on HTTP fallback.
  const defer = via === "sleev" && ws && http
  const audio = mode === "auto" ? (native && !defer ? "native" : "compat") : mode
  let reason
  if (via === "token-sharing") reason = "ChatGPT token sharing prohibits audio input."
  else if (via === "unknown") reason = "OpenAI connection type unconfirmed. Check the active sign-in."
  else if (!driver) reason = "Unknown media adapter. Configure the exact adapter and profile in options.routes."
  else if (mode === "auto" && !verified)
    reason = "Audio delivery unverified for this connection. Check the profile and mode in options.routes."
  else if (protocol === "chat" && transport === "websocket") reason = "Chat requires HTTP transport."
  else if (protocol === "responses" && transport === "http" && (mode === "auto" || mode === "compat"))
    reason = "This route requires Responses over WebSocket."
  else if (audio === "native" && !native) reason = protocol === "chat"
    ? "Native audio unsupported by this adapter. Check compat mode."
    : "Native audio input not declared. Check the selected model."
  else if (audio === "compat" && protocol === "responses" && !ws)
    reason = "WebSocket interception unavailable. Check the OpenCode WebSocket hook."
  else if (audio === "compat" && driver === "sdk" && !sdk)
    reason = "Chat SDK interception unavailable. Check the OpenCode SDK hook."
  else if (audio === "compat" && driver === "http" && (!http || !web))
    reason = "Chat HTTP interception unavailable. Check baseURL and the OpenCode http.request hook."
  const delivery = reason ? "unavailable" : audio
  const attachment = profile === "sleev" || detected === "sleev" ? "unavailable" : delivery
  const httpFallback = mode === "auto" && native && defer && !reason
  return { protocol, driver, via, audio: delivery, attachment, frames: input.includes("image"), reason, httpFallback }
}
