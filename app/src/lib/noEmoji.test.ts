import { readdirSync, readFileSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

/**
 * Guard: no emoji and no text glyphs used as icons anywhere in the app
 * source (templates, stores, i18n strings). Icons are SVGs from
 * `components/AppIcon.vue`, rendered in the template next to `t(...)`
 * (docs/i18n.md). Glyphs are written as \u escapes here so this file
 * doesn't trip its own scan (test files are skipped anyway).
 *
 * Flagged: every \p{Extended_Pictographic} codepoint (emoji, including the
 * text-style ones like U+26A0 warning sign and U+2605 star; note it also
 * covers U+00A9, U+00AE, U+2122 and U+2194, so write those as words) plus
 * the non-pictographic glyphs that were used as icons:
 *   U+2190 / U+2191 / U+2193 leftwards, upwards, downwards arrows (back
 *   buttons, price up/down, show/hide toggles),
 *   U+2713 check mark, U+2714 heavy check mark, U+2715 / U+2716 crosses,
 *   U+2717 ballot x, U+2606 white star, U+2039 / U+203A single angle
 *   quotes, U+2922 diagonal arrow, U+FF0B fullwidth plus, U+25BE / U+25B8
 *   small triangles, U+24D8 circled i, U+25CF black circle, U+FE0F
 *   (emoji presentation selector).
 *
 * Not flagged (typography, fine in prose): the rightwards arrow U+2192 in
 * "{prev} -> {last}" or "app -> API", U+00D7 in "qty x price", the middle
 * dot separator, dashes, currency signs, bullets in plain-text exports.
 *
 * ALLOWLIST: `file:line-substring` pairs for an intentional, reviewed use of
 * a flagged codepoint in prose. Keep it empty unless a glyph is genuinely
 * text (never an icon), and say why next to the entry.
 */
const ALLOWLIST: Array<{ file: string; contains: string; why: string }> = []

const FLAGGED = /[\p{Extended_Pictographic}←↑↓✓✔✕✖✗☆‹›⤢＋▾▸ⓘ●️]/u

const SRC = fileURLToPath(new URL('..', import.meta.url))

function walk(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = join(dir, e.name)
    if (e.isDirectory()) return walk(p)
    return /\.(vue|ts)$/.test(e.name) && !/\.test\.ts$/.test(e.name) ? [p] : []
  })
}

describe('no emoji or glyph icons in app source', () => {
  it('finds none outside the allowlist', () => {
    const hits: string[] = []
    for (const file of walk(SRC)) {
      const rel = relative(SRC, file).split(sep).join('/')
      readFileSync(file, 'utf8')
        .split('\n')
        .forEach((line, i) => {
          if (!FLAGGED.test(line)) return
          if (ALLOWLIST.some((a) => a.file === rel && line.includes(a.contains))) return
          const cps = [...line].filter((c) => FLAGGED.test(c)).map((c) => 'U+' + c.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0'))
          hits.push(`src/${rel}:${i + 1} ${cps.join(' ')}`)
        })
    }
    expect(hits, 'Use <AppIcon name="..."> in the template instead (docs/i18n.md)').toEqual([])
  })

  it('flags icon glyphs and emoji, not typography', () => {
    // Positive controls: a check mark, an emoji, a back arrow, an emoji-styled warning sign.
    for (const c of ['✓', '\u{1F4E7}', '←', '⚠️']) expect(FLAGGED.test(c), c).toBe(true)
    // Negative controls: prose arrow, times sign, middle dot, euro, em dash.
    for (const c of ['→', '×', '·', '€', '—']) expect(FLAGGED.test(c), c).toBe(false)
  })

  it('scans the real tree', () => {
    // Sanity: a broken path would make the guard pass vacuously.
    expect(walk(SRC).length).toBeGreaterThan(50)
  })
})
