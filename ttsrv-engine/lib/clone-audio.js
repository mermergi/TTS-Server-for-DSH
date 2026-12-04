import { execFile } from 'node:child_process'
import { mkdtempSync } from 'node:fs'
import { readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

/**
 * 克隆音频预处理：下载一条音频链接，探测格式；符合复刻要求（WAV PCM）的
 * 原样转 data URI 透传，其余的用 ffmpeg 解码成 WAV PCM（尽量无损：不重编码
 * 有损压缩之外的东西，采样率在 16k–48k 内保持原值，出界才重采样，多声道
 * 降混为单声道）。返回 `data:<mime>;base64,...`，百炼 create_voice 的
 * audio 字段直接认 data URI。
 */

const FFMPEG_CANDIDATES = ['ffmpeg', '/data/data/com.termux/files/usr/bin/ffmpeg']
const FFPROBE_CANDIDATES = ['ffprobe', '/data/data/com.termux/files/usr/bin/ffprobe']

/** 百炼复刻直接认的容器：原样透传，不做任何重编码。 */
const PASS_THROUGH_MIMES = new Set(['audio/mpeg', 'audio/mp4', 'audio/aac', 'audio/flac'])

let ffmpegBin = null
let ffprobeBin = null
let binsPromise = null

function existsBin(bin) {
  return new Promise(resolve => {
    execFile(bin, ['-version'], { timeout: 5000 }, error => resolve(!error))
  })
}

function detectBins() {
  binsPromise ??= (async () => {
    ffmpegBin = ''
    ffprobeBin = ''
    for (const bin of FFMPEG_CANDIDATES) if (await existsBin(bin)) { ffmpegBin = bin; break }
    for (const bin of FFPROBE_CANDIDATES) if (await existsBin(bin)) { ffprobeBin = bin; break }
  })()
  return binsPromise
}

/** Magic-byte sniff of the downloaded audio. Returns { mime, ext } or null. */
export function detectAudioFormat(bytes) {
  const ascii = (start, count) => bytes.subarray(start, start + count).toString('latin1')
  if (bytes.length < 12) return null
  if (ascii(0, 4) === 'RIFF' && ascii(8, 4) === 'WAVE') return { mime: 'audio/wav', ext: 'wav' }
  if (ascii(0, 3) === 'ID3' || (bytes[0] === 0xFF && (bytes[1] & 0xE0) === 0xE0)) return { mime: 'audio/mpeg', ext: 'mp3' }
  if (ascii(4, 4) === 'ftyp') return { mime: 'audio/mp4', ext: 'm4a' }
  if (ascii(0, 4) === 'OggS') return { mime: 'audio/ogg', ext: 'ogg' }
  if (ascii(0, 4) === 'fLaC') return { mime: 'audio/flac', ext: 'flac' }
  if (bytes[0] === 0x1A && bytes[1] === 0x45 && bytes[2] === 0xDF && bytes[3] === 0xA3) return { mime: 'audio/webm', ext: 'webm' }
  if (ascii(0, 5) === '#!AMR') return { mime: 'audio/amr', ext: 'amr' }
  if (ascii(0, 4) === 'wOFF' || ascii(0, 4) === 'wOF2') return null // fonts, not audio
  return { mime: 'application/octet-stream', ext: 'bin' }
}

/** WAV header facts: { format, channels, sampleRate, bits } or null. */
export function wavInfo(bytes) {
  if (bytes.length < 44) return null
  if (bytes.toString('latin1', 0, 4) !== 'RIFF' || bytes.toString('latin1', 8, 12) !== 'WAVE') return null
  // Walk chunks; first fmt chunk wins.
  let offset = 12
  while (offset + 8 <= bytes.length) {
    const id = bytes.toString('latin1', offset, offset + 4)
    const size = bytes.readUInt32LE(offset + 4)
    if (id === 'fmt ' && size >= 16) {
      return {
        format: bytes.readUInt16LE(offset + 8),
        channels: bytes.readUInt16LE(offset + 10),
        sampleRate: bytes.readUInt32LE(offset + 12),
        bits: bytes.readUInt16LE(offset + 22),
      }
    }
    offset += 8 + size + (size % 2)
  }
  return null
}

export async function probeStream(file) {
  await detectBins()
  if (!ffprobeBin) return null
  return new Promise((resolve, reject) => {
    execFile(ffprobeBin, ['-v', 'error', '-select_streams', 'a:0',
      '-show_entries', 'stream=sample_rate,channels', '-of', 'json', file],
      { timeout: 15000, maxBuffer: 1 << 20 },
      (error, stdout) => error ? reject(error) : resolve(JSON.parse(stdout)))
  })
}

async function runFfmpeg(args) {
  await detectBins()
  if (!ffmpegBin) throw new Error('设备上没有 ffmpeg，无法做格式转换')
  await new Promise((resolve, reject) => {
    execFile(ffmpegBin, args, { timeout: 120000, maxBuffer: 1 << 20 }, (error, stdout, stderr) => {
      if (error) reject(new Error(`ffmpeg 转换失败: ${String(stderr || error.message).slice(-300)}`))
      else resolve()
    })
  })
}

/** Download the audio; follow redirects, browser-ish UA for hotlink-protected links. */
async function downloadAudio(url, debugLog) {
  const response = await fetch(url, {
    redirect: 'follow',
    signal: AbortSignal.timeout(90000),
    headers: {
      'user-agent': 'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124 Mobile Safari/537.36',
      accept: 'audio/*,*/*;q=0.9',
    },
  })
  if (!response.ok) throw new Error(`音频下载失败 HTTP ${response.status}: ${url.slice(0, 160)}`)
  const buffer = Buffer.from(await response.arrayBuffer())
  if (buffer.length < 1024) throw new Error(`下载到的音频太小（${buffer.length}B），不像有效音频`)
  debugLog?.(`[clone] 下载 ${buffer.length}B from ${url.slice(0, 120)}`)
  return buffer
}

/**
 * URL → data URI ready for voice enrollment.
 * - data: 输入同样走探测：不达标的照样规范化。
 * - 百炼认得的容器（mp3/m4a/flac、达标 WAV PCM）原样透传——比特级无损。
 * - 其余格式（ogg/webm/amr/未知）或参数出格的 WAV：ffmpeg 解码重打包为
 *   WAV PCM 16bit 单声道；采样率在 16k–48k 内保持原值，出界重采样到边界。
 */
export async function prepareCloneAudio(url, { log, debugLog } = {}) {
  let bytes
  if (/^data:/i.test(url)) {
    const comma = url.indexOf(',')
    if (comma < 0 || !/;base64(;|$)/i.test(url.slice(0, comma))) throw new Error('data URI 只支持 base64 编码')
    bytes = Buffer.from(url.slice(comma + 1), 'base64')
    if (bytes.length < 1024) throw new Error(`音频数据太小（${bytes.length}B）`)
  } else {
    if (!/^https?:/i.test(url)) throw new Error(`不是可下载的音频链接: ${url.slice(0, 160)}`)
    bytes = await downloadAudio(url, debugLog)
  }
  const format = detectAudioFormat(bytes)
  debugLog?.(`[clone] 格式探测: ${format ? format.mime : '未知'}（${(bytes.length / 1024).toFixed(0)}KB）`)

  if (format?.mime === 'audio/wav') {
    const info = wavInfo(bytes)
    if (info && info.format === 1 && info.bits === 16 && info.channels === 1
      && info.sampleRate >= 16000 && info.sampleRate <= 48000) {
      debugLog?.(`[clone] WAV PCM 已达标（${info.sampleRate}Hz/${info.channels}ch/${info.bits}bit），透传`)
      return `data:audio/wav;base64,${bytes.toString('base64')}`
    }
    debugLog?.(`[clone] WAV 参数出格（${JSON.stringify(info)}），交给 ffmpeg 规范化`)
  } else if (PASS_THROUGH_MIMES.has(format?.mime)) {
    debugLog?.(`[clone] ${format.mime} 百炼直接认，原样透传（无重编码）`)
    return `data:${format.mime};base64,${bytes.toString('base64')}`
  } else {
    debugLog?.(`[clone] ${format?.mime ?? '未知格式'} 百炼不收，交给 ffmpeg 转 WAV`)
  }

  const dir = mkdtempSync(join(tmpdir(), 'ttsrv-clone-'))
  try {
    const src = join(dir, `src.${format?.ext ?? 'bin'}`)
    const dst = join(dir, 'out.wav')
    await writeFile(src, bytes)

    let rate = null
    let channels = null
    try {
      const probed = await probeStream(src)
      rate = Number(probed?.streams?.[0]?.sample_rate) || null
      channels = Number(probed?.streams?.[0]?.channels) || null
    } catch { /* probe 失败就让 ffmpeg 保持原采样率 */ }

    const args = ['-y', '-hide_banner', '-i', src, '-vn', '-acodec', 'pcm_s16le']
    // 声道：单声道保持，多声道降混为单声道（语音克隆的标准输入）。
    if (channels !== null && channels > 1) args.push('-ac', '1')
    // 采样率出界才动它：低于 16k 提到 16k，高于 48k 降到 48k，区间内原样保留。
    if (rate !== null) args.push('-ar', String(Math.min(48000, Math.max(16000, rate))))
    args.push(dst)

    await runFfmpeg(args)
    const wav = await readFile(dst)
    const outInfo = wavInfo(wav)
    debugLog?.(`[clone] 转换完成: ${bytes.length}B → wav ${outInfo ? `${outInfo.sampleRate}Hz/${outInfo.channels}ch/${outInfo.bits}bit` : ''} ${wav.length}B`)
    if (log) log('info', `克隆音频已转换: ${format?.mime ?? '未知格式'} → WAV PCM（${(wav.length / 1024 / 1024).toFixed(2)}MB）`)
    return `data:audio/wav;base64,${wav.toString('base64')}`
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}
