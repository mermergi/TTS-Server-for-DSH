/**
 * TTS Server engine provider for DSH read-aloud.
 *
 * Imports TTS Server engine plugins on demand — JSON export bundles or raw
 * `.js` scripts, managed through the `ttsrv_engine` agent tool — and registers
 * the active engine as a DSH synthesis provider. Read-aloud then plays through
 * the engine instead of the DeepSeek cloud synthesizer.
 */
import { homedir } from 'node:os'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import z from '@deepseek-ai/schemastery'
import { EngineLibrary } from './lib/library.js'
import { EngineRuntime } from './lib/runtime.js'
import { createDebugLog } from './lib/debug.js'
import { configureReplacements } from './lib/speech-text.js'
import { AutoRead } from './lib/auto-read.js'
import { registerTtsrvTools } from './host/tools.js'
import { registerTtsrvUi } from './host/ui-host.js'

export const name = 'ttsrv-engine'
export const inject = ['textToSpeech', 'tools', 'webServer']

export const Config = z.object({
  /** Registration id; `text-to-speech` selects this exact id. */
  providerId: z.string().min(1).default('ttsrv-engine'),
  /** Format hint handed to the engine (`format`/`sample_rate` userVars and the worker's fmt override). Output is always sniffed regardless: containers decode through ffmpeg, raw pcm passes through. */
  audioFormat: z.string().default('pcm'),
  /** Declared sample rate for engines that answer raw pcm or need ffmpeg decoding. */
  sampleRate: z.number().min(8000).max(48000).default(24000),
  /** Smallest gap between two engine requests, in milliseconds. */
  gapMs: z.number().min(0).max(10000).default(300),
  /** Longest wait, in milliseconds, for the next engine audio chunk. */
  idleTimeoutMs: z.number().min(5000).max(120000).default(30000),
  /** Longest text, in UTF-16 code units, one synthesis call accepts. */
  maxCharacters: z.number().min(100).max(10000).default(2000),

  /** Play synthesized audio on the machine running DSH (no page needed);
   * page playback is the fallback when no platform player exists. */
  hostPlayback: z.boolean().default(true),

  /** Library directory for imported engine files; defaults under DSH home. */
  storeDir: z.string().default(''),
})

function defaultStoreDir() {
  return join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'ttsrv-engine')
}

const moduleDir = fileURLToPath(new URL('.', import.meta.url))
const bundledEnginesDir = join(moduleDir, 'engines')
const PREFERRED_ENGINE = 'OpenAI兼容本地TTS.js'

/** Seed the engine library from the engines/ directory shipped inside this
 * bundle. Runs once per bundle version so users can remove engines without
 * them reappearing on every restart; a version upgrade reseeds. */
function autoImportBundledEngines(library, log) {
  let version
  try {
    version = JSON.parse(readFileSync(join(moduleDir, 'package.json'), 'utf8')).version
  } catch {
    return
  }
  if (library.manifest.bundledEngineVersion === String(version)) return
  let files
  try {
    files = readdirSync(bundledEnginesDir).filter(file => /\.js$/i.test(file))
  } catch {
    return
  }
  files.sort((a, b) => {
    if (a === PREFERRED_ENGINE) return -1
    if (b === PREFERRED_ENGINE) return 1
    return a.localeCompare(b)
  })
  let added = 0
  for (const file of files) {
    try {
      added += library.importFromPath(join(bundledEnginesDir, file)).length
    } catch (error) {
      log('warn', `内置引擎 ${file} 导入失败: ${describe(error)}`)
    }
  }
  library.setBundledEngineVersion(version)
  log('info', `内置引擎已入库：${added} 个（bundle ${version}）`)
}

function describe(error) {
  return error instanceof Error ? error.message : String(error)
}

/** Minimal SynthesisAvailabilitySource the registry can subscribe to. */
class AvailabilitySource {
  constructor() {
    this.current = { phase: 'failed', message: '语音引擎载入中…' }
    this.listeners = new Set()
  }

  snapshot() { return this.current }

