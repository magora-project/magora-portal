// WCAG 2.x contrast for the v4 Today text pairs (v4 Today plan, Task 7), read from the
// :root[data-brand="v4"] block of src/styles/tokens.css. A failing pair is a design decision
// (a token value), not something to fix in this test.

import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const V4 = ':root[data-brand="v4"]'

// name -> raw value for the declarations in the rule whose selector is exactly `selector`
// (the same parser as tokens.test.mjs's blockValues).
function blockValues(cssText, selector) {
  const out = new Map()
  const css = cssText.replace(/\/\*[\s\S]*?\*\//g, '')
  for (const [, sel, body] of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    if (sel.trim() !== selector) continue
    for (const [, name, value] of body.matchAll(/--([a-z0-9-]+)\s*:\s*([^;]+);/g)) out.set(name, value.trim())
  }
  return out
}

// Relative luminance of a #rrggbb colour (WCAG 2.x).
function luminance(hex) {
  const m = /^#([0-9a-f]{6})$/i.exec(hex)
  if (!m) throw new Error(`not a #rrggbb colour: ${hex}`)
  const [r, g, b] = [0, 2, 4].map((i) => parseInt(m[1].slice(i, i + 2), 16) / 255)
    .map((c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4))
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}

function ratio(a, b) {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x)
  return (hi + 0.05) / (lo + 0.05)
}

const v4 = blockValues(readFileSync(join(ROOT, 'src/styles/tokens.css'), 'utf8'), V4)

function assertPair(fg, bg, min = 4.5) {
  const f = v4.get(fg)
  const b = v4.get(bg)
  assert.ok(f, `--${fg} is not set in the v4 block`)
  assert.ok(b, `--${bg} is not set in the v4 block`)
  const r = ratio(f, b)
  assert.ok(r >= min, `--${fg} (${f}) on --${bg} (${b}) is ${r.toFixed(2)}, below ${min}`)
}

test('the ratio helper matches known values', () => {
  assert.equal(ratio('#000000', '#FFFFFF'), 21)
  assert.equal(ratio('#3F7350', '#3F7350'), 1)
})

test('poster ink on poster ground is at least 4.5', () => {
  assertPair('c-poster-ink', 'c-poster-ground')
})

test('text on the reading ground is at least 4.5', () => {
  assertPair('c-forest-text', 'c-forest-bg')
  assertPair('c-forest-text-sub', 'c-forest-bg')
})

test('text on cards is at least 4.5', () => {
  assertPair('c-forest-text', 'c-forest-card')
  assertPair('c-forest-text-sub', 'c-forest-card')
})

test('a link on cream is at least 4.5', () => {
  assertPair('c-forest-accent-light', 'c-forest-bg')
})
