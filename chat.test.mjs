import assert from "node:assert/strict"
import { test } from "node:test"
import { createPlugin } from "./index.mjs"

const api = "https://api.fish.audio/v1"
const voice = "9a9cf47702da476aa4629e2506d4a857"

async function fixture(respond = () => new Response("ID3-audio", { headers: { "content-type": "audio/mpeg" } })) {
  const calls = []
  const plugin = createPlugin({
    defaultVoice: voice,
    fetchImpl: (url, init) => {
      calls.push({ url, ...init })
      return respond(url, init)
    },
  })
  const client = await plugin.auth.loader(async () => ({ type: "api", key: "test-chat-key" }))
  return {
    calls,
    chat: (body = {}, signal) => client.fetch(`${api}/chat/completions`, {
      method: "POST", signal,
      body: JSON.stringify({ model: "s3-pro-free", messages: [{ role: "user", content: "你好，Magpie。" }], ...body }),
    }),
  }
}

test("chat completions synthesize the last user message and return OpenAI-style audio", async () => {
  const { chat, calls } = await fixture()
  const response = await chat({ messages: [
    { role: "system", content: "Never read this" },
    { role: "user", content: "Previous text" },
    { role: "assistant", content: "Previous answer" },
    { role: "user", content: [{ type: "text", text: "你好。" }, { type: "text", text: "欢迎。" }] },
  ] })
  assert.equal(response.status, 200)
  assert.equal(response.headers.get("content-type"), "application/json")
  const result = await response.json()
  assert.equal(result.object, "chat.completion")
  assert.equal(result.model, "fishaudio/s3-pro-free")
  assert.match(result.id, /^chatcmpl-/)
  const { message, finish_reason } = result.choices[0]
  assert.equal(finish_reason, "stop")
  assert.equal(message.content, "你好。\n欢迎。")
  assert.equal(message.audio.transcript, message.content)
  assert.equal(Buffer.from(message.audio.data, "base64").toString(), "ID3-audio")
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, `${api}/tts`)
  assert.equal(calls[0].headers.model, "s3-pro-free")
  assert.deepEqual(JSON.parse(calls[0].body), { text: "你好。\n欢迎。", format: "mp3", reference_id: voice })
})

test("chat audio options reach Fish Audio and override the saved voice", async () => {
  const { chat, calls } = await fixture()
  const explicit = "ca3007f96ae7499ab87d27ea3599956a"
  const response = await chat({ model: "fishaudio/s3-pro", audio: { voice: explicit, format: "wav" }, speed: 0.8, modalities: ["audio"] })
  assert.equal(response.status, 200)
  assert.equal((await response.json()).choices[0].message.content, null)
  assert.equal(calls[0].headers.model, "s3-pro")
  assert.deepEqual(JSON.parse(calls[0].body), { text: "你好，Magpie。", reference_id: explicit, format: "wav", sample_rate: 24_000, prosody: { speed: 0.8 } })
})

test("streaming chat audio is incremental and remains valid across base64 chunk boundaries", async () => {
  let source
  const { chat } = await fixture(() => new Response(new ReadableStream({ start(controller) { source = controller } }), {
    headers: { "content-type": "audio/mpeg" },
  }))
  const response = await chat({ stream: true })
  assert.equal(response.headers.get("content-type"), "text/event-stream")
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  const first = decoder.decode((await reader.read()).value)
  assert.match(first, /chat.completion.chunk/)
  assert.match(first, /transcript/)
  source.enqueue(Buffer.from("ID3-"))
  const second = decoder.decode((await reader.read()).value)
  assert.match(second, /"data":"SUQz"/)
  source.enqueue(Buffer.from("a"))
  source.enqueue(Buffer.from("udio"))
  source.close()
  let output = first + second
  while (true) {
    const next = await reader.read()
    if (next.done) break
    output += decoder.decode(next.value)
  }
  assert.ok(output.endsWith("data: [DONE]\n\n"))
  const chunks = output.split("\n\n").filter((line) => line.startsWith("data: {")).map((line) => JSON.parse(line.slice(6)))
  const encoded = chunks.map((chunk) => chunk.choices[0].delta.audio?.data || "").join("")
  assert.equal(Buffer.from(encoded, "base64").toString(), "ID3-audio")
  assert.equal(chunks.at(-1).choices[0].finish_reason, "stop")
})

test("invalid chat requests fail before any synthesis", async () => {
  const { chat, calls } = await fixture()
  for (const body of [
    { messages: [] }, { messages: [{ role: "user", content: " " }] },
    { messages: [{ role: "user", content: [{ type: "image_url", image_url: {} }] }] },
    { model: "unknown" }, { model: 7 }, { modalities: ["text"] }, { stream: "yes" },
    { audio: "invalid" }, { audio: { format: "invalid" } }, { audio: { voice: 8 } },
  ]) assert.equal((await chat(body)).status, 400)
  assert.equal(calls.length, 0)
})

test("chat propagates synthesis errors and aborts upstream when streaming is cancelled", async () => {
  const rejected = await fixture(() => Response.json({ message: "Quota exceeded" }, {
    status: 429, headers: { "retry-after": "3", "x-fish-error-code": "rate_limit_exceeded" },
  }))
  const refusal = await rejected.chat()
  assert.equal(refusal.status, 429)
  assert.equal(refusal.headers.get("retry-after"), "3")
  assert.deepEqual(await refusal.json(), { message: "Quota exceeded" })

  let cancelled = false
  const { chat, calls } = await fixture(() => new Response(new ReadableStream({ cancel() { cancelled = true } })))
  const response = await chat({ stream: true })
  const reader = response.body.getReader()
  await reader.read()
  await reader.cancel()
  assert.equal(calls[0].signal.aborted, true)
  assert.equal(cancelled, true)
})

test("cancelling a streaming request before consuming metadata closes upstream audio", async () => {
  let cancelled = false
  const { chat, calls } = await fixture(() => new Response(new ReadableStream({ cancel() { cancelled = true } })))
  const response = await chat({ stream: true })
  await response.body.cancel()
  assert.equal(calls[0].signal.aborted, true)
  assert.equal(cancelled, true)
})
