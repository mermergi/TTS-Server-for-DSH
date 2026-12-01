/**
 * Replacement-rule storage parsing: the canonical store is a JSON array of
 * `{from, to, re}` rows in the manifest. Two input shapes are accepted:
 * the canonical JSON array itself, and the legacy line format
 * `pattern => replacement` (regex per line). Everything is validated up front
 * so a bad rule never breaks synthesis later.
 */

const describe = (error) => error instanceof Error ? error.message : String(error)

/** @returns {Array<{from: string, to: string, re: boolean}>} */
export function parseReadRules(raw) {
  const text = String(raw ?? '').trim()
  const rows = []
  if (text === '' || text === '[]') return rows
  if (text.startsWith('[')) {
    let parsed
    try { parsed = JSON.parse(text) } catch (error) { throw new Error('替换规则不是有效 JSON: ' + describe(error)) }
    if (!Array.isArray(parsed)) throw new Error('替换规则必须是数组')
    for (const row of parsed) {
      const from = String(row?.from ?? '').trim()
      const to = String(row?.to ?? '')
      if (from === '') throw new Error('有一条规则没填「要匹配的内容」')
      if (from.length > 200 || to.length > 500) throw new Error('单条规则过长（目标 ≤200 字，读法 ≤500 字）')
      if (row?.re) {
        try { new RegExp(from) } catch (error) { throw new Error(`正则无效: ${from}（${describe(error)}）`) }
      }
      rows.push({ from, to, re: Boolean(row?.re) })
    }
    return rows
  }
  for (const line of text.split('\n')) {
    const t = line.trim()
    if (t === '') continue
    const at = t.indexOf('=>')
    const from = (at >= 0 ? t.slice(0, at) : t).trim()
    const to = at >= 0 ? t.slice(at + 2).trim() : ''
    if (from === '') throw new Error(`规则行无效: ${t}（=> 左边要写要匹配的内容）`)
    try { new RegExp(from) } catch (error) { throw new Error(`规则行正则无效: ${from}（${describe(error)}）`) }
    rows.push({ from, to, re: true })
  }
  return rows
}

/** Global reading preferences with defaults; 1.00 means original for both
 * speed and gain. The brief-lived skipRegex (delete whole lines) migrates to
 * replacement rules: each pattern becomes a regex rule with an empty
 * replacement. pieceMode/pieceMax control how text is cut into synthesis
 * pieces (see lib/speech-text.js splitSpeech). */
export function readSettings(manifest) {
  const base = {
    speed: 1, gain: 1, autoRead: true, autoFallback: true, readRules: '[]',
    pieceMode: 'punctuation', pieceMax: 160,
    ...(manifest.settings ?? {}),
  }
  if ((base.readRules === '' || base.readRules === '[]') && manifest.settings?.skipRegex) {
    base.readRules = JSON.stringify(String(manifest.settings.skipRegex)
      .split('\n').map(line => line.trim()).filter(Boolean)
      .map(line => ({ from: line, to: '', re: true })))
  }
  return base
}
