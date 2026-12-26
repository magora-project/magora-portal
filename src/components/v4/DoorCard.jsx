import { Link } from 'react-router-dom'
import './v4.css'

// One interactive element: a Link when `to` is set, else a button. Its accessible name is the
// label plus the gloss; the image is decorative.
export default function DoorCard({ to, onClick, image, label, gloss }) {
  const hasGloss = gloss !== null && gloss !== undefined && gloss !== ''
  const inner = (
    <>
      {image ? <img className="v4-door-img" src={image} alt="" /> : null}
      <span className="v4-door-text">
        <span className="v4-door-label v4-visually-hidden">{label}{hasGloss ? ' ' : null}</span>
        {hasGloss ? <span className="v4-door-gloss">{gloss}</span> : null}
      </span>
    </>
  )
  if (to) return <Link to={to} className="v4-door">{inner}</Link>
  return <button type="button" className="v4-door" onClick={onClick}>{inner}</button>
}
