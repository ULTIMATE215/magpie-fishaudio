import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises"
import { randomUUID } from "node:crypto"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

const CACHE = fileURLToPath(new URL("./ui/.voice-previews/", import.meta.url))
const API = "https://api.fish.audio/model"
const SAMPLE_ORIGIN = "https://platform.r2.fish.audio"
const LANGUAGES = ["zh", "en"]
const MAX_SAMPLE_BYTES = 512 * 1024
const CACHE_AGE = 24 * 60 * 60 * 1000
const UNUSED_SAMPLE_AGE = 7 * CACHE_AGE
const FETCH_TIMEOUT = 10_000
const REQUEST_AGE = 2 * 60 * 1000
const VOICE_ID = /^[a-f0-9]{32}$/
const REQUEST_ID = /^[a-f0-9]{32}$/

async function writeCache(file, data) {
  const temp = `${file}.${randomUUID()}.tmp`
  try {
    await writeFile(temp, data)
    await rename(temp, file)
  } finally {
    await rm(temp, { force: true })
  }
}

function sampleURL(voice) {
  return (Array.isArray(voice.samples) ? voice.samples : []).find((sample) => {
    if (typeof sample?.audio !== "string") return false
    const url = URL.parse(sample.audio)
    return url?.origin === SAMPLE_ORIGIN && !url.username && !url.password && url.pathname.endsWith(".mp3")
  })?.audio
}

async function publicVoices(fetchImpl, language) {
  const url = new URL(API)
  url.search = new URLSearchParams({ language, licensed: "true", sort_by: "task_count", page_size: "8" })
  const response = await fetchImpl(url.href, {
    headers: { accept: "application/json" },
    redirect: "error",
    signal: AbortSignal.timeout(FETCH_TIMEOUT),
  })
  if (!response.ok) {
    await response.body?.cancel()
    throw new Error(`Fish Audio voice list returned HTTP ${response.status}`)
  }
  const { items } = await response.json()
  return items.filter(Boolean).flatMap((voice) => {
    const { _id: id, title } = voice
    if (!voice.licensed || voice.visibility !== "public" || voice.type !== "tts" || voice.state !== "trained" ||
        typeof id !== "string" || !/^[a-f0-9]{32}$/.test(id) || typeof title !== "string" || !title.trim()) return []
    return [{ id, title: title.trim(), language, url: sampleURL(voice) }]
  })
}

async function cacheSample(fetchImpl, directory, voice) {
  if (!voice.url) return false
  const file = join(directory, `${voice.id}.mp3`)
  // The preview stays usable if a later catalog refresh cannot reach the CDN.
  if ((await stat(file).catch(() => null))?.size > 0) return true

  const response = await fetchImpl(voice.url, {
    redirect: "error",
    signal: AbortSignal.timeout(FETCH_TIMEOUT),
  })
  return cacheAudio(response, file)
}

async function cacheAudio(response, file) {
  const contentType = response.headers.get("content-type")?.split(";")[0]
  if (!response.ok || !response.body || !["audio/mpeg", "audio/mp3", "application/octet-stream"].includes(contentType) ||
      Number(response.headers.get("content-length")) > MAX_SAMPLE_BYTES) {
    await response.body?.cancel()
    return false
  }
  const chunks = []
  let size = 0
  for await (const chunk of response.body) {
    size += chunk.length
    if (size > MAX_SAMPLE_BYTES) return false
    chunks.push(chunk)
  }
  if (!size) return false
  await writeCache(file, Buffer.concat(chunks, size))
  return true
}

async function pruneSamples(directory, voices) {
  const cutoff = Date.now() - UNUSED_SAMPLE_AGE
  for (const file of await readdir(directory)) {
    if (file.startsWith("custom-") && REQUEST_ID.test(file.slice(7))) {
      const path = join(directory, file)
      const info = await stat(path).catch(() => null)
      if (info && info.mtimeMs < cutoff) await rm(path, { force: true, recursive: true })
      continue
    }
    if (!/^[a-f0-9]{32}\.mp3$/.test(file) || voices.has(file.slice(0, -4))) continue
    const path = join(directory, file)
    const info = await stat(path).catch(() => null)
    if (info && info.mtimeMs < cutoff) await rm(path, { force: true })
  }
}

