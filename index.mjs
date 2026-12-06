import { prepareVoicePreview, warmVoicePreviews } from "./voice-previews.mjs"
import { chatSpeech } from "./chat.mjs"

const ID = "fishaudio"
const ORIGIN = "https://api.fish.audio"
const BASE = `${ORIGIN}/v1`
const DEFAULT_MODEL = "s3-pro-free"

// Magpie uses the tts- prefix to offer these models in its speech picker.
const MODELS = new Map([
  [DEFAULT_MODEL, "Fish Audio S3 Pro Free"],
  ["s3-pro", "Fish Audio S3 Pro"],
  ["drama-3", "Fish Audio Drama 3"],
  ["s2.1-pro", "Fish Audio S2.1 Pro"],
  ["s2.1-pro-free", "Fish Audio S2.1 Pro Free"],
  ["s2-pro", "Fish Audio S2 Pro"],
  ["s1", "Fish Audio S1 (legacy)"],
])

const FORMATS = new Map([
  ["mp3", "audio/mpeg"],
  ["opus", "audio/ogg"],
  ["wav", "audio/wav"],
  ["pcm", "audio/pcm"],
])

const DEFAULT_VOICES = new Set([
  "default", "alloy", "ash", "ballad", "cedar", "coral", "echo", "fable",
  "marin", "nova", "onyx", "sage", "shimmer", "verse",
])
const VOICE_ID = /^[0-9a-f]{32}$/i
const KEY_ERRORS = new Set(["invalid_api_key", "expired_api_key", "revoked_api_key"])

function modelConfig() {
  return Object.fromEntries(Array.from(MODELS, ([id, name]) => [
    [`tts-${id}`, {
      name,
      modalities: { input: ["text"], output: ["audio"] },
      temperature: false,
      tool_call: false,
      limit: { context: 0, output: 0 },
    }],
    [id, {
      name: `${name} (TTS · Chat API)`,
      modalities: { input: ["text"], output: ["text", "audio"] },
      temperature: false,
      tool_call: false,
      limit: { context: 0, output: 0 },
    }],
  ]).flat())
}

function fail(status, message) {
  return Response.json({ error: { message, type: "invalid_request_error" } }, { status })
}

async function fishResponse(response, contentType) {
  const type = response.headers.get("content-type")
  let signIn = "kept"
  if (response.status === 401) {
    const code = response.headers.get("x-fish-error-code")
    const text = await response.clone().text()
    if (KEY_ERRORS.has(code) || /invalid[ _-](api[ _-]key|token)|expired[ _-](api[ _-]key|token)/i.test(text)) {
      signIn = "expired"
    }
  }
  const headers = new Headers({
    "content-type": type && type !== "application/octet-stream" ? type : contentType,
    "x-magpie-sign-in": signIn,
  })
  for (const name of ["retry-after", "x-fish-error-code", "x-fish-required-scope", "x-fish-trace-id"]) {
    const value = response.headers.get(name)
    if (value) headers.set(name, value)
  }
  return new Response(response.body, { status: response.status, headers })
}

async function findVoice(fetchImpl, key, voice, signal) {
  const url = new URL("/model", ORIGIN)
  const pageSize = 100
  url.search = new URLSearchParams({ self: "true", title: voice, page_size: String(pageSize) })
  // One timeout covers the full lookup, including later pages.
  const lookupSignal = AbortSignal.any([signal, AbortSignal.timeout(10_000)])
  for (let page = 1; page <= 10; page++) {
    url.searchParams.set("page_number", String(page))
    const response = await fetchImpl(url.href, {
      headers: { authorization: `Bearer ${key}`, accept: "application/json" },
      signal: lookupSignal,
      redirect: "error",
    })
    if (response.status === 403) {
      await response.body?.cancel()
      return { error: fail(403, 'Voice lookup needs the Fish Audio models:read scope. Pass a voice model ID in "voice".') }
    }
    if (!response.ok) return { error: await fishResponse(response, "application/json") }

    const result = await response.json()
    if (!Array.isArray(result?.items)) throw new Error("Invalid Fish Audio voice list")
    const match = result.items.find((item) =>
      item?.type === "tts" && item.state === "trained" && typeof item._id === "string" && VOICE_ID.test(item._id) &&
      typeof item.title === "string" && item.title.trim().toLowerCase() === voice.toLowerCase(),
    )
    if (match) return { id: match._id }
    if (!(result.has_more ?? (result.total > page * pageSize))) break
  }
  return { error: fail(400, `No ready Fish Audio voice named "${voice}" in this workspace. Pass a voice model ID or omit "voice".`) }
}

