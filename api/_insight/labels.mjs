import { LABELS_TEXT } from './birdnet-labels.mjs'

// common name -> { common_name, scientific_name }. Lines are
// "Scientific name_Common name"; split on the FIRST underscore. If two lines
// share a common name, the first wins. Non-bird labels (e.g. Dog) are not
// filtered here; vocabulary.mjs applies the hidden-species filter.
const BY_COMMON = new Map()
for (const line of LABELS_TEXT.split('\n')) {
  const i = line.indexOf('_')
  if (i < 0) continue
  const scientific_name = line.slice(0, i)
  const common_name = line.slice(i + 1)
  if (!BY_COMMON.has(common_name)) BY_COMMON.set(common_name, { common_name, scientific_name })
}

export function labelFor(commonName) {
  if (typeof commonName !== 'string' || commonName === '') return null
  const hit = BY_COMMON.get(commonName)
  return hit ? { ...hit } : null
}
