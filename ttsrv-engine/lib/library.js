/**
 * Imported-engine library.
 *
 * Engines are TTS Server plugin files the user imports explicitly — either the
 * JSON export bundles (an object or array of plugin entries) or raw `.js`
 * scripts. Imports are copied into the store, indexed in a manifest with
 * per-engine variable overrides, and picked by `activeId`. The manifest is the
 * source of truth; a polling watcher lets outside edits (or another process)
 * take effect without a DSH restart.
 */
import { readFileSync, writeFileSync, mkdirSync, existsSync, unlinkSync, statSync, copyFileSync } from 'node:fs'
import { join } from 'node:path'
import vm from 'node:vm'
import { parseReadRules, readSettings } from './read-rules.js'
import { createHash, randomBytes } from 'node:crypto'

function describe(error) {
  return error instanceof Error ? error.message : String(error)
}

function slug(text) {
  const cleaned = String(text || '')
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fff]+/g, '-')
    .replace(/^-+|-+$/g, '')
  return cleaned || 'engine'
}

/** Decide whether a plugin targets a local service (loopback) or a network
 * (cloud) API from its endpoint defaults. Returns 'local' | 'network'. */
function classifyKind(code) {
  const text = String(code || '')
  const loopback = /https?:\/\/(?:127\.0\.0\.1|localhost|0\.0\.0\.0|\[::1\])/i.test(text)
  const remote = /https?:\/\/(?!(?:127\.0\.0\.1|localhost|0\.0\.0\.0|\[::1\]))[a-z0-9.-]+\.[a-z]{2,}/i.test(text)
  if (loopback && !remote) return 'local'
  return 'network'
}

export class EngineLibrary {
  /**
   * @param storeDir - directory holding imported engine files and `manifest.json`.
   * @param log - (level, ...parts) logger.
   */
  constructor(storeDir, log = () => { }) {
    this.storeDir = storeDir
    this.log = log
    this.manifest = { engines: [], activeId: '' }
    this.#loadManifest()
  }

