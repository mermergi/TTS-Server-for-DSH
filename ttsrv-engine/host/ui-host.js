/**
 * Web management panel backend: JSON routes under /api/ttsrv-engine the client
 * half of this package talks to over same-origin fetch. Every route requires
 * the GUI's own authentication (`auth: 'required'`).
 */
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createDebugLog } from '../lib/debug.js'
import { wavWrap } from '../lib/wavwrap.js'
import { prepareCloneAudio } from '../lib/clone-audio.js'

const BASE = '/api/ttsrv-engine'

function describe(error) {
  return error instanceof Error ? error.message : String(error)
}

/** Read one JSON body; rejects with a message the route can return. */
function readJson(req, limitBytes = 8 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', chunk => {
      size += chunk.length
      if (size > limitBytes) {
        reject(new Error('请求体过大'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      try {
        const text = Buffer.concat(chunks).toString('utf8')
        resolve(text === '' ? {} : JSON.parse(text))
      } catch (error) {
        reject(new Error('请求体不是有效 JSON: ' + describe(error)))
      }
    })
    req.on('error', reject)
  })
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload)
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(body)
}

function mask(value) {
  const text = String(value ?? '')
  if (text.length <= 8) return text
  return `${text.slice(0, 4)}…${text.slice(-4)}`
}

/**
 * Register the panel routes.
 * @param ctx - host context with webServer.
 * @param deps - { library, runtime, config, refreshProvider, log }.
 */
