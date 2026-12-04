/**
 * Main-thread runtime for imported TTS Server engine plugins.
 *
 * Runs the active engine from the EngineLibrary inside a sandboxed worker and
 * exposes `synthesize()` in the DSH `SynthesisProvider` shape (async iterable
 * of headerless 16-bit little-endian mono PCM).
 *
 * Audio adaptation: with `audioFormat: pcm` the engine's raw answer passes
 * through untouched (engines whose services answer raw pcm). With `auto` the
 * first chunk is sniffed — RIFF/WAVE, OggS, ID3 or an MPEG frame sync routes
 * the stream through ffmpeg (`-f s16le -ar <declared> -ac 1`), anything else
 * passes through as raw PCM.
 */
import { Worker } from 'node:worker_threads'
import { spawn } from 'node:child_process'
import { join, dirname } from 'node:path'
import { readFile, readFileSync, writeFile, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import { SynthCache } from './synth-cache.js'
import { SpeechSynthesisError } from '@deepseek-ai/dsh-text-to-speech'
import { engineForRun } from './library.js'

const here = dirname(fileURLToPath(import.meta.url))

/** Absolute path of the `ws` package, resolved beside the harness installation. */
function resolveWsPath() {
  const req = createRequire(import.meta.url)
  const cordisPackage = req.resolve('@deepseek-ai/cordis/package.json')
  return createRequire(cordisPackage).resolve('ws')
}

const SHARED_BYTES = 8 * 1024 * 1024

function describe(error) {
  return error instanceof Error ? error.message : String(error)
}

// ---------------------------------------------------------------------------
// Per-request channel: engine callback events → async iterable of raw chunks
// ---------------------------------------------------------------------------
class RequestChannel {
  constructor(idleMs) {
    this.idleMs = idleMs
    this.queue = []
    this.settled = false
    this.error = undefined
    this.wake = null
    this.timer = null
    this.aborted = false
  }

  push(chunk) {
    this.queue.push(chunk)
    this.#release()
  }

  end() {
    this.settled = true
    this.#release()
  }

  fail(error) {
    this.error = error
    this.settled = true
    this.#release()
  }

  #release() {
    const wake = this.wake
    this.wake = null
    wake?.()
  }

  #armTimer(onTimeout) {
    this.#disarmTimer()
    this.timer = setTimeout(() => { this.timer = null; onTimeout() }, this.idleMs)
    this.timer.unref?.()
  }

  #disarmTimer() {
    if (this.timer) { clearTimeout(this.timer); this.timer = null }
  }

  /** Raw chunk source for adapter plumbing. */
  async * raw() {
    try {
      for (;;) {
        if (this.queue.length === 0 && !this.settled) {
          await new Promise((resolve, reject) => {
            this.wake = resolve
            this.#armTimer(() => {
              reject(new SpeechSynthesisError('timeout', `引擎超过 ${Math.round(this.idleMs / 1000)} 秒没有产出音频`))
            })
          })
        }
        while (this.queue.length > 0) yield this.queue.shift()
        if (this.settled) {
          if (this.error) throw this.error
          return
        }
      }
    } finally {
      this.#disarmTimer()
    }
  }
}

// ---------------------------------------------------------------------------
// Audio adapters
// ---------------------------------------------------------------------------

/** Detect the container of the first bytes; `null` means raw PCM. */
function sniffFormat(head) {
  if (head.length < 4) return null
  if (head.toString('ascii', 0, 4) === 'RIFF') return 'wav'
  if (head.toString('ascii', 0, 4) === 'OggS') return 'ogg_opus'
  if (head.toString('ascii', 0, 3) === 'ID3') return 'mp3'
  if (head[0] === 0xff && (head[1] & 0xe0) === 0xe0) {
    const version = (head[1] >> 3) & 3
    const layer = (head[1] >> 1) & 3
    const bitrate = (head[2] >> 4) & 15
    if (version !== 1 && layer !== 0 && bitrate !== 0 && bitrate !== 15) return 'mp3'
  }
  return null
}

