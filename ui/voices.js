(() => {
  const bridge = window.magpie
  const elements = Object.fromEntries(Array.from(document.querySelectorAll("[id]"), (element) => [element.id, element]))
  const panel = elements["voice-settings"]
  const { voice, custom, preview, audio, save, status, hint } = elements
  const customField = elements["custom-field"]
  const ID = /^[a-f0-9]{32}$/i
  const CUSTOM = "custom"
  const choices = new Map()
  const previews = new Map()
  let committed = ""
  let saving = false
  let optionsReady = false
  let audioVoice = ""
  let nextAsset = 0
  let previewing = false
  let nextWriteAt = 0
  let edited = false

  const words = {
    en: {
      voice: "Default voice", custom: "Fish Audio voice model ID", placeholder: "32-character model ID",
      vendor: "Fish Audio default", manual: "Enter a voice model ID", preview: "Preview", save: "Save voice",
      zh: "Chinese", en: "English", waiting: "Loading public voice samples…", unavailable: "Public samples are unavailable. You can still enter a voice model ID.",
      hint: "Applies to Magpie read-aloud and API calls that use the default voice.", saved: "Default voice saved.",
      failed: "Could not save the voice. Try again.", readFailed: "Could not load the saved voice. Reopen this editor to retry.",
      invalid: "Enter the 32-character Fish Audio model ID.", audioFailed: "Could not play this sample.",
      customHint: "Preview plays an existing sample, or generates a short clip with S3 Pro Free using your API quota.",
      loadingPreview: "Loading voice preview…", generated: "Playing a short preview generated with S3 Pro Free.",
      previewFailed: "Could not request a preview. Try again.", timeout: "The preview timed out. Check your Fish Audio sign-in and network, then retry.",
      signIn: "Sign in with your Fish Audio API key to preview this voice.", denied: "Your Fish Audio key cannot access this voice.",
      quota: "Your Fish Audio API balance or quota is insufficient.", interrupted: "The preview was interrupted by a plugin restart. Click Preview to retry.",
      notFound: "This voice model ID was not found.", notReady: "This voice is not ready for text-to-speech.",
      rateLimit: "Fish Audio's rate or quota limit was reached. Try again later.", previewUnavailable: "Fish Audio could not load this preview. Try again.",
    },
    zh: {
      voice: "默认音色", custom: "Fish Audio 音色 Model ID", placeholder: "32 位音色 ID",
      vendor: "Fish Audio 默认音色", manual: "输入音色 Model ID", preview: "试听", save: "保存音色",
      zh: "中文", en: "英文", waiting: "正在加载公开音色样本…", unavailable: "公开样本暂时无法加载，可直接输入音色 ID。",
      hint: "用于 Magpie 朗读和使用默认音色的 API 请求。", saved: "已保存默认音色。",
      failed: "音色保存失败，请重试。", readFailed: "无法读取已保存的音色，请重新打开提供商编辑页。",
      invalid: "请输入 32 位 Fish Audio 音色 ID。", audioFailed: "无法播放此音色的样本。",
      customHint: "试听优先播放已有样本，无样本时使用 S3 Pro Free 合成简短语音，会使用 API 额度。",
      loadingPreview: "正在加载音色试听…", generated: "正在播放 S3 Pro Free 合成的简短试听。",
      previewFailed: "试听请求失败，请重试。", timeout: "试听加载超时，请检查 Fish Audio 登录和网络后重试。",
      signIn: "请先使用 Fish Audio API Key 登录后试听。", denied: "当前 Fish Audio 密钥无法访问此音色。",
      quota: "Fish Audio API 余额或额度不足。", interrupted: "插件重启中断了试听，请点击试听重试。",
      notFound: "未找到此音色 ID，请检查后重试。", notReady: "此音色尚未就绪，暂时无法试听。",
      rateLimit: "Fish Audio 请求频率或额度已达上限，请稍后重试。", previewUnavailable: "Fish Audio 暂时无法加载此试听，请重试。",
    },
  }
  let t = words.en

  function showStatus(text, error = false) {
    status.textContent = text
    status.toggleAttribute("data-error", error)
  }

  function selected() {
    return voice.value === CUSTOM ? custom.value.trim().toLowerCase() : voice.value
  }

  function update() {
    const id = selected()
    const valid = voice.value !== CUSTOM || ID.test(id)
    customField.hidden = voice.value !== CUSTOM
    voice.disabled = saving || previewing || !optionsReady
    custom.disabled = saving || previewing || !optionsReady
    save.disabled = saving || previewing || !optionsReady || !valid || id === committed
    preview.disabled = saving || previewing || !optionsReady || !ID.test(id)
    preview.textContent = previewing ? t.loadingPreview : t.preview
    if (audioVoice && audioVoice !== id) {
      audio.removeAttribute("src")
      audio.load()
      audio.hidden = true
      audioVoice = ""
    }
  }

  function renderChoices() {
    const id = selected()
    const enteringCustom = voice.value === CUSTOM
    voice.replaceChildren(new Option(t.vendor, ""))
    for (const language of ["zh", "en"]) {
      const entries = [...choices.values()].filter((entry) => entry.language === language)
      if (!entries.length) continue
      const group = document.createElement("optgroup")
      group.label = t[language]
      for (const entry of entries) group.append(new Option(entry.title, entry.id))
      voice.append(group)
    }
    voice.append(new Option(t.manual, CUSTOM))
    if ((enteringCustom && edited) || ((id || enteringCustom) && !choices.has(id))) {
      voice.value = CUSTOM
      custom.value = id
    } else {
      voice.value = id
    }
    update()
  }

  function readAsset(path) {
    // The Magpie window fetches assets for its sandboxed frames.
    return new Promise((resolve, reject) => {
      const id = `fishaudio-asset-${++nextAsset}`
      const timer = setTimeout(() => finish(reject, new Error("Asset request timed out")), 6000)
      const finish = (settle, value) => {
        clearTimeout(timer)
        window.removeEventListener("message", receive)
        settle(value)
      }
      const receive = (event) => {
        if (event.source !== parent || event.data?.magpie !== 1 || event.data.id !== id) return
        const { error, result } = event.data
        if (error) finish(reject, new Error(error))
        else finish(resolve, result)
      }
      window.addEventListener("message", receive)
      parent.postMessage({ magpie: 1, id, method: "asset", params: { url: new URL(path, location.href).href } }, "*")
    })
  }

  async function loadCatalog() {
    for (let attempt = 0; attempt < 12; attempt++) {
      try {
        const { data } = await readAsset(".voice-previews/catalog.json")
        const { voices } = JSON.parse(new TextDecoder().decode(data))
        for (const entry of voices) {
          if (ID.test(entry.id) && typeof entry.title === "string") choices.set(entry.id, entry)
        }
        if (choices.size) {
          renderChoices()
          hint.textContent = t.hint
          return
        }
      } catch {
        // On first open the host may still be fetching the public samples.
      }
      await new Promise((resolve) => setTimeout(resolve, 2000))
    }
    hint.textContent = `${t.unavailable} ${t.hint}`
  }

  async function writeOptions(changes) {
    await new Promise((resolve) => setTimeout(resolve, Math.max(0, nextWriteAt - Date.now())))
    const options = await bridge.options.get()
    try {
      await bridge.options.set({ ...options, ...changes })
    } finally {
      nextWriteAt = Date.now() + 1100
    }
  }

  async function loadPreview(id) {
    if (choices.get(id)?.sample) return { path: `.voice-previews/${id}.mp3`, source: "sample" }
    if (previews.has(id)) return previews.get(id)
    const requestID = Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, "0")).join("")
    const request = { id: requestID, voice: id, language: t === words.zh ? "zh" : "en", createdAt: Date.now() }
    await writeOptions({ voicePreview: request })
    const path = `.voice-previews/custom-${request.id}`
    const deadline = Date.now() + 60_000
    while (Date.now() < deadline) {
      let result
      try {
        const { data } = await readAsset(`${path}/result.json`)
        result = JSON.parse(new TextDecoder().decode(data))
      } catch {}
      if (result?.voice === id) {
        if (result.error) {
          const message = t[result.error] || t.previewFailed
          throw new Error(result.status ? `${message} (HTTP ${result.status})` : message)
        }
        const preview = { path: `${path}/audio.mp3`, source: result.source }
        previews.set(id, preview)
        return preview
      }
      await new Promise((resolve) => setTimeout(resolve, 1000))
    }
    throw new Error(t.timeout)
  }

  voice.addEventListener("change", () => {
    edited = true
    showStatus("")
    update()
    if (voice.value === CUSTOM) custom.focus()
  })
  custom.addEventListener("input", () => {
    const id = selected()
    showStatus(id && !ID.test(id) ? t.invalid : "", Boolean(id && !ID.test(id)))
    update()
  })
  preview.addEventListener("click", async () => {
    if (preview.disabled) return
    const id = selected()
    previewing = true
    showStatus(t.loadingPreview)
    update()
    try {
      const sample = await loadPreview(id)
      if (audioVoice !== id) audio.src = sample.path
      audioVoice = id
      audio.hidden = false
      showStatus(sample.source === "generated" ? t.generated : "")
      await audio.play().catch(() => { throw new Error(t.audioFailed) })
    } catch (error) {
      showStatus(error.message || t.previewFailed, true)
    } finally {
      previewing = false
      update()
    }
  })
  save.addEventListener("click", async () => {
    if (save.disabled) return
    const id = selected()
    saving = true
    update()
    try {
      await writeOptions({ defaultVoice: id })
      committed = id
      showStatus(t.saved)
    } catch {
      showStatus(t.failed, true)
    } finally {
      saving = false
      update()
    }
  })

  void (async () => {
    const theme = await bridge.ready
    if (!/^fishaudio(?:-plugin)?$/.test(bridge.context?.provider?.id ?? "")) return
    const zh = theme.lang?.startsWith("zh")
    t = zh ? words.zh : words.en
    document.documentElement.lang = zh ? theme.lang : "en"
    elements["voice-label"].textContent = t.voice
    elements["custom-label"].textContent = t.custom
    elements["custom-hint"].textContent = t.customHint
    custom.placeholder = t.placeholder
    preview.textContent = t.preview
    save.textContent = t.save
    hint.textContent = t.waiting
    renderChoices()
    panel.hidden = false
    try {
      const { defaultVoice } = await bridge.options.get()
      if (typeof defaultVoice === "string" && ID.test(defaultVoice)) {
        committed = defaultVoice.toLowerCase()
        custom.value = committed
        voice.value = CUSTOM
      }
      optionsReady = true
    } catch {
      showStatus(t.readFailed, true)
    }
    update()
    void loadCatalog()
  })()
})()
