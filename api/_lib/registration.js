// The checks on a node registration's fields (spec 2026-12-27 §3.7). The body comes from the caller, so
// any field may be missing or of any JSON type.

import { HARDWARE_OPTIONS, HABITAT_OPTIONS, nameError } from '../../src/lib/nodeOptions.js'

const MAX_SPECIES = 2000
const MAX_SPECIES_NAME = 100
const ELEVATION_RANGE = { ft: [-1500, 30000], m: [-500, 9000] }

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

  const badName = nameError(body.name)
  if (badName) return { error: badName }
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

  const name = body.name.trim()
  return { value: { name, hardware_type, lat, lon, elevation_m, elevation_unit, habitat_type, species_whitelist } }
}