  subscribe(listener) {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  publish(state) {
    this.current = state
    for (const listener of [...this.listeners]) listener()
  }
}

export function apply(ctx, config) {
  const baseLogger = typeof ctx.logger === 'function' ? ctx.logger('ttsrv-engine') : null
  const log = (level, ...parts) => {
    const sink = baseLogger?.[level] ?? console[level] ?? console.log
    sink('[ttsrv-engine]', ...parts)
  }

  const resolvedConfig = { ...config, storeDir: config.storeDir || defaultStoreDir() }
  const debugLog = createDebugLog(resolvedConfig.storeDir)
  const library = new EngineLibrary(resolvedConfig.storeDir, log)
  autoImportBundledEngines(library, log)
  const availability = new AvailabilitySource()
  const runtime = new EngineRuntime(library, resolvedConfig, log, availability, {
    // The runtime switched engines on its own (auto-fallback) — refresh the
    // provider registration (name/voices) just like a manual panel switch.
    onEngineSwitch: () => void reloadEngine(),
  })

  // Turn-end tracking for the panel's 回复结束提示音 and the auto-read
  // pipeline: the web client polls /turns and plays a chime, and completed
  // top-level turns get their reply synthesized and queued for the client to
  // play. All queue/seq/stream state lives in lib/auto-read.js; the controller
  // registers its listeners through ctx.effect (disposed by the host).
  const autoRead = new AutoRead({ ctx, runtime, library, config: resolvedConfig, debugLog, log })
  autoRead.attach()
  const { turns, auto } = autoRead

  // Custom replacement rules (panel 朗读偏好): `要匹配的内容 => 读法`, empty
  // right side = drop the match. Applied here at boot and on every settings
  // change — both the panel route and any future caller go through
  // library.setSettings, so wrapping it once covers everything.
  configureReplacements(library.settings.readRules)
  const baseSetSettings = library.setSettings.bind(library)
  library.setSettings = (patch) => {
    const result = baseSetSettings(patch)
    configureReplacements(library.settings.readRules)
    return result
  }

  const provider = {
    info: {
      id: resolvedConfig.providerId,
      name: 'TTS 引擎（载入中）',
      location: 'cloud',
      audio: { encoding: 'pcm-s16le', sampleRate: resolvedConfig.sampleRate },
      maxCharacters: resolvedConfig.maxCharacters,
      voices: ['default'],
    },
    availability,
    synthesize: (input, signal) => {
      // 外部调用（对话界面小喇叭的手动朗读、音色示例等）= 有人正在听；
      // 自动朗读立刻让位，结束后再恢复。自动朗读自己直接走 runtime，不经这里。
      autoRead.externalSynthBegin()
      const source = runtime.synthesize(input, signal)
      return (async function* () {
        try { yield* source } finally { autoRead.externalSynthEnd() }
      })()
    },
  }

  const refreshProvider = () => {
    if (!runtime.facts) return
    provider.info = {
      ...provider.info,
      name: runtime.facts.name,
      sampleRate: runtime.facts.sampleRate,
      voices: (runtime.facts.voiceList ?? []).map(v => v.name),
    }
    if (runtime.facts.missingVars.length === 0) {
      availability.publish({ phase: 'ready' })
    } else {
      availability.publish({
        phase: 'failed',
        message: `引擎「${runtime.facts.name}」还缺变量: ${runtime.facts.missingVars.join(', ')}（用 ttsrv_engine 工具的 vars 动作补上）`,
      })
    }
  }

  let reloadQueue = Promise.resolve()
  const reloadEngine = () => {
    reloadQueue = reloadQueue
      .then(async () => {
        await runtime.reload()
        refreshProvider()
      })
      .catch(error => {
        availability.publish({ phase: 'failed', message: `语音引擎启动失败: ${describe(error)}` })
        log('error', '引擎启动失败:', describe(error))
      })
    return reloadQueue
  }

  let registration = null
  ctx.effect(() => {
    // Register first so the synthesis registry always holds this id; the
    // engine boots behind it and refreshes name/voices/sample rate when ready.
    void (async () => {
      try {
        registration = await ctx.textToSpeech.register(provider)
        log('info', `合成 provider 已注册: ${resolvedConfig.providerId}`)
      } catch (error) {
        availability.publish({ phase: 'failed', message: `合成 provider 注册失败: ${describe(error)}` })
        log('error', 'provider 注册失败:', describe(error))
        return
      }
      await reloadEngine()
    })()
    // Library changes (imports, variable edits, engine switches made outside
    // this process) take effect without a restart.
    const watcher = setInterval(() => {
      try {
        if (library.poll()) {
          log('info', '引擎库有外部变更，重启引擎')
          void reloadEngine()
        }
      } catch { /* poll never throws */ }
    }, 3000)
    watcher.unref?.()
    return async () => {
      clearInterval(watcher)
      try { await registration?.() } catch { }
      autoRead.dispose()
      await runtime.stop()
    }
  }, 'ttsrv-engine: provider')

  if (ctx.webServer) {
    try {
      registerTtsrvUi(ctx, { library, runtime, config: resolvedConfig, refreshProvider, log, turns, auto })
    } catch (error) {
      log('error', '管理面板路由注册失败:', describe(error))
    }
  }

  if (ctx.tools) {
    try {
      registerTtsrvTools(ctx, { library, runtime, config: resolvedConfig, log, refreshProvider, reloadEngine })
    } catch (error) {
      log('error', '管理工具注册失败:', describe(error))
    }
  } else {
    log('warn', '没有 tools 服务，ttsrv_engine 管理工具不可用')
  }
}
