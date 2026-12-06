import assert from "node:assert/strict"
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { prepareVoicePreviews } from "./voice-previews.mjs"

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
