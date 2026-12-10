window.__ModuleLoader__.load({
  id: '@local/ttsrv-engine',
  /**
   * 浏览器端面板。DSH 的 client 模块系统是 classic-script 工厂注册制
   * （window.__ModuleLoader__.load + module table），一个包只有一个入口
   * 文件，所以这份代码无法像 Node 侧那样拆成多个模块文件。
   * 结构索引（按出现顺序）：
   *   1. 通用小件        — fetch 助手、css、NavCard、规则格式嗅探（parseRulesText）
   *   2. 音频            — chime 合成 / 播放、AudioPlayer
   *   3. 面板视图        — App 内的 home / engines / engine / voices / test / prefs
   *   4. 偏好设置        — 语速增益、自动朗读、替换规则编辑器（含批量导入）
   */
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const BASE = 'api/ttsrv-engine'

    /** Document-relative same-origin fetch of one panel route; throws with the host message. */
    /** Completion chime: the uploaded custom audio when present, two synthesized tones otherwise. */
    let chimeCtx = null
    function audioCtx() {
      try {
        const AudioCtor = window.AudioContext || window.webkitAudioContext
        if (!AudioCtor) return null
        chimeCtx ??= new AudioCtor()
        if (chimeCtx.state === 'suspended') void chimeCtx.resume().catch(() => { })
        return chimeCtx
      } catch { return null }
    }
    // 浏览器在用户手势前禁止出声；任何一次点击/按键都会永久解锁本页音频。
    const unlockAudio = () => {
      const actx = audioCtx()
      if (!actx) return
      void actx.resume().then(() => drainPending(actx)).catch(() => { })
    }
    document.addEventListener('pointerdown', unlockAudio, { passive: true })
    document.addEventListener('keydown', unlockAudio, { passive: true })
    function playTone(actx) {
      try {
        const t0 = actx.currentTime
        ;[[880, 0], [1318.5, 0.16]].forEach(([freq, delay]) => {
          const osc = actx.createOscillator()
          const gain = actx.createGain()
          osc.type = 'sine'
          osc.frequency.value = freq
          gain.gain.setValueAtTime(0.0001, t0 + delay)
          gain.gain.exponentialRampToValueAtTime(0.22, t0 + delay + 0.02)
          gain.gain.exponentialRampToValueAtTime(0.0001, t0 + delay + 0.35)
          osc.connect(gain).connect(actx.destination)
          osc.start(t0 + delay)
          osc.stop(t0 + delay + 0.4)
        })
      } catch { /* audio unavailable — silently skip */ }
    }
    async function fetchChime() {
      try {
        const payload = await call('chime')
        if (!payload.data) return null
        return Uint8Array.from(atob(payload.data), c => c.charCodeAt(0))
      } catch { return null }
    }

    const chimeBuf = { current: null }
    const chimeEnabled = () => localStorage.getItem('ttsrv-chime') !== 'off'
    let lastChimeAt = 0
    function playChime() {
      const actx = audioCtx()
      if (!actx) return
      if (chimeBuf.current) {
        try {
          const src = actx.createBufferSource()
          src.buffer = chimeBuf.current
          src.connect(actx.destination)
          src.start()
          lastChimeAt = Date.now()
          return
        } catch { chimeBuf.current = null }
      }
      playTone(actx)
      lastChimeAt = Date.now()
    }

    /** Watch session running-state transitions: true→false is a finished turn. Best effort — the 500ms poll below is the guaranteed backstop; both ring into the same dedupe window. */
    function installTurnPush(ctx) {
      try {
        const status = ctx.uiSession?.sessionStatus
        if (!status?.subscribe || !status.getSnapshot) return
        let prev = null
        ctx.effect(() => status.subscribe(() => {
          const next = status.getSnapshot()
          if (prev) {
            for (const [id, st] of next) {
              const before = prev.get(id)
              if (st?.running === false && before?.running === true && st.completionFailed !== true && chimeEnabled()) playChime()
            }
          }
          prev = next
        }), 'ttsrv-chime-push')
      } catch { /* session status unavailable — polling covers */ }
    }

    /** Live chime transport status for the prefs display; the loop runs from plugin load, independent of any mounted view. */
    let chimeLink = ''
    let turnLatest = 0
    let chimeLoopStarted = false
    let chimeWatchdog = null
    let chimeLastPollAt = Date.now()

    /** Module-level turn watcher: long-polls the host from page load, not from panel mount. */
    function startChimeLoop() {
      if (chimeLoopStarted) return
      chimeLoopStarted = true
      const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
      const completed = item => item.reason?.kind === 'completed' || item.reason === 'completed'
      const holdWithTimeout = async (ms) => {
        // AbortSignal.timeout needs Chrome 103+; do it manually for older WebViews.
        const holder = new AbortController()
        const killer = setTimeout(() => holder.abort(), ms)
        try {
          return await call(`turns?since=${turnLatest}&wait=1`, undefined, holder.signal)
        } finally { clearTimeout(killer) }
      }
      const loop = async () => {
        try {
          // baseline first: never ring for turns older than this page
          const base = await call(`turns?since=${turnLatest}`)
          turnLatest = base.latest
        } catch { /* retried below */ }
        for (;;) {
          if (!chimeEnabled()) {
            chimeLink = '关'
            try {
              const data = await call(`turns?since=${turnLatest}`)
              turnLatest = data.latest
            } catch { chimeLink = '连接失败，重试中' }
            chimeLastPollAt = Date.now()
            await sleep(2000)
            continue
          }
          const started = Date.now()
          try {
            const data = await holdWithTimeout(30000)
            turnLatest = data.latest
            chimeLastPollAt = Date.now()
            if (data.items?.some(completed) && Date.now() - lastChimeAt > 4000) playChime()
            // Old host: wait param ignored, response returns immediately — pace the loop.
            const spent = Date.now() - started
            if (spent < 300) {
              chimeLink = '降级轮询'
              await sleep(300 - spent)
            } else {
              chimeLink = '已连接'
            }
          } catch {
            chimeLink = '重连中'
            await sleep(1000)
          }
        }
      }
      void loop()
      if (!chimeWatchdog) {
        chimeWatchdog = setInterval(() => {
          if (Date.now() - chimeLastPollAt > 60000) {
            chimeLoopStarted = false
            startChimeLoop()
          }
        }, 30000)
      }
    }

    /** Auto-read playback: fetch synthesized reply pieces from the host queue and play them in order. */
    let autoLatest = 0
    let autoLoopStarted = false
    let autoWatchdog = null
    /** Shared heartbeat: every loop generation updates it, the watchdog reads it. */
    let autoLastPollAt = Date.now()
    let playChain = Promise.resolve()

    /** Decode one mini WAV and schedule it on the audio clock so pieces join
     * gaplessly — onended-chaining leaves a few ms of silence between pieces
     * and that reads as crackle. */
    let nextStartTime = 0
    async function decodeAndPlay(b64, actx) {
      const bytes = Uint8Array.from(atob(b64), c => c.charCodeAt(0))
      let buffer
      try {
        buffer = await actx.decodeAudioData(bytes.buffer.slice(0))
      } catch (error) {
        report(`decode FAILED: ${error?.message || error}`)
        return
      }
      const start = Math.max(actx.currentTime + 0.06, nextStartTime)
      try {
        const src = actx.createBufferSource()
        src.buffer = buffer
        src.connect(actx.destination)
        src.start(start)
        nextStartTime = start + buffer.duration
        report(`scheduled dur=${buffer.duration.toFixed(2)}s start=now+${(start - actx.currentTime).toFixed(2)}s nextStart=${(nextStartTime - actx.currentTime).toFixed(2)}s`)
      } catch { /* scheduling failed — drop this piece */ }
    }

    /** Module-level auto-read watcher: long-polls the host queue from page load. */
    /** Delivery is ack-based: pieces are staged here and only counted as
     * played (acked to the host) once they are scheduled on a RUNNING audio
     * context — a suspended context must not burn the backlog. */
    let ackN = 0
    const pendingPlay = []
    const playedN = new Set()
    const drainPending = (actx) => {
      if (!actx || actx.state !== 'running') return
      let scheduled = 0
      for (const item of pendingPlay) {
        if (playedN.has(item.n)) continue
        playedN.add(item.n)
        playChain = playChain.then(() => decodeAndPlay(item.wav, actx)).catch(() => { })
        ackN = Math.max(ackN, item.n)
        scheduled++
      }
      if (scheduled > 0) localPlayingUntil = Date.now() + 700 * scheduled
      syncSpeaker(speakerPlaying())
    }
    let autoPlayback = 'client'
    /** 自动播放时同步对话界面的小喇叭按钮：当前消息的喇叭显示播放态，
     * 点击它停止自动朗读；自动播放结束后恢复原状。 */
    if (!document.getElementById('ttsrv-speaker-style')) {
      const style = document.createElement('style')
      style.id = 'ttsrv-speaker-style'
      style.textContent = 'button[data-read-aloud].ttsrv-playing{color:var(--dsw-alias-state-business-primary,#4d6bfe)}'
        + '.ttsrv-wave{display:inline-flex;align-items:center;justify-content:center;width:16px;height:16px;gap:1.5px}'
        + '.ttsrv-wave i{background:currentColor;border-radius:1px;width:1.5px;animation:.9s ease-in-out infinite ttsrv-wave}'
        + '.ttsrv-wave i:nth-child(1),.ttsrv-wave i:nth-child(5){height:5px}.ttsrv-wave i:nth-child(2),.ttsrv-wave i:nth-child(4){height:9px}.ttsrv-wave i:nth-child(3){height:14px}'
        + '.ttsrv-wave i:nth-child(2){animation-delay:-.72s}.ttsrv-wave i:nth-child(3){animation-delay:-.54s}.ttsrv-wave i:nth-child(4){animation-delay:-.36s}.ttsrv-wave i:nth-child(5){animation-delay:-.18s}'
        + '@keyframes ttsrv-wave{0%,to{transform:scaleY(1)}50%{transform:scaleY(.4)}}'
        + '@media (prefers-reduced-motion:reduce){.ttsrv-wave i{animation:none}}'
      document.head.appendChild(style)
    }
    let markedBtn = null
    let hostPlaying = false
    let localPlayingUntil = 0
    let playingWatch = null
    const speakerPlaying = () => hostPlaying || Date.now() < localPlayingUntil
    const onSpeakerClick = (e) => {
      e.preventDefault()
      e.stopPropagation()
      pendingPlay.length = 0
      void call('stop', {}).catch(() => { })
      syncSpeaker(false)
    }
    function syncSpeaker(playing) {
      const buttons = document.querySelectorAll('button[data-read-aloud]')
      const target = playing && buttons.length > 0 ? buttons[buttons.length - 1] : null
      if (markedBtn && (!playing || markedBtn !== target)) {
        markedBtn.removeEventListener('click', onSpeakerClick, true)
        if (markedBtn.isConnected) {
          markedBtn.setAttribute('data-read-aloud', 'idle')
          markedBtn.classList.remove('ttsrv-playing')
          if (markedBtn.__ttsrvSaved !== undefined) markedBtn.innerHTML = markedBtn.__ttsrvSaved
        }
        markedBtn = null
      }
      if (target && target !== markedBtn && !markedBtn) {
        target.__ttsrvSaved = target.innerHTML
        target.setAttribute('data-read-aloud', 'playing')
        target.classList.add('ttsrv-playing')
        target.innerHTML = '<span class="_29jyUq_playing ttsrv-wave" aria-hidden="true"><i></i><i></i><i></i><i></i><i></i></span>'
        target.addEventListener('click', onSpeakerClick, true)
        markedBtn = target
      }
    }
    const watchPlaying = () => {
      if (playingWatch || !hostPlaying) return
      playingWatch = setInterval(async () => {
        try {
          const s = await call('auto-read?state=1')
          hostPlaying = s.playing === true
          syncSpeaker(speakerPlaying())
          if (!hostPlaying && playingWatch) { clearInterval(playingWatch); playingWatch = null }
        } catch { /* watchdog never throws */ }
      }, 2000)
    }
    function startAutoLoop() {
      if (autoLoopStarted) return
      autoLoopStarted = true
      const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
      const holdWithTimeout = async (ms) => {
        const holder = new AbortController()
        const killer = setTimeout(() => holder.abort(), ms)
        try {
          return await call(`auto-read?since=${autoLatest}&wait=1&ack=${ackN}`, undefined, holder.signal)
        } finally { clearTimeout(killer) }
      }
      const loop = async () => {
        for (;;) {
          try {
            if (autoLatest === 0) {
              // First cycle of a fresh page: pick up the whole undelivered
              // backlog — replies synthesized while no page was listening are
              // read on connect, not dropped.
              const base = await call('auto-read?since=0')
              autoLatest = base.latest
              autoPlayback = base.playback === 'host' ? 'host' : 'client'
              for (const item of base.items ?? []) if (!playedN.has(item.n)) pendingPlay.push(item)
              hostPlaying = base.playing === true
              drainPending(autoPlayback === 'client' ? audioCtx() : null)
              syncSpeaker(speakerPlaying())
              watchPlaying()
              report(`baseline latest=${autoLatest} playback=${autoPlayback} replay=${base.items?.length ?? 0}`)
            }
            autoLastPollAt = Date.now()
            const started = Date.now()
            const data = await holdWithTimeout(30000)
            autoLatest = data.latest
            if (data.playback) autoPlayback = data.playback === 'host' ? 'host' : 'client'
            autoLastPollAt = Date.now()
            const actx = audioCtx()
            report(`fetch ok items=${data.items?.length ?? 0} latest=${autoLatest} actx=${actx ? actx.state : 'null'}`)
            for (const item of data.items ?? []) if (!playedN.has(item.n)) pendingPlay.push(item)
            hostPlaying = data.playing === true
            drainPending(autoPlayback === 'client' ? actx : null)
            syncSpeaker(speakerPlaying())
            watchPlaying()
            // Old host: wait param ignored, response returns immediately — pace the loop.
            const spent = Date.now() - started
            if (spent < 300) await sleep(300 - spent)
          } catch {
            report('fetch error, retry in 1s')
            await sleep(1000)
          }
        }
      }
      void loop()
      // Watchdog: an async loop that died silently must not stay dead — the
      // only symptom is "never reads again" until the page is refreshed.
      if (!autoWatchdog) {
        autoWatchdog = setInterval(() => {
          if (Date.now() - autoLastPollAt > 60000) {
            report(`watchdog: loop stalled ${Math.round((Date.now() - autoLastPollAt) / 1000)}s, restarting`)
            autoLoopStarted = false
            startAutoLoop()
          }
        }, 30000)
      }
    }

    async function call(path, body, signal) {
      const response = await fetch(`${BASE}/${path}`, {
        method: body === undefined ? 'GET' : 'POST',
        headers: body === undefined ? undefined : { 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal,
      })
      const payload = await response.json().catch(() => ({ error: `HTTP ${response.status}` }))
      if (!response.ok) throw new Error(payload.error || `HTTP ${response.status}`)
      return payload
    }

    /** Batched client-side lifecycle reporting into the host debug log. */
    const reportBuf = []
    let reportTimer = null
    function report(...parts) {
      reportBuf.push(parts.join(' '))
      clearTimeout(reportTimer)
      reportTimer = setTimeout(() => {
        if (reportBuf.length === 0) return
        const lines = reportBuf.splice(0)
        void call('client-log', { lines }).catch(() => { })
      }, 1000)
    }

    /** Shared compact styles; theme colors come from the host tokens where possible. */
    const css = {
      page: { padding: '16px', overflow: 'auto', height: '100%', boxSizing: 'border-box', fontFamily: 'inherit', fontSize: 14, lineHeight: 1.5 },
      header: { display: 'flex', alignItems: 'center', gap: 10, marginBottom: 14, minHeight: 32 },
      title: { margin: 0, fontSize: 17, fontWeight: 600 },
      back: { border: '1px solid var(--dsh-border, #8886)', borderRadius: 8, padding: '2px 10px', background: 'transparent', color: 'inherit', cursor: 'pointer', fontSize: 16 },
      section: { border: '1px solid var(--dsh-border, #8884)', borderRadius: 10, padding: 12, marginBottom: 12 },
      card: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, border: '1px solid var(--dsh-border, #8884)', borderRadius: 10, padding: '12px 14px', marginBottom: 10, cursor: 'pointer' },
      h2: { margin: '0 0 8px', fontSize: 15, fontWeight: 600 },
      row: { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', marginBottom: 8 },
      btn: { border: '1px solid var(--dsh-border, #8886)', borderRadius: 8, padding: '4px 10px', background: 'transparent', color: 'inherit', cursor: 'pointer' },
      primary: { background: 'var(--dsh-primary, #4d6bfe)', borderColor: 'transparent', color: '#fff' },
      danger: { color: '#d4453f', borderColor: '#d4453f66' },
      input: { border: '1px solid var(--dsh-border, #8886)', borderRadius: 8, padding: '4px 8px', background: 'transparent', color: 'inherit', minWidth: 0 },
      text: { width: '100%', boxSizing: 'border-box', minHeight: 72, fontFamily: 'monospace', fontSize: 12 },
      muted: { opacity: 0.65, fontSize: 12 },
      pill: { borderRadius: 999, padding: '1px 8px', fontSize: 12, border: '1px solid var(--dsh-border, #8884)' },
      ok: { color: '#2e9e5b' },
      bad: { color: '#d4453f' },
      engine: { border: '1px solid var(--dsh-border, #8884)', borderRadius: 10, padding: 10, marginBottom: 8, cursor: 'pointer' },
      engineActive: { borderColor: 'var(--dsh-primary, #4d6bfe)' },
      varRow: { display: 'flex', gap: 6, alignItems: 'center', marginBottom: 6, flexWrap: 'wrap' },
      audio: { width: '100%', marginTop: 8 },
      arrow: { opacity: 0.5 },
    }

    /** One theme-styled entry card with a right-aligned hint. */
    function NavCard({ title, hint, onClick }) {
      return h('div', { style: css.card, onClick }, [
        h('span', { style: { fontWeight: 600 } }, title),
        h('span', { style: css.muted }, [hint, ' ', h('span', { style: css.arrow }, '›')]),
      ])
    }

    /** Autoplay after a user gesture is best-effort; controls stay visible. */
    function AudioPlayer({ src }) {
      const ref = React.useRef(null)
      React.useEffect(() => {
        const el = ref.current
        if (el) void el.play().catch(() => { })
      }, [src])
      return h('audio', { ref, src, controls: true, style: css.audio })
    }

    /** Favorites persist per engine in localStorage; missing storage degrades to none. */
    function loadFavs(engineId) {
      try { return JSON.parse(localStorage.getItem(`ttsrv-fav-${engineId}`)) ?? [] } catch { return [] }
    }
    function saveFavs(engineId, favs) {
      try { localStorage.setItem(`ttsrv-fav-${engineId}`, JSON.stringify(favs)) } catch { }
    }

    /** Replacement rules are stored as a JSON array in settings; a bad value degrades to none. */
    function parseRules(raw) {
      try {
        const parsed = JSON.parse(String(raw ?? '[]'))
        return Array.isArray(parsed) ? parsed : []
      } catch { return [] }
    }

    /** Regex metacharacters — their presence marks a rule as regex-authored. */
    const RULE_META = /[\\^$.+?[\]{}()|*]/

    /** Parse rule text in the formats other apps actually export — nothing
     * invented here:
     * - JSON arrays: Legado 替换净化 / tts-server-android ReplaceRule
     *   ({pattern,replacement,isRegex,isEnabled,…} or generic {match,replace}),
     *   or [pattern, replacement] pairs; isRegex respected, disabled rules and
     *   Legado `@js:` script rules skipped — a JS body cannot be a plain
     *   replacement
     * - Legado 阅读替换: `正则##替换`（## 后可为空 = 不读）
     * - ag2s TTS 纠正词典: `词=读法` / `r:"正则"=读法` / `#` 注释行
     * - Excel/表格导出：Tab 或单逗号分隔的两列
     * - Lines without any separator: skipped, never guessed
     * regexFlag forces regex on tab/comma rows; ## and r:""= are always
     * regex. Throws on broken JSON. */
    function parseRulesText(text, regexFlag) {
      const t = String(text ?? '').trim()
      if (t === '') return []
      if (t.startsWith('[') || t.startsWith('{')) {
        const parsed = JSON.parse(t)
        const list = Array.isArray(parsed) ? parsed : [parsed]
        const out = []
        for (const row of list) {
          if (Array.isArray(row)) {
            const from = String(row[0] ?? '').trim()
            if (from !== '') out.push({ from, to: String(row[1] ?? '').trim(), re: true })
            continue
          }
          const from = String(row?.pattern ?? row?.match ?? '').trim()
          if (from === '') continue
          // 替换文不 trim：分段规则靠替换里的换行断句（$1\n），trailing 空白可能是有意的
          const to = String(row?.replacement ?? row?.replace ?? '').replace(/\r/g, '')
          if (/^@js:/i.test(to)) continue
          if (row?.isEnabled === false) continue
          const re = row?.isRegex !== undefined ? Boolean(row.isRegex) : true
          out.push({ from, to, re })
        }
        return out
      }
      const rows = []
      for (const line of t.split('\n')) {
        const s = line.trim()
        if (s === '' || s.startsWith('#')) continue // ag2s 词典注释
        if (s.includes('##')) {
          const parts = s.split('##')
          const from = parts[0].trim()
          if (from !== '') rows.push({ from, to: (parts[1] ?? '').trim(), re: true })
          continue
        }
        const lex = s.match(/^r:"([\s\S]*?)"=(.*)$/) // ag2s 正则词典行
        if (lex) {
          const from = lex[1].trim()
          if (from !== '') rows.push({ from, to: lex[2].trim(), re: true })
          continue
        }
        if (s.includes('\t')) {
          const parts = s.split('\t')
          const from = parts[0].trim()
          if (from !== '') rows.push({ from, to: parts.slice(1).join(' ').trim(), re: regexFlag || RULE_META.test(from) })
          continue
        }
        const commas = s.split(',')
        if (commas.length === 2) {
          const from = commas[0].trim()
          if (from !== '') rows.push({ from, to: commas[1].trim(), re: regexFlag || RULE_META.test(from) })
        }
        if (s.includes('=') && !s.includes('=>')) { // ag2s 普通词典行：词=读法（字面匹配）
          const at = s.indexOf('=')
          const from = s.slice(0, at).trim()
          if (from !== '') rows.push({ from, to: s.slice(at + 1).trim(), re: false })
        }
        // Lines without any recognized separator are skipped, not guessed:
        // an implicit "match = drop" would look like a misconfigured rule.
      }
      return rows
    }

    function App() {
      const [view, setView] = React.useState({ name: 'home' })
      const [state, setState] = React.useState(null)
      const [vars, setVars] = React.useState(null)
      const [varDrafts, setVarDrafts] = React.useState({})
      const [importPath, setImportPath] = React.useState('')
      const [importText, setImportText] = React.useState('')
      const [testText, setTestText] = React.useState('你好，这是语音引擎的试听测试。')
      const [testVoice, setTestVoice] = React.useState('')
      const [audioUrl, setAudioUrl] = React.useState(null)
      const [busy, setBusy] = React.useState('')
      const [error, setError] = React.useState('')
      const [notice, setNotice] = React.useState('')
      const [favs, setFavs] = React.useState([])
      const [voiceQuery, setVoiceQuery] = React.useState('')
      const [chimeOn, setChimeOn] = React.useState(chimeEnabled)
      const [prefsDraft, setPrefsDraft] = React.useState({})
      const [rulesDraft, setRulesDraft] = React.useState(null)
      const [rulesOpen, setRulesOpen] = React.useState(false)
      const [localOpen, setLocalOpen] = React.useState(false)
      const [networkOpen, setNetworkOpen] = React.useState(false)
      const [batchOpen, setBatchOpen] = React.useState(false)
      const [batchText, setBatchText] = React.useState('')
      const [creatorDrafts, setCreatorDrafts] = React.useState({})
      const [batchRegex, setBatchRegex] = React.useState(false)
      const [customChime, setCustomChime] = React.useState(false)
      const noticeTimer = React.useRef(null)
      const errorTimer = React.useRef(null)

      const flash = (message) => {
        setNotice(message)
        clearTimeout(noticeTimer.current)
        noticeTimer.current = setTimeout(() => setNotice(''), 4000)
      }
      const fail = (message) => {
        setError(message)
        clearTimeout(errorTimer.current)
        errorTimer.current = setTimeout(() => setError(''), 10000)
      }
      React.useEffect(() => () => { clearTimeout(noticeTimer.current); clearTimeout(errorTimer.current) }, [])

      const refresh = React.useCallback(async () => {
        try {
          const next = await call('state')
          setState(next)
          setError('')
        } catch (e) { setError(String(e.message || e)) }
      }, [])
      React.useEffect(() => {
        void refresh()
        const timer = setInterval(() => { void refresh() }, 5000)
        return () => clearInterval(timer)
      }, [refresh])

      // The turn watcher is a module-level loop started at plugin load — it
      // must run even while this panel view is not mounted (that was the
      // silent-chime bug: a React effect only lives while the view renders).
      React.useEffect(() => { startChimeLoop() }, [])
      React.useEffect(() => { startAutoLoop() }, [])

      const toggleChime = () => {
        const next = !chimeOn
        setChimeOn(next)
        localStorage.setItem('ttsrv-chime', next ? 'on' : 'off')
        if (next) playChime()
      }

      const setPrefs = (patch) => run('保存偏好', () => call('settings', patch)).then(() => setPrefsDraft({ }))

      React.useEffect(() => {
        let alive = true
        void (async () => {
          const bytes = await fetchChime()
          if (!alive || !bytes) return
          setCustomChime(true)
          try { chimeBuf.current = await audioCtx().decodeAudioData(bytes.buffer.slice(0)) } catch { chimeBuf.current = null }
        })()
        return () => { alive = false }
      }, [])

      const uploadChime = async (file) => {
        if (!file) return
        const b64 = await new Promise((resolve, reject) => {
          const reader = new FileReader()
          reader.onload = () => resolve(String(reader.result).slice(String(reader.result).indexOf(',') + 1))
          reader.onerror = () => reject(reader.error)
          reader.readAsDataURL(file)
        })
        if (b64.length > 2800000) { fail('提示音音频超过 2MB'); return }
        await run('上传提示音', () => call('set-chime', { data: b64 }))
        chimeBuf.current = null
        const bytes = await fetchChime()
        if (bytes) {
          try {
            chimeBuf.current = await audioCtx().decodeAudioData(bytes.buffer.slice(0))
            setCustomChime(true)
          } catch { fail('浏览器解不了这个音频格式') }
        }
      }

      const clearChime = () => run('清除提示音', () => call('set-chime', { clear: true })).then(() => {
        chimeBuf.current = null
        setCustomChime(false)
      })

      const run = async (label, fn) => {
        setBusy(label); setError(''); setNotice('')
        try {
          const result = await fn()
          if (result && result.activeId !== undefined) setState(result)
          else await refresh()
          flash(`${label} 完成`)
        } catch (e) { fail(`${label} 失败: ${e.message || e}`) }
        setBusy('')
      }

      const openEngine = async (engineId) => {
        setView({ name: 'engine', engineId })
        setVars(null)
        setVarDrafts({})
        try {
          const data = await call(`vars?engineId=${encodeURIComponent(engineId)}`)
          setVars(data)
        } catch (e) { setError(String(e.message || e)) }
      }

      const openVoices = () => {
        setView({ name: 'voices' })
        setVoiceQuery('')
        setFavs(state?.facts ? loadFavs(state.facts.id) : [])
      }

      const toggleFav = (voiceId) => {
        if (!state?.facts) return
        const next = favs.includes(voiceId) ? favs.filter(id => id !== voiceId) : [...favs, voiceId]
        setFavs(next)
        saveFavs(state.facts.id, next)
      }

      /** Accept a style id or a display name; always send the display name. */
      const voiceNameOf = (value) => state?.facts?.voices?.find(v => v.id === value || v.name === value)?.name ?? value

      const setVoice = async (voice) => {
        await run('切换音色', () => call('set-voice', { voice: voiceNameOf(voice) }))
      }

      const editAlias = (v) => {
        const current = (state.facts?.voices ?? []).find(x => x.id === v.id)?.name
        const input = prompt(`给「${current}」起个显示名（清空则恢复原名）：`, v.name === v.id ? '' : v.name)
        if (input === null) return
        void run(input.trim() === '' ? '清除别名' : '改别名', () => call('set-alias', { voiceId: v.id, alias: input.trim() }))
      }

      const refreshVoices = () => run('刷新音色列表', () => call('refresh-voices', {}))

      // ---- Voice creators: one entry row per capability the engine declares
      // (EditorJS.<action> hook). Adding a new kind of voice = adding a row
      // definition here plus the engine hook; the renderer stays generic. ----
      const voiceCreators = [
        {
          id: 'clone',
          action: 'cloneVoices',
          button: '克隆',
          busy: '克隆音色',
          fields: [
            { key: 'url', placeholder: '音频 URL（10~20 秒，克隆成音色）', flex: 1 },
            { key: 'name', placeholder: '音色名', width: 110 },
          ],
          build: f => ({ url: f.url.trim(), name: f.name.trim(), dedupeKey: f.url.trim() }),
        },
        {
          id: 'design',
          action: 'designVoices',
          button: '设计',
          busy: '设计音色',
          fields: [
            { key: 'description', placeholder: '音色描述（如：五十多岁的中年男性，嗓音略带沙哑，语速缓慢而沉稳）', flex: 1 },
            { key: 'name', placeholder: '音色名', width: 110 },
          ],
          build: f => ({ description: f.description.trim(), name: f.name.trim() }),
        },
      ]
      const creatorDraft = (creatorId, key) => creatorDrafts[`${creatorId}:${key}`] ?? ''
      const setCreatorDraft = (creatorId, key, value) => setCreatorDrafts(d => ({ ...d, [`${creatorId}:${key}`]: value }))
      const createVoiceAction = async (def) => {
        setBusy(def.busy); setError('')
        try {
          const fields = {}
          def.fields.forEach(f => { fields[f.key] = creatorDraft(def.id, f.key) })
          await call('voice-create', { action: def.action, requests: [def.build(fields)] })
          setCreatorDrafts(d => {
            const next = { ...d }
            def.fields.forEach(f => { delete next[`${def.id}:${f.key}`] })
            return next
          })
          await refresh()
        } catch (e) { fail(`${def.button}失败: ${e.message || e}`) }
        setBusy('')
      }

      const auditionVoice = async (voice) => {
        setBusy('试听'); setError('')
        try {
          const out = await call('test', { text: '你好，这是这个音色的试听。', voice: voiceNameOf(voice), hostPlay: autoPlayback === 'host' })
          if (audioUrl) URL.revokeObjectURL(audioUrl)
          setAudioUrl(null)
          if (!out.hostPlayed) playChain = playChain.then(() => decodeAndPlay(out.wavBase64, audioCtx())).catch(() => { })
        } catch (e) { fail(`试听失败: ${e.message || e}`) }
        setBusy('')
      }

      /** Voice of the currently configured read-aloud preference, as an exact
       * display name — configure() only accepts names from provider.info.voices. */
      const currentVoiceId = state?.voiceName ?? state?.voice
      const currentVoice = state?.facts?.voices?.find(v => v.name === currentVoiceId)

      const saveVars = async (engineId) => {
        const set = {}
        for (const [key, value] of Object.entries(varDrafts)) if (value !== '') set[key] = value
        if (Object.keys(set).length === 0) { flash('没有要保存的修改'); return }
        await run('保存变量', () => call('set-vars', { engineId, set }))
        setVarDrafts({})
        await openEngine(engineId)
      }

      const test = async () => {
        setBusy('试听'); setError('')
        try {
          const out = await call('test', { text: testText, voice: testVoice || undefined, hostPlay: autoPlayback === 'host' })
          if (audioUrl) URL.revokeObjectURL(audioUrl)
          setAudioUrl(null)
          if (!out.hostPlayed) playChain = playChain.then(() => decodeAndPlay(out.wavBase64, audioCtx())).catch(() => { })
        } catch (e) { fail(`试听失败: ${e.message || e}`) }
        setBusy('')
      }

      if (!state) return h('div', { style: css.page }, error || '载入中…')

      const facts = state.facts
      const avail = state.availability
      const active = state.engines.find(engine => engine.active)
      const viewed = view.name === 'engine' ? state.engines.find(engine => engine.id === view.engineId) : null

      const TITLES = { home: 'TTS 引擎', engines: '引擎库', engine: viewed ? viewed.name : '引擎详情', import: '导入引擎', test: '试听', voices: '选择音色' }

      const header = h('div', { key: 'header', style: css.header }, [
        view.name !== 'home' && h('button', { style: css.back, onClick: () => setView({ name: view.name === 'engine' ? 'engines' : 'home' }) }, '‹'),
        h('h2', { style: css.title }, TITLES[view.name] ?? 'TTS 引擎'),
      ])

      const feedback = [
        error && h('div', { key: 'err', style: { ...css.section, color: '#d4453f' } }, error),
        notice && h('div', { key: 'ok', style: { ...css.section, color: '#2e9e5b' } }, notice),
      ]

      const statusCard = (compact) => h('div', { style: css.section }, [
        h('div', { style: css.row }, [
          facts
            ? h('strong', null, facts.name)
            : h('span', { style: css.bad }, '引擎未就绪'),
          facts && h('span', { style: css.pill }, `${facts.voices.length} 音色 · ${facts.sampleRate}Hz`),
          h('span', { style: css.pill }, state.audioFormat === 'auto' ? '格式 auto' : '格式 pcm'),
        ]),
        avail && avail.phase !== 'ready' && h('div', { style: css.bad }, avail.message || avail.phase),
        facts && facts.missingVars.length > 0 && h('div', { style: css.bad }, `缺变量: ${facts.missingVars.join(', ')}`),
        !compact && h('div', { style: css.muted }, `引擎库: ${state.storeDir}`),
      ])

      // ---- Home: status, current voice, three entries ----
      const home = [
        statusCard(false),
        state.runtimeStats && h('div', { key: 'runtime', style: css.section }, [
          h('div', { style: css.h2 }, '运行状态'),
          h('div', { style: css.row }, [
            h('span', { style: css.muted }, '朗读队列'),
            h('span', null, `${state.queue?.autoDepth ?? 0} 段在队 · ${state.queue?.autoJobs ?? 0} 个合成中`),
          ]),
          ...(() => {
            const s = state.runtimeStats
            const total = s.cacheHits + s.cacheMisses
            const rate = total > 0 ? Math.round(s.cacheHits / total * 100) : 0
            return [
              h('div', { key: 'cache', style: css.row }, [
                h('span', { style: css.muted }, '合成缓存'),
                h('span', null, `命中 ${s.cacheHits}/${total}（${rate}%）· 内存 ${s.cacheMemory} · 磁盘 ${s.cacheDisk}`),
              ]),
              s.failStreak > 0 && h('div', { key: 'streak', style: css.bad }, `连续合成失败 ${s.failStreak} 次`),
              s.lastFallback && h('div', { key: 'fallback', style: css.muted }, `引擎已自动切换: ${s.lastFallback.from} → ${s.lastFallback.to}`),
            ]
          })(),
        ]),
        h('div', {
          key: 'voice-card',
          style: css.card,
          onClick: openVoices,
        }, [
          h('span', { style: { fontWeight: 600 } }, '朗读音色'),
          h('span', { style: css.muted }, [
            currentVoice ? currentVoice.name : (state.voiceName ?? state.voice ?? '默认第一个音色'),
            ' ',
            h('span', { style: css.arrow }, '›'),
          ]),
        ]),
        state.facts && state.facts.voices.length > 0 && h('div', { key: 'fav-chips', style: css.section }, [
          h('div', { style: { ...css.muted, marginBottom: 6 } }, '常用音色（在「选择音色」里标 ★）'),
          loadFavs(state.facts.id).length === 0 && h('div', { style: css.muted }, '还没有收藏'),
          h('div', { style: css.row }, loadFavs(state.facts.id).map(id => {
            const v = state.facts.voices.find(x => x.id === id)
            if (!v) return null
            const isCurrent = currentVoice?.id === id
            return h('button', {
              key: id,
              style: { ...css.btn, ...(isCurrent ? css.primary : {}) },
              onClick: () => setVoice(id),
            }, (isCurrent ? '● ' : '') + v.name.split(' ')[0] + (isCurrent ? '（当前）' : ''))
          })),
        ]),
        h(NavCard, {
          key: 'nav-engines',
          title: '引擎库',
          hint: `${state.engines.length} 个已导入 · 活动：${active ? active.name : '无'}`,
          onClick: () => setView({ name: 'engines' }),
        }),
        h(NavCard, { key: 'nav-test', title: '试听', hint: '选音色合成一句并播放', onClick: () => setView({ name: 'test' }) }),
        h(NavCard, {
          key: 'nav-prefs',
          title: '朗读偏好',
          hint: `语速 ${(state.settings?.speed ?? 1).toFixed(2)} · 音量 ${(state.settings?.gain ?? 1).toFixed(2)} · 自动朗读${state.settings?.autoRead ? '开' : '关'} · 提示音${chimeOn ? '开' : '关'}`,
          onClick: () => setView({ name: 'prefs' }),
        }),
        h(NavCard, { key: 'nav-import', title: '导入引擎', hint: '从文件路径或粘贴内容', onClick: () => setView({ name: 'import' }) }),
      ]

      // ---- Voice picker: search, favorite, audition, set as read-aloud voice ----
      const matches = (v) => {
        const q = voiceQuery.trim().toLowerCase()
        if (q === '') return true
        return v.name.toLowerCase().includes(q) || v.id.toLowerCase().includes(q)
      }
      const voicesView = h('div', { key: 'voices', style: css.section }, [
        !state.selectedMatches && h('div', { style: { ...css.bad, marginBottom: 8 } }, '当前合成的不是本插件的 provider，切换可能不生效'),
        h('input', {
          key: 'search',
          style: { ...css.input, width: '100%', boxSizing: 'border-box', marginBottom: 8 },
          placeholder: `搜索 ${state.facts?.voices?.length ?? 0} 个音色（名字或 id）…`,
          value: voiceQuery,
          onChange: e => setVoiceQuery(e.target.value),
        }),
        ...voiceCreators
          .filter(def => state.facts?.capabilities?.[def.action])
          .map(def => h('div', { key: def.id, style: css.row }, [
            ...def.fields.map(f => h('input', {
              key: `${def.id}-${f.key}`,
              style: { ...css.input, ...(f.flex ? { flex: f.flex, minWidth: 0 } : {}), ...(f.width ? { width: f.width } : {}) },
              placeholder: f.placeholder,
              value: creatorDraft(def.id, f.key),
              onChange: e => setCreatorDraft(def.id, f.key, e.target.value),
            })),
            h('button', {
              style: css.btn,
              disabled: busy !== '' || def.fields.some(f => creatorDraft(def.id, f.key).trim() === '') || (def.id === 'clone' && creatorDraft(def.id, 'url').trim() === ''),
              onClick: () => createVoiceAction(def),
            }, busy === def.busy ? `${def.button}中…` : def.button),
          ])),
        h('div', { key: 'tools', style: css.row }, [
          h('button', { style: css.btn, disabled: busy !== '', onClick: refreshVoices, title: '清掉缓存的音色列表并重新向服务拉取' }, busy === '刷新音色列表' ? '刷新中…' : '⟳ 刷新音色列表'),
          h('span', { style: css.muted }, '✎ 可给音色起显示名'),
        ]),
        favs.length > 0 && h('div', { key: 'favs', style: css.row }, [
          h('span', { style: css.muted }, '★'),
          ...favs.map(id => {
            const v = state.facts?.voices?.find(x => x.id === id)
            if (!v) return null
            const isCurrent = currentVoice?.id === id
            return h('button', {
              key: id,
              style: { ...css.btn, ...(isCurrent ? css.primary : {}) },
              onClick: () => setVoice(id),
            }, (isCurrent ? '● ' : '') + v.name.split(' ')[0])
          }),
        ]),
        h('div', { key: 'list', style: { maxHeight: 420, overflow: 'auto' } }, [
          ...(state.facts?.voices ?? []).filter(matches).map(v => {
            const isCurrent = currentVoice?.id === v.id
            const isFav = favs.includes(v.id)
            return h('div', { key: v.id, style: { ...css.varRow, borderTop: '1px solid var(--dsh-border, #8884)', paddingTop: 6 } }, [
              h('button', {
                style: { ...css.btn, border: 'none', cursor: 'pointer' },
                title: isFav ? '取消收藏' : '收藏',
                onClick: () => toggleFav(v.id),
              }, isFav ? '★' : '☆'),
              h('span', {
                style: { flex: 1, minWidth: 0, cursor: 'pointer', ...(isCurrent ? css.ok : {}) },
                onClick: () => setVoice(v.name),
                title: v.id,
              }, (isCurrent ? '● ' : '') + v.name),
              h('button', { style: { ...css.btn, border: 'none', cursor: 'pointer' }, title: '改显示名', onClick: () => editAlias(v) }, '✎'),
              h('button', { style: css.btn, disabled: busy !== '', onClick: () => auditionVoice(v.id) }, busy === '试听' ? '…' : '▶'),
              h('button', { style: { ...css.btn, ...(isCurrent ? css.primary : {}) }, disabled: isCurrent, onClick: () => setVoice(v.name) }, isCurrent ? '当前' : '设为当前'),
            ])
          }),
        ]),
        h('div', { key: 'player', style: { marginTop: 10, borderTop: '1px solid var(--dsh-border, #8884)', paddingTop: 10 } }, [
          h('div', { style: css.muted }, busy === '试听' ? '合成中…' : (audioUrl ? '试听播放（点 ▶ 可重新合成）' : '点每行 ▶ 试听这个音色')),
          audioUrl && h(AudioPlayer, { key: audioUrl, src: audioUrl }),
        ]),
      ])

      // ---- Engine library: grouped into local vs network, tap a row for detail ----
      const engineRow = engine => h('div', {
        key: engine.id,
        style: { ...css.engine, ...(engine.active ? css.engineActive : {}) },
        onClick: () => openEngine(engine.id),
      }, [
        h('div', { style: css.row }, [
          h('strong', null, engine.name),
          engine.active ? h('span', { style: { ...css.pill, ...css.ok } }, '活动') : null,
          engine.pluginId ? h('span', { style: css.muted }, engine.pluginId) : null,
          h('span', { style: css.arrow }, '›'),
        ]),
        engine.missingVars.length > 0
          ? h('div', { style: css.bad }, `缺变量: ${engine.missingVars.join(', ')}`)
          : h('div', { style: css.muted }, `来源: ${engine.source}`),
      ])

      const engineGroup = (key, title, hint, list, open, setOpen) => h('div', { key, style: css.section }, [
        h('div', { style: { ...css.row, cursor: 'pointer', marginBottom: open ? 8 : 0 }, onClick: () => setOpen(o => !o) }, [
          h('strong', null, title),
          h('span', { style: css.pill }, `${list.length} 个`),
          h('span', { style: css.arrow, marginLeft: 'auto' }, open ? '▾' : '▸'),
        ]),
        !open && hint ? h('div', { style: css.muted }, hint) : null,
        open && (list.length === 0
          ? h('div', { style: css.muted }, '暂无')
          : h('div', null, list.map(engineRow))),
      ])

      const localEngines = state.engines.filter(engine => engine.kind === 'local')
      const networkEngines = state.engines.filter(engine => engine.kind !== 'local')
      const engines = [
        state.engines.length === 0 && h('div', { key: 'empty', style: css.muted }, '还没有引擎，去「导入引擎」加一个 TTS Server 插件文件。'),
        state.engines.length > 0 && engineGroup('local-group', '本地引擎', '本机自托管服务（127.0.0.1），点开查看', localEngines, localOpen, setLocalOpen),
        state.engines.length > 0 && engineGroup('network-group', '网络引擎', '云端 API，需要填 key / cookie，点开查看', networkEngines, networkOpen, setNetworkOpen),
      ]

      // ---- Engine detail: variables and actions for one engine ----
      const engineDetail = viewed && [
        h('div', { key: 'info', style: css.section }, [
          h('div', { style: css.row }, [
            h('strong', null, viewed.name),
            viewed.active ? h('span', { style: { ...css.pill, ...css.ok } }, '活动') : null,
            viewed.pluginId ? h('span', { style: css.muted }, viewed.pluginId) : null,
          ]),
          viewed.missingVars.length > 0
            ? h('div', { style: css.bad }, `缺变量: ${viewed.missingVars.join(', ')}`)
            : h('div', { style: { ...css.muted, ...css.ok } }, '必填变量齐全'),
          h('div', { style: css.muted }, `来源: ${viewed.source}`),
          h('div', { style: css.row }, [
            !viewed.active && h('button', { style: { ...css.btn, ...css.primary }, disabled: busy !== '', onClick: () => run('切换引擎', () => call('select', { engineId: viewed.id })) }, '设为活动引擎'),
            h('button', { style: css.btn, disabled: busy !== '', onClick: () => { if (confirm(`删除引擎「${viewed.name}」？`)) run('删除', () => call('remove', { engineId: viewed.id })).then(() => setView({ name: 'engines' })) } }, '删除'),
          ]),
        ]),
        h('div', { key: 'vars', style: css.section }, [
          h('h2', { style: css.h2 }, '变量'),
          !vars && h('div', { style: css.muted }, '载入中…'),
          vars && vars.engineId === viewed.id && h('div', null, [
            ...vars.variables.map(row => h('div', { key: row.key, style: css.varRow }, [
              h('label', { style: { minWidth: 90 } }, row.label),
              row.required === true ? h('span', { style: { ...css.pill, ...css.bad } }, '必填')
                : row.required === false ? h('span', { style: css.pill }, '可选') : null,
              h('span', { style: { ...css.muted, fontFamily: 'monospace' } }, row.preview),
              row.binding && h('span', { style: css.pill }, row.binding),
              h('input', {
                style: { ...css.input, flex: 1 },
                placeholder: row.set ? '留空保持不变' : (row.defaultValue ? `默认 ${row.defaultValue}` : '填入值…'),
                value: varDrafts[row.key] ?? '',
                onChange: e => setVarDrafts(d => ({ ...d, [row.key]: e.target.value })),
              }),
              row.loginUrl && h('a', { href: row.loginUrl, target: '_blank', rel: 'noreferrer', style: css.muted }, '登录页'),
            ])),
            vars.variables.length === 0 && h('div', { style: css.muted }, '这个引擎没有声明任何变量。'),
            h('div', { style: css.row }, [
              h('button', { style: { ...css.btn, ...css.primary }, disabled: busy !== '', onClick: () => saveVars(viewed.id) }, '保存变量（活动引擎会热重载）'),
            ]),
          ]),
        ]),
      ]

      // ---- Import ----
      const importView = h('div', { key: 'import', style: css.section }, [
        h('h2', { style: css.h2 }, '从文件路径导入'),
        h('div', { style: css.row }, [
          h('input', {
            style: { ...css.input, flex: 1 },
            placeholder: 'TTS Server 插件文件路径（JSON 导出包或 .js 脚本）',
            value: importPath,
            onChange: e => setImportPath(e.target.value),
          }),
          h('button', {
            style: { ...css.btn, ...css.primary },
            disabled: busy !== '' || importPath.trim() === '',
            onClick: () => { setImportPath(''); return run('导入', () => call('import', { path: importPath.trim() })).then(() => setView({ name: 'engines' })) },
          }, '导入'),
        ]),
        h('h2', { style: css.h2 }, '从粘贴内容导入'),
        h('textarea', { style: css.text, placeholder: '粘贴插件 JSON / .js 内容…', value: importText, onChange: e => setImportText(e.target.value) }),
        h('div', { style: css.row }, [
          h('button', {
            style: { ...css.btn, ...css.primary },
            disabled: busy !== '' || importText.trim() === '',
            onClick: () => { setImportText(''); return run('导入', () => call('import', { text: importText })).then(() => setView({ name: 'engines' })) },
          }, '导入'),
        ]),
      ])

      // ---- Test listen ----
      const testView = h('div', { key: 'test', style: css.section }, [
        statusCard(true),
        h('div', { key: 'cur', style: css.row }, [
          h('span', { style: css.muted }, '朗读音色'),
          h('span', null, currentVoice ? currentVoice.name : (state.voiceName ?? state.voice ?? '默认第一个音色')),
          h('button', { style: css.btn, onClick: openVoices }, '更换'),
        ]),
        h('div', { key: 'voice', style: css.row }, [
          h('label', null, '试听音色'),
          h('select', { style: { ...css.input, flex: 1 }, value: testVoice, onChange: e => setTestVoice(e.target.value) }, [
            h('option', { value: '' }, '用当前朗读音色'),
            ...(state.facts?.voices ?? []).map(v => h('option', { key: v.id, value: v.id }, v.name)),
          ]),
        ]),
        h('textarea', { key: 'text', style: { ...css.text, minHeight: 48 }, value: testText, onChange: e => setTestText(e.target.value) }),
        h('div', { key: 'go', style: css.row }, [
          h('button', { style: { ...css.btn, ...css.primary }, disabled: busy !== '' || !active, onClick: test }, busy === '试听' ? '合成中…' : '合成并播放'),
        ]),
        audioUrl && h(AudioPlayer, { key: audioUrl, src: audioUrl }),
      ])

      // ---- Reading preferences ----
      const speed = prefsDraft.speed ?? state.settings?.speed ?? 1
      const gain = prefsDraft.gain ?? state.settings?.gain ?? 1
      const autoReadOn = prefsDraft.autoRead ?? state.settings?.autoRead ?? true
      const autoFallbackOn = prefsDraft.autoFallback ?? state.settings?.autoFallback ?? true
      const savedRules = parseRules(state.settings?.readRules)
      const rules = rulesDraft ?? savedRules
      const rulesDirty = rulesDraft !== null && JSON.stringify(rulesDraft) !== JSON.stringify(savedRules)
      const setRule = (i, patch) => setRulesDraft(rules.map((row, idx) => idx === i ? { ...row, ...patch } : row))
      /** Batch-import text in any supported external format into the rule
       * editor as structured rows; nothing is saved until 保存. */
      const importBatch = (mode) => {
        let rows
        try { rows = parseRulesText(batchText, batchRegex) } catch (e) { fail(`识别不了这份规则：${e.message || e}`); return }
        for (const row of rows) {
          if (!row.re) continue
          try { new RegExp(row.from) } catch (e) { fail(`正则无效：${row.from.slice(0, 30)}（${e.message || e}）`); return }
        }
        if (rows.length === 0) { fail('没有可导入的规则行'); return }
        setRulesDraft(mode === 'overwrite' ? rows : [...rules, ...rows])
        setBatchText('')
        flash(`已导入 ${rows.length} 条规则，点「保存」生效`)
      }
      /** File import: a .json rule file (Legado / TTS Server exports) goes
       * straight into the editor as structured rows; any other text file is
       * staged into the batch box for 追加/覆盖. */
      const importRulesFile = (file) => {
        if (!file) return
        const reader = new FileReader()
        reader.onload = () => {
          const text = String(reader.result ?? '')
          const head = text.trim().slice(0, 200)
          const looksJson = text.trim().startsWith('[') || (text.trim().startsWith('{') && /"(rules|data|list)"\s*:/.test(head))
          if (looksJson) {
            try {
              const rows = parseRulesText(text, false)
              if (rows.length === 0) { fail('文件里没有可用的规则'); return }
              setRulesDraft([...rules, ...rows])
              flash(`已从文件导入 ${rows.length} 条规则，点「保存」生效`)
            } catch (e) { fail(`规则文件格式不对：${e.message || e}`) }
            return
          }
          setBatchText(text)
          setBatchOpen(true)
          flash('文件已载入，选「追加导入」或「覆盖导入」')
        }
        reader.onerror = () => fail('文件读取失败')
        reader.readAsText(file)
      }
      const ratio = value => value.toFixed(2)
      const pieceMode = prefsDraft.pieceMode ?? state.settings?.pieceMode ?? 'punctuation'
      const pieceMax = prefsDraft.pieceMax ?? state.settings?.pieceMax ?? 160
      const prefsView = h('div', { key: 'prefs', style: css.section }, [
        h('h2', { style: css.h2 }, '语速'),
        h('div', { style: css.row }, [
          h('input', {
            type: 'range', min: 0.2, max: 2, step: 0.05, value: speed,
            style: { flex: 1 },
            onChange: e => setPrefsDraft({ ...prefsDraft, speed: Number(e.target.value) }),
            onPointerUp: () => setPrefs({ speed }),
            onKeyUp: () => setPrefs({ speed }),
          }),
          h('span', { style: { minWidth: 48, textAlign: 'right' } }, ratio(speed)),
        ]),
        h('h2', { style: css.h2 }, '音量'),
        h('div', { style: css.row }, [
          h('input', {
            type: 'range', min: 0.5, max: 3, step: 0.05, value: gain,
            style: { flex: 1 },
            onChange: e => setPrefsDraft({ ...prefsDraft, gain: Number(e.target.value) }),
            onPointerUp: () => setPrefs({ gain }),
            onKeyUp: () => setPrefs({ gain }),
          }),
          h('span', { style: { minWidth: 48, textAlign: 'right' } }, ratio(gain)),
        ]),
        h('h2', { style: css.h2 }, '切片'),
        h('div', { style: css.row }, [
          h('select', { style: { ...css.input, flex: 1 }, value: pieceMode, onChange: e => setPrefs({ pieceMode: e.target.value }) }, [
            h('option', { value: 'punctuation' }, '标点优先'),
            h('option', { value: 'paragraph' }, '按段落'),
            h('option', { value: 'fixed' }, '固定字数'),
          ]),
          h('input', {
            type: 'number', min: 40, max: 500, step: 10, value: pieceMax,
            style: { ...css.input, width: 72 },
            onChange: e => setPrefsDraft({ ...prefsDraft, pieceMax: Number(e.target.value) }),
            onPointerUp: () => setPrefs({ pieceMax }),
            onKeyUp: () => setPrefs({ pieceMax }),
          }),
        ]),
        h('h2', { style: css.h2 }, '提示音'),
        h('div', { style: css.row }, [
          h('label', { style: css.row }, [
            h('input', { type: 'checkbox', checked: chimeOn, onChange: toggleChime }),
          ]),
          h('span', { style: css.muted }, chimeOn ? `${chimeLink || '连接中'} · 回合 #${turnLatest}` : '关'),
          h('button', { style: css.btn, onClick: playChime }, '▶'),
          h('label', { style: css.btn, htmlFor: 'ttsrv-chime-file' }, customChime ? '更换音频' : '自定义音频'),
          h('input', {
            type: 'file', accept: 'audio/*', id: 'ttsrv-chime-file', style: { display: 'none' },
            onChange: e => { const f = e.target.files?.[0]; e.target.value = ''; void uploadChime(f) },
          }),
          customChime && h('button', { style: css.btn, disabled: busy !== '', onClick: () => void clearChime() }, '清除'),
        ]),
        h('h2', { style: css.h2 }, '自动朗读'),
        h('div', { style: css.row }, [
          h('label', { style: css.row }, [
            h('input', {
              type: 'checkbox',
              checked: autoReadOn,
              onChange: e => {
                setPrefsDraft({ ...prefsDraft, autoRead: e.target.checked })
                setPrefs({ autoRead: e.target.checked })
              },
            }),
          ]),
          h('span', { style: css.muted }, autoReadOn ? '开 · 回合结束自动读回复' : '关'),
        ]),
        h('h2', { style: css.h2 }, '失败自动切引擎'),
        h('div', { style: css.row }, [
          h('label', { style: css.row }, [
            h('input', {
              type: 'checkbox',
              checked: autoFallbackOn,
              onChange: e => {
                setPrefsDraft({ ...prefsDraft, autoFallback: e.target.checked })
                setPrefs({ autoFallback: e.target.checked })
              },
            }),
          ]),
          h('span', { style: css.muted }, autoFallbackOn ? '开 · 连续 3 次合成失败换下一个引擎' : '关'),
        ]),
        h('div', { key: 'rules', style: css.section }, [
          h('div', {
            style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', cursor: 'pointer' },
            onClick: () => setRulesOpen(o => !o),
          }, [
            h('h2', { style: { ...css.h2, margin: 0 } }, '朗读替换规则'),
            h('span', { style: css.muted }, `${rules.length} 条${rulesDirty ? ' · 未保存' : ''} ${rulesOpen ? '▾' : '▸'}`),
          ]),
          !rulesOpen && rules.length > 0 && h('div', { style: { ...css.muted, marginTop: 6 } },
            rules.slice(0, 2).map(r => `${String(r.from ?? '').slice(0, 20)}${r.to ? ` → ${String(r.to).slice(0, 20)}` : ' → 不读'}`).join('；') + (rules.length > 2 ? ' …' : '')),
          rulesOpen && [
            h('div', { key: 'hint', style: { ...css.muted, margin: '8px 0' } }, '读法留空 = 这段不读；勾「正则」按正则匹配。'),
            ...rules.map((rule, i) => h('div', { key: i, style: { border: '1px solid var(--dsh-border, #8884)', borderRadius: 8, padding: 8, marginBottom: 8 } }, [
              h('input', {
                style: { ...css.input, width: '100%', boxSizing: 'border-box', marginBottom: 6 },
                placeholder: '要匹配的内容，例：DRLC',
                value: rule.from ?? '',
                onChange: e => setRule(i, { from: e.target.value }),
              }),
              h('input', {
                style: { ...css.input, width: '100%', boxSizing: 'border-box', marginBottom: 6 },
                placeholder: '替换读法，留空 = 直接不读，例：深入学习交流',
                value: rule.to ?? '',
                onChange: e => setRule(i, { to: e.target.value }),
              }),
              h('div', { style: { ...css.row, marginBottom: 0 } }, [
                h('label', { style: css.row }, [
                  h('input', { type: 'checkbox', checked: Boolean(rule.re), onChange: e => setRule(i, { re: e.target.checked }) }),
                  h('span', { style: css.muted }, '正则'),
                ]),
                h('button', { style: { ...css.btn, ...css.danger }, onClick: () => setRulesDraft(rules.filter((_, idx) => idx !== i)) }, '删除'),
              ]),
            ])),
            h('div', { key: 'actions', style: css.row }, [
              h('button', { style: css.btn, onClick: () => setRulesDraft([...rules, { from: '', to: '', re: false }]) }, '＋ 添加一条'),
              h('button', {
                style: { ...css.btn, ...css.primary },
                disabled: busy !== '' || !rulesDirty,
                onClick: () => setPrefs({ readRules: JSON.stringify(rules.filter(r => String(r.from ?? '').trim() !== '')) }).then(() => setRulesDraft(null)),
              }, '保存'),
              h('span', { style: css.muted }, '立即生效，无需重启'),
            ]),
            h('div', { key: 'batch', style: { marginTop: 4 } }, [
              h('div', { style: { ...css.muted, cursor: 'pointer' }, onClick: () => setBatchOpen(o => !o) }, `${batchOpen ? '▾' : '▸'} 批量导入`),
              batchOpen && [
                h('div', { key: 'bhint', style: { ...css.muted, margin: '6px 0' } }, '支持 Legado ##、词典 词=读法、JSON、Tab 分隔等格式，自动识别。'),
                h('div', { key: 'bfile', style: css.row }, [
                  h('label', { style: css.btn, htmlFor: 'ttsrv-rules-file' }, '从文件导入'),
                  h('input', {
                    type: 'file', accept: '.txt,.json,text/plain,application/json', id: 'ttsrv-rules-file', style: { display: 'none' },
                    onChange: e => { const f = e.target.files?.[0]; e.target.value = ''; importRulesFile(f) },
                  }),
                  h('span', { style: css.muted }, '.json 直接导入 · .txt 载入下方'),
                ]),
                h('textarea', {
                  key: 'btext',
                  style: css.text,
                  placeholder: '第\\d+章 ##\n【广告】##\nDRLC=深入学习交流\n【广告】\t',
                  value: batchText,
                  onChange: e => setBatchText(e.target.value),
                }),
                h('div', { key: 'brow', style: css.row }, [
                  h('label', { style: css.row }, [
                    h('input', { type: 'checkbox', checked: batchRegex, onChange: e => setBatchRegex(e.target.checked) }),
                    h('span', { style: css.muted }, '作为正则'),
                  ]),
                  h('button', { style: css.btn, disabled: batchText.trim() === '', onClick: () => importBatch('append') }, '追加导入'),
                  h('button', { style: { ...css.btn, ...css.danger }, disabled: batchText.trim() === '', onClick: () => importBatch('overwrite') }, '覆盖导入'),
                ]),
              ],
            ]),
          ],
        ]),
      ])

      const content = { home, engines, engine: engineDetail, import: [importView], test: [testView], voices: [voicesView], prefs: [prefsView] }[view.name] ?? home

      return h('div', { style: css.page }, [header, ...feedback, ...content])
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        installTurnPush(ctx)
        startChimeLoop()
        // 自动朗读循环也在插件加载时启动，不能等面板挂载——小喇叭按钮的
        // 播放态同步靠它的轮询，面板没开着也得跑。
        startAutoLoop()
        ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
          name: 'sidebar.panellist',
          id: 'ttsrv-engine',
          order: 30,
          label: 'TTS 引擎',
        }, function PanelIcon() {
          return h('svg', { viewBox: '0 0 24 24', width: 18, height: 18, 'aria-hidden': true }, [
            h('path', { d: 'M3 10v4h4l5 4V6L7 10H3z', fill: 'currentColor' }),
            h('path', { d: 'M16 8a5 5 0 0 1 0 8M18.5 5.5a8.5 8.5 0 0 1 0 13', stroke: 'currentColor', strokeWidth: 1.6, fill: 'none', strokeLinecap: 'round' }),
          ])
        }))
        ctx.slots.inject('main', () => ctx.slots.register({
          name: 'main',
          key: 'ttsrv-engine',
        }, App))
      },
    }
  },
})
