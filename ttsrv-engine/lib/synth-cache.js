/**
 * Synthesis cache: memory LRU mirrored to disk.
 *
 * Memory side keeps the newest 100 results (Map insertion order = LRU with
 * delete-oldest eviction). Disk side mirrors results under
 * `<storeDir>/synth-cache/<sha256-24hex>.pcm` and keeps the newest 200 by
 * mtime. Every disk problem degrades to a miss — the cache is best-effort and
 * must never break synthesis.
 */
import { createHash } from 'node:crypto'
import { mkdir, readdir, readFile, stat, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

const MEMORY_MAX = 100
const DISK_MAX = 200

export class SynthCache {
  constructor(storeDir) {
    this.dir = join(storeDir, 'synth-cache')
    this.memory = new Map()
    this.hits = 0
    this.misses = 0
    this.diskCount = 0
    void this.#initDiskCount()
  }

  /** Full cache key: engine, voice and both audio-shaping settings — the
   * cache stores post-gain audio, so any parameter change must miss. */
  static key(engineId, voice, speedValue, gain, text) {
    return `${engineId}|${voice}|${speedValue}|${Math.round(gain * 100)}|${text}`
  }

  /** Memory hit, else disk hit (promoted into memory), else counted miss.
   * @returns {Buffer[] | null} the cached PCM chunks. */
  async lookup(key) {
    const hit = this.memory.get(key)
    if (hit) {
      this.hits++
      return hit
    }
    const disk = await this.#readDisk(key)
    if (disk) {
      this.hits++
      this.#remember(key, [disk])
      return [disk]
    }
    this.misses++
    return null
  }

  /** Store one synthesis result (memory + fire-and-forget disk write). */
  store(key, chunks) {
    this.#remember(key, chunks)
    void this.#writeDisk(key, chunks)
  }

  #remember(key, chunks) {
    this.memory.set(key, chunks)
    if (this.memory.size > MEMORY_MAX) {
      this.memory.delete(this.memory.keys().next().value)
    }
  }

  #path(key) {
    const hash = createHash('sha256').update(key).digest('hex').slice(0, 24)
    return join(this.dir, `${hash}.pcm`)
  }

  async #initDiskCount() {
    try { this.diskCount = (await readdir(this.dir)).length } catch { this.diskCount = 0 }
  }

  /** Read one disk cache entry; any problem is just a miss. */
  async #readDisk(key) {
    try {
      const data = await readFile(this.#path(key))
      if (data.length === 0 || data.length % 2 !== 0) return null
      return data
    } catch { return null }
  }

  /** Write one disk cache entry and trim the disk LRU. */
  async #writeDisk(key, chunks) {
    try {
      const all = Buffer.concat(chunks.map(chunk => Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)))
      if (all.length === 0) return
      await mkdir(this.dir, { recursive: true })
      await writeFile(this.#path(key), all)
      this.diskCount++
      if (this.diskCount > DISK_MAX) await this.#trim()
    } catch { /* cache write is best-effort */ }
  }

  /** Keep the newest 200 entries on disk, by mtime. */
  async #trim(maxFiles = DISK_MAX) {
    try {
      const names = await readdir(this.dir)
      const rows = []
      for (const name of names) {
        try {
          const s = await stat(join(this.dir, name))
          if (s.isFile()) rows.push({ name, mtime: s.mtimeMs })
        } catch { /* vanished mid-walk */ }
      }
      rows.sort((a, b) => a.mtime - b.mtime)
      const excess = Math.max(0, rows.length - maxFiles)
      for (const row of rows.slice(0, excess)) {
        try { await unlink(join(this.dir, row.name)) } catch { }
      }
      this.diskCount = rows.length - excess
    } catch { /* trim is best-effort */ }
  }
}
