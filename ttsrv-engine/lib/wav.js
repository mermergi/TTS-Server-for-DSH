/**
 * WAV demuxer for streamed TTS output.
 *
 * The VoiceGenie engine can be configured to answer with `wav`; the DSH
 * synthesis contract wants headerless signed 16-bit little-endian mono PCM,
 * so the RIFF container must be stripped and the payload converted.
 */
export class WavDemux {
  constructor() {
    this.pending = []
    this.format = null
    this.pcmStarted = false
  }

  /** Feed one raw chunk; @returns an array of PCM chunks (possibly empty). */
  push(chunk) {
    if (this.pcmStarted) return [this.convert(chunk)]
    this.pending.push(Buffer.from(chunk))
    const head = Buffer.concat(this.pending)
    if (!this.looksLikeWav(head)) {
      // Not a RIFF stream — pass through untouched so misconfiguration is visible.
      this.pcmStarted = true
      return [new Uint8Array(head)]
    }
    const parsed = this.parseHeader(head)
    if (parsed === null) return []
    const { pcm, format } = parsed
    this.pending = []
    this.pcmStarted = true
    this.format = format
    return pcm.length > 0 ? [new Uint8Array(pcm)] : []
  }

  looksLikeWav(head) {
    return head.length >= 12 && head.toString('ascii', 0, 4) === 'RIFF' && head.toString('ascii', 8, 12) === 'WAVE'
  }

  /** @returns null while the header is incomplete. */
  parseHeader(head) {
    let offset = 12
    let format = null
    while (offset + 8 <= head.length) {
      const id = head.toString('ascii', offset, offset + 4)
      const size = head.readUInt32LE(offset + 4)
      if (id === 'fmt ' && offset + 8 + 16 <= head.length) {
        format = {
          audioFormat: head.readUInt16LE(offset + 8),
          channels: head.readUInt16LE(offset + 10),
          sampleRate: head.readUInt32LE(offset + 12),
          bits: head.readUInt16LE(offset + 22),
        }
      }
      if (id === 'data') {
        const start = offset + 8
        // Streaming WAV may carry a placeholder size; everything after this
        // point is PCM.
        return { pcm: head.subarray(start), format: format || { channels: 1, bits: 16, sampleRate: 0, audioFormat: 1 } }
      }
      offset += 8 + size + (size & 1)
    }
    return null
  }

  /** Convert one PCM chunk to 16-bit little-endian mono. */
  convert(chunk) {
    const buffer = Buffer.from(chunk)
    const format = this.format || { channels: 1, bits: 16 }
    if (format.bits === 16 && format.channels === 1) return new Uint8Array(buffer)
    if (format.bits === 16 && format.channels === 2) {
      const samples = Math.floor(buffer.length / 4)
      const out = Buffer.allocUnsafe(samples * 2)
      for (let i = 0; i < samples; i++) {
        const left = buffer.readInt16LE(i * 4)
        const right = buffer.readInt16LE(i * 4 + 2)
        out.writeInt16LE((left + right) >> 1, i * 2)
      }
      return new Uint8Array(out)
    }
    if (format.bits === 8 && format.channels === 1) {
      const out = Buffer.allocUnsafe(buffer.length * 2)
      for (let i = 0; i < buffer.length; i++) out.writeInt16LE((buffer[i] - 128) << 8, i * 2)
      return new Uint8Array(out)
    }
    throw new Error(`Unsupported WAV format: ${format.bits}-bit, ${format.channels} channel(s)`)
  }
}
