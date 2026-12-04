'use strict'
/**
 * TTS Server engine worker.
 *
 * Runs one TTS Server (ttsrv) engine plugin inside a Node Worker with a
 * Rhino-like environment so engine scripts written for TTS Server keep working:
 *
 * - `Websocket(url, headers)` — WebSocket shim over the `ws` package with the
 *   same event surface engines use: `open` / `binary` / `text` / `error` / `close`,
 *   `send(bytes)` returning a boolean, and `cancel()` to abort.
 * - `http.get(url, headers)` / `http.post(url, body, headers)` — synchronous like
 *   Rhino. The main thread performs the fetch; the worker blocks on a
 *   SharedArrayBuffer + Atomics handshake until the response arrives, then
 *   exposes `.text()` / `.json()` / `.bytes()` synchronously.
 * - `fs.exists/readText/writeFile` — in-memory file cache for voice lists.
 * - `logger.i/w/e`, `ttsrv.userVars`, `ttsrv.tts.data` — the usual engine globals.
 *
 * The engine script is evaluated once; the host talks to it through
 * `PluginJS.getAudioV2(request, callback)` (callback.write/close/error) and
 * `EditorJS` for voices and the sample rate, mirroring TTS Server.
 */
const { parentPort, workerData } = require('node:worker_threads')
const vm = require('node:vm')

const WS = require(workerData.wsPath)

// ---------------------------------------------------------------------------
// Synchronous HTTP bridge over SharedArrayBuffer
//
// ctrl (Int32Array) layout:
//   [1] epoch   — bumped by the main thread after every written chunk
//   [2] length  — bytes written into the shared byte buffer for this chunk
//   [3] final   — 1 when the whole response has been delivered
//   [4] status  — HTTP status code
// ---------------------------------------------------------------------------
const bytes = new Uint8Array(workerData.sharedBuffer)
const ctrl = new Int32Array(workerData.controlBuffer)

let httpSeq = 0

function syncRequest(method, url, body, headers) {
  if (!url) throw 'http 请求缺少 url'
  const seq = ++httpSeq
  parentPort.postMessage({ type: 'http', seq, method, url, body, headers: headers || {} })
  let epoch = Atomics.load(ctrl, 1)
  const parts = []
  for (;;) {
    const state = Atomics.wait(ctrl, 1, epoch, 60000)
    if (state === 'timed-out') throw 'http 请求超时（60s）: ' + String(url).slice(0, 120)
    if (state === 'not-equal') { epoch = Atomics.load(ctrl, 1); continue }
    epoch = Atomics.load(ctrl, 1)
    const len = Atomics.load(ctrl, 2)
    const fin = Atomics.load(ctrl, 3)
    const status = Atomics.load(ctrl, 4)
    if (len > 0) parts.push(Buffer.from(bytes.buffer, 0, len))
    if (fin) {
      const buf = Buffer.concat(parts)
      const text = buf.toString('utf8')
      return {
        status,
        text: () => text,
        json: () => JSON.parse(text),
        bytes: () => new Uint8Array(buf),
      }
    }
  }
}

const http = {
  get(url, headers) { return syncRequest('GET', url, undefined, headers) },
  post(url, body, headers) { return syncRequest('POST', url, body, headers) },
}

/** Synchronous byte-array download, as `ttsrv.httpGetBytes` in TTS Server. */
function httpGetBytes(url, headers) {
  const response = syncRequest('GET', url, undefined, headers)
  return new Uint8Array(response.bytes())
}

// ---------------------------------------------------------------------------
// In-memory fs for voice-list caches
// ---------------------------------------------------------------------------
const files = new Map(Object.entries(workerData.files || {}))
const fs = {
  exists: (name) => files.has(String(name)),
  readText: (name) => {
    const value = files.get(String(name))
    if (value === undefined) throw '文件不存在: ' + name
    return value
  },
  writeText: (name, content) => {
    files.set(String(name), String(content))
    // 让宿主把引擎私有文件落盘（跨重启保留，如 MiMo 的克隆音色表）
    send('files', { files: Object.fromEntries(files) })
  },
  writeFile: (name, content) => {
    files.set(String(name), String(content))
    send('files', { files: Object.fromEntries(files) })
  },
}

