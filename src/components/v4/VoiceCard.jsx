import { Link } from 'react-router-dom'
import { voiceLine } from '../../lib/todaySelectors'
import { toMountainTime } from '../DetectionCard'
import LiveDot from './LiveDot'
import './v4.css'

// A heard-today card: photo, "NODE NAME · TIME" label and one line. Generates nothing. It is a link only
// when `to` is set; without it (a node not in the index) it is a plain block.
export default function VoiceCard({ d, node, wiki, timeLabel, to }) {
  const time = timeLabel ?? (d?.detected_at ? toMountainTime(d.detected_at, false) : '')
  const { text, voice } = voiceLine(d, time)
  const label = [node?.name, time].filter(Boolean).join(' · ')
  const body = (
    <>
      {wiki?.img
        ? <img className="v4-voice-img" src={wiki.img} alt="" />
        : <span className="v4-voice-img v4-voice-noimg" aria-hidden="true" />}
      <span className="v4-voice-body">
        <span className="v4-mono-label"><LiveDot />{label}</span>
        {voice ? (
          <>
            <span className="v4-voice-line">{text}</span>
            <span className="v4-voice-credit">FROM TODAY&apos;S DATA</span>
          </>
        ) : (
          <span className="v4-voice-plain">{text}</span>
        )}
      </span>
    </>
  )
  return to
    ? <Link to={to} className="v4-voice">{body}</Link>
    : <div className="v4-voice">{body}</div>
}
