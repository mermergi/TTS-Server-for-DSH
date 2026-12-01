/**
 * Markdown → speakable text for auto-read.
 *
 * Skips what should never be read aloud: fenced code blocks, tables, images,
 * HTML, separators, display math, URLs, footnote refs. Everything else keeps
 * its words with markdown decoration stripped.
 */

/** Custom replacement rules, set by the host from library settings. Stored as
 * a JSON array of `{ from, to, re }` (from = what to match, to = what it is
 * spoken as, empty to = drop the match; re = from is a regex, otherwise it is
 * matched verbatim, case-insensitive). Legacy line format `pattern => reading`
 * is still accepted. Invalid input is caught at save time in the library; a
 * bad rule here just disables the rules instead of breaking reads. */
let replaceRules = []
const escapeRe = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
export function configureReplacements(raw) {
  try {
    const text = String(raw ?? '').trim()
    let rows = []
    if (text !== '') {
      if (text.startsWith('[')) {
        const parsed = JSON.parse(text)
        if (Array.isArray(parsed)) rows = parsed
      } else {
        rows = text.split('\n')
          .map(line => line.trim())
          .filter(line => line !== '')
          .map(line => {
            const at = line.indexOf('=>')
            return { from: (at >= 0 ? line.slice(0, at) : line).trim(), to: at >= 0 ? line.slice(at + 2).trim() : '', re: true }
          })
      }
    }
    replaceRules = rows.map(row => {
      const from = String(row?.from ?? '')
      // 换行在读法里是有意义的（分段规则 $1\n 断句），只去掉 \r
      const to = String(row?.to ?? '').replace(/\r/g, '')
      if (from === '') return null
      return { re: new RegExp(row?.re ? from : escapeRe(from), 'gi'), to }
    }).filter(Boolean)
  } catch { replaceRules = [] }
}

/** Remove the pieces that must not be spoken at all, line block by line block. */
function stripUnspeakable(md) {
  let text = String(md ?? '')
  if (replaceRules.length > 0) {
    text = text.split('\n').map(line => {
      for (const rule of replaceRules) line = line.replace(rule.re, rule.to)
      return line
    }).join('\n')
  }
  // Fenced code blocks (``` or ~~~), including the info string.
  text = text.replace(/^[ \t]*(```|~~~)[^\n]*\n[\s\S]*?^[ \t]*\1[^\n]*$/gm, '')
  // Unclosed fence: drop everything from the opening fence to the end.
  text = text.replace(/^[ \t]*(```|~~~)[^\n]*\n[\s\S]*$/gm, '')
  // Display math ($$ … $$, own lines).
  text = text.replace(/^[ \t]*\$\$[\s\S]*?\$\$[ \t]*$/gm, '')
  // HTML comments and tags.
  text = text.replace(/<!--[\s\S]*?-->/g, '')
  text = text.replace(/<[^>\n]{1,200}>/g, ' ')
  // Table separator and pipe rows.
  text = text.replace(/^[ \t]*\|.*$/gm, '')
  text = text.replace(/^[ \t]*\w*[ \t]*\|?[-: |]{3,}\|[-: |]*$/gm, '')
  // Horizontal rules.
  text = text.replace(/^[ \t]*([-*_])[ \t]*(?:\1[ \t]*){2,}$/gm, '')
  // Footnote definitions and references.
  text = text.replace(/^[ \t]*\[\^[^\]]+\]:.*$/gm, '')
  text = text.replace(/\[\^[^\]]+\]/g, '')
  // Reference-style link/image definitions.
  text = text.replace(/^[ \t]*\[[^\]\n]+\]:[ \t]*\S+.*$/gm, '')
  // Images: drop entirely (including the alt text).
  text = text.replace(/!\[[^\]\n]*\]\([^)\n]*\)/g, '')
  text = text.replace(/!\[\[[^\]\n]*\]\]/g, '')
  // Links: keep the link text only.
  text = text.replace(/\[([^\]\n]+)\]\([^)\n]*\)/g, '$1')
  text = text.replace(/\[\[([^\]\n|]+)(?:\|[^\]\n]*)?\]\]/g, '$1')
  text = text.replace(/\[([^\]\n]+)\]\[[^\]\n]*\]/g, '$1')
  // Bare URLs on their own or glued in text.
  text = text.replace(/https?:\/\/\S+/g, '')
  return text
}