/** Decode any container ffmpeg understands into s16le mono at `sampleRate`. */
async function* decodeWithFfmpeg(rawStream, sampleRate, log, signal) {
  const child = spawn('ffmpeg', [
    '-v', 'error',
    '-i', 'pipe:0',
    '-f', 's16le',
    '-ar', String(sampleRate),
    '-ac', '1',
    'pipe:1',
  ], { stdio: ['pipe', 'pipe', 'pipe'], signal })
  const stderr = []
  child.stderr.on('data', data => {
    stderr.push(data)
    if (stderr.length > 20) stderr.shift()
  })
  const failures = []
  child.on('error', error => failures.push(error))
  const done = new Promise((resolve, reject) => {
    child.on('exit', code => {
      if (code === 0) resolve()
      else reject(new Error(`ffmpeg 退出码 ${code}: ${stderr.join('').slice(-600)}`))
    })
  })
  const pumping = (async () => {
    try {
      for await (const chunk of rawStream) {
        if (!child.stdin.destroyed) {
          await new Promise((resolve, reject) => {
            child.stdin.write(chunk, error => error ? reject(error) : resolve())
          })
        }
      }
      await new Promise(resolve => child.stdin.end(resolve))
    } catch (error) {
      child.kill()
      throw error
    }
  })()
  async function* readStdout() {
    for await (const chunk of child.stdout) yield new Uint8Array(chunk)
  }
  const reading = readStdout()
  const reader = reading[Symbol.asyncIterator]()
  try {
    for (;;) {
      const next = await reader.next()
      if (next.done === true) break
      yield next.value
    }
    await done
  } catch (error) {
    if (!failures.length) throw error
    throw new Error(`ffmpeg 不可用: ${describe(failures[0])}`)
  } finally {
    void pumping.catch(() => { })
    if (!child.killed) child.kill()
  }
}

/** Scale 16-bit samples by a percent (100 = untouched); odd trailing bytes carry over. */
async function* applyGain(chunks, percent) {
  if (percent === 100) {
    yield* chunks
    return
  }
  const k = percent / 100
  let carry = null
  for await (const raw of chunks) {
    const buf = carry === null ? Buffer.from(raw) : Buffer.concat([carry, Buffer.from(raw)])
    const usable = buf.length - (buf.length % 2)
    carry = usable === buf.length ? null : buf.subarray(usable)
    if (usable > 0) {
      const samples = new Int16Array(buf.buffer, buf.byteOffset, usable / 2)
      for (let i = 0; i < samples.length; i++) {
        const v = Math.round(samples[i] * k)
        samples[i] = v > 32767 ? 32767 : v < -32768 ? -32768 : v
      }
      yield new Uint8Array(buf.buffer, buf.byteOffset, usable)
    }
  }
}

/** Buffer the first chunk, sniff, then route through the matching adapter. */
async function* adapt(rawStream, mode, sampleRate, log, signal) {
  if (mode !== 'auto') {
    yield* rawStream
    return
  }
  const iterator = rawStream[Symbol.asyncIterator]()
  const pull = async () => {
    if (pushed.length > 0) return pushed.shift()
    return iterator.next()
  }
  const pushed = []
  let head = Buffer.alloc(0)
  for (;;) {
    const next = await pull()
    if (next.done === true) break
    head = Buffer.concat([head, Buffer.from(next.value)])
    if (head.length >= 4) break
  }
  if (head.length === 0) return
  const format = sniffFormat(head)
  if (format === null) {
    log('info', '音频格式嗅探: pcm（直通）')
    yield new Uint8Array(head)
    for (;;) {
      const next = await pull()
      if (next.done === true) return
      yield next.value
    }
  }
  log('info', `音频格式嗅探: ${format} → ffmpeg 解码为 s16le @${sampleRate}Hz`)
  async function* remaining() {
    yield new Uint8Array(head)
    for (;;) {
      const next = await pull()
      if (next.done === true) return
      yield next.value
    }
  }
  yield* decodeWithFfmpeg(remaining(), sampleRate, log, signal)
}