async function speech(fetchImpl, key, request, defaultVoice) {
  let body
  try {
    body = await request.json()
  } catch (error) {
    if (request.signal.aborted) throw error
    return fail(400, "The /v1/audio/speech request body must be JSON.")
  }
  if (typeof body?.input !== "string" || !body.input.trim()) {
    return fail(400, 'Provide the text to read aloud in "input".')
  }
  if (body.stream_format != null && body.stream_format !== "audio") {
    return fail(400, 'Set "stream_format" to "audio" for Fish Audio.')
  }

  const format = String(body.response_format ?? "mp3").toLowerCase()
  if (!FORMATS.has(format)) return fail(400, 'Set "response_format" to mp3, opus, wav or pcm.')

  if (body.model != null && typeof body.model !== "string") {
    return fail(400, 'Provide a Fish Audio speech model ID in "model".')
  }
  const requestedModel = body.model?.trim() || DEFAULT_MODEL
  const model = requestedModel.replace(/^fishaudio\//, "").replace(/^tts-/, "")
  if (!MODELS.has(model)) return fail(400, 'Choose a Fish Audio speech model such as "fishaudio/tts-s3-pro-free".')
  if (body.voice != null && typeof body.voice !== "string") {
    return fail(400, 'Provide a Fish Audio voice model ID or workspace voice title in "voice".')
  }

  const payload = { text: body.input, format }
  if (format === "pcm" || format === "wav") payload.sample_rate = 24_000
  if (body.speed != null) {
    if (!Number.isFinite(body.speed) || body.speed <= 0) return fail(400, 'Provide a positive number in "speed".')
    payload.prosody = { speed: Math.min(2, Math.max(0.5, body.speed)) }
  }

  try {
    const requestedVoice = body.voice?.trim()
    const voice = !requestedVoice || DEFAULT_VOICES.has(requestedVoice.toLowerCase()) ? defaultVoice : requestedVoice
    if (voice) {
      if (VOICE_ID.test(voice)) {
        payload.reference_id = voice
      } else {
        const reference = await findVoice(fetchImpl, key, voice, request.signal)
        if (reference.error) return reference.error
        payload.reference_id = reference.id
      }
    }

    const response = await fetchImpl(`${BASE}/tts`, {
      method: "POST",
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json", model },
      body: JSON.stringify(payload),
      signal: request.signal,
      redirect: "error",
    })
    return await fishResponse(response, response.ok ? FORMATS.get(format) : "application/json")
  } catch (error) {
    if (request.signal.aborted) throw error
    return fail(502, "Could not get a response from Fish Audio.")
  }
}

export function createPlugin({ fetchImpl = globalThis.fetch, defaultVoice, voicePreview, magpie = false } = {}) {
  const savedVoice = typeof defaultVoice === "string" && VOICE_ID.test(defaultVoice) ? defaultVoice : ""

  function apiKey(auth) {
    return auth?.type === "api" && typeof auth.key === "string" ? auth.key.trim() : ""
  }

  return {
    async config(config) {
      config.provider ??= {}
      config.provider[ID] ??= {
        name: "Fish Audio",
        website: "https://fish.audio/",
        npm: "@ai-sdk/openai-compatible",
        api: BASE,
        passthrough: true,
        models: modelConfig(),
      }
    },
    auth: {
      provider: ID,
      methods: [{ type: "api", label: "Fish Audio API key", placeholder: "sk-fish-…" }],
      async loader(getAuth) {
        const key = apiKey(await getAuth())
        if (!key) return {}
        return {
          baseURL: BASE,
          apiKey: key,
          async fetch(input, init) {
            const request = new Request(input, init)
            const url = new URL(request.url)
            if (url.origin !== ORIGIN || !["/v1/audio/speech", "/v1/chat/completions"].includes(url.pathname) || request.method !== "POST") {
              return fail(400, "The Fish Audio plugin handles POST /v1/audio/speech and /v1/chat/completions.")
            }
            const currentKey = apiKey(await getAuth())
            if (!currentKey) return fail(401, "Sign in with a Fish Audio API key first.")
            if (magpie) warmVoicePreviews({ fetchImpl })
            if (url.pathname === "/v1/chat/completions") {
              return chatSpeech(request, (body, signal) => speech(fetchImpl, currentKey, new Request(`${BASE}/audio/speech`, {
                method: "POST", body: JSON.stringify(body), signal,
              }), savedVoice))
            }
            return speech(fetchImpl, currentKey, request, savedVoice)
          },
        }
      },
    },
    provider: {
      id: ID,
      async models(provider, { auth, signal } = {}) {
        const key = apiKey(auth)
        // Magpie calls this hook with the account's network settings.
        if (magpie) warmVoicePreviews({ fetchImpl })
        // /model lists voices. The synthesis engines are documented in the
        // TTS model header, and /apikey/self can validate a key at no cost.
        if (key) {
          const timeout = AbortSignal.timeout(10_000)
          const response = await fetchImpl(`${ORIGIN}/apikey/self`, {
            headers: { authorization: `Bearer ${key}`, accept: "application/json" },
            signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
            redirect: "error",
          })
          if (response.status === 401) {
            await response.body?.cancel()
            throw Object.assign(new Error("Fish Audio rejected this API key."), { signIn: "expired" })
          }
          if (!response.ok) {
            await response.body?.cancel()
            throw new Error(`Fish Audio API key check returned HTTP ${response.status}.`)
          }
          const details = await response.json()
          if (Array.isArray(details?.effective_scopes) && !details.effective_scopes.includes("tts:write")) {
            throw new Error("The Fish Audio API key needs the tts:write scope.")
          }
        }
        if (magpie && !signal?.aborted) await prepareVoicePreview({ request: voicePreview, key, fetchImpl, signal }).catch(() => {})

        return Object.fromEntries(Object.entries(provider.models).map(([id, row]) => [id, {
          ...row,
          ...(id.replace(/^tts-/, "") === "s3-pro-free" || id.replace(/^tts-/, "") === "s2.1-pro-free" ? { free: true } : {}),
        }]))
      },
    },
  }
}

export const FishAudioPlugin = async (input, options) => createPlugin({
  defaultVoice: options?.defaultVoice,
  voicePreview: options?.voicePreview,
  magpie: Boolean(input?.magpie),
})
