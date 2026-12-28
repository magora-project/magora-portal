// The checks on a node registration's fields (spec 2026-12-27 §3.7). The body comes from the caller, so
// any field may be missing or of any JSON type.

import { HARDWARE_OPTIONS, HABITAT_OPTIONS, MAX_NAME_LENGTH } from '../../src/lib/nodeOptions.js'

const MAX_SPECIES = 2000
const MAX_SPECIES_NAME = 100
const ELEVATION_RANGE = { ft: [-1500, 30000], m: [-500, 9000] }

// Control characters (\p{Cc}: C0, DEL and C1), halves of a broken character (\p{Cs}, which the database
// cannot store), line and paragraph separators, and the characters that change the direction of text. Joiners (U+200C, U+200D) are allowed: Persian and emoji need them.
const NOT_IN_A_NAME = /[\p{Cc}\p{Cs}\u2028\u2029\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/u

const codePoints = text => [...text].length
const isWithin = (value, low, high) => Number.isFinite(value) && value >= low && value <= high
const isSpeciesName = value =>
  typeof value === 'string' && value !== '' && codePoints(value) <= MAX_SPECIES_NAME && !/[\0\p{Cs}]/u.test(value)

/**
 * The registration's fields, checked, with the name trimmed. Any other field in the body is dropped.
 * An optional field that is absent stays undefined.
 * @returns {{ error: string } | { value: object }}
 */
export function parseRegistration(body) {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    return { error: 'The request body must be a JSON object' }
  }
  const { hardware_type, lat, lon, elevation_m, elevation_unit, habitat_type, species_whitelist } = body

  const name = typeof body.name === 'string' ? body.name.trim() : ''
  if (name === '' || codePoints(name) > MAX_NAME_LENGTH) {
    return { error: `name must be 1 to ${MAX_NAME_LENGTH} characters` }
  }
  if (NOT_IN_A_NAME.test(name)) {
    return { error: 'name must not contain control, line break or text direction characters' }
  }
  if (!HARDWARE_OPTIONS.some(option => option.id === hardware_type)) {
    return { error: 'hardware_type must be one of the listed options' }
  }
  if (!isWithin(lat, -90, 90)) return { error: 'lat must be a number from -90 to 90' }
  if (!isWithin(lon, -180, 180)) return { error: 'lon must be a number from -180 to 180' }
  if (elevation_unit !== undefined && elevation_unit !== 'ft' && elevation_unit !== 'm') {
    return { error: 'elevation_unit must be ft or m' }
  }
  const unit = elevation_unit ?? 'ft'
  const [low, high] = ELEVATION_RANGE[unit]
  if (elevation_m != null && !isWithin(elevation_m, low, high)) {
    return { error: `elevation_m must be a number from ${low} to ${high} (${unit})` }
  }
  if (!HABITAT_OPTIONS.includes(habitat_type)) return { error: 'habitat_type must be one of the listed options' }
  if (species_whitelist != null && !(
    Array.isArray(species_whitelist) && species_whitelist.length <= MAX_SPECIES && species_whitelist.every(isSpeciesName)
  )) {
    return {
      error: `species_whitelist must be a list of at most ${MAX_SPECIES} names of 1 to ${MAX_SPECIES_NAME} characters`,
    }
  }

  return { value: { name, hardware_type, lat, lon, elevation_m, elevation_unit, habitat_type, species_whitelist } }
}
