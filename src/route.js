const adapters = {
  responses: "@opencode/ai/providers/openai/responses",
  chat: "aisdk:@ai-sdk/openai-compatible",
}

export function requireMedia(selected, kind) {
  if (!selected) throw Error("GPT Senses is disabled for this model.")
  if (kind !== "audio" && !selected.frames) throw Error("Image input unavailable. Request audio only.")
  if (kind !== "frames" && selected.audio === "unavailable") {
    throw Error(`Audio delivery unavailable. ${selected.reason ?? "Check the route mode."} Use overview or request frames only.`)
  }
}

function detect(model) {
  const url = URL.parse(model.settings?.baseURL)
  if (!url) return
  const local = ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname)
  if (model.providerID === "openai" && model.id === "gpt-6.3-astra") {
    if (url.origin === "https://chatgpt.com" && /^\/backend-api\/codex\/?$/.test(url.pathname)) return "responses"
    if (url.origin === "https://api.openai.com" && /^\/v1\/?$/.test(url.pathname)) return "api"
    if (local && model.headers?.["sleeve-provider"]) return "sleev"
  }
  if (model.providerID === "opencode-omniroute" && /^(cx|codex)\/gpt-6\.3-astra$/.test(model.id)
    && local && /\/v1\/?$/.test(url.pathname)) return "chat"
}

export function routes(options = {}) {
  const entries = options.routes ?? {}
  if (typeof entries !== "object" || Array.isArray(entries)) throw Error("Expected a routes object")
  for (const [key, config] of Object.entries(entries)) {
    if (!/^[^/]+\/.+$/.test(key) || !config || typeof config !== "object" || Array.isArray(config)
      || Object.keys(config).some(k => !["mode", "profile"].includes(k))
      || !["auto", "native", "compat", "off", undefined].includes(config.mode)
      || !["responses", "sleev", "chat", undefined].includes(config.profile)) {
      throw Error(`Invalid GPT Senses route ${key}: check provider/model, mode and profile`)
    }
  }
  return entries
}

export async function connection(ctx, model) {
  if (detect(model) !== "api") return
  const method = c => c?.type === "env" ? "key" : c?.method
  try {
    if (typeof ctx.integration.connection?.active === "function") {
      return method(await ctx.integration.connection.active("openai"))
    }
    // Older hosts may expose only the list. Never infer a choice from its order.
    const { data } = await ctx.integration.get({ integrationID: "openai" })
    const methods = new Set(data.connections.map(method))
    if (methods.size === 1) return [...methods][0]
  } catch {
    // Not all plugin hosts expose the active connection.
  }
}

export function route(model, entries = {}, { ws = true, sdk = true, method } = {}) {
  const key = `${model.providerID}/${model.id}`
  const detected = detect(model)
  const { mode = "auto", profile = detected === "api" ? "responses" : detected } = entries[key] ?? {}
  if (mode === "off") return
  if (!profile && entries[key]) throw Error(`Specify a GPT Senses profile for ${key}`)
  if (!profile) return
  const protocol = profile === "sleev" ? "responses" : profile
  if (model.package !== adapters[protocol]) {
    if (entries[key]) throw Error(`Incompatible adapter for ${key}: ${profile} requires ${adapters[protocol]}`)
    return
  }
  const input = model.capabilities?.input ?? []
  const transport = model.settings?.transport
  const via = detected === "api" ? (method === "oauth" ? "token-sharing" : method === "key" ? "key" : "unknown")
    : detected === "chat" ? model.id.split("/")[0] : detected ?? "custom"
  // The Chat adapter drops WAV even when the model advertises audio.
  const native = protocol === "responses" && input.includes("audio")
  const audio = mode === "auto" ? (native ? "native" : "compat") : mode
  let reason
  if (via === "token-sharing") reason = "ChatGPT token sharing prohibits audio input."
  else if (via === "unknown") reason = "OpenAI connection type unconfirmed. Check the active sign-in."
  else if (mode === "auto" && detected !== profile) reason = "Audio delivery unverified for this connection."
  else if (protocol === "chat" && transport === "websocket") reason = "Chat requires SDK HTTP transport."
  else if (protocol === "responses" && transport === "http" && (mode === "auto" || mode === "compat"))
    reason = "This route requires Responses over WebSocket."
  else if (audio === "native" && !native) reason = protocol === "chat"
    ? "Native audio unsupported by this adapter. Check compat mode."
    : "Native audio input not declared. Check the selected model."
  else if (audio === "compat" && protocol === "responses" && !ws)
    reason = "WebSocket interception unavailable. Check the OpenCode WebSocket hook."
  else if (audio === "compat" && protocol === "chat" && !sdk)
    reason = "Chat SDK interception unavailable. Check the OpenCode SDK hook."
  const delivery = reason ? "unavailable" : audio
  const attachment = profile === "sleev" || detected === "sleev" ? "unavailable" : delivery
  return { protocol, via, audio: delivery, attachment, frames: input.includes("image"), reason }
}
