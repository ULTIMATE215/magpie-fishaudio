import assert from "node:assert/strict"
import { test } from "node:test"
import { randomUUID } from "node:crypto"
import { readFile, rm } from "node:fs/promises"
import { createPlugin } from "./index.mjs"
import * as entry from "./opencode.mjs"

const origin = "https://api.fish.audio"
const api = `${origin}/v1`
const key = { type: "api", key: "test-fish-key" }
const voiceID = "9a9cf47702da476aa4629e2506d4a857"

const speech = (client, body) => client.fetch(`${api}/audio/speech`, {
  method: "POST",
  body: JSON.stringify({ input: "你好，Magpie。", ...body }),
})

function fixture(respond = () => new Response("ID3-test", { headers: { "content-type": "audio/mpeg" } }), options = {}) {
  const calls = []
  const plugin = createPlugin({
    ...options,
    fetchImpl: (url, init) => {
      calls.push({ url, ...init })
      return respond(url, init)
    },
  })
  return { plugin, calls }
}

test("the Magpie entry point lists speech and chat-compatible models and keeps custom config", async () => {
  assert.deepEqual(Object.keys(entry), ["FishAudioPlugin"])
  const plugin = await entry.FishAudioPlugin()
  const config = {}
  await plugin.config(config)
  const fish = config.provider.fishaudio
  assert.equal(fish.api, api)
  assert.equal(fish.passthrough, true)
  assert.equal(plugin.auth.provider, "fishaudio")
  assert.equal(plugin.auth.methods[0].type, "api")
  assert.equal(Object.keys(fish.models)[0], "tts-s3-pro-free")
  for (const [id, model] of Object.entries(fish.models)) {
    assert.deepEqual(model.modalities, { input: ["text"], output: id.startsWith("tts-") ? ["audio"] : ["text", "audio"] })
  }
  assert.equal(Object.keys(fish.models).length, 14)
  assert.ok(fish.models["s3-pro-free"])
  const custom = { provider: { fishaudio: { name: "Custom Fish Audio" } } }
  await plugin.config(custom)
  assert.deepEqual(custom.provider.fishaudio, { name: "Custom Fish Audio" })
})

test("model refresh checks the current key without making a speech request", async () => {
  const { plugin, calls } = fixture(() => Response.json({ effective_scopes: ["tts:write"] }))
  const config = {}
  await plugin.config(config)
  const provider = config.provider.fishaudio
  assert.equal((await plugin.provider.models(provider))["tts-s3-pro-free"].free, true)
  assert.equal(calls.length, 0)

  const models = await plugin.provider.models(provider, { auth: key })
  assert.deepEqual(Object.keys(models), Object.keys(provider.models))
  assert.equal(models["tts-s3-pro"].free, undefined)
  assert.equal(models["s3-pro-free"].free, true)
  assert.equal(calls[0].url, `${origin}/apikey/self`)
  assert.equal(calls[0].headers.authorization, "Bearer test-fish-key")
  assert.equal(calls[0].redirect, "error")
})

test("model refresh distinguishes an invalid key from a missing scope or a vendor outage", async () => {
  for (const [response, message, signIn] of [
    [Response.json({}, { status: 401 }), /rejected this API key/, "expired"],
    [Response.json({ effective_scopes: ["models:read"] }), /tts:write/, undefined],
    [Response.json({}, { status: 503 }), /HTTP 503/, undefined],
  ]) {
    const { plugin } = fixture(() => response)
    await assert.rejects(plugin.provider.models({ models: {} }, { auth: key }), (error) => {
      assert.match(error.message, message)
      assert.equal(error.signIn, signIn)
      return true
    })
  }
})

test("the provider hook waits for preview completion so a retiring host keeps the download alive", async (t) => {
  const request = { id: randomUUID().replaceAll("-", ""), voice: voiceID, createdAt: Date.now() }
  const cache = new URL(`./ui/.voice-previews/custom-${request.id}/`, import.meta.url)
  t.after(() => rm(cache, { force: true, recursive: true }))
  const downloading = Promise.withResolvers()
  const sample = Promise.withResolvers()
  const { plugin } = fixture((url) => {
    if (url === `${origin}/apikey/self`) return Response.json({ effective_scopes: ["tts:write"] })
    if (url === `${origin}/model/${voiceID}`) return Response.json({
      _id: voiceID, type: "tts", state: "trained", samples: [{ audio: "https://platform.r2.fish.audio/tasks/held.mp3" }],
    })
    if (url === "https://platform.r2.fish.audio/tasks/held.mp3") {
      downloading.resolve()
      return sample.promise
    }
    return Response.json({ items: [] })
  }, { magpie: true, voicePreview: request })
  let finished = false
  const listing = plugin.provider.models({ models: {} }, { auth: key }).then(() => { finished = true })
  await downloading.promise
  try {
    assert.equal(finished, false)
  } finally {
    sample.resolve(new Response("ID3-held", { headers: { "content-type": "audio/mpeg" } }))
    await listing
  }
  assert.equal(finished, true)
  const result = JSON.parse(await readFile(new URL("result.json", cache), "utf8"))
  assert.deepEqual(result, { voice: voiceID, source: "sample" })
})

