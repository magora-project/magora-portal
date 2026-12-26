import './v4.css'

// Poster band: olive ground, sand rays, grain and a horizon silhouette (the export's #h-desert).
// The art is decorative; children sit above it in the poster ink colour.
export default function PosterBand({ horizon = 'desert', children }) {
  return (
    <div className="v4-poster">
      <div className="v4-poster-rays" aria-hidden="true" />
      <div className="v4-poster-grain" aria-hidden="true" />
      <svg
        className="v4-poster-horizon" viewBox="0 0 400 80" preserveAspectRatio="xMidYMax slice"
        aria-hidden="true" focusable="false" data-horizon={horizon}
      >
        <path d="M0 80V50l26-6 22-10 18 5 26-15 22 9 30-5 24 11 34-9 26-12 24 9 40-3 28 11 30-5 30 8v42Z" fill="currentColor" opacity=".55" />
        <path d="M0 80V66q60-9 130-4t140-3q70-5 130 2v19Z" fill="currentColor" />
        <path d="M352 70V28M352 52h-11V39M352 45h11V33" fill="none" stroke="currentColor" strokeWidth="7" strokeLinecap="round" strokeLinejoin="round" />
        <path d="M44 66 30 42M44 66l-6-28M44 66V34M44 66l7-28M44 66l14-24M44 66 24 52M44 66l20-14M44 66l-12-6" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" />
        <path d="M118 66l-6-14M118 66l1-16M118 66l7-13M118 66l-11-6M118 66l11-7" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
        <path d="M262 64V50M262 56h-5v-4M262 54h5v-5" fill="none" stroke="currentColor" strokeWidth="3.4" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
      <div className="v4-poster-body">{children}</div>
    </div>
  )
}