// ---------------------------------------------------------------------------
// Runtime
// ---------------------------------------------------------------------------
export class EngineRuntime {
  /**
   * @param library - EngineLibrary instance.
   * @param config - validated plugin configuration.
   * @param log - (level, ...parts) logger.
   * @param availability - availability source to publish engine state to.
   */
  constructor(library, config, log, availability, hooks = {}) {
    this.library = library
    this.config = config
    this.log = log
    this.availability = availability
    this.hooks = hooks
    this.worker = null
    this.facts = null
    this.lastStartAt = 0
    this.requestSeq = 0
    // Synthesis cache: memory LRU + disk mirror, see lib/synth-cache.js.
    this.cache = new SynthCache(library.storeDir)
    // Auto-fallback bookkeeping: consecutive synthesis failures switch the
    // active engine to the next ready one; a cap keeps two broken engines
    // from ping-ponging forever.
    this.failStreak = 0
    this.fallbackBusy = false
    this.fallbackCount = 0
    this.lastFallback = null
    this.callSeq = 0
    this.httpEpoch = 0
    this.pendingRequests = new Map()
    this.pendingCalls = new Map()
    this.stopped = false
    this.starting = null
    this.bytes = null
    this.ctrl = null
    this.wsPath = resolveWsPath()
  }

  /** Boot the worker for the active engine, load voices, publish facts. */
  async start() {
    if (this.starting) return this.starting
    this.starting = this.#start().finally(() => { this.starting = null })
    return this.starting
  }

  /** Stop and boot again; used after imports, variable edits, and switches. */
  async reload() {
    // A start still in flight owns the worker slot: let it settle (or fail)
    // before tearing down, otherwise this reload kills its own successor.
    if (this.starting) {
      try { await this.starting } catch { }
      if (this.stopped) return this.facts
    }
    await this.stop()
    this.facts = null
    await this.start()
    return this.facts
  }

  async #start() {
    this.stopped = false
    const config = this.config
    const active = this.library.active()
    if (!active) {
      const message = '引擎库是空的：先用 ttsrv_engine 工具 import 一个 TTS Server 插件文件（JSON 或 .js）'
      this.availability.publish({ phase: 'failed', message })
      throw new Error(message)
    }
    const { record, code } = engineForRun(this.library, active.id)
    const userVars = engineUserVars(record, config)

    const missing = this.library.missingVars(active.id)
    if (missing.length > 0) {
      const message = `引擎「${record.name}」还缺变量: ${missing.join(', ')}（用 ttsrv_engine 工具的 vars 动作补上）`
      this.availability.publish({ phase: 'failed', message })
      this.log('warn', message)
    }

    const sharedBuffer = new SharedArrayBuffer(SHARED_BYTES)
    const controlBuffer = new SharedArrayBuffer(64)
    this.bytes = new Uint8Array(sharedBuffer)
    this.ctrl = new Int32Array(controlBuffer)