test("speech forwards audio as it arrives and translates model, text, voice and speed", async () => {
  let source
  const upstream = new Response(new ReadableStream({ start(controller) { source = controller } }), {
    headers: { "content-type": "application/octet-stream", "content-length": "4" },
  })
  const { plugin, calls } = fixture(() => upstream)
  const client = await plugin.auth.loader(async () => key)
  const response = await speech(client, { model: "fishaudio/tts-s3-pro", voice: voiceID, response_format: "WAV", speed: 3 })
  assert.equal(response.headers.get("content-type"), "audio/wav")
  assert.equal(response.headers.get("content-length"), null)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, `${api}/tts`)
  assert.equal(calls[0].method, "POST")
  assert.equal(calls[0].redirect, "error")
  assert.deepEqual(calls[0].headers, {
    authorization: "Bearer test-fish-key",
    "content-type": "application/json",
    model: "s3-pro",
  })
  assert.deepEqual(JSON.parse(calls[0].body), {
    text: "你好，Magpie。",
    format: "wav",
    sample_rate: 24_000,
    reference_id: voiceID,
    prosody: { speed: 2 },
  })

  const reader = response.body.getReader()
  source.enqueue(Uint8Array.of(82, 73))
  assert.deepEqual((await reader.read()).value, Uint8Array.of(82, 73))
  source.enqueue(Uint8Array.of(70, 70))
  source.close()
  assert.deepEqual((await reader.read()).value, Uint8Array.of(70, 70))
  assert.equal((await reader.read()).done, true)
})

test("OpenAI's default voices work with a TTS-only API key and no voice lookup", async () => {
  const { plugin, calls } = fixture()
  const client = await plugin.auth.loader(async () => key)
  const response = await speech(client, { model: "tts-s3-pro-free", voice: "alloy" })
  assert.equal(await response.text(), "ID3-test")
  assert.equal(calls.length, 1)
  assert.equal(calls[0].headers.model, "s3-pro-free")
  assert.deepEqual(JSON.parse(calls[0].body), { text: "你好，Magpie。", format: "mp3" })
})

test("the saved voice applies to client defaults and an explicit voice takes precedence", async () => {
  const { plugin, calls } = fixture(undefined, { defaultVoice: voiceID })
  const client = await plugin.auth.loader(async () => key)
  const override = "ca3007f96ae7499ab87d27ea3599956a"
  for (const [voice, expected] of [[undefined, voiceID], ["nova", voiceID], [override, override]]) {
    const response = await speech(client, { voice })
    assert.equal(response.status, 200)
    const call = calls.at(-1)
    assert.equal(call.url, `${api}/tts`)
    assert.equal(JSON.parse(call.body).reference_id, expected)
  }
  assert.equal(calls.length, 3)
})

test("a voice title resolves across workspace pages and a restricted key gets actionable feedback", async () => {
  const { plugin, calls } = fixture((url) => {
    const query = new URL(url).searchParams
    if (query.get("page_number") === "1") return Response.json({ items: [], has_more: true })
    if (query.get("page_number") === "2") {
      return Response.json({ items: [{ _id: voiceID, state: "trained", type: "tts", title: "我的音色" }] })
    }
    return new Response("ID3-test")
  })
  const client = await plugin.auth.loader(async () => key)
  const response = await speech(client, { voice: " 我的音色 " })
  assert.equal(response.status, 200)
  assert.equal(calls.length, 3)
  const lookup = new URL(calls[0].url)
  assert.equal(lookup.pathname, "/model")
  assert.equal(lookup.searchParams.get("self"), "true")
  assert.equal(lookup.searchParams.get("title"), "我的音色")
  assert.equal(JSON.parse(calls[2].body).reference_id, voiceID)

  const restricted = fixture(() => Response.json({}, { status: 403 }))
  const denied = await speech(await restricted.plugin.auth.loader(async () => key), { voice: "我的音色" })
  assert.equal(denied.status, 403)
  assert.match((await denied.json()).error.message, /models:read/)
  assert.equal(restricted.calls.length, 1)
})

test("unsupported requests are rejected before sending the key or text to a server", async () => {
  const { plugin, calls } = fixture()
  const client = await plugin.auth.loader(async () => key)
  for (const body of [
    { input: " " },
    { model: "tts-unknown" },
    { response_format: "flac" },
    { stream_format: "sse" },
    { speed: -1 },
  ]) {
    assert.equal((await speech(client, body)).status, 400)
  }
  const foreign = await client.fetch("https://example.com/v1/audio/speech", { method: "POST", body: "{}" })
  assert.equal(foreign.status, 400)
  assert.equal(calls.length, 0)
})

test("Fish Audio refusals preserve status and error details and only expire a rejected key", async () => {
  for (const [status, code, signIn] of [
    [401, "invalid_api_key", "expired"],
    [401, "temporary_error", "kept"],
    [402, "api_key_spend_limit_exceeded", "kept"],
    [403, "insufficient_scope", "kept"],
    [429, "rate_limit_exceeded", "kept"],
  ]) {
    const body = { status, message: code }
    const { plugin } = fixture(() => Response.json(body, {
      status,
      headers: { "x-fish-error-code": code, "retry-after": "1" },
    }))
    const client = await plugin.auth.loader(async () => key)
    const response = await speech(client)
    assert.equal(response.status, status)
    assert.equal(response.headers.get("x-magpie-sign-in"), signIn)
    assert.equal(response.headers.get("x-fish-error-code"), code)
    assert.equal(response.headers.get("retry-after"), "1")
    assert.deepEqual(await response.json(), body)
  }
})

test("the fetch uses the current sign-in and stops making requests after sign-out", async () => {
  const { plugin, calls } = fixture()
  let auth
  const getAuth = async () => auth
  assert.deepEqual(await plugin.auth.loader(getAuth), {})
  auth = key
  const client = await plugin.auth.loader(getAuth)
  auth = { type: "api", key: "replacement-test-key" }
  assert.equal((await speech(client)).status, 200)
  assert.equal(calls[0].headers.authorization, "Bearer replacement-test-key")
  auth = undefined
  assert.equal((await speech(client)).status, 401)
  assert.equal(calls.length, 1)
})
