// The choices and the name rules for a new node. The registration wizard and api/register-node.js both
// use them, so the wizard does not let through a name that the server refuses.

// Counted in characters (code points), so an emoji is one, not the two that String.length counts.
export const MAX_NAME_LENGTH = 60

// Control characters (\p{Cc}: C0, DEL and C1), halves of a broken character (\p{Cs}, which the database
// cannot store), line and paragraph separators, and the characters that change the direction of text.
// Joiners (U+200C, U+200D) are allowed: Persian and emoji need them.
const NOT_IN_A_NAME = /[\p{Cc}\p{Cs}\u2028\u2029\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/u

// Why a name is refused, or null. Spaces at the ends do not count: the server trims them.
export function nameError(value) {
  const name = typeof value === 'string' ? value.trim() : ''
  if (name === '' || [...name].length > MAX_NAME_LENGTH) return `name must be 1 to ${MAX_NAME_LENGTH} characters`
  if (NOT_IN_A_NAME.test(name)) return 'name must not contain control, line break or text direction characters'
  return null
}

// Order and labels track the promoted build in BUILD.md. The Zero 2W is listed but no longer
// recommended: it has no USB-A port (the promoted USB mic needs an adapter) and thermal-throttles
// under continuous BirdNET load. Existing nodes run it; new builders shouldn't start there.
export const HARDWARE_OPTIONS = [
  { id: 'rpi-4', name: 'Raspberry Pi 4', sub: 'Recommended · ~$55' },
  { id: 'rpi-3b', name: 'Raspberry Pi 3B+', sub: 'Good balance · ~$35' },
  { id: 'rpi-zero-2w', name: 'Raspberry Pi Zero 2W', sub: 'Cheapest · needs adapter + cooling' },
  { id: 'other', name: 'Other / custom', sub: 'Linux SBC' },
]

export const HABITAT_OPTIONS = [
  'montane-scrub', 'forest', 'grassland', 'wetland',
  'desert', 'urban-garden', 'farmland', 'coastal', 'other'
]
