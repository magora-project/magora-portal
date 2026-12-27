import './v4.css'

// "≡ HEADING ≡": the bars are decorative; the heading text is the accessible name.
export default function Banner({ as: Tag = 'h2', children }) {
  return (
    <Tag className="v4-banner">
      <span className="v4-banner-bars" aria-hidden="true">≡</span>
      <span>{children}</span>
      <span className="v4-banner-bars" aria-hidden="true">≡</span>
    </Tag>
  )
}