  #loadManifest() {
    try {
      const path = join(this.storeDir, 'manifest.json')
      if (existsSync(path)) {
        const parsed = JSON.parse(readFileSync(path, 'utf8'))
        this.manifest = {
          engines: Array.isArray(parsed.engines) ? parsed.engines : [],
          activeId: typeof parsed.activeId === 'string' ? parsed.activeId : '',
          ...(parsed.settings && typeof parsed.settings === 'object' ? { settings: parsed.settings } : {}),
          ...(parsed.bundledEngineVersion ? { bundledEngineVersion: String(parsed.bundledEngineVersion) } : {}),
        }
        // Pre-ratio settings stored speed as 0-100 (50 = normal) and gain as
        // percent; migrate both to 1.00 = original scales.
        const s = this.manifest.settings
        if (s) {
          if (typeof s.speed === 'number' && s.speed > 2) s.speed = s.speed / 50
          if (typeof s.gain === 'number' && s.gain > 3) s.gain = s.gain / 100
        }
      }
    } catch (error) {
      this.log('warn', '引擎库 manifest 读取失败，当作空库:', describe(error))
      this.manifest = { engines: [], activeId: '' }
    }
  }

  #saveManifest() {
    mkdirSync(this.storeDir, { recursive: true })
    const path = join(this.storeDir, 'manifest.json')
    const tmp = path + '.tmp'
    writeFileSync(tmp, JSON.stringify(this.manifest, null, 2))
    try {
      unlinkSync(path)
    } catch { }
    try {
      copyFileSync(tmp, path)
      unlinkSync(tmp)
    } catch (error) {
      // Fall back to a direct write when the copy trick is unavailable.
      writeFileSync(path, JSON.stringify(this.manifest, null, 2))
      try { unlinkSync(tmp) } catch { }
      this.log?.('warn', 'manifest 写入回退: ' + describe(error))
    }
  }

  /** Remember which bundle version already seeded the built-in engine list.
   * Auto-import runs once per version, so a user removing an engine is not
   * undone on every restart; a bundle upgrade seeds again. */
  setBundledEngineVersion(version) {
    this.manifest.bundledEngineVersion = String(version)
    this.#saveManifest()
  }

  /** @returns [{id, name, pluginId, file, source, importedAt, vars, active}] */
  list() {
    return this.manifest.engines.map(engine => ({ ...engine, vars: { ...engine.vars }, active: engine.id === this.manifest.activeId }))
  }

  /** The manifest record of the active engine, or null. */
  active() {
    return this.manifest.engines.find(engine => engine.id === this.manifest.activeId) ?? null
  }

  setActive(id) {
    if (!this.manifest.engines.some(engine => engine.id === id)) {
      throw new Error(`引擎库里没有 ${id}，先用 list 查看已导入的引擎`)
    }
    this.manifest.activeId = id
    this.#saveManifest()
    return this.active()
  }

  /**
   * Import one TTS Server plugin file: a JSON export bundle (object or array)
   * or a raw `.js` plugin script. @returns summaries of the entries added.
   */
  importFromPath(sourcePath) {
    const raw = readFileSync(sourcePath)
    const isJson = /^\s*[\[{]/.test(raw.toString('utf8', 0, 64))
    if (isJson) {
      let parsed
      try {
        parsed = JSON.parse(raw.toString('utf8'))
      } catch (error) {
        throw new Error(`不是有效的 JSON: ${describe(error)}`)
      }
      const entries = Array.isArray(parsed) ? parsed : [parsed]
      const plugins = entries.filter(entry => entry && typeof entry.code === 'string')
      if (plugins.length === 0) throw new Error('JSON 里没有任何带 code 的插件条目')
      return plugins.map(entry => this.#add({ entry, source: sourcePath }))
    }
    // Raw script: the code is the file itself; TTS Server stores vars in the
    // script, so there are no defaults to inherit. The file name (minus the
    // conventional "ttsrv-plugin-" prefix and extension) names the engine.
    if (raw.length < 16) throw new Error('文件太小，不像插件脚本')
    const fileName = sourcePath.split('/').pop().replace(/\.js$/i, '').replace(/^ttsrv-plugin-/, '')
    return [this.#add({ entry: { code: raw.toString('utf8'), name: fileName }, source: sourcePath })]
  }

  /** Import raw JSON text (already-read plugin bundle) or JS source. */
  importFromText(text, suggestedName = 'pasted') {
    const trimmed = text.trim()
    if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
      const parsed = JSON.parse(trimmed)
      const entries = Array.isArray(parsed) ? parsed : [parsed]
      const plugins = entries.filter(entry => entry && typeof entry.code === 'string')
      if (plugins.length === 0) throw new Error('JSON 里没有任何带 code 的插件条目')
      return plugins.map(entry => this.#add({ entry, source: suggestedName }))
    }
    if (trimmed.length < 16) throw new Error('内容太短，不像插件脚本')
    return [this.#add({ entry: { code: trimmed, name: '' }, source: suggestedName })]
  }

  #add({ entry, source }) {
    mkdirSync(this.storeDir, { recursive: true })
    const base = slug(entry.pluginId || entry.name || source)
    const hash = createHash('sha1').update(entry.code).digest('hex').slice(0, 8)
    const id = `${base}-${hash}`
    const file = join(this.storeDir, `${id}.js`)
    writeFileSync(file, entry.code)
    const kind = entry.kind === 'local' || entry.kind === 'network' ? entry.kind : classifyKind(entry.code)
    const record = {
      id,
      file,
      name: entry.name || entry.pluginId || id,
      pluginId: entry.pluginId || '',
      author: entry.author || '',
      kind,
      source,
      importedAt: new Date().toISOString(),
      // Imported userVars become per-engine variable defaults; overrides set
      // through the tool land in `vars` and win.
      vars: { ...(entry.userVars || {}) },
      ...this.#varMeta({ entry }),
      bytes: entry.code.length,
    }
    const existing = this.manifest.engines.find(engine => engine.id === id)
    if (existing) {
      // Re-import of the same engine: keep the user's saved variable values
      // and per-engine customizations instead of resetting them.
      const keptVars = existing.vars ?? {}
      const keptAliases = existing.voiceAliases
      const keptCache = existing.voiceCache
      Object.assign(existing, record)
      existing.vars = { ...record.vars, ...keptVars }
      if (keptAliases) existing.voiceAliases = keptAliases
      if (keptCache) existing.voiceCache = keptCache
      this.log('info', `引擎已存在，覆盖导入: ${record.name} (${id})`)
    } else {
      this.manifest.engines.push(record)
    }
    if (!this.manifest.activeId) this.manifest.activeId = id
    this.#saveManifest()
    return { ...record, active: record.id === this.manifest.activeId }
  }

  remove(id) {
    const before = this.manifest.engines.length
    this.manifest.engines = this.manifest.engines.filter(engine => engine.id !== id)
    if (this.manifest.engines.length === before) throw new Error(`引擎库里没有 ${id}`)
    try { unlinkSync(join(this.storeDir, `${id}.js`)) } catch { }
    if (this.manifest.activeId === id) this.manifest.activeId = this.manifest.engines[0]?.id ?? ''
    this.#saveManifest()
  }

  /** Variable metadata for an import: JSON entries carry defVars themselves;
   * .js plugins get PluginJS.vars parsed (label/hint/binding/required/default),
   * falling back to a bare usage scan when the code can't be evaluated. */
  #varMeta({ entry, code }) {
    const source = code ?? entry.code
    if (Object.keys(entry.defVars || {}).length > 0) {
      const defVars = {}
      for (const [key, def] of Object.entries(entry.defVars)) {
        if (!def || typeof def !== 'object') continue
        defVars[key] = { ...def }
      }
      if (Object.keys(defVars).length > 0) return { defVars, defSource: 'declared' }
    }
    const parsed = this.#parseDeclaredVars(source)
    if (parsed) return { defVars: parsed, defSource: 'declared' }
    return { defVars: this.#scanUserVars(source), defSource: 'scanned' }
  }

  /** Evaluate a .js plugin far enough to read `PluginJS.vars` declarations.
   * Top-level statements only build objects/functions, so a bare sandbox is
   * enough; anything that explodes falls back to the usage scan. */
  #parseDeclaredVars(code) {
    if (!/['"]?vars['"]?\s*:/.test(code)) return null
    try {
      const context = vm.createContext({ console: { log() { }, warn() { }, error() { } } })
      const epilogue = '\n;globalThis.__meta = (typeof PluginJS !== "undefined" && PluginJS && PluginJS.vars) ? PluginJS.vars : null'
      const vars = vm.runInContext(code + epilogue, context, { timeout: 3000 })
      if (!vars || typeof vars !== 'object') return null
      const defVars = {}
      for (const [key, def] of Object.entries(vars)) {
        if (!def || typeof def !== 'object') continue
        const meta = {
          label: String(def.label ?? key),
          hint: String(def.hint ?? ''),
          binding: String(def.binding ?? ''),
          loginUrl: String(def.loginUrl ?? ''),
          loginDesc: String(def.loginDesc ?? ''),
          // 必填：插件显式声明的才算数；没声明的保持 undefined（面板不标）
          ...(def.required !== undefined ? { required: def.required === true } : {}),
          // 默认值：`default` 字段，兼容直接写在 `value` 上的写法
          ...(def.default !== undefined ? { value: String(def.default) }
            : def.value !== undefined ? { value: String(def.value) } : {}),
        }
        defVars[key] = meta
      }
      return Object.keys(defVars).length > 0 ? defVars : null
    } catch {
      return null
    }
  }

  /** Scan engine code for ttsrv.userVars reads; bare .js plugins carry no
   * variable metadata, so this is the only way to offer an editor that is not
   * guesswork. Scanned entries are optional (no binding) — the engine decides
   * itself whether a missing key breaks it. */
  #scanUserVars(code) {
    const keys = []
    const patterns = [
      /ttsrv\.userVars\[(['"])([A-Za-z0-9_.\-]+)\1/g,
      /\buserVar\((['"])([A-Za-z0-9_.\-]+)\1/g,
      /\buserVars\.([A-Za-z0-9_]+)/g,
    ]
    for (const pattern of patterns) {
      let match
      while ((match = pattern.exec(code))) {
        const key = match[2] ?? match[1]
        if (key && !keys.includes(key)) keys.push(key)
      }
    }
    const defVars = {}
    for (const key of keys) {
      defVars[key] = {
        label: key,
        hint: '从插件代码里扫描到（.js 插件不自带变量声明）；是否必填由引擎逻辑决定',
        binding: '',
      }
    }
    return defVars
  }

  /** One-time metadata pass for engines imported before declared-var parsing
   * existed: if their stored file now yields PluginJS.vars, upgrade defVars. */
  #ensureScanned(record) {
    if (record.defSource === 'declared') return
    record.scanned = true
    try {
      if (record.file) {
        const parsed = this.#parseDeclaredVars(readFileSync(record.file, 'utf8'))
        if (parsed) {
          record.defVars = parsed
          record.defSource = 'declared'
          this.log('info', `引擎 ${record.name}：从插件声明解析到变量 ${Object.keys(parsed).join(', ')}`)
        } else if ((!record.defVars || Object.keys(record.defVars).length === 0)) {
          const scanned = this.#scanUserVars(readFileSync(record.file, 'utf8'))
          if (Object.keys(scanned).length > 0) {
            record.defVars = scanned
            this.log('info', `引擎 ${record.name}：从代码扫描到变量 ${Object.keys(scanned).join(', ')}`)
          }
        }
        this.#saveManifest()
      }
    } catch { /* unreadable file: keep going with what we have */ }
  }

  /** Variables of one engine: defVars metadata overlaid with stored values. */
  varsOf(id) {
    const record = this.manifest.engines.find(engine => engine.id === id)
    if (!record) throw new Error(`引擎库里没有 ${id}`)
    this.#ensureScanned(record)
    const defs = record.defVars || {}
    const rows = []
    const seen = new Set()
    for (const [key, def] of Object.entries(defs)) {
      seen.add(key)
      // required：声明了就按声明；没声明的老插件沿用 binding 约定
      // （user_input / cookies 视为必填）。
      const required = def?.required !== undefined ? def.required === true
        : (def?.binding === 'user_input' || def?.binding === 'cookies')
      rows.push({
        key,
        label: def?.label ?? key,
        hint: def?.hint ?? '',
        binding: def?.binding ?? '',
        loginUrl: def?.loginUrl ?? '',
        required,
        declared: def?.required !== undefined || Boolean(def?.binding),
        value: record.vars?.[key] ?? def?.value ?? '',
        defaultValue: record.vars?.[key] === undefined ? String(def?.value ?? '') : '',
      })
    }
    for (const key of Object.keys(record.vars || {})) {
      if (!seen.has(key)) rows.push({ key, label: key, hint: '', binding: '', loginUrl: '', required: false, declared: false, value: record.vars[key] })
    }
    return rows
  }

  setVars(id, patch) {
    const record = this.manifest.engines.find(engine => engine.id === id)
    if (!record) throw new Error(`引擎库里没有 ${id}`)
    record.vars = { ...(record.vars || {}) }
    for (const [key, value] of Object.entries(patch)) {
      if (value === '' || value === null || value === undefined) delete record.vars[key]
      else record.vars[key] = String(value)
    }
    this.#saveManifest()
  }

  /** Per-engine display-name overrides, shown everywhere voices are listed. */
  voiceAliases(id) {
    const record = this.manifest.engines.find(engine => engine.id === id)
    return record?.voiceAliases ?? {}
  }

  setVoiceAlias(id, voiceId, alias) {
    const record = this.manifest.engines.find(engine => engine.id === id)
    if (!record) throw new Error(`引擎库里没有 ${id}`)
    record.voiceAliases = { ...(record.voiceAliases || {}) }
    const clean = String(alias ?? '').trim().slice(0, 120)
    if (clean === '') delete record.voiceAliases[voiceId]
    else record.voiceAliases[voiceId] = clean
    this.#saveManifest()
  }

  /** Cached getVoices answer so engine starts don't re-hit remote APIs. */
  voiceCache(id) {
    const record = this.manifest.engines.find(engine => engine.id === id)
    return record?.voiceCache?.pairs ?? null
  }

  setVoiceCache(id, pairs) {
    const record = this.manifest.engines.find(engine => engine.id === id)
    if (!record) return
    record.voiceCache = { at: new Date().toISOString(), pairs }
    this.#saveManifest()
  }

  clearVoiceCache(id) {
    const record = this.manifest.engines.find(engine => engine.id === id)
    if (!record) throw new Error(`引擎库里没有 ${id}`)
    delete record.voiceCache
    this.#saveManifest()
  }

  /** Global reading preferences; 1.00 means original for both speed and gain. */
  get settings() {
    return readSettings(this.manifest)
  }

  /** Replacement rules: accept the canonical JSON array or the legacy line
   * format; both normalize to the same canonical JSON stored in the manifest.
   * Validated up front so a bad rule never breaks synthesis later. */
  #parseReadRules(raw) {
    return parseReadRules(raw)
  }

  setSettings(patch) {
    this.manifest.settings = { ...this.settings }
    if (patch.speed !== undefined) {
      const speed = Number(patch.speed)
      if (!Number.isFinite(speed) || speed < 0.2 || speed > 2) throw new Error('speed 取值 0.20-2.00')
      this.manifest.settings.speed = speed
    }
    if (patch.gain !== undefined) {
      const gain = Number(patch.gain)
      if (!Number.isFinite(gain) || gain < 0.5 || gain > 3) throw new Error('gain 取值 0.50-3.00')
      this.manifest.settings.gain = gain
    }
    if (patch.autoRead !== undefined) {
      this.manifest.settings.autoRead = Boolean(patch.autoRead)
    }
    if (patch.autoFallback !== undefined) {
      this.manifest.settings.autoFallback = Boolean(patch.autoFallback)
    }
    if (patch.pieceMode !== undefined) {
      if (!['punctuation', 'paragraph', 'fixed'].includes(patch.pieceMode)) throw new Error('切片方式只支持 punctuation / paragraph / fixed')
      this.manifest.settings.pieceMode = patch.pieceMode
    }
    if (patch.pieceMax !== undefined) {
      const pieceMax = Math.round(Number(patch.pieceMax))
      if (!Number.isFinite(pieceMax) || pieceMax < 40 || pieceMax > 500) throw new Error('切片字数取值 40-500')
      this.manifest.settings.pieceMax = pieceMax
    }
    if (patch.readRules !== undefined) {
      // Accept the panel's JSON array or the legacy line format; validate
      // everything up front, store canonical JSON.
      this.manifest.settings.readRules = JSON.stringify(this.#parseReadRules(patch.readRules))
    }
    this.#saveManifest()
  }

  /** Required-but-empty variable keys of one engine (user must supply them). */
  missingVars(id) {
    return this.varsOf(id)
      .filter(row => row.required && !String(row.value ?? '').trim())
      .map(row => row.key)
  }

  /** Reload the manifest if its file changed since the last hash. */
  poll() {
    const path = join(this.storeDir, 'manifest.json')
    let digest = ''
    try {
      const stat = statSync(path)
      digest = `${stat.mtimeMs}:${stat.size}`
    } catch {
      return false
    }
    if (digest === this.#digest) return false
    this.#digest = digest
    const before = JSON.stringify({ e: this.manifest.engines.map(x => x.id), a: this.manifest.activeId, v: this.manifest.engines.map(x => x.vars) })
    this.#loadManifest()
    const after = JSON.stringify({ e: this.manifest.engines.map(x => x.id), a: this.manifest.activeId, v: this.manifest.engines.map(x => x.vars) })
    return before !== after
  }

  #digest = ''
}

/** One stored engine prepared for the runtime: code + merged userVars. */
export function engineForRun(library, id) {
  const record = library.manifest.engines.find(engine => engine.id === id)
  if (!record) throw new Error(`引擎库里没有 ${id}（activeId=${library.manifest.activeId}）`)
  const code = readFileSync(record.file, 'utf8')
  return { record, code }
}
