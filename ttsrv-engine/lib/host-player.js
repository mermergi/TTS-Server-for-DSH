/**
 * Host-side audio playback: plays a WAV file on the machine running DSH, so
 * automatic reading works with no page open. Per-platform candidate chains —
 * the first available binary wins:
 *
 * - Android/Termux: termux-media-player (Termux:API), paplay (Termux
 *   pulseaudio), sox `play`, tinyplay (tinyalsa), ffplay.
 * - macOS: afplay.
 * - Windows: PowerShell Media.SoundPlayer (PlaySync, blocking).
 * - Linux: paplay / pw-play / aplay / ffplay / mpv.
 *
 * A native-APK Node runtime (no shell PATH with player binaries) has no
 * candidate at all and stays on page playback.
 */
import { execFile } from 'node:child_process'

/** First player per platform: [bin, kind, argPrefix]. kind 'block' waits for
 * exit; 'termux' returns immediately and needs a duration sleep. */
const CANDIDATES = {
  android: [
    ['termux-media-player', 'termux', ['play']],
    ['paplay', 'block', []],
    ['play', 'block', []],
    ['tinyplay', 'block', []],
    ['ffplay', 'block', ['-nodisp', '-autoexit', '-loglevel', 'quiet']],
  ],
  darwin: [['afplay', 'block', []]],
  win32: [['powershell', 'ps1', []]],
  linux: [
    ['paplay', 'block', []],
    ['pw-play', 'block', []],
    ['aplay', 'block', ['-q']],
    ['ffplay', 'block', ['-nodisp', '-autoexit', '-loglevel', 'quiet']],
    ['mpv', 'block', ['--no-video', '--really-quiet']],
  ],
}

function which(bin) {
  return new Promise(resolve => {
    if (process.platform === 'win32') {
      execFile('powershell', ['-NoProfile', '-Command', `(Get-Command '${bin}' -ErrorAction SilentlyContinue).Source`], { timeout: 10000 }, (error, stdout) => {
        resolve(error ? null : String(stdout).trim() || null)
      })
    } else {
      execFile('sh', ['-c', `command -v ${bin}`], { timeout: 10000 }, (error, stdout) => {
        resolve(error ? null : String(stdout).trim() || null)
      })
    }
  })
}

/**
 * Detect the host player.
 * @returns {Promise<{bin, kind, args}|null>} the first available player, or
 *   null when the platform has none (caller stays on page playback).
 */
export async function detectHostPlayer() {
  for (const [bin, kind, args] of CANDIDATES[process.platform] ?? []) {
    const path = await which(bin)
    if (path) return { bin: path, kind, args }
  }
  return null
}

/** Run the player for one WAV file.
 * @returns {{ promise: Promise<void>, stop: () => void }} stop interrupts the
 *   playback (kills the child / stops the termux media service) and settles
 *   the promise. */
export function playWav(player, file, durationMs) {
  if (player.kind === 'termux') {
    // termux-media-player hands the file to the Android media service and
    // returns immediately; wait out the audio duration so pieces stay in
    // order and don't overlap.
    let timer
    let settle
    const promise = new Promise(resolve => { settle = resolve; timer = setTimeout(resolve, durationMs + 120) })
    const stop = () => {
      clearTimeout(timer)
      try { execFile(player.bin, ['stop'], { timeout: 5000 }, () => { }) } catch { /* never throws */ }
      settle()
    }
    try { execFile(player.bin, [...player.args, file], { timeout: durationMs + 30000 }, () => { }) } catch { /* reported via the chain, not the spawn */ }
    return { promise, stop }
  }
  let child
  const promise = new Promise((resolve, reject) => {
    if (player.kind === 'ps1') {
      child = execFile(player.bin, ['-NoProfile', '-Sta', '-Command',
        `(New-Object Media.SoundPlayer '${file.replace(/'/g, "''")}').PlaySync()`],
        { timeout: durationMs + 30000 })
    } else {
      child = execFile(player.bin, [...player.args, file], { timeout: durationMs + 30000 })
    }
    child.on('error', reject)
    child.on('close', code => code === 0 ? resolve() : reject(new Error(`播放器退出 ${code}`)))
  })
  return { promise, stop: () => child.kill() }
}

/** Best-effort shutdown: only the termux media service keeps playing after
 * the process dies; every other candidate is a child process already gone. */
export function stopHostPlayer(player) {
  if (player?.kind !== 'termux') return
  try {
    execFile(player.bin, ['stop'], { timeout: 5000 }, () => { })
  } catch { /* never throws */ }
}
