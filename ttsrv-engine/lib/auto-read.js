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
import { join } from 'node:path'
import { SpeechStream, splitSpeech, toSpeechText } from './speech-text.js'
import { wavWrap } from './wavwrap.js'

const describe = (error) => error instanceof Error ? error.message : String(error)

/** Text pieces per synthesis request: small enough that the first piece
 * synthesizes fast, big enough to keep prosody continuous. */
const PIECE_CHARS = 160
/** Emit one queue WAV roughly every this much audio (s16le mono bytes). */
const STREAM_BYTES = 28800 // 600ms at 24kHz
const STREAM_MIN_CHARS = 50
const STREAM_MAX_CHARS = 160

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
          const piece = SpeechStream.cut(stream.pending, STREAM_MIN_CHARS, STREAM_MAX_CHARS)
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
    const pieces = splitSpeech(speech, PIECE_CHARS)
    this.debugLog(`[synth] job start sessionId=${job.sessionId} pieces=${pieces.length}`)
    for (const piece of pieces) {
      const controller = new AbortController()
      const timeout = setTimeout(() => controller.abort(new Error('自动朗读合成超时')), 120000)
      try {
        const spec = this.ctx.textToSpeech.resolve({ text: piece })
        const sampleRate = this.runtime.facts?.sampleRate ?? this.config.sampleRate
        let buffer = []
        let buffered = 0
        let emitted = 0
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
          const wav = wavWrap([pcm], sampleRate)
          this.auto.items.push({ n: ++this.auto.seq, sessionId: job.sessionId, wav: wav.toString('base64'), at: Date.now(), part: emitted })
          this.persistSeq()
          while (this.auto.items.length > 16) this.auto.items.shift()
          this.#wake(this.auto)
        }
        for await (const bytes of this.ctx.textToSpeech.synthesize(spec, controller.signal)) {
          buffer.push(bytes)
          buffered += bytes.length
          if (buffered >= STREAM_BYTES) flush()
        }
        flush()
        this.debugLog(`[synth] piece done parts=${emitted}`)
      } finally {
        clearTimeout(timeout)
      }
    }
  }
}
