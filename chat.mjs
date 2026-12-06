import { randomUUID } from "node:crypto"

const MAX_AUDIO_BYTES = 32 * 1024 * 1024

function invalid(message) {
  return Response.json({ error: { message, type: "invalid_request_error" } }, { status: 400 })
}

export async function chatSpeech(request, synthesize) {
  let body
  try {
    body = await request.json()
  } catch (error) {
    if (request.signal.aborted) throw error
    return invalid("The /v1/chat/completions request body must be JSON.")
  }
  if (!Array.isArray(body?.messages)) return invalid('Provide the text to read in "messages" as a user message.')
  const message = body.messages.findLast((message) => message?.role === "user")
  let text = message?.content
  if (Array.isArray(text)) {
    if (text.some((part) => part?.type !== "text" || typeof part.text !== "string")) {
      return invalid("Fish Audio reads text content parts in the last user message.")
    }
    text = text.map((part) => part.text).join("\n")
  }
  if (typeof text !== "string" || !text.trim()) return invalid("Provide text in the last user message to read aloud.")
  if (body.audio != null && (typeof body.audio !== "object" || Array.isArray(body.audio))) {
    return invalid('Set "audio" to an object with "voice" and "format".')
  }
  if (body.modalities != null && (!Array.isArray(body.modalities) || !body.modalities.includes("audio") ||
      body.modalities.some((mode) => mode !== "text" && mode !== "audio"))) {
    return invalid('Fish Audio supports "modalities": ["text", "audio"] or ["audio"].')
  }
  if (body.stream != null && typeof body.stream !== "boolean") return invalid('Set "stream" to true or false.')

  const abort = new AbortController()
  const signal = AbortSignal.any([request.signal, abort.signal])
  const speech = await synthesize({
    model: body.model,
    input: text,
    voice: body.audio?.voice ?? body.voice,
    response_format: body.audio?.format ?? body.response_format ?? "mp3",
    speed: body.speed,
  }, signal)
  if (!speech.ok) return speech
  if (!speech.body) return Response.json({ error: { message: "Fish Audio returned an empty audio response.", type: "api_error" } }, { status: 502 })

  const id = `chatcmpl-${randomUUID()}`
  const audioID = `audio_${randomUUID()}`
  const created = Math.floor(Date.now() / 1000)
  const model = `fishaudio/${(body.model || "s3-pro-free").replace(/^fishaudio\//, "")}`
  const withText = body.modalities == null || body.modalities.includes("text")
  const headers = new Headers(speech.headers)
  headers.delete("content-length")

  if (!body.stream) {
    const chunks = []
    let size = 0
    for await (const chunk of speech.body) {
      size += chunk.length
      if (size > MAX_AUDIO_BYTES) {
        abort.abort()
        return invalid('This audio is too large for a single JSON response. Use "stream": true or /v1/audio/speech.')
      }
      chunks.push(chunk)
    }
    headers.set("content-type", "application/json")
    return Response.json({
      id, object: "chat.completion", created, model,
      choices: [{ index: 0, finish_reason: "stop", message: {
        role: "assistant", content: withText ? text : null,
        audio: { id: audioID, data: Buffer.concat(chunks, size).toString("base64"), transcript: text },
      } }],
    }, { headers })
  }

  const encoder = new TextEncoder()
  const event = (delta, finishReason = null) => encoder.encode(`data: ${JSON.stringify({
    id, object: "chat.completion.chunk", created, model,
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  })}\n\n`)
  async function* chunks() {
    yield event({ role: "assistant", ...(withText ? { content: text } : {}), audio: { id: audioID, transcript: text } })
    let pending = Buffer.alloc(0)
    for await (const chunk of speech.body) {
      const bytes = Buffer.concat([pending, chunk])
      const end = bytes.length - bytes.length % 3
      if (end) yield event({ audio: { data: bytes.subarray(0, end).toString("base64") } })
      pending = bytes.subarray(end)
    }
    if (pending.length) yield event({ audio: { data: pending.toString("base64") } })
    yield event({}, "stop")
    yield encoder.encode("data: [DONE]\n\n")
  }
  const iterator = chunks()
  headers.set("content-type", "text/event-stream")
  headers.set("cache-control", "no-cache")
  return new Response(new ReadableStream({
    async pull(controller) {
      try {
        const next = await iterator.next()
        if (next.done) controller.close()
        else controller.enqueue(next.value)
      } catch (error) {
        abort.abort()
        controller.error(error)
      }
    },
    async cancel() {
      abort.abort()
      await iterator.return()
      if (!speech.body.locked) await speech.body.cancel().catch(() => {})
    },
  }), { headers })
}
