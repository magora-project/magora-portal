import { useLocation } from 'react-router-dom'
import { useBrand } from '../../lib/brandContext'
import { brandHref } from '../../lib/brand'
import './v4.css'

// Plain anchor on purpose: the brand is read once at load, so switching back
// must reload the page. The href keeps the current path, params and hash.
export default function PreviewChip() {
  const location = useLocation()
  if (useBrand() !== 'v4') return null
  return (
    <div className="v4-preview-chip">
      v4 preview · <a href={brandHref('current', location)}>switch back</a>
    </div>
  )
}
