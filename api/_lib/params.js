// Request checks for the public endpoints (spec 2026-12-26 §3). Each takes the caller's raw value,
// which may be any JSON type or a repeated query parameter's array, and accepts only a string.
//
// This directory is underscore-prefixed (api/_lib/) so Vercel does not route these modules.

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export function isUuid(value) {
  return typeof value === 'string' && UUID.test(value)
}

// True for a YYYY-MM-DD string that names a real day: 2026-02-30 parses as March 2, so it fails the
// round trip.
function isCalendarDate(value) {
  const d = new Date(`${value}T00:00:00.000Z`)
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value
}

/**
 * A report's `date`: absent, a calendar date for any cadence, a season key ('2026-winter') for
 * seasonal, or a year ('2026') for annual. Years before 1000 are refused: Date.UTC, which the windows are
 * built with, reads the years 0 to 99 as 1900 to 1999.
 */
export function isReportDate(cadence, value) {
  if (value === undefined) return true
  if (typeof value !== 'string' || !/^[1-9]/.test(value)) return false
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) return isCalendarDate(value)
  if (cadence === 'seasonal') return /^\d{4}-(winter|spring|summer|autumn)$/.test(value)
  if (cadence === 'annual') return /^\d{4}$/.test(value)
  return false
}

/** A plain decimal string within ±limit, as a number; otherwise null. */
export function parseCoord(value, limit) {
  if (typeof value !== 'string' || !/^[+-]?\d+(\.\d+)?$/.test(value)) return null
  const n = Number(value)
  return Math.abs(n) <= limit ? n : null
}