// ---------------------------------------------------------------------------
// Logger bridge
// ---------------------------------------------------------------------------
const logger = {
  i: (m) => send('log', { level: 'info', text: String(m) }),
  w: (m) => send('log', { level: 'warn', text: String(m) }),
  e: (m) => send('log', { level: 'error', text: String(m) }),
}

// ---------------------------------------------------------------------------
// WebSocket shim over `ws`
// ---------------------------------------------------------------------------
class Websocket {
  constructor(url, headers) {
    this._handlers = {}
    this._ws = new WS(url, {
      headers: headers || {},
      perMessageDeflate: false,
      handshakeTimeout: 15000,
      maxPayload: 64 * 1024 * 1024,
    })
    const fire = (event, ...args) => {
      const list = this._handlers[event]
      if (!list) return
      for (const fn of list.slice()) {
        try { fn(...args) } catch (error) { logger.e('引擎事件处理出错(' + event + '): ' + error) }
      }
    }
    this._ws.on('open', () => fire('open'))
    this._ws.on('message', (data, isBinary) => {
      if (isBinary) fire('binary', data)
      else fire('text', data.toString('utf8'))
    })
    this._ws.on('error', (err) => fire('error', String((err && err.message) || err), null))
    this._ws.on('close', (code, reason) => fire('close', code, reason ? reason.toString() : ''))
  }

  on(event, fn) { (this._handlers[event] = this._handlers[event] || []).push(fn) }

  send(data) {
    try {
      if (this._ws.readyState !== 1) return false
      this._ws.send(data)
      return true
    } catch { return false }
  }

  cancel() { try { this._ws.terminate() } catch { } }
}

// ---------------------------------------------------------------------------
// Rhino `java.*` bridge. Many TTS Server .js engines do HTTP with
// java.net.URL and strings with java.io readers instead of ttsrv.http; back
// those calls with the synchronous bridge so they keep working in Node.
// ---------------------------------------------------------------------------
class JavaInputStream {
  constructor(buf) { this._buf = buf; this._pos = 0 }
  read() { return this._pos < this._buf.length ? this._buf[this._pos++] : -1 }
  close() { }
}

class JavaInputStreamReader {
  constructor(ins) { this._ins = ins }
  get _buf() { return this._ins?._buf ?? new Uint8Array() }
  close() { }
}

class JavaBufferedReader {
  constructor(reader) {
    const buf = reader?._buf ?? reader?._ins?._buf ?? new Uint8Array()
    this._text = Buffer.from(buf).toString('utf8')
    this._pos = 0
  }
  readLine() {
    if (this._pos >= this._text.length) return null
    let nl = this._text.indexOf('\n', this._pos)
    let line
    if (nl === -1) { line = this._text.slice(this._pos); this._pos = this._text.length }
    else { line = this._text.slice(this._pos, nl); this._pos = nl + 1 }
    return line.replace(/\r$/, '')
  }
  close() { }
}

class JavaOutputStream {
  constructor() { this._chunks = []; this._closed = false }
  write(data) { this._chunks.push(typeof data === 'string' ? Buffer.from(data, 'utf8') : Buffer.from(data)) }
  flush() { }
  close() { this._closed = true }
  get body() { return Buffer.concat(this._chunks) }
}

class JavaOutputStreamWriter {
  constructor(os) { this._os = os }
  write(data) { this._os.write(typeof data === 'string' ? data : Buffer.from(data)) }
  flush() { }
  close() { }
}