export function registerTtsrvUi(ctx, deps) {
  const { library, runtime, config, refreshProvider, log, turns = { seq: 0, log: [] }, auto = { seq: 0, items: [], waiters: [] } } = deps
  const debugLog = createDebugLog(library.storeDir)

  const resolveEngine = (id) => {
    const target = id || library.manifest.activeId
    if (!target || !library.manifest.engines.some(engine => engine.id === target)) {
      throw new Error('引擎不存在，先刷新列表')
    }
    return target
  }

  /** One engine summarized for the list view. */
  const engineView = (record) => ({
    id: record.id,
    name: record.name,
    pluginId: record.pluginId,
    kind: record.kind === 'local' || record.kind === 'network' ? record.kind : 'network',
    source: record.source,
    active: record.id === library.manifest.activeId,
    missingVars: library.missingVars(record.id),
  })

  /** Map any caller value (display name, style id, partial name) to the exact
   * display name that provider.info.voices offers. configure() insists on it. */
  const canonicalVoice = (value) => {
    if (typeof value !== 'string' || value === '') return undefined
    const list = runtime.facts?.voiceList ?? []
    const exact = list.find(v => v.name === value || v.id === value)
    if (exact) return exact.name
    const loose = list.find(v => v.name.includes(value) || value.includes(v.name) || v.id.includes(value))
    return loose?.name
  }

  /** Per-action request preprocessing. Cloning pulls the audio down here first
   * (hotlink-protected direct links are invisible to the provider) and turns
   * anything off-spec into a compliant WAV data URI; dedupeKey stays the
   * original URL. Other actions pass through untouched. */
  const prepareRequests = async (action, requests) => {
    if (action !== 'cloneVoices') return requests
    const out = []
    for (const request of requests) {
      const item = { ...(request ?? {}) }
      const url = String(item.url ?? '').trim()
      if (/^https?:/i.test(url)) {
        item.url = await prepareCloneAudio(url, { log, debugLog })
        item.dedupeKey = String(item.dedupeKey ?? '').trim() || url
      }
      out.push(item)
    }
    return out
  }

  const state = () => {
    // The synthesis registry owns the persisted voice preference; read it so
    // the panel can show and switch the current voice.
    let voice
    let selectedMatches = false
    try {
      const snap = ctx.textToSpeech.snapshot()
      const view = snap.providers.find(provider => provider.id === snap.selected)
      voice = view?.voice
      selectedMatches = snap.selected === config.providerId
    } catch { /* registry not ready yet */ }
    return {
      availability: runtime.availability?.snapshot?.() ?? runtime.availability?.current ?? null,
      facts: runtime.facts && {
        id: runtime.facts.id,
        name: runtime.facts.name,
        voices: runtime.facts.voiceList ?? [],
        sampleRate: runtime.facts.sampleRate,
        missingVars: runtime.facts.missingVars,
        canClone: runtime.facts.canClone === true,
        capabilities: runtime.facts.capabilities ?? {},
      },
      providerId: config.providerId,
      selectedMatches,
      voice,
      voiceName: canonicalVoice(voice) ?? voice,
      audioFormat: config.audioFormat,
      activeId: library.manifest.activeId,
      engines: library.list().map(engineView),
      storeDir: library.storeDir,
      settings: library.settings,
      runtimeStats: runtime.stats?.() ?? null,
      queue: { autoDepth: auto.items.filter(item => !item.delivered).length, autoJobs: auto.jobs ?? 0, autoLatest: auto.seq, turnLatest: turns.seq },
    }
  }

  /** Run one audition through the runtime; @returns { wavBase64, ... }. */
  const audition = async (body) => {
    const engineId = resolveEngine(body.engineId)
    if (!runtime.facts || runtime.facts.id !== engineId) {
      if (engineId !== library.manifest.activeId) library.setActive(engineId)
      await runtime.reload()
      refreshProvider()
    }
    if (!runtime.facts) throw new Error('引擎没有就绪：看列表里缺哪些变量，补上后重试')
    // Default to the configured read-aloud voice when the caller names none.
    const configuredVoice = canonicalVoice(state().voice)
    const picked = canonicalVoice(body.voice) || body.voice || configuredVoice || (runtime.facts.voiceList?.[0]?.name)
    const text = String(body.text || '你好，这是语音引擎的试听测试。').slice(0, 500)
    const chunks = []
    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(new Error('试听超时')), config.idleTimeoutMs * 2)
    try {
      for await (const chunk of runtime.synthesize({ text, voice: picked }, controller.signal)) chunks.push(chunk)
    } finally {
      clearTimeout(timeout)
    }
    const wav = wavWrap(chunks, runtime.facts.sampleRate)
    // 试听与自动播放共用同一条主机播放链，避免两条链同时出声。
    if (body.hostPlay === true && auto.playbackMode === 'host') {
      await auto.queuePlayback('test', Buffer.concat(chunks), runtime.facts.sampleRate)
      return { voice: picked, text, bytes: wav.length, seconds: Number((chunks.reduce((sum, c) => sum + c.length, 0) / 2 / runtime.facts.sampleRate).toFixed(2)), hostPlayed: true }
    }
    return {
      voice: picked,
      text,
      bytes: wav.length,
      seconds: Number((chunks.reduce((sum, c) => sum + c.length, 0) / 2 / runtime.facts.sampleRate).toFixed(2)),
      sampleRate: runtime.facts.sampleRate,
      wavBase64: wav.toString('base64'),
    }
  }

  const routes = [
    ['GET', `${BASE}/state`, async () => state()],
    ['GET', `${BASE}/turns`, async (req, url) => {
      auto.clientSeenAt = Date.now()
      const since = Number(url.searchParams.get('since') || '0') || 0
      debugLog(`[fetch] /turns since=${since} latest=${turns.seq} wait=${url.searchParams.get('wait') === '1' ? '1' : '0'}`)
      // Long-poll: hold the request up to 20s until a newer turn lands, so
      // the client's chime fires at RTT latency instead of poll-interval.
      if (url.searchParams.get('wait') === '1' && turns.seq <= since) {
        await new Promise(resolve => {
          const done = () => {
            clearTimeout(timeout)
            const index = turns.waiters.indexOf(done)
            if (index >= 0) turns.waiters.splice(index, 1)
            resolve()
          }
          const timeout = setTimeout(done, 20000)
          turns.waiters.push(done)
        })
      }
      return { latest: turns.seq, items: turns.log.filter(item => item.n > since) }
    }],
    ['POST', `${BASE}/client-log`, async (body) => {
      const lines = Array.isArray(body.lines) ? body.lines.slice(-50) : []
      for (const line of lines) debugLog('[client]', String(line).slice(0, 300))
      return { ok: true }
    }],
    ['GET', `${BASE}/auto-read`, async (req, url) => {
      auto.clientSeenAt = Date.now()
      // 轻量状态查询（页面同步小喇叭按钮的播放态用）。
      if (url.searchParams.get('state') === '1') return { playing: auto.playing }
      const since = Number(url.searchParams.get('since') || '0') || 0
      // Delivery is ack-based: the page confirms pieces it actually played
      // (audio context running) via &ack=<highest n>. Fetching alone must NOT
      // mark anything delivered — a suspended context would burn the backlog
      // silently.
      const ack = Number(url.searchParams.get('ack') || '0') || 0
      if (ack > 0) for (const item of auto.items) if (item.n <= ack) item.delivered = true
      debugLog(`[fetch] /auto-read since=${since} ack=${ack} latest=${auto.seq} wait=${url.searchParams.get('wait') === '1' ? '1' : '0'}`)
      // Long-poll: hold up to 20s until a synthesized reply piece lands.
      if (url.searchParams.get('wait') === '1' && auto.seq <= since) {
        await new Promise(resolve => {
          const done = () => {
            clearTimeout(timeout)
            const index = auto.waiters.indexOf(done)
            if (index >= 0) auto.waiters.splice(index, 1)
            resolve()
          }
          const timeout = setTimeout(done, 20000)
          auto.waiters.push(done)
        })
      }
      // A fresh page (since=0) picks up the whole undelivered backlog, so a
      // reply synthesized while no page was listening is read on the next
      // connect instead of being lost.
      const items = since === 0
        ? auto.items.filter(item => !item.delivered)
        : auto.items.filter(item => item.n > since)
      return { latest: auto.seq, items, playing: auto.playing, playback: auto.playbackMode }
    }],
    ['POST', `${BASE}/stop`, async () => {
      auto.stopPlayback()
      return state()
    }],
    ['POST', `${BASE}/settings`, async (body) => {
      library.setSettings({ speed: body.speed, gain: body.gain, autoRead: body.autoRead, autoFallback: body.autoFallback, readRules: body.readRules, pieceMode: body.pieceMode, pieceMax: body.pieceMax })
      return state()
    }],
    ['POST', `${BASE}/set-chime`, async (body) => {
      const file = join(library.storeDir, 'chime-custom')
      if (body.clear === true) {
        await rm(file, { force: true })
        return { ok: true }
      }
      if (typeof body.data !== 'string' || body.data.length === 0) throw new Error('data 必须是音频 base64')
      if (body.data.length > 2800000) throw new Error('音频超过 2MB')
      await mkdir(library.storeDir, { recursive: true })
      await writeFile(file, Buffer.from(body.data, 'base64'))
      return { ok: true }
    }],
    ['GET', `${BASE}/chime`, async () => {
      try {
        const buf = await readFile(join(library.storeDir, 'chime-custom'))
        return { data: buf.toString('base64') }
      } catch {
        return { data: null }
      }
    }],
    ['GET', `${BASE}/vars`, async (req, url) => {
      const id = resolveEngine(url.searchParams.get('engineId') || undefined)
      return {
        engineId: id,
        variables: library.varsOf(id).map(row => ({
          key: row.key,
          label: row.label,
          hint: row.hint,
          binding: row.binding,
          loginUrl: row.loginUrl || undefined,
          required: row.required === true ? true : (row.declared ? false : undefined),
          defaultValue: row.defaultValue || undefined,
          set: Boolean(String(row.value).trim()),
          preview: String(row.value).trim() ? mask(row.value) : '(空)',
        })),
      }
    }],
    ['POST', `${BASE}/select`, async (body) => {
      const record = library.setActive(resolveEngine(body.engineId))
      await runtime.reload()
      refreshProvider()
      log('info', `面板切换活动引擎: ${record.name} (${record.id})`)
      return state()
    }],
    ['POST', `${BASE}/set-vars`, async (body) => {
      const id = resolveEngine(body.engineId)
      if (typeof body.set !== 'object' || body.set === null) throw new Error('set 必须是变量键值对象')
      const clean = {}
      for (const [key, value] of Object.entries(body.set)) {
        if (typeof key !== 'string' || key.length > 128) throw new Error('变量名过长')
        clean[key] = value === null || value === undefined ? '' : String(value).slice(0, 16384)
      }
      library.setVars(id, clean)
      if (id === library.manifest.activeId) {
        await runtime.reload()
        refreshProvider()
      }
      return state()
    }],
    ['POST', `${BASE}/refresh-voices`, async (body) => {
      const id = resolveEngine(body.engineId)
      library.clearVoiceCache(id)
      log('info', `面板刷新音色列表: ${id}`)
      if (id === library.manifest.activeId) {
        await runtime.reload()
        refreshProvider()
      }
      return state()
    }],
    ['POST', `${BASE}/set-alias`, async (body) => {
      if (typeof body.voiceId !== 'string' || body.voiceId === '') throw new Error('voiceId 必须是非空字符串')
      const id = resolveEngine(body.engineId)
      library.setVoiceAlias(id, body.voiceId, body.alias)
      if (id === library.manifest.activeId) {
        await runtime.reload()
        refreshProvider()
      }
      return state()
    }],
    ['POST', `${BASE}/voice-create`, async (body) => {
      const action = String(body?.action ?? '').trim()
      if (!/^[A-Za-z][A-Za-z0-9]{0,63}$/.test(action)) throw new Error('action 不合法')
      const requests = Array.isArray(body?.requests) ? body.requests : []
      if (requests.length === 0) throw new Error('requests 为空')
      const results = await runtime.createVoices(action, await prepareRequests(action, requests))
      const first = results[0]
      if (!first || !first.id) throw new Error(first?.error || '创建失败')
      refreshProvider()
      log('info', `音色创建（${action}）: ${first.id}（${first.created ? '新建' : '已存在'}）`)
      return { ...state(), created: first }
    }],
    ['POST', `${BASE}/import`, async (body) => {
      if (typeof body.path === 'string' && body.path.trim() !== '') {
        const added = library.importFromPath(body.path.trim())
        if (library.manifest.activeId === '' || body.makeActive === true) library.setActive(added[0].id)
        log('info', `面板导入引擎: ${added.map(r => r.name).join(', ')}`)
        return state()
      }
      if (typeof body.text === 'string' && body.text.trim() !== '') {
        const added = library.importFromText(body.text, body.name || 'pasted')
        if (library.manifest.activeId === '' || body.makeActive === true) library.setActive(added[0].id)
        log('info', `面板导入引擎: ${added.map(r => r.name).join(', ')}`)
        return state()
      }
      throw new Error('需要 path（文件路径）或 text（插件 JSON/脚本内容）')
    }],
    ['POST', `${BASE}/remove`, async (body) => {
      const id = resolveEngine(body.engineId)
      const wasActive = id === library.manifest.activeId
      library.remove(id)
      if (wasActive) {
        await runtime.reload()
        refreshProvider()
      }
      return state()
    }],
    ['POST', `${BASE}/set-voice`, async (body) => {
      if (typeof body.voice !== 'string' || body.voice === '') throw new Error('voice 必须是非空字符串')
      const name = canonicalVoice(body.voice)
      if (!name) throw new Error(`找不到音色 ${body.voice}（引擎可能还没就绪）`)
      await ctx.textToSpeech.configure({ voice: name })
      return state()
    }],
    ['POST', `${BASE}/test`, async body => audition(body)],
  ]

  ctx.effect(() => {
    const disposers = routes.map(([method, path, run]) => ctx.webServer.register({
      kind: 'exact',
      path,
      auth: 'required',
      async handler(req, res) {
        try {
          if (req.method !== method) {
            sendJson(res, 405, { error: `${req.method} 不支持，用 ${method}` })
            return
          }
          const url = new URL(req.url, 'http://local')
          const body = method === 'POST' ? await readJson(req) : {}
          sendJson(res, 200, await run(body, url))
        } catch (error) {
          sendJson(res, 400, { error: describe(error) })
        }
      },
    }))
    log('info', `管理面板路由已挂载: ${BASE}/*`)
    return () => { for (const dispose of disposers) dispose() }
  }, 'ttsrv-engine: ui routes')
}
