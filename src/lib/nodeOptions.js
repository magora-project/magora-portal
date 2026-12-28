// The choices and the name limit for a new node. The registration wizard offers them and
// api/register-node.js accepts nothing else.

// Counted in characters (code points), so an emoji is one, not the two that String.length counts.
export const MAX_NAME_LENGTH = 60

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