    const worker = new Worker(join(here, 'worker.cjs'), {
      workerData: {
        source: code,
        name: record.name || record.id,
        userVars,
        wsPath: this.wsPath,
        sharedBuffer,
        controlBuffer,
        files: this.#loadEngineFiles(record),
        hostAudioFormat: config.audioFormat === 'auto' ? null : config.audioFormat,
      },
    })
    this.worker = worker
    worker.unref?.()
    worker.on('message', (message) => { this.#onMessage(message) })
    worker.on('exit', () => { this.#onWorkerExit(record) })

    // Voice-creator capabilities come from the worker's ready payload: engines
    // declare each by shipping the matching EditorJS hook. Legacy engines that
    // only reported canClone still map onto cloneVoices.
    const ready = await this.#waitForReady(worker)
    this.capabilities = ready?.capabilities && typeof ready.capabilities === 'object'
      ? { cloneVoices: false, designVoices: false, ...ready.capabilities }
      : { cloneVoices: ready?.canClone === true, designVoices: false }

    this.engineMeta = { name: record.name || record.id, id: record.id, pluginId: record.pluginId, userVars }
    this.record = record

    const voices = await this.#loadVoices(record)
    if (voices.length === 0) {
      this.log('warn', `引擎「${record.name}」没有返回音色列表，使用兜底音色 ${userVars.default_speaker || 'default'}`)
    }

    let sampleRate = config.sampleRate
    try {
      const declared = await this.#call('editor', 'getAudioSampleRate', ['', ''], 10000)
      if (Number(declared) > 0) sampleRate = Number(declared)
    } catch { /* engines without EditorJS stay on the configured rate */ }

    // Display names come from the engine's own voice metadata (usually the
    // localized label); the style id stays the engine-facing key. Panel-side
    // aliases (record.voiceAliases) win over the engine-provided name, and
    // duplicate display names get a numeric suffix for unambiguous menus.
    this.#applyVoices(record, voices, sampleRate)
    if (missing.length === 0) {
      this.availability.publish({ phase: 'ready' })
    }
    this.log('info', `引擎就绪: ${this.facts.name}（导入自 ${record.source}），音色 ${this.facts.voices.length} 个，采样率 ${sampleRate}Hz，格式 ${config.audioFormat}`)
  }

  /** Rebuild facts' voice fields from a freshly loaded [id, meta] pair list. */
  #applyVoices(record, voices, sampleRate) {
    const userVars = this.engineMeta.userVars
    const voiceIds = voices.length > 0 ? voices.map(([id]) => String(id)) : [userVars.default_speaker || 'default']
    const voiceMeta = voices.length > 0 ? Object.fromEntries(voices) : {}
    const aliases = record.voiceAliases ?? {}
    const usedNames = new Set()
    const voiceList = voiceIds.map(id => {
      const raw = String(aliases[id] ?? voiceMeta[id]?.name ?? '').trim()
      let name = raw || id
      if (usedNames.has(name)) {
        let n = 2
        while (usedNames.has(`${name} #${n}`)) n++
        name = `${name} #${n}`
      }
      usedNames.add(name)
      return { id, name }
    })
    this.facts = {
      ...(this.facts ?? { id: record.id, name: record.name || record.id, missingVars: [] }),
      voices: voiceIds,
      voiceList,
      sampleRate,
      meta: voiceMeta,
      canClone: this.capabilities?.cloneVoices === true,
      capabilities: this.capabilities ?? {},
    }
  }

  /** 音色创建钩子（克隆 / 设计 / 未来的同类能力，由引擎声明 EditorJS.<action>）。
   * 成功的音色记别名，重拉列表并就地更新 facts；未声明的动作直接拒绝。 */
  async createVoices(action, requests) {
    const record = this.record
    if (!record || !this.worker) throw new Error('引擎尚未启动')
    if (!this.capabilities?.[action]) throw new Error(`当前引擎没有声明 ${action} 能力`)
    const results = await this.#call('editor', action, [requests], 180000)
    if (!Array.isArray(results)) throw new Error(`引擎 ${action} 返回的不是数组`)
    for (const r of results) {
      if (r && r.id && r.name) this.library.setVoiceAlias(record.id, r.id, r.name)
    }
    this.library.setVoiceCache(record.id, null)
    const voices = await this.#loadVoices(record)
    this.#applyVoices(record, voices, this.facts?.sampleRate ?? this.config.sampleRate)
    const okCount = results.filter(r => r && r.id).length
    this.log('info', `音色创建（${action}）完成：${okCount}/${results.length} 个成功`)
    return results
  }

  /** 兼容入口：音色克隆。 */
  async cloneVoices(requests) {
    return this.createVoices('cloneVoices', requests)
  }

  /** Resolve what the caller picked (display name or style id) to the style id. */
  #resolveVoice(voice) {
    if (!voice) return this.facts?.voices?.[0]
    if (this.facts?.voices?.includes(voice)) return voice
    const byName = this.facts?.voiceList?.find(v => v.name === voice)
    if (byName) return byName.id
    // Partial match on the display name keeps hand-picked names usable.
    const loose = this.facts?.voiceList?.find(v => v.name.includes(voice) || voice.includes(v.name))
    return loose?.id ?? voice
  }

  #waitForReady(worker) {
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        cleanup()
        reject(new Error('引擎 worker 10 秒内没有就绪'))
        worker.terminate().catch(() => { })
      }, 10000)
      timeout.unref?.()
      const onMessage = (message) => {
        if (message?.type !== 'ready') return
        cleanup()
        resolve(message)
      }
      const onExit = () => { cleanup(); reject(new Error('引擎 worker 在就绪前退出')) }
      const onError = (error) => { cleanup(); reject(new Error('引擎 worker 启动失败: ' + describe(error))) }
      const cleanup = () => {
        clearTimeout(timeout)
        worker.off('message', onMessage)
        worker.off('exit', onExit)
        worker.off('error', onError)
      }
      worker.on('message', onMessage)
      worker.on('exit', onExit)
      worker.on('error', onError)
    })
  }

  /** Drive the engine's own voice loader; @returns [id, meta] pairs. */
  async #loadVoices(record) {
    // Cached lists (panel: 刷新音色列表 to drop) keep engine starts off the
    // remote API — cosyvoice charges per call and doubao opens a session.
    const cached = this.library.voiceCache(record.id)
    if (Array.isArray(cached) && cached.length > 0) {
      this.log('info', `使用缓存音色列表（${cached.length} 个；面板「刷新音色列表」可更新）`)
      return cached
    }
    try {
      await this.#call('editor', 'onLoadData', [], 120000)
    } catch (error) {
      // onLoadData is optional (cosyvoice & friends skip it); getVoices below
      // is the one that matters.
      this.log('warn', `引擎 onLoadData 失败（引擎可能没这个入口，继续）: ${describe(error)}`)
    }
    try {
      const raw = await this.#call('editor', 'getVoices', [''], 30000)
      // Map-style engines return [id, meta] pairs; plain-object engines
      // (cosyvoice & friends) return { id: label } — accept both shapes.
      let pairs = []
      if (Array.isArray(raw)) pairs = raw
      else if (raw && typeof raw === 'object') {
        pairs = Object.entries(raw).map(([id, meta]) => [id, typeof meta === 'string' ? { name: meta } : meta])
      }
      pairs = pairs.filter(pair => Array.isArray(pair) && pair[0])
      if (pairs.length > 0) this.library.setVoiceCache(record.id, pairs)
      return pairs
    } catch (error) {
      this.log('warn', `引擎读取音色列表失败: ${describe(error)}`)
      return []
    }
  }

  #call(target, method, args, timeoutMs = 30000) {
    const worker = this.worker
    if (!worker) throw new Error('引擎尚未启动')
    const id = ++this.callSeq
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingCalls.delete(id)
        reject(new Error(`引擎调用 ${target}.${method} 超时`))
      }, timeoutMs)
      timer.unref?.()
      this.pendingCalls.set(id, {
        resolve: (value) => { clearTimeout(timer); resolve(value) },
        reject: (error) => { clearTimeout(timer); reject(error) },
      })
      worker.postMessage({ type: 'call', id, target, method, args })
    })
  }

  /** 引擎私有文件（插件用 fs.writeText 存的数据）随 worker 消息落盘，跨重启保留。 */
  #saveEngineFiles(files) {
    if (!this.record || !files || typeof files !== 'object') return
    try {
      const path = join(this.library.storeDir, `${this.record.id}.files.json`)
      writeFileSync(path, JSON.stringify(files))
    } catch (error) {
      this.log('warn', '引擎私有文件保存失败:', describe(error))
    }
  }

  #loadEngineFiles(record) {
    try {
      const path = join(this.library.storeDir, `${record.id}.files.json`)
      const parsed = JSON.parse(readFileSync(path, 'utf8'))
      return parsed && typeof parsed === 'object' ? parsed : {}
    } catch { return {} }
  }

  #onMessage(message) {
    if (!message || typeof message.type !== 'string') return
    switch (message.type) {
      case 'log': {
        const level = message.level === 'error' ? 'error' : message.level === 'warn' ? 'warn' : 'info'
        this.log(level, `[引擎] ${message.text}`)
        break
      }
      case 'audio':
        this.pendingRequests.get(message.id)?.push(new Uint8Array(message.chunk))
        break
      case 'audioEnd':
        this.pendingRequests.get(message.id)?.end()
        break
      case 'audioError':
        this.pendingRequests.get(message.id)?.fail(new SpeechSynthesisError('service-error', `引擎合成失败: ${message.message}`))
        break
      case 'result':
        this.pendingCalls.get(message.id)?.resolve(message.value)
        this.pendingCalls.delete(message.id)
        break
      case 'files':
        this.#saveEngineFiles(message.files)
        break
      case 'callError':
        this.pendingCalls.get(message.id)?.reject(new Error(message.message))
        this.pendingCalls.delete(message.id)
        break
      case 'http':
        void this.#proxyHttp(message)
        break
      default: break
    }
  }

  /** Serve the worker's synchronous http bridge: fetch, then stream over the SAB. */
  async #proxyHttp(message) {
    const ctrl = this.ctrl
    const bytes = this.bytes
    const deliver = (payload, status) => {
      let offset = 0
      do {
        const length = Math.min(SHARED_BYTES, payload.length - offset)
        bytes.set(payload.subarray(offset, offset + length), 0)
        offset += length
        Atomics.store(ctrl, 2, length)
        Atomics.store(ctrl, 3, offset >= payload.length ? 1 : 0)
        Atomics.store(ctrl, 4, status)
        Atomics.store(ctrl, 1, ++this.httpEpoch)
        Atomics.notify(ctrl, 1)
      } while (offset < payload.length)
    }
    try {
      const response = await fetch(message.url, {
        method: message.method,
        headers: message.headers,
        body: message.method === 'POST' ? message.body : undefined,
      })
      deliver(Buffer.from(await response.arrayBuffer()), response.status)
    } catch (error) {
      this.log('warn', `引擎 http 代理失败 (${message.url}): ${describe(error)}`)
      deliver(Buffer.from(JSON.stringify({ code: -1, msg: '代理请求失败: ' + describe(error) })), 502)
    }
  }

  #onWorkerExit(record) {
    if (this.stopped) return
    this.worker = null
    const failure = new SpeechSynthesisError('service-unavailable', '引擎 worker 进程退出了')
    for (const channel of this.pendingRequests.values()) channel.fail(failure)
    this.pendingRequests.clear()
    for (const call of this.pendingCalls.values()) call.reject(failure)
    this.pendingCalls.clear()
    this.availability.publish({ phase: 'failed', message: `引擎「${record?.name ?? ''}」worker 进程退出，下一次合成会自动重启` })
  }

  /** Synthesize one text as raw 16-bit mono PCM chunks at the declared rate. */
  async * synthesize(input, signal) {
    signal.throwIfAborted()
    if (!this.worker) {
      try {
        await this.start()
      } catch (error) {
        throw new SpeechSynthesisError('service-unavailable', `语音引擎没有就绪: ${describe(error)}`)
      }
    }
    if (!this.facts) throw new SpeechSynthesisError('service-unavailable', '语音引擎没有就绪')
    signal.throwIfAborted()

    // Serialize engine access with the configured gap; the engine's own
    // queueing stays free for its internal retry paths.
    const wait = this.config.gapMs - (Date.now() - this.lastStartAt)
    if (wait > 0) await sleep(wait, signal)
    this.lastStartAt = Date.now()

    const id = ++this.requestSeq
    const channel = new RequestChannel(this.config.idleTimeoutMs)
    this.pendingRequests.set(id, channel)

    const onAbort = () => {
      if (channel.aborted) return
      channel.aborted = true
      this.#stopEngine()
      channel.fail(new SpeechSynthesisError('service-error', '合成已被取消'))
    }
    signal.addEventListener('abort', onAbort, { once: true })

    try {
      const resolvedVoice = this.#resolveVoice(input.voice)
      // 语速、增益参与缓存键：缓存存的是增益后的成品音频，键里不带参数
      // 就会改了设置还吐旧音频，调速/调增益听不出来。
      const cacheKey = SynthCache.key(this.facts.id, resolvedVoice, this.speedValue(), this.library.settings.gain, input.text)
      const hit = await this.cache.lookup(cacheKey)
      if (hit) {
        this.log('info', `合成缓存命中（${hit.length} 段，引擎未调用）`)
        for (const chunk of hit) yield chunk
        return
      }
      this.worker?.postMessage({ type: 'request', id, request: { text: input.text, voice: resolvedVoice, rate: this.speedValue(), pitch: 50 } })
      // Always sniff: some engines honor the requested pcm format, others
      // (cosyvoice & friends) hardcode mp3 — the sniff routes either way.
      const chunks = []
      for await (const chunk of applyGain(adapt(channel.raw(), 'auto', this.facts.sampleRate, this.log, signal), this.library.settings.gain * 100)) {
        chunks.push(chunk)
        yield chunk
      }
      this.failStreak = 0
      this.cache.store(cacheKey, chunks)
    } catch (error) {
      signal.throwIfAborted()
      this.failStreak++
      this.#maybeFallback(error)
      throw error
    } finally {
      signal.removeEventListener('abort', onAbort)
      this.pendingRequests.delete(id)
    }
  }

  /** Auto-fallback: after 3 consecutive synthesis failures, switch the active
   * engine to the next ready one and boot it. Settings.autoFallback gates it;
   * fallbackCount caps the run at 5 switches. */
  #maybeFallback(error) {
    if (!this.library.settings.autoFallback) return
    if (this.fallbackBusy || this.fallbackCount >= 5) return
    if (this.failStreak < 3) return
    const candidates = this.library.manifest.engines.filter(engine => engine.id !== this.library.manifest.activeId)
    const pick = candidates.find(engine => {
      try { return this.library.missingVars(engine.id).length === 0 } catch { return false }
    })
    if (!pick) return
    this.fallbackBusy = true
    this.fallbackCount++
    const from = this.library.active()?.name ?? this.library.manifest.activeId
    this.log('warn', `连续 ${this.failStreak} 次合成失败（${describe(error)}），自动切换备用引擎: ${pick.name} (${pick.id})`)
    this.lastFallback = { at: new Date().toISOString(), from, to: pick.name || pick.id }
    try { this.library.setActive(pick.id) } catch (e) { this.fallbackBusy = false; return }
    void this.reload()
      .then(() => this.hooks?.onEngineSwitch?.())
      .catch(e => this.log('error', '备用引擎启动失败:', describe(e)))
      .finally(() => { this.fallbackBusy = false; this.failStreak = 0 })
  }

  /** Live counters for the panel's 运行状态 card. */
  stats() {
    return {
      engine: this.facts?.name ?? null,
      cacheHits: this.cache.hits,
      cacheMisses: this.cache.misses,
      cacheMemory: this.cache.memory.size,
      cacheDisk: this.cache.diskCount,
      failStreak: this.failStreak,
      fallbackCount: this.fallbackCount,
      lastFallback: this.lastFallback,
    }
  }

  /** Reading speed as a TTS Server rate (0-100, 50 = original); the panel stores 1.00 = original. */
  speedValue() {
    const speed = this.library.settings.speed
    if (!Number.isFinite(speed) || speed <= 0) return 50
    return Math.min(100, Math.max(0, Math.round(speed * 50)))
  }

  /** Cancel whatever the engine is doing now (maps to PluginJS.onStop). */
  #stopEngine() {
    try { this.worker?.postMessage({ type: 'stop' }) } catch { }
  }

  async stop() {
    this.stopped = true
    const worker = this.worker
    this.worker = null
    this.pendingRequests.clear()
    this.pendingCalls.clear()
    if (worker) await worker.terminate().catch(() => { })
  }
}

function engineUserVars(record, config) {
  const out = {}
  for (const [key, def] of Object.entries(record.defVars || {})) {
    if (def && typeof def.value === 'string') out[key] = def.value
  }
  Object.assign(out, record.vars || {})
  // Host-owned overrides: the engine's own throttling is replaced by the
  // runtime gap, and the audio pipeline is pinned to the provider contract.
  out.gap_ms = '0'
  out.map_rate = '0'
  if (config.audioFormat !== 'auto') {
    out.format = config.audioFormat
    out.sample_rate = String(config.sampleRate)
  }
  return out
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms)
    timer.unref?.()
    signal.addEventListener('abort', () => { clearTimeout(timer); reject(signal.reason ?? new Error('aborted')) }, { once: true })
  })
}