export async function prepareVoicePreviews({ fetchImpl = globalThis.fetch, directory = CACHE } = {}) {
  const catalog = join(directory, "catalog.json")
  const saved = await readFile(catalog, "utf8").then(JSON.parse).catch(() => null)
  const refreshAfter = saved?.complete ? CACHE_AGE : 15 * 60 * 1000
  if (saved?.updatedAt > Date.now() - refreshAfter) return

  const lists = await Promise.allSettled(LANGUAGES.map((language) => publicVoices(fetchImpl, language)))
  const voices = new Map()
  for (const [index, list] of lists.entries()) {
    const entries = list.status === "fulfilled" ? list.value : saved?.voices?.filter((voice) => voice.language === LANGUAGES[index]) ?? []
    for (const voice of entries) {
      if (!voices.has(voice.id)) voices.set(voice.id, voice)
    }
  }
  if (!voices.size) return

  await mkdir(directory, { recursive: true })
  const entries = await Promise.all(Array.from(voices.values(), async (voice) => {
    const { id, title, language } = voice
    const sample = voice.sample || await cacheSample(fetchImpl, directory, voice).catch(() => false)
    return { id, title, language, sample }
  }))
  const complete = lists.every((list) => list.status === "fulfilled") && entries.every((voice) => voice.sample)
  await writeCache(catalog, JSON.stringify({ updatedAt: Date.now(), complete, voices: entries }))
  if (complete) await pruneSamples(directory, voices)
}

function previewError(status) {
  if (status === 401) return "signIn"
  if (status === 403) return "denied"
  if (status === 404) return "notFound"
  if (status === 429) return "rateLimit"
  return "previewUnavailable"
}

export async function prepareVoicePreview({ request, key, fetchImpl = globalThis.fetch, directory = CACHE } = {}) {
  if (!VOICE_ID.test(request?.voice) || !REQUEST_ID.test(request?.id) || !Number.isFinite(request?.createdAt) ||
      Math.abs(Date.now() - request.createdAt) > REQUEST_AGE) return
  await mkdir(directory, { recursive: true })
  const target = join(directory, `custom-${request.id}`)
  try {
    await mkdir(target)
  } catch (error) {
    if (error.code === "EEXIST") return
    throw error
  }

  let result = { voice: request.voice, error: "previewUnavailable" }
  try {
    if (!key) {
      result.error = "signIn"
      return
    }
    const response = await fetchImpl(`${API}/${request.voice}`, {
      headers: { authorization: `Bearer ${key}`, accept: "application/json" },
      redirect: "error",
      signal: AbortSignal.timeout(FETCH_TIMEOUT),
    })
    if (!response.ok) {
      await response.body?.cancel()
      result.error = previewError(response.status)
      return
    }
    const voice = await response.json()
    if (voice._id !== request.voice || voice.type !== "tts" || voice.state !== "trained") {
      result.error = "notReady"
      return
    }
    const sample = await cacheSample(fetchImpl, target, { id: "audio", url: sampleURL(voice) }).catch(() => false)
    if (sample) {
      result = { voice: request.voice, source: "sample" }
      return
    }
    const generated = await fetchImpl("https://api.fish.audio/v1/tts", {
      method: "POST",
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json", model: "s3-pro-free" },
      body: JSON.stringify({
        text: request.language === "zh" ? "你好，这是我的音色试听。很高兴为你朗读。" : "Hello, this is a preview of my voice. It is a pleasure to read for you.",
        reference_id: request.voice,
        format: "mp3",
      }),
      redirect: "error",
      signal: AbortSignal.timeout(25_000),
    })
    if (!generated.ok) {
      await generated.body?.cancel()
      result.error = previewError(generated.status)
      return
    }
    if (await cacheAudio(generated, join(target, "audio.mp3"))) result = { voice: request.voice, source: "generated" }
  } catch {
    result.error = "previewUnavailable"
  } finally {
    await writeCache(join(target, "result.json"), JSON.stringify(result))
  }
}

let checkAgainAt = 0
export function warmVoicePreviews({ request, key, fetchImpl = globalThis.fetch } = {}) {
  // Load public samples in the host. Magpie's provider panel can only read
  // files served from its own folder, and never receives a Fish Audio key.
  if (request) void prepareVoicePreview({ request, key, fetchImpl }).catch(() => {})
  if (Date.now() < checkAgainAt) return
  checkAgainAt = Date.now() + 60_000
  void prepareVoicePreviews({ fetchImpl }).catch(() => {})
}
