(() => {
  const bridge = window.magpie
  const elements = Object.fromEntries(Array.from(document.querySelectorAll("[id]"), (element) => [element.id, element]))
  const panel = elements["voice-settings"]
  const { voice, custom, preview, audio, save, status, hint } = elements
  const customField = elements["custom-field"]
  const ID = /^[a-f0-9]{32}$/i
  const CUSTOM = "custom"
  const choices = new Map()
  let committed = ""
  let saving = false
  let optionsReady = false
  let audioVoice = ""
  let nextAsset = 0

  const words = {
    en: {
      voice: "Default voice", custom: "Fish Audio voice model ID", placeholder: "32-character model ID",
      vendor: "Fish Audio default", manual: "Enter a voice model ID", preview: "Preview", save: "Save voice",
      zh: "Chinese", en: "English", waiting: "Loading public voice samples…", unavailable: "Public samples are unavailable. You can still enter a voice model ID.",
      hint: "Applies to Magpie read-aloud and API calls that use the default voice.", saved: "Default voice saved.",
      failed: "Could not save the voice. Try again.", readFailed: "Could not load the saved voice. Reopen this editor to retry.",
      invalid: "Enter the 32-character Fish Audio model ID.", audioFailed: "Could not play this sample.",
    },
    zh: {
      voice: "默认音色", custom: "Fish Audio 音色 Model ID", placeholder: "32 位音色 ID",
      vendor: "Fish Audio 默认音色", manual: "输入音色 Model ID", preview: "试听", save: "保存音色",
      zh: "中文", en: "英文", waiting: "正在加载公开音色样本…", unavailable: "公开样本暂时无法加载，可直接输入音色 ID。",
      hint: "用于 Magpie 朗读和使用默认音色的 API 请求。", saved: "已保存默认音色。",
      failed: "音色保存失败，请重试。", readFailed: "无法读取已保存的音色，请重新打开提供商编辑页。",
      invalid: "请输入 32 位 Fish Audio 音色 ID。", audioFailed: "无法播放此音色的样本。",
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
    voice.disabled = saving || !optionsReady
    custom.disabled = saving || !optionsReady
    save.disabled = saving || !optionsReady || !valid || id === committed
    preview.disabled = !choices.get(id)?.sample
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
    if ((id || enteringCustom) && !choices.has(id)) {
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

  voice.addEventListener("change", () => {
    showStatus("")
    update()
    if (voice.value === CUSTOM) custom.focus()
  })
  custom.addEventListener("input", () => {
    const id = selected()
    showStatus(id && !ID.test(id) ? t.invalid : "", Boolean(id && !ID.test(id)))
    update()
  })
  preview.addEventListener("click", () => {
    const id = selected()
    if (!choices.get(id)?.sample) return
    showStatus("")
    if (audioVoice !== id) {
      audioVoice = id
      audio.src = `.voice-previews/${id}.mp3`
    }
    audio.hidden = false
    void audio.play().catch(() => {
      if (audioVoice === id && selected() === id) showStatus(t.audioFailed, true)
    })
  })
  save.addEventListener("click", async () => {
    if (save.disabled) return
    const id = selected()
    saving = true
    update()
    try {
      const options = await bridge.options.get()
      await bridge.options.set({ ...options, defaultVoice: id })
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