class JavaHttpURLConnection {
  constructor(url) { this._url = String(url); this._method = 'GET'; this._headers = {}; this._os = null; this._response = null }
  #ensure() {
    if (!this._response) {
      this._response = syncRequest(this._method, this._url, this._os ? this._os.body : undefined, this._headers)
    }
    return this._response
  }
  setRequestMethod(method) { this._method = String(method).toUpperCase() }
  setDoOutput(value) { if (value && !this._os) this._os = new JavaOutputStream() }
  setConnectTimeout() { /* the bridge has its own timeout */ }
  setReadTimeout() { }
  setRequestProperty(key, value) { this._headers[String(key)] = String(value) }
  getOutputStream() { if (!this._os) this._os = new JavaOutputStream(); return this._os }
  getResponseCode() { return this.#ensure().status }
  getInputStream() { return new JavaInputStream(new TextEncoder().encode(this.#ensure().text())) }
  getErrorStream() { return this.getInputStream() }
  disconnect() { }
}

class JavaLinkedHashMap {
  constructor() { this._map = new Map() }
  put(key, value) { this._map.set(key, value); return this }
  get(key) { return this._map.get(key) }
  remove(key) { const old = this._map.get(key); this._map.delete(key); return old }
  containsKey(key) { return this._map.has(key) }
  keySet() { return [...this._map.keys()] }
  values() { return [...this._map.values()] }
  entrySet() { return [...this._map.entries()].map(([k, v]) => ({ getKey: () => k, getValue: () => v })) }
  forEach(fn) { this._map.forEach((value, key) => fn(value, key, this)) }
  entries() { return this._map.entries() }
  [Symbol.iterator]() { return this._map.entries() }
  get size() { return this._map.size }
}

const java = {
  net: {
    URL: class JavaURL {
      constructor(url) { this._url = String(url) }
      openConnection() { return new JavaHttpURLConnection(this._url) }
      toString() { return this._url }
    },
    URLEncoder: { encode: (text) => encodeURIComponent(String(text)) },
    URLDecoder: { decode: (text) => decodeURIComponent(String(text)) },
  },
  io: {
    BufferedReader: JavaBufferedReader,
    InputStreamReader: JavaInputStreamReader,
    OutputStreamWriter: JavaOutputStreamWriter,
  },
  util: { LinkedHashMap: JavaLinkedHashMap },
}

// ---------------------------------------------------------------------------
// Engine sandbox
// ---------------------------------------------------------------------------
const sandbox = {
  ttsrv: {
    userVars: Object.assign({}, workerData.userVars),
    tts: { data: {} },
    setMargins: () => { },
    httpGetBytes,
  },
  logger,
  fs,
  http,
  java,
  android: {
    util: {
      Base64: {
        DEFAULT: 0,
        NO_WRAP: 2,
        decode: (text) => new Uint8Array(Buffer.from(String(text ?? ''), 'base64')),
        encodeToString: (bytes, flags) => Buffer.from(bytes ?? new Uint8Array()).toString('base64'),
      },
    },
  },
  Websocket,
  JSpinner: function JSpinner() { return { items: [], setOnItemSelected: () => { } } },
  Item: (label, value) => ({ label, value }),
  console,
  __hostAudioFormat: workerData.hostAudioFormat || null,
}
vm.createContext(sandbox)

const epilogue = [
  '\n;globalThis.__engine = { PluginJS: (typeof PluginJS === "undefined" ? null : PluginJS), EditorJS: (typeof EditorJS === "undefined" ? null : EditorJS) }',
  // Engines usually whitelist mp3/wav/ogg_opus and coerce anything else back
  // to mp3; the DSH pipeline wants raw pcm, so the host may override the
  // module-level audio format variable after the script has run.
  ';(function () { try { var hostFmt = globalThis.__hostAudioFormat; if (hostFmt && typeof fmt !== "undefined") { fmt = hostFmt; logger.i("host 覆盖音频格式: " + fmt) } } catch (e) { } })()',
].join('')
const script = new vm.Script(workerData.source + epilogue, { filename: (workerData.name || 'ttsrv-engine') + '.js' })
script.runInContext(sandbox)

const engine = sandbox.__engine

if (!engine.PluginJS || (typeof engine.PluginJS.getAudioV2 !== 'function' && typeof engine.PluginJS.getAudio !== 'function')) {
  logger.e('插件缺少 PluginJS.getAudioV2 / getAudio 入口，无法合成音频')
}

// ---------------------------------------------------------------------------
// Message protocol with the main thread
// ---------------------------------------------------------------------------
function send(type, data) { parentPort.postMessage(Object.assign({ type }, data || {})) }

function describe(error) {
  if (error instanceof Error) return error.message
  return String(error)
}

/** Normalize what legacy `getAudio` returned into one Uint8Array. */
function legacyAudioBytes(result) {
  if (result === null || result === undefined) return null
  if (typeof result === 'string') {
    const text = result.trim()
    if (/^[A-Za-z0-9+/=\r\n]+$/.test(text)) {
      try { return new Uint8Array(Buffer.from(text, 'base64')) } catch { return null }
    }
    return null
  }
  if (result instanceof Uint8Array) return result
  if (Array.isArray(result)) return new Uint8Array(result)
  if (typeof result.length === 'number' && typeof result[Symbol.iterator] === 'function') {
    return new Uint8Array([...result])
  }
  return null
}

function sanitize(value) {
  if (value === null || value === undefined) return null
  if (value instanceof Uint8Array) return value
  const type = typeof value
  if (type === 'string' || type === 'number' || type === 'boolean') return value
  if (Array.isArray(value)) return value.map(sanitize)
  if (type === 'object') {
    // Maps created inside the vm context are not `instanceof Map` in the
    // worker realm, so detect them by shape. Engines often fill them with
    // property assignment (mm[id] = {...}), so own properties are just as
    // meaningful as entries.
    if (typeof value.size === 'number' && typeof value.forEach === 'function') {
      const pairs = []
      let sawEntries = false
      try {
        for (const [key, item] of value.entries()) { sawEntries = true; pairs.push([key, sanitize(item)]) }
      } catch { }
      // Plain objects with size/forEach but no real entries fall back to own keys.
      if (!sawEntries) for (const key of Object.keys(value)) pairs.push([key, sanitize(value[key])])
      return pairs
    }
    const out = {}
    for (const key of Object.keys(value)) out[key] = sanitize(value[key])
    return out
  }
  return null
}

parentPort.on('message', (message) => {
  try {
    switch (message.type) {
      case 'request': {
        const callback = {
          write(chunk) {
            const u8 = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk)
            send('audio', { id: message.id, chunk: Buffer.from(u8.buffer, u8.byteOffset, u8.byteLength) })
          },
          close() { send('audioEnd', { id: message.id }) },
          error(msg) { send('audioError', { id: message.id, message: describe(msg) }) },
        }
        const request = message.request
        if (engine.PluginJS && typeof engine.PluginJS.getAudioV2 === 'function') {
          engine.PluginJS.getAudioV2(request, callback)
          break
        }
        // Legacy engines: getAudio(text, locale, voice, speed, volume, pitch)
        // returns a byte array or a base64 string (possibly wrapped in a
        // Promise) instead of driving a callback.
        if (engine.PluginJS && typeof engine.PluginJS.getAudio === 'function') {
          void (async () => {
            try {
              const result = await engine.PluginJS.getAudio(request.text, '', request.voice, request.rate, 100, request.pitch)
              const bytes = legacyAudioBytes(result)
              if (!bytes || bytes.length === 0) throw 'getAudio 没有返回音频数据'
              callback.write(bytes)
              callback.close()
            } catch (error) {
              callback.error(describe(error))
            }
          })()
          break
        }
        callback.error('插件既没有 getAudioV2 也没有 getAudio 入口')
        break
      }
      case 'stop':
        try { engine.PluginJS.onStop && engine.PluginJS.onStop() } catch (error) { logger.e('onStop 出错: ' + describe(error)) }
        break
      case 'call': {
        const api = message.target === 'plugin' ? engine.PluginJS : engine.EditorJS
        try {
          if (!api || typeof api[message.method] !== 'function') throw '引擎没有 ' + message.method + ' 入口'
          send('result', { id: message.id, value: sanitize(api[message.method](...(message.args || []))) })
        } catch (error) {
          send('callError', { id: message.id, message: describe(error) })
        }
        break
      }
      default: break
    }
  } catch (error) {
    if (message.type === 'request') send('audioError', { id: message.id, message: describe(error) })
    else if (message.type === 'call') send('callError', { id: message.id, message: describe(error) })
    else logger.e('处理主线程消息失败: ' + describe(error))
  }
})

process.on('uncaughtException', (error) => logger.e('引擎未捕获异常: ' + describe(error)))

// Voice-creator capability declaration: an engine declares each capability by
// shipping the matching EditorJS hook (cloneVoices, designVoices, …). The
// panel renders one entry row per declared capability.
send('ready', {
  canClone: typeof engine.EditorJS?.cloneVoices === 'function',
  capabilities: {
    cloneVoices: typeof engine.EditorJS?.cloneVoices === 'function',
    designVoices: typeof engine.EditorJS?.designVoices === 'function',
  },
})
