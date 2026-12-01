/**
 * Auto-read controller: turns completed replies into queued mini WAVs the web
 * client long-polls and plays.
 *
 * Owns:
 * - the seq counters (turns + auto queue), seeded from the boot clock and
 *   floored by a persisted high-water mark (`seq.json`) so client `since`
 *   cursors survive host restarts and backward clock jumps;
 * - the streaming path (`agent/assistant-stream`): text deltas are cleaned,
 *   cut at sentence boundaries and enqueued while the reply is still
 *   generating;
 * - the turn-end fallback path (`session/event`): the final reply of a
 *   completed turn is read whole when streaming did not already cover it;
 * - the synthesis job chain: one job per piece, chunks streamed into ~600ms
 *   mini WAVs cut at 16-bit zero crossings so boundaries never click.
 *
 * Subagent and side sessions are filtered out everywhere.
 */
import { readFileSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { mkdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { detectHostPlayer, playWav, stopHostPlayer } from './host-player.js'
import { SpeechStream, splitSpeech, toSpeechText } from './speech-text.js'
import { wavWrap } from './wavwrap.js'
const describe = (error) => error instanceof Error ? error.message : String(error)

/** Emit one queue WAV roughly every this much audio (s16le mono bytes). */
const STREAM_BYTES = 28800 // 600ms at 24kHz

export class AutoRead {
  /** @param deps {{ ctx, runtime, library, config, debugLog, log }} */
  constructor({ ctx, runtime, library, config, debugLog, log }) {
    this.ctx = ctx
    this.runtime = runtime
    this.library = library
    this.config = config
    this.debugLog = debugLog
    this.log = log

    // Both counters seed from the boot clock: the web client keeps its `since`
    // cursors across a host restart, and a from-zero counter would make every
    // cursor larger than every new item — audio and chime would all be
    // filtered out silently. The seed is floored by the persisted high-water
    // mark so a clock that jumps backwards (power loss, late NTP sync) cannot
    // regress the counter under an open client's cursor either.
    this.seqFile = join(config.storeDir, 'seq.json')
    const bootSeq = (() => {
      try {
        const saved = JSON.parse(readFileSync(this.seqFile, 'utf8'))
        return Math.max(Date.now(), Number(saved.seq) + 1 || 0)
      } catch { return Date.now() }
    })()
    this.turns = { seq: bootSeq, log: [], waiters: [] }
    this.auto = { seq: bootSeq + 1, items: [], waiters: [], jobs: 0 }
    // ui-host 等消费方拿的是队列对象；实例级的播放控制/状态在这里补齐引用，
    // 否则 playbackMode/playing 读到 undefined，页面永远走 client 分支。
    Object.defineProperty(this.auto, 'playbackMode', { get: () => this.playbackMode })
    Object.defineProperty(this.auto, 'playing', { get: () => this.playing })
    this.auto.queuePlayback = (sessionId, pcm, sampleRate) => this.queuePlayback(sessionId, pcm, sampleRate)
    this.auto.stopPlayback = () => this.stopPlayback()
    this.debugLog(`[boot] host starting, seq seed=${bootSeq}`)

    // Coalescing async write: every pushed item marks dirty and one in-flight
    // write picks up the newest value, so a burst of mini WAVs costs one
    // write. Durability stays per-push (the write starts immediately); only
    // concurrent pushes share it. The boot seed is flushed once so the
    // high-water mark is on disk before the first item ever lands.
    this.seqWriteBusy = false
    this.seqWriteDirty = false
    this.persistSeq()
    this.pendingReplies = new Map() // sessionId -> { turn, text }
    this.autoChain = Promise.resolve()
    // Streaming state: attemptId -> { sessionId, turn, cleaner, pending }
    this.streams = new Map()
    this.streamedTurn = new Map() // sessionId -> turn already read via streaming

    // Playback backend. 'host' plays on the machine running DSH (no page
    // needed); 'client' falls back to page-side playback. Decided once per
    // host run: config switch + a platform player binary must both exist.
    this.playbackMode = 'client'
    this.player = null
    this.playbackDir = join(config.storeDir, 'playback')
    this.playChain = Promise.resolve()
    this.playSeq = 0
    /** Last time any page hit an auto-read/turns route (ui-host stamps it);
     * used to decide whether a reconnecting old tab is already listening. */
    this.clientSeenAt = 0
    // 手动朗读让位：外部合成（对话界面小喇叭）进行中时，自动朗读停当前段、
    // 挂起后续段；结束后 2s 恢复。playGen 代次用于「页面请求停止」时作废
    // 在途任务与排队片段。
    this.externalSynth = 0
    this.gateWaiters = []
    this.suppressUntil = 0
    this.currentPlay = null
    this.stopForSuppress = false
    this.playGen = 0
    this.hostBusy = 0
    this.playerReady = (async () => {
      if (config.hostPlayback === false) return
      this.player = await detectHostPlayer()
      if (!this.player) return
      await mkdir(this.playbackDir, { recursive: true })
      this.playbackMode = 'host'
      this.debugLog(`[boot] host playback via ${this.player.kind} (${this.player.bin})`)
    })()
  }

  /** Best-effort shutdown: kill a still-running host player. */
  dispose() {
    stopHostPlayer(this.player)
  }

  /** 外部合成开始（对话界面小喇叭等手动朗读）：停当前段、挂起后续段。 */
  externalSynthBegin() {
    this.externalSynth++
    if (this.externalSynth === 1) {
      this.debugLog('[auto] 手动朗读开始，自动朗读让位')
      this.stopForSuppress = this.playbackMode === 'host' && this.currentPlay !== null
      this.currentPlay?.stop?.()
      this.#wakeGate()
    }
  }

  /** 外部合成结束：2s 静音宽限后恢复自动朗读。 */
  externalSynthEnd() {
    this.externalSynth = Math.max(0, this.externalSynth - 1)
    if (this.externalSynth === 0) {
      this.suppressUntil = Date.now() + 2000
      this.debugLog('[auto] 手动朗读结束，2s 后恢复')
      setTimeout(() => this.#wakeGate(), 2100)
    }
    this.#wakeGate()
  }

  /** 等待让位结束（手动朗读进行中或静音宽限期内挂起）。 */
  async #waitGate() {
    while (this.externalSynth > 0 || Date.now() < this.suppressUntil) {
      await new Promise(resolve => this.gateWaiters.push(resolve))
    }
  }

  #wakeGate() {
    for (const wake of this.gateWaiters.splice(0)) wake()
  }

  /** 唤醒 /auto-read 的长轮询——playing 翻转时页面要立刻拿到，不然
   * host 模式下 items 不入队，状态最长 20s 才刷新。 */
  #notifyPlaying() {
    for (const done of this.auto.waiters.splice(0)) {
      try { done() } catch { /* waiter cleanup never throws */ }
    }
  }

  /** 页面小喇叭请求停止：作废在途任务与排队片段，立即停当前段。 */
  stopPlayback() {
    this.debugLog('[auto] 页面请求停止自动朗读')
    this.playGen++
    this.externalSynth = 0
    this.suppressUntil = 0
    this.stopForSuppress = this.playbackMode === 'host' && this.currentPlay !== null
    this.currentPlay?.stop?.()
    this.playChain = Promise.resolve()
    this.auto.items.length = 0
    this.#wakeGate()
  }

  /** 主机侧是否正在出声（页面用它同步小喇叭按钮的播放态）。 */
  get playing() {
    return this.playbackMode === 'host' && this.hostBusy > 0
  }

  /** Coalescing seq.json writer; call after every counter bump. */
  persistSeq() {
    this.seqWriteDirty = true
    if (this.seqWriteBusy) return
    this.seqWriteBusy = true
    void (async () => {
      try {
        while (this.seqWriteDirty) {
          this.seqWriteDirty = false
          await writeFile(this.seqFile, JSON.stringify({ seq: Math.max(this.turns.seq, this.auto.seq) }))
        }
      } catch { /* best effort */ }
      finally { this.seqWriteBusy = false }
    })()
  }

  /** Register the two event listeners through ctx.effect so the host cleans
   * them up on dispose. */
  attach() {
    this.ctx.effect(() => this.ctx.on('agent/assistant-stream', (payload) => this.onAssistantStream(payload)), 'ttsrv-auto-stream')
    this.ctx.effect(() => this.ctx.on('session/event', (session, event) => this.onSessionEvent(session, event)), 'ttsrv-turn-tracker')
  }

  /** Wake every long-poll waiter of one queue. */
  #wake(queue) {
    for (const waiter of queue.waiters.splice(0)) waiter()
  }

  #sessionOf(agentOrSession, headerId) {
    return agentOrSession?.session?.id ?? String(agentOrSession?.session?.header?.id ?? headerId ?? '')
  }

  /** Streaming auto-read: the agent loop emits every text delta live, so
   * synthesis starts while the reply is still being generated instead of
   * waiting for turn/end. */
  onAssistantStream(payload) {
    try {
      // agentEvents.emit dispatches [carrier, name, payload] through
      // EventsService, which consumes the carrier and the name — listeners
      // receive payload only, with the agent injected into it.
      const frame = payload?.frame
      const agent = payload?.agent
      if (!frame || !agent) return
      if (frame.type === 'start') {
        const origin = agent?.session?.header?.origin
        this.debugLog(`[stream] start attempt=${frame.attemptId} turn=${frame.turn} origin=${String(origin)}`)
        if (origin === 'subagent' || origin === 'side') return
        if (!this.library.settings.autoRead) return
        this.streams.set(frame.attemptId, {
          sessionId: this.#sessionOf(agent),
          turn: frame.turn,
          cleaner: new SpeechStream(),
          pending: '',
        })
        return
      }
      if (frame.type === 'chunk') {
        const stream = this.streams.get(frame.attemptId)
        if (!stream || frame.chunk?.type !== 'text-delta') return
        if (!this.library.settings.autoRead) return
        stream.pending += stream.cleaner.push(frame.chunk.text)
        for (;;) {
          const piece = this.#cutPending(stream.pending)
          if (piece === null) break
          stream.pending = stream.pending.slice(piece.length)
          this.debugLog(`[stream] piece cut turn=${stream.turn} chars=${piece.length}`)
          this.#speakStreamPiece(stream, piece)
        }
        return
      }
      if (frame.type === 'end') {
        const stream = this.streams.get(frame.attemptId)
        this.streams.delete(frame.attemptId)
        if (!stream) return
        this.debugLog(`[stream] end attempt=${frame.attemptId} turn=${stream.turn} outcome=${JSON.stringify(frame.outcome ?? null)} pending=${stream.pending.length}`)
        this.streams.forEach((s, id) => { if (s.turn < stream.turn) this.streams.delete(id) })
        if (!this.library.settings.autoRead) return
        // Only a committed assistant/message has visible text worth reading;
        // failed/abandoned attempts drop their partial text silently.
        if (frame.outcome?.kind !== 'committed' || frame.outcome.eventType !== 'assistant/message') return
        const tail = `${stream.pending}${stream.cleaner.flush()}`.trim()
        if (tail !== '') this.#speakStreamPiece(stream, tail)
      }
    } catch (error) {
      this.debugLog(`[stream] FAILED: ${describe(error)}`)
      this.log('warn', '流式朗读处理失败:', describe(error))
    }
  }

  #speakStreamPiece(stream, piece) {
    this.streamedTurn.set(stream.sessionId, stream.turn)
    this.enqueueJob({ sessionId: stream.sessionId, text: piece })
  }

  /** Effective slicing settings; the panel can change them live. */
  #pieceMax() {
    return Math.min(500, Math.max(40, Math.round(Number(this.library.settings.pieceMax) || 160)))
  }

  #pieceMode() {
    return ['punctuation', 'paragraph', 'fixed'].includes(this.library.settings.pieceMode) ? this.library.settings.pieceMode : 'punctuation'
  }

  /** Cut the next streaming piece off pending speakable text, following the
   * panel's slicing mode: punctuation cuts at sentence ends (default),
   * paragraph only at line breaks, fixed at exact char counts. */
  #cutPending(pending) {
    const max = this.#pieceMax()
    const min = Math.max(20, Math.round(max * 0.3))
    const mode = this.#pieceMode()
    if (mode === 'fixed') return pending.length >= max ? pending.slice(0, max) : null
    if (mode === 'paragraph') {
      if (pending.length < min) return null
      const nl = pending.lastIndexOf('\n')
      if (nl >= min - 1) return pending.slice(0, nl + 1)
      return pending.length >= max ? pending.slice(0, max) : null
    }
    return SpeechStream.cut(pending, min, max)
  }

  /** Turn-end tracking + fallback read for turns streaming did not cover. */
  onSessionEvent(session, event) {
    try {
      const sessionId = session?.id ?? String(session?.header?.id ?? '')
      if (event?.type === 'assistant/message') {
        // Track the latest reply per session; the final one of a turn is what
        // gets read when the turn completes.
        const origin = session?.header?.origin
        if (origin === 'subagent' || origin === 'side') return
        const blocks = event.data?.message?.content ?? []
        const text = blocks.filter(block => block?.type === 'text').map(block => String(block.text ?? '')).join('\n\n')
        if (text.trim() === '') return
        const key = sessionId
        const current = this.pendingReplies.get(key)
        const turn = event.data?.turn ?? 0
        if (!current || turn >= current.turn) this.pendingReplies.set(key, { turn, text })
        return
      }
      if (event?.type !== 'turn/end') return
      const origin = session?.header?.origin
      if (origin === 'subagent' || origin === 'side') return
      this.turns.log.push({
        n: ++this.turns.seq,
        sessionId,
        turn: event.data?.turn ?? 0,
        reason: event.data?.reason ?? {},
        at: Date.now(),
      })
      this.persistSeq()
      if (this.turns.log.length > 30) this.turns.log.shift()
      this.#wake(this.turns)
      const reason = event.data?.reason
      const completed = reason?.kind === 'completed' || reason === 'completed'
      if (!completed || !this.library.settings.autoRead) {
        this.debugLog(`[turn-end] skip turn=${event.data?.turn} completed=${completed} autoRead=${this.library.settings.autoRead}`)
        return
      }
      // The streaming path already read this turn piece by piece — the
      // turn/end fallback would duplicate it.
      if (this.streamedTurn.get(sessionId) === (event.data?.turn ?? 0)) {
        this.debugLog(`[turn-end] skip turn=${event.data?.turn} (streaming already read it)`)
        return
      }
      const reply = this.pendingReplies.get(sessionId)
      this.pendingReplies.delete(sessionId)
      if (!reply || reply.turn !== (event.data?.turn ?? 0)) {
        this.debugLog(`[turn-end] skip turn=${event.data?.turn} (no matching reply)`)
        return
      }
      this.debugLog(`[turn-end] fallback turn=${event.data?.turn} chars=${reply.text.length}`)
      this.enqueueJob({ sessionId, text: reply.text })
    } catch (error) {
      this.log('warn', 'session 事件处理失败:', describe(error))
    }
  }

  /** Queue one auto-read job; pieces are synthesized strictly in order. */
  enqueueJob(job) {
    this.auto.jobs++
    this.autoChain = this.autoChain
      .then(() => this.#processJob(job))
      .catch(error => {
        this.debugLog(`[synth] FAILED: ${describe(error)}`)
        this.log('warn', `自动朗读合成失败: ${describe(error)}`)
      })
      .finally(() => { this.auto.jobs-- })
  }

  async #processJob(job) {
    const speech = toSpeechText(job.text)
    if (speech === '') return
    const pieces = splitSpeech(speech, this.#pieceMax(), this.#pieceMode())
    this.debugLog(`[synth] job start sessionId=${job.sessionId} pieces=${pieces.length}`)
    // Host playback is decided once detection finishes; every job waits for
    // it so early pieces can't take the client path and double with the host.
    await this.playerReady
    const hostPlay = this.playbackMode === 'host'
    const gen = this.playGen
    for (const piece of pieces) {
      // 手动朗读进行中（或页面刚点了停止）：先让位；代次作废则整个任务丢弃。
      await this.#waitGate()
      if (gen !== this.playGen) {
        this.debugLog(`[synth] job dropped sessionId=${job.sessionId}（页面停止）`)
        return
      }
      const controller = new AbortController()
      const timeout = setTimeout(() => controller.abort(new Error('自动朗读合成超时')), 120000)
      try {
        // 直接走 runtime（provider 层），不经过 textToSpeech 服务——服务会
        // 把这次调用转回 provider.synthesize，被误判成外部手动朗读。
        // 音色读注册表里保存的偏好（小喇叭朗读用的那个），读不到用引擎默认。
        let voice
        try {
          const snap = this.ctx.textToSpeech.snapshot()
          const view = snap.providers?.find(p => p.id === snap.selected)
          voice = view?.voice
        } catch { /* registry not ready yet */ }
        const sampleRate = this.runtime.facts?.sampleRate ?? this.config.sampleRate
        let buffer = []
        let buffered = 0
        let emitted = 0
        // In host mode the whole piece accumulates into one WAV file — a
        // per-piece file keeps the serial player queue gapless at piece
        // boundaries instead of spawning the player every ~600ms.
        const pieceChunks = []
        // Cut at the nearest 16-bit zero crossing so the waveform stays
        // continuous across mini WAV boundaries — arbitrary cuts click.
        // A final flush smaller than the stream window takes everything.
        const cutAtCrossing = (all) => {
          const evenLen = all.length - (all.length % 2)
          if (evenLen <= STREAM_BYTES) return evenLen
          for (let i = STREAM_BYTES; i > STREAM_BYTES - 4800 && i >= 2; i -= 2) {
            const prev = all.readInt16LE(i - 2)
            const next = all.readInt16LE(i)
            if ((prev <= 0 && next >= 0) || (prev >= 0 && next <= 0)) return i
          }
          return STREAM_BYTES
        }
        const flush = () => {
          if (buffered === 0) return
          const all = Buffer.concat(buffer)
          const cut = cutAtCrossing(all)
          const pcm = all.subarray(0, cut)
          const rest = all.subarray(cut)
          buffer = rest.length > 0 ? [rest] : []
          buffered = rest.length
          emitted += 1
          if (hostPlay) {
            if (gen === this.playGen) pieceChunks.push(Buffer.from(pcm))
            return
          }
          if (gen !== this.playGen) return
          const wav = wavWrap([pcm], sampleRate)
          this.auto.items.push({ n: ++this.auto.seq, sessionId: job.sessionId, wav: wav.toString('base64'), at: Date.now(), part: emitted, delivered: false })
          this.persistSeq()
          // The backlog must survive until a page picks it up: synthesis and
          // delivery must not depend on a panel page being open. Items stay
          // queued until delivered (flag flipped by the /auto-read route);
          // delivered ones get a 60s grace for any second tab, then go. The
          // hard cap bounds memory for very long unread stretches.
          const now = Date.now()
          while (this.auto.items.length > 0 && this.auto.items[0].delivered && now - this.auto.items[0].at > 60000) this.auto.items.shift()
          while (this.auto.items.length > 240) this.auto.items.shift()
          this.#wake(this.auto)
        }
        for await (const bytes of this.runtime.synthesize({ text: piece, voice }, controller.signal)) {
          buffer.push(bytes)
          buffered += bytes.length
          if (buffered >= STREAM_BYTES) flush()
        }
        flush()
        this.debugLog(`[synth] piece done parts=${emitted}`)
        if (hostPlay && pieceChunks.length > 0) {
          await this.#queueHostPlayback(job.sessionId, Buffer.concat(pieceChunks), sampleRate)
        }
      } finally {
        clearTimeout(timeout)
      }
    }
  }

  /** Queue one raw s16le PCM buffer through the host playback chain — the
   * panel's audition uses it so test audio never overlaps auto playback. */
  queuePlayback(sessionId, pcm, sampleRate) {
    return this.#queueHostPlayback(sessionId, pcm, sampleRate)
  }

  /** Serialize one piece through the platform player; on player failure the
   * piece falls back to the client queue and later pieces follow it. */
  #queueHostPlayback(sessionId, pcm, sampleRate) {
    const gen = this.playGen
    const file = join(this.playbackDir, `p${Date.now()}-${this.playSeq++}.wav`)
    const durationMs = Math.round(pcm.length / (2 * sampleRate) * 1000)
    this.playChain = this.playChain
      .then(async () => {
        if (gen !== this.playGen) { await rm(file, { force: true }); return }
        await this.#waitGate()
        if (gen !== this.playGen) { await rm(file, { force: true }); return }
        await writeFile(file, wavWrap([pcm], sampleRate))
        if (this.hostBusy === 0) this.#notifyPlaying()
        const handle = playWav(this.player, file, durationMs)
        this.currentPlay = handle
        this.hostBusy++
        try {
          await handle.promise
        } finally {
          this.hostBusy--
          if (this.currentPlay === handle) this.currentPlay = null
          if (this.hostBusy === 0) this.#notifyPlaying()
        }
        await rm(file, { force: true })
      })
      .catch(async error => {
        this.debugLog(`[host-play] FAILED: ${error instanceof Error ? error.message : String(error)}`)
        if (this.stopForSuppress) {
          // 让位中断：当前段被手动朗读打断，丢弃本段，不切页面模式。
          this.stopForSuppress = false
          await rm(file, { force: true })
          return
        }
        if (gen !== this.playGen) { await rm(file, { force: true }); return }
        // The piece never reached the speaker: hand it to the page queue and
        // switch the session to page playback so nothing after it is lost.
        if (this.playbackMode === 'host') {
          this.playbackMode = 'client'
          this.auto.items.push({ n: ++this.auto.seq, sessionId, wav: wavWrap([pcm], sampleRate).toString('base64'), at: Date.now(), part: 1, delivered: false })
          this.persistSeq()
          this.#wake(this.auto)
        }
        await rm(file, { force: true })
        this.log('warn', `主机侧播放失败，已切回页面播放: ${error instanceof Error ? error.message : String(error)}`)
      })
    return this.playChain
  }
}