/** Strip the remaining inline decoration; keep the words. */
function stripInline(text) {
  return text
    .replace(/`([^`\n]+)`/g, '$1')
    .replace(/\$\$([^$\n]+)\$\$/g, '$1')
    .replace(/\*\*\*([^*\n]+)\*\*\*/g, '$1')
    .replace(/\*\*([^*\n]+)\*\*/g, '$1')
    .replace(/__([^_\n]+)__/g, '$1')
    .replace(/~~([^~\n]+)~~/g, '$1')
    .replace(/(^|[\s(（"'])\*([^*\n]+)\*(?=[\s)）.,，。;；!！?？"'])/g, '$1$2')
    .replace(/(^|[\s(（"'])_([^_\n]+)_(?=[\s)）.,，。;；!！?？"'])/g, '$1$2')
    .replace(/^[ \t]*#{1,6}[ \t]+/gm, '')
    .replace(/^[ \t]*>[ \t]?/gm, '')
    .replace(/^[ \t]*[-*+][ \t]+/gm, '')
    .replace(/^[ \t]*\d+[.)][ \t]+/gm, '')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

/**
 * Turn one assistant reply into what the voice should say.
 * @returns '' when nothing speakable remains (code-only replies).
 */
export function toSpeechText(md) {
  return stripInline(stripUnspeakable(md))
}

/** Split one piece of text at sentence ends: scan a window backwards for the
 * last sentence ender, at least 40% into the window, else hard-cut. */
function cutByPunctuation(text, maxChars) {
  const pieces = []
  let rest = text
  const enders = /([。！？；!?;.\n])/
  while (rest.length > maxChars) {
    const window = rest.slice(0, maxChars)
    let cut = -1
    for (let i = window.length - 1; i >= Math.floor(window.length * 0.4); i--) {
      if (enders.test(window[i])) { cut = i + 1; break }
    }
    if (cut <= 0) cut = maxChars
    pieces.push(rest.slice(0, cut).trim())
    rest = rest.slice(cut).trim()
  }
  if (rest !== '') pieces.push(rest)
  return pieces
}

/**
 * Split speakable text into synthesis pieces.
 * @param mode 'punctuation' cuts at sentence ends (default); 'paragraph' keeps
 *   each line whole (long lines fall back to punctuation cutting); 'fixed'
 *   hard-cuts every maxChars characters ignoring punctuation.
 * @param maxChars stays well under every provider's maxCharacters.
 */
export function splitSpeech(text, maxChars = 160, mode = 'punctuation') {
  const clean = String(text ?? '').trim()
  if (clean === '') return []
  if (clean.length <= maxChars && mode !== 'fixed') return [clean]
  if (mode === 'paragraph') {
    const pieces = []
    for (const line of clean.split(/\n+/)) {
      const t = line.trim()
      if (t === '') continue
      if (t.length <= maxChars) { pieces.push(t); continue }
      pieces.push(...cutByPunctuation(t, maxChars))
    }
    return pieces.filter(piece => piece !== '')
  }
  if (mode === 'fixed') {
    const pieces = []
    for (let i = 0; i < clean.length; i += maxChars) {
      const t = clean.slice(i, i + maxChars).trim()
      if (t !== '') pieces.push(t)
    }
    return pieces
  }
  return cutByPunctuation(clean, maxChars)
}

/** Sentence enders for streaming cuts. */
const STREAM_ENDERS = /[。！？；!?;\n]/

/**
 * Incremental Markdown cleaner for live streaming text. Line-based with code
 * fence state carried across push() calls, so a fence opened in one delta and
 * closed several deltas later is skipped entirely.
 */
export class SpeechStream {
  constructor() {
    this.fence = false
    this.lineBuf = ''
  }

  /** Feed one raw delta; @returns newly speakable text (often ''). */
  push(text) {
    if (text === undefined || text === null || text === '') return ''
    this.lineBuf += String(text)
    let out = ''
    let nl = -1
    while ((nl = this.lineBuf.indexOf('\n')) >= 0) {
      const raw = this.lineBuf.slice(0, nl)
      this.lineBuf = this.lineBuf.slice(nl + 1)
      out += this.#line(raw)
    }
    return out
  }

  /** Feed a final line without its newline; @returns its speakable text. */
  #line(raw) {
    const trimmed = raw.trim()
    if (/^[ \t]*(```|~~~)/.test(trimmed)) {
      this.fence = !this.fence
      return ''
    }
    if (this.fence) return ''
    if (trimmed === '') return '\n'
    const cleaned = stripInline(stripUnspeakable(raw))
    return cleaned === '' ? '' : cleaned + '\n'
  }

  /** Stream ended; @returns speakable text still held in the line buffer. */
  flush() {
    const rest = this.lineBuf
    this.lineBuf = ''
    return rest === '' ? '' : this.#line(rest)
  }

  /**
   * Cut the next synthesis piece off pending speakable text.
   * @returns the piece, or null while too little has accumulated.
   */
  static cut(pending, minChars = 50, maxChars = 160) {
    if (pending.length < minChars) return null
    for (let i = pending.length - 1; i >= 40; i--) {
      if (STREAM_ENDERS.test(pending[i])) return pending.slice(0, i + 1)
    }
    if (pending.length >= maxChars) return pending.slice(0, maxChars)
    return null
  }
}
