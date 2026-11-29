/**
 * Agent-facing management tool for the imported-engine library: import TTS
 * Server plugin files, switch the active engine, fill engine variables, and
 * audition the engine — without touching the profile composition.
 */
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { defineTool, ToolArgsError } from '@deepseek-ai/dsh-tools'
import { wavWrap } from '../lib/wavwrap.js'

function mask(value) {
  const text = String(value ?? '')
  if (text.length <= 8) return text
  return `${text.slice(0, 4)}…${text.slice(-4)}（${text.length} 字符）`
}

/**
 * Register the `ttsrv_engine` tool.
 * @param ctx - host context with the tools service.
 * @param deps - { library, runtime, config, log, refreshProvider }.
 */
export function registerTtsrvTools(ctx, deps) {
  const { library, runtime, config, log, refreshProvider } = deps

  const activeId = () => library.manifest.activeId
  const resolveEngine = (id) => {
    const target = id || activeId()
    if (!target) throw new ToolArgsError(['引擎库是空的，先用 import 动作导入一个 TTS Server 插件文件'])
    return target
  }
  const reloadIfActive = async (id) => {
    if (id === activeId()) {
      await runtime.reload()
      refreshProvider()
    }
  }

  ctx.tools.register(defineTool({
    name: 'ttsrv_engine',
    description: [
      'Manage the imported TTS Server engine library that powers read-aloud synthesis.',
      'Actions: import (add a TTS Server plugin file: JSON export bundle or raw .js script), list, select (make one engine active),',
      'vars (show or set engine variables such as cookie / apikey), test (synthesize one sentence and save a playable WAV),',
      'remove (delete an imported engine).',
      'After import or variable changes, read-aloud switches automatically within a few seconds; select and vars reload the engine immediately.',
    ].join(' '),
    parameters: {
      action: {
        type: 'string',
        required: true,
        enum: ['import', 'list', 'select', 'vars', 'test', 'remove'],
        description: 'The management action to run.',
      },
      path: { type: 'string', description: 'For import: absolute path of the TTS Server plugin file to import.' },
      text: { type: 'string', description: 'For import: the plugin JSON/script content itself, when no file path is available.' },
      name: { type: 'string', description: 'For import with text: a short label naming the engine.' },
      engineId: { type: 'string', description: 'Engine id as listed by the list action; select/vars/test/remove default to the active engine.' },
      set: {
        type: 'object',
        additionalProperties: true,
        description: 'For vars: keys to set on the engine, e.g. {"cookie": "…"} or {"apikey": "sk-…"}; empty-string values delete the key.',
      },
      text2: { type: 'string', description: 'For test: the sentence to synthesize; defaults to a short Chinese sample.' },
      voice: { type: 'string', description: "For test: a voice id of the engine; defaults to the engine's first voice." },
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value }],
    },
    async execute(args, exec) {
      exec?.signal?.throwIfAborted?.()
      switch (args.action) {
        case 'import': {
          if (!args.path && !args.text) throw new ToolArgsError(['import needs path (file location) or text (plugin JSON/script content)'])
          const added = args.path
            ? library.importFromPath(args.path)
            : library.importFromText(args.text, args.name || 'pasted')
          const summaries = added.map(record => ({
            id: record.id, name: record.name, pluginId: record.pluginId,
            missingVars: library.missingVars(record.id), active: record.id === activeId(),
          }))
          await reloadIfActive(added[0]?.id)
          refreshProvider()
          return JSON.stringify({
            imported: summaries,
            hint: 'Use select to make one of them active if needed; vars lists which variables (cookie/apikey/…) the engine still needs.',
          })
        }
        case 'list': {
          const engines = library.list().map(record => ({
            id: record.id, name: record.name, pluginId: record.pluginId,
            source: record.source, bytes: record.bytes,
            active: record.id === activeId(),
            missingVars: library.missingVars(record.id),
          }))
          return JSON.stringify({ activeId: activeId(), engines, storeDir: library.storeDir })
        }
        case 'select': {
          const target = resolveEngine(args.engineId)
          const record = library.setActive(target)
          await runtime.reload()
          refreshProvider()
          log('info', `已切换活动引擎: ${record.name} (${record.id})`)
          return JSON.stringify({ active: { id: record.id, name: record.name }, voices: runtime.facts?.voices?.length ?? 0 })
        }
        case 'vars': {
          const target = resolveEngine(args.engineId)
          if (args.set !== undefined) {
            if (typeof args.set !== 'object') throw new ToolArgsError(['set must be an object of variable keys to string values'])
            library.setVars(target, args.set)
            await reloadIfActive(target)
          }
          const rows = library.varsOf(target).map(row => ({
            key: row.key, label: row.label, binding: row.binding,
            set: Boolean(String(row.value).trim()),
            valuePreview: String(row.value).trim() ? mask(row.value) : '(空)',
            hint: row.hint, loginUrl: row.loginUrl || undefined,
          }))
          return JSON.stringify({ engineId: target, variables: rows })
        }
        case 'test': {
          const target = resolveEngine(args.engineId)
          if (!runtime.facts || runtime.facts.id !== target) {
            if (target !== activeId()) library.setActive(target)
            await runtime.reload()
            refreshProvider()
          }
          if (!runtime.facts) throw new Error('引擎没有就绪，查看 list 里 missingVars 或日志')
          const voice = args.voice || runtime.facts.voices[0]
          const text = args.text2 || '你好，这是语音引擎的试听测试。'
          const chunks = []
          const controller = new AbortController()
          const timeout = setTimeout(() => controller.abort(new Error('试听超时')), config.idleTimeoutMs * 2)
          try {
            for await (const chunk of runtime.synthesize({ text, voice }, controller.signal)) chunks.push(chunk)
          } finally {
            clearTimeout(timeout)
          }
          const bytes = chunks.reduce((sum, chunk) => sum + chunk.length, 0)
          // 固定文件名，每次试听覆盖——数据目录里不会越攒越多 test-*.wav
          const file = join(library.storeDir, 'test.wav')
          writeFileSync(file, wavWrap(chunks, runtime.facts.sampleRate))
          return JSON.stringify({
            engineId: runtime.facts.id, voice, text,
            bytes, seconds: Number((bytes / 2 / runtime.facts.sampleRate).toFixed(2)),
            sampleRate: runtime.facts.sampleRate,
            wavFile: file,
            note: 'wavFile 是 16-bit 单声道 WAV，可直接播放试听。',
          })
        }
        case 'remove': {
          const target = resolveEngine(args.engineId)
          const wasActive = target === activeId()
          library.remove(target)
          if (wasActive) {
            await runtime.reload()
            refreshProvider()
          }
          return JSON.stringify({ removed: target })
        }
        default:
          throw new ToolArgsError(['unknown action'])
      }
    },
    presentCall: args => ({ card: 'generic', title: 'TTS 引擎管理', kind: args.action === 'test' ? 'other' : 'read', rawInput: args }),
  }))
}
