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

// Entries are [user WAV, tool WAV]. Do not extend these rows by semver.
const verified = {
  "2.5.1": {
    responses: ["compat", "compat"], sleev: ["unavailable", "compat"],
    cx: ["compat", "compat"], codex: ["compat", "compat"],
  },
  "0.0.0-dev-1441": {
    responses: ["native", "native"], sleev: ["unavailable", "native"],
    cx: ["compat", "compat"], codex: ["compat", "compat"],
  },
  "0.0.0-dev-1467": {
    responses: ["native", "native"], sleev: ["unavailable", "native"],
    cx: ["compat", "compat"], codex: ["compat", "compat"],
  },
}

export function verifiedWebSocket(version) {
  return !!verified[version?.replace(/^v/, "")]?.responses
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

export function route(model, version, entries = {}, { ws = true, method } = {}) {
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
  const build = version?.replace(/^v/, "")
  const input = model.capabilities?.input ?? []
  const transport = model.settings?.transport
  const via = detected === "api" ? (method === "oauth" ? "token-sharing" : method === "key" ? "key" : "unknown")
    : detected === "chat" ? model.id.split("/")[0] : detected ?? "custom"
  const evidence = detected === profile && verified[build]?.[via]
  let [attachment, audio] = mode === "auto" && evidence ? evidence : [mode, mode]
  let reason
  if (via === "token-sharing") reason = "ChatGPT token sharing prohibits audio input."
  else if (via === "unknown") reason = "OpenAI connection type unconfirmed. Check the active sign-in."
  else if (mode === "auto" && !evidence) reason = "Audio delivery unverified for this build or connection."
  else if (protocol === "chat" && transport === "websocket") reason = "Chat requires SDK HTTP transport."
  else if (protocol === "responses" && transport === "http" && (mode === "auto" || mode === "compat"))
    reason = "This route requires Responses over WebSocket."
  else if (protocol === "responses" && !ws && [audio, attachment].includes("compat"))
    reason = "WebSocket interception unavailable. Check the OpenCode build."
  else if (mode === "native" && (build === "2.5.1" || protocol === "chat"))
    reason = "Native audio unsupported by this adapter or build. Check compat mode."
  if (reason) audio = attachment = "unavailable"
  if (!input.includes("audio")) {
    if (attachment === "native") attachment = "unavailable"
    if (audio === "native") {
      audio = "unavailable"
      reason = "Native audio input not declared. Check the selected model."
    }
  }
  if (profile === "sleev" || detected === "sleev") attachment = "unavailable"
  return { protocol, via, audio, attachment, frames: input.includes("image"), reason }
}
