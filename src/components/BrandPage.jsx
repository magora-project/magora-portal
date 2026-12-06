// Picks the page version for the active brand (portal v4 plan, Task 12).
// With no v4 version, the current page renders in whichever tokens are active.
// `current` and `v4` are module-level components, so the element type is stable
// across renders; createElement keeps react-hooks/static-components from reading
// the picked component as one created during render.
import { createElement } from 'react'
import { useBrand } from '../lib/brandContext'
import { pickPage } from '../lib/brand'

export default function BrandPage({ current, v4 }) {
  return createElement(pickPage(useBrand(), current, v4))
}
