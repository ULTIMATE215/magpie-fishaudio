import assert from "node:assert/strict"
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { randomUUID } from "node:crypto"
import { prepareVoicePreview, prepareVoicePreviews } from "./voice-previews.mjs"

test("public previews share only approved catalogs and sample files with the panel", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "magpie-fish-preview-"))
  t.after(() => rm(directory, { force: true, recursive: true }))

  const id = "41aafb356afe4d46925ab37fbb588c79"
  const foreignID = "830a0ce606794c01bfff33971aeab632"
  const mediaURL = "https://platform.r2.fish.audio/tasks/test.mp3"
  const publicVoice = { _id: id, title: "温和日常男声", type: "tts", state: "trained", licensed: true, visibility: "public" }
  const calls = []
  const fetchImpl = (url, init) => {
    calls.push(url)
    assert.equal(init.redirect, "error")
    if (url === mediaURL) return new Response("ID3-test", { headers: { "content-type": "audio/mpeg" } })
    const query = new URL(url).searchParams
    assert.equal(query.get("licensed"), "true")
    if (query.get("language") === "en") return Response.json({ items: [] })
    return Response.json({ items: [
      { ...publicVoice, samples: [{ audio: mediaURL }] },
      { ...publicVoice, _id: foreignID, title: "External sample", samples: [{ audio: "https://example.com/test.mp3" }] },
      { ...publicVoice, _id: "a".repeat(32), visibility: "private" },
      { ...publicVoice, _id: "b".repeat(32), licensed: false },
    ] })
  }

  await prepareVoicePreviews({ fetchImpl, directory })
  const catalog = JSON.parse(await readFile(join(directory, "catalog.json"), "utf8"))
  assert.deepEqual(catalog.voices, [
    { id, title: publicVoice.title, language: "zh", sample: true },
    { id: foreignID, title: "External sample", language: "zh", sample: false },
  ])
  assert.deepEqual((await readdir(directory)).sort(), [`${id}.mp3`, "catalog.json"])
  assert.equal(await readFile(join(directory, `${id}.mp3`), "utf8"), "ID3-test")
  assert.equal(calls.length, 3)

  await prepareVoicePreviews({ fetchImpl, directory })
  assert.equal(calls.length, 3)
})

async function customPreview(t, respond, changes = {}) {
  const directory = await mkdtemp(join(tmpdir(), "magpie-fish-custom-"))
  t.after(() => rm(directory, { force: true, recursive: true }))
  const request = { id: randomUUID().replaceAll("-", ""), voice: "c".repeat(32), createdAt: Date.now(), language: "zh", ...changes }
  const calls = []
  const options = {
    request, directory, key: "test-fish-key",
    fetchImpl: async (url, init) => {
      calls.push({ url, ...init })
      assert.equal(init.redirect, "error")
      return respond(url, init, request)
    },
  }
  const resultPath = join(directory, `custom-${request.id}`, "result.json")
  return { options, calls, result: async () => JSON.parse(await readFile(resultPath, "utf8")) }
}

test("an entered voice ID loads its own sample with credentials kept off the CDN and panel", async (t) => {
  const sample = "https://platform.r2.fish.audio/tasks/custom.mp3"
  const fixture = await customPreview(t, (url, init, request) => {
    if (url === sample) {
      assert.equal(init.headers, undefined)
      return new Response("ID3-custom", { headers: { "content-type": "audio/mpeg" } })
    }
    assert.equal(url, `https://api.fish.audio/model/${request.voice}`)
    assert.equal(init.headers.authorization, "Bearer test-fish-key")
    return Response.json({ _id: request.voice, type: "tts", state: "trained", visibility: "private", samples: [{ audio: sample }] })
  })
  await Promise.all([prepareVoicePreview(fixture.options), prepareVoicePreview(fixture.options)])
  const { directory, request } = fixture.options
  assert.deepEqual(await fixture.result(), { voice: request.voice, source: "sample" })
  assert.equal(await readFile(join(directory, `custom-${request.id}`, "audio.mp3"), "utf8"), "ID3-custom")
  assert.equal(fixture.calls.length, 2)
  await prepareVoicePreview(fixture.options)
  assert.equal(fixture.calls.length, 2)
})

test("custom previews synthesize a short clip when a voice has no usable sample", async (t) => {
  for (const samples of [[], [{ audio: "https://example.com/foreign.mp3" }], [{ audio: "https://platform.r2.fish.audio/tasks/missing.mp3" }]]) {
    const fixture = await customPreview(t, (url, init, request) => {
      if (url.includes("/model/")) return Response.json({ _id: request.voice, type: "tts", state: "trained", samples })
      if (url.startsWith("https://platform.r2.fish.audio/")) return new Response(null, { status: 404 })
      assert.equal(url, "https://api.fish.audio/v1/tts")
      assert.equal(init.method, "POST")
      assert.equal(init.headers.authorization, "Bearer test-fish-key")
      assert.equal(init.headers.model, "s3-pro-free")
      assert.deepEqual(JSON.parse(init.body), { text: "你好，这是我的音色试听。很高兴为你朗读。", reference_id: request.voice, format: "mp3" })
      return new Response("ID3-generated", { headers: { "content-type": "audio/mpeg" } })
    })
    await prepareVoicePreview(fixture.options)
    assert.deepEqual(await fixture.result(), { voice: fixture.options.request.voice, source: "generated" })
    await prepareVoicePreview(fixture.options)
    assert.equal(fixture.calls.filter((call) => call.method === "POST").length, 1)
  }
})

