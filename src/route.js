const adapters = {
  responses: "@opencode/ai/providers/openai/responses",
  chat: "aisdk:@ai-sdk/openai-compatible",
}

export function requireMedia(selected, kind) {
  if (!selected) throw Error("GPT Senses is disabled for this model.")
  if (kind !== "audio" && !selected.frames) throw Error("Image input unavailable. Request audio only.")
  if (kind !== "frames" && selected.audio === "unavailable") {
    throw Error("Audio delivery unavailable on this route. Check the route mode or request frames only.")
  }
}

function detect(model) {
  const url = URL.parse(model.settings?.baseURL)
  if (!url) return
  const local = ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname)
  if (model.providerID === "openai" && model.id === "gpt-6.3-astra") {
    if (url.origin === "https://chatgpt.com" && /^\/backend-api\/codex\/?$/.test(url.pathname)) return "responses"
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

export function route(model, version, entries = {}) {
  const key = `${model.providerID}/${model.id}`
  const { mode = "auto", profile = detect(model) } = entries[key] ?? {}
  if (mode === "off") return
  if (!profile && entries[key]) throw Error(`Specify a GPT Senses profile for ${key}`)
  if (!profile) return
  const protocol = profile === "sleev" ? "responses" : profile
  if (model.package !== adapters[protocol]) {
    if (entries[key]) throw Error(`Incompatible adapter for ${key}: ${profile} requires ${adapters[protocol]}`)
    return
  }
  const input = model.capabilities.input
  const nativeAudio = protocol === "responses" && input.includes("audio")
    && (version === "0.0.0-dev-1441" || (mode === "native" && version !== "2.5.1"))
  let audio = "unavailable"
  if (nativeAudio && mode !== "compat") audio = "native"
  else if (mode === "compat" || (mode === "auto" && (protocol === "chat" || version === "2.5.1"))) audio = "compat"
  return {
    protocol, audio,
    attachment: profile === "sleev" ? "unavailable" : audio,
    frames: input.includes("image"),
  }
}
