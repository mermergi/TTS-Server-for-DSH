/**
 * Rolling debug sink for the audio chain (audio-debug.log in the store dir).
 * Truncated past 256KB; every write is best effort and never throws.
 */
import { appendFileSync, statSync, truncateSync } from 'node:fs'
import { join } from 'node:path'

const LIMIT = 262144

export function createDebugLog(storeDir) {
  const path = join(storeDir, 'audio-debug.log')
  return (...parts) => {
    try {
      try { if (statSync(path).size > LIMIT) truncateSync(path) } catch { /* absent yet */ }
      appendFileSync(path, `${new Date().toISOString()} ${parts.map(p => typeof p === 'string' ? p : JSON.stringify(p)).join(' ')}\n`)
    } catch { /* best effort */ }
  }
}

export function debugPath(storeDir) {
  return join(storeDir, 'audio-debug.log')
}