test("custom preview failures report an actionable result and can be retried with a new request", async (t) => {
  for (const [status, error] of [[401, "signIn"], [402, "quota"], [403, "denied"], [404, "notFound"], [429, "rateLimit"], [502, "previewUnavailable"]]) {
    const fixture = await customPreview(t, () => Response.json({ message: "upstream detail" }, { status }))
    await prepareVoicePreview(fixture.options)
    assert.deepEqual(await fixture.result(), { voice: fixture.options.request.voice, error, status })
    assert.equal(fixture.calls.length, 1)
    const request = { ...fixture.options.request, id: randomUUID().replaceAll("-", "") }
    await prepareVoicePreview({ ...fixture.options, request })
    assert.equal(fixture.calls.length, 2)
  }
  const signedOut = await customPreview(t, () => assert.fail("A signed-out preview must not call Fish Audio"))
  await prepareVoicePreview({ ...signedOut.options, key: "" })
  assert.equal((await signedOut.result()).error, "signIn")
})

test("signed Fish Audio samples and samples larger than 512 KiB play without synthesis", async (t) => {
  const signed = "https://c97f3361a1c971323738e24f451a0225.r2.cloudflarestorage.com/fish-platform-data/tasks/sample.mp3?X-Amz-Signature=test"
  const audio = Buffer.alloc(600 * 1024, 1)
  const fixture = await customPreview(t, (url, init, request) => {
    if (url.includes("/model/")) return Response.json({ _id: request.voice, type: "tts", state: "trained", samples: [{ audio: signed }] })
    assert.equal(url, signed)
    assert.equal(init.headers, undefined)
    return new Response(audio, { headers: { "content-type": "Audio/Mpeg; charset=binary", "content-length": String(audio.length) } })
  })
  await prepareVoicePreview(fixture.options)
  assert.equal((await fixture.result()).source, "sample")
  assert.equal(fixture.calls.length, 2)
  assert.equal((await readFile(join(fixture.options.directory, `custom-${fixture.options.request.id}`, "audio.mp3"))).length, audio.length)
})

test("a broken first sample falls through to the next available sample", async (t) => {
  const urls = ["https://platform.r2.fish.audio/tasks/broken.mp3", "https://platform.r2.fish.audio/tasks/ready.mp3"]
  const fixture = await customPreview(t, (url, init, request) => {
    if (url.includes("/model/")) return Response.json({ _id: request.voice, type: "tts", state: "trained", samples: urls.map((audio) => ({ audio })) })
    if (url === urls[0]) return new Response(null, { status: 404 })
    assert.equal(url, urls[1])
    return new Response("ID3-next", { headers: { "content-type": "audio/mpeg" } })
  })
  await prepareVoicePreview(fixture.options)
  assert.equal((await fixture.result()).source, "sample")
  assert.equal(fixture.calls.length, 3)
})

test("aborted previews produce a result instead of leaving the panel waiting", async (t) => {
  const controller = new AbortController()
  const fixture = await customPreview(t, (url, init) => {
    controller.abort()
    init.signal.throwIfAborted()
  })
  await prepareVoicePreview({ ...fixture.options, signal: controller.signal })
  assert.equal((await fixture.result()).error, "timeout")
  assert.equal(fixture.calls.length, 1)
})

test("an already cancelled host never claims a preview requested by another host", async (t) => {
  const controller = new AbortController()
  controller.abort()
  const fixture = await customPreview(t, () => assert.fail("A cancelled host must leave the request for a live host"))
  await prepareVoicePreview({ ...fixture.options, signal: controller.signal })
  assert.deepEqual(await readdir(fixture.options.directory), [])
  const fetchImpl = async (url) => url.includes("/model/")
    ? Response.json({ _id: fixture.options.request.voice, type: "tts", state: "trained", samples: [] })
    : new Response("ID3-live", { headers: { "content-type": "audio/mpeg" } })
  await prepareVoicePreview({ ...fixture.options, fetchImpl })
  assert.equal((await fixture.result()).source, "generated")
})

test("a request abandoned by an exited host reports interruption without duplicating synthesis", async (t) => {
  const fixture = await customPreview(t, () => assert.fail("An interrupted request needs a new preview click"))
  const target = join(fixture.options.directory, `custom-${fixture.options.request.id}`)
  await mkdir(target)
  await writeFile(join(target, "owner.json"), JSON.stringify({ pid: 2147483647 }))
  await prepareVoicePreview(fixture.options)
  assert.equal((await fixture.result()).error, "interrupted")
})

test("stale or invalid preview requests never call Fish Audio or write files", async (t) => {
  for (const change of [{ voice: "../escape" }, { id: "../escape" }, { createdAt: Date.now() - 121_000 }, { createdAt: Date.now() + 121_000 }]) {
    const fixture = await customPreview(t, () => assert.fail("Invalid request"), change)
    await prepareVoicePreview(fixture.options)
    assert.deepEqual(await readdir(fixture.options.directory), [])
  }
})
