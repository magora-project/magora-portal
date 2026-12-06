import { useBrand } from '../../lib/brandContext'
import './v4.css'

// Plain anchor on purpose: the brand is read once at load, so switching back
// must reload the page.
export default function PreviewChip() {
  if (useBrand() !== 'v4') return null
  return (
    <div className="v4-preview-chip">
      v4 preview · <a href="?brand=current">switch back</a>
    </div>
  )
}
