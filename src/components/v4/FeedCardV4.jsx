import { useState } from 'react'
import { Link } from 'react-router-dom'
import { speciesKey } from '../../lib/speciesKey'
import { onInsightClick } from '../../lib/todaySelectors'
import { MIN_CONFIDENCE } from '../../lib/confidence'
import { isHiddenSpecies } from '../../lib/hiddenSpecies'
import { toMountainTime } from '../DetectionCard'
import { relativeTime } from '../../lib/relativeTime'
import './v4.css'

// One insight button + panel. Stored text wins and never triggers a request; the click goes
// through onInsightClick, so a loading or generated insight is never re-requested.
function InsightBlock({ storedText, state, request, loadingText, errorText }) {
  const [open, setOpen] = useState(false)
  const text = storedText || state?.text
  function toggle() {
    // A failed attempt retries in place instead of collapsing.
    if (open && state?.error && !text) { onInsightClick(storedText, state, request); return }
    const next = !open
    setOpen(next)
    if (next) onInsightClick(storedText, state, request)
  }
  return (
    <div className="v4-fc-insight">
      <button type="button" className="v4-fc-btn" aria-expanded={open} onClick={toggle} disabled={!!state?.loading && !text}>
        {state?.loading && !text ? loadingText : "What's the ecosystem saying?"}
      </button>
      {open && text ? <p className="v4-fc-insight-text">{text}</p> : null}
      {open && !text && state?.error ? (
        <p className="v4-fc-insight-text v4-fc-muted">{errorText} Tap the button to try again.</p>
      ) : null}
    </div>
  )
}

function Meta({ children }) {
  return <span className="v4-mono-label">{children}</span>
}

function NodeRow({ item, nodeById, wikiData, todaySpecies, nodeInsights, requestNodeInsight }) {
  const d = item.d
  const node = nodeById?.[d.node_id]
  const wiki = wikiData?.[d.species_name] || {}
  const count = todaySpecies == null ? null : (todaySpecies.counts[speciesKey(d)] ?? 0)
  const conf = d.confidence ? Math.round(d.confidence * 100) : null
  const sci = d.raw_label?.split('_')[1] || ''
  return (
    <article className="v4-fc">
      {wiki.img
        ? <img className="v4-fc-img" src={wiki.img} alt={d.species_name || ''} />
        : <div className="v4-fc-img v4-fc-noimg" aria-hidden="true" />}
      <div className="v4-fc-body">
        <Meta>
          {node ? <Link to={`/node/${node.id}`} className="v4-fc-link">{node.name}</Link> : null}
          {node ? ' · ' : ''}{toMountainTime(d.detected_at, false)}
        </Meta>
        <h3 className="v4-fc-name">
          {d.species_name
            ? <Link to={`/species/${encodeURIComponent(d.species_name)}`} className="v4-fc-link">{d.species_name}</Link>
            : (d.raw_label || 'Unknown')}
        </h3>
        {sci ? <div className="v4-fc-sci">{sci}</div> : null}
        <div className="v4-fc-facts">
          <span>{count == null ? '— today' : `×${count} today`}</span>
          {conf !== null ? <span>{conf}% sure</span> : null}
        </div>
        {wiki.fact ? <p className="v4-fc-fact">{wiki.fact}</p> : null}
        <InsightBlock
          storedText={d.insight} state={nodeInsights?.[d.id]} request={() => requestNodeInsight(d)}
          loadingText="Generating..." errorText="Couldn't generate that just now."
        />
      </div>
    </article>
  )
}

function ListenRow({ row, insightHook }) {
  const species = (row.species || [])
    .filter(s => s.confidence >= MIN_CONFIDENCE && !isHiddenSpecies(s.common_name))
    .sort((a, b) => b.confidence - a.confidence)
  const when = row.detected_at || row.started_at
  return (
    <article className="v4-fc v4-fc-listen">
      <div className="v4-fc-body">
        <Meta>Listen{when ? ` · ${relativeTime(when)}` : ''}</Meta>
        <div className="v4-fc-sci">
          {row.capture_count > 1
            ? `A field session from someone in the network, ${row.capture_count} spots`
            : 'A field recording from someone in the network'}
        </div>
        {row.listener_handle ? (
          <div className="v4-fc-sci">
            <Link to={`/journal/${row.listener_handle}`} className="v4-fc-link">Listened by @{row.listener_handle}</Link>
          </div>
        ) : null}
        {species.length > 0 ? (
          <ul className="v4-fc-species">
            {species.map((s, i) => (
              <li key={`${s.common_name}-${i}`}>
                <Link to={`/species/${encodeURIComponent(s.common_name)}`} className="v4-fc-link">
                  {s.common_name}
                  {s.scientific_name ? <span className="v4-fc-sci-inline"> · {s.scientific_name}</span> : null}
                </Link>
                <span className="v4-fc-conf">{Math.round(s.confidence * 100)}%</span>
              </li>
            ))}
          </ul>
        ) : (
          <div className="v4-fc-sci">No confident bird ID in this clip.</div>
        )}
        {species.length > 0 ? (
          <InsightBlock
            storedText={row.insight} state={insightHook.insights?.[row.id]}
            request={() => insightHook.requestInsight(row)}
            loadingText="Reading the soundscape..." errorText="Couldn't read the soundscape just now."
          />
        ) : null}
      </div>
    </article>
  )
}

export default function FeedCardV4({
  item, nodeById, wikiData, todaySpecies, nodeInsights, requestNodeInsight, mobileInsight, sessionInsight,
}) {
  if (item.type === 'session') return <ListenRow row={item.s} insightHook={sessionInsight} />
  if (item.type === 'mobile') return <ListenRow row={item.m} insightHook={mobileInsight} />
  if (item.type === 'queued') {
    return (
      <article className="v4-fc v4-fc-queued">
        <div className="v4-fc-body">
          <Meta>Listen · Syncing…</Meta>
          <p className="v4-fc-fact">Your recording is queued locally and will upload automatically when your device reconnects.</p>
          <div className="v4-fc-sci">Saved at {new Date(item.item.queued_at || item.item.detected_at).toLocaleString()}</div>
        </div>
      </article>
    )
  }
  return (
    <NodeRow
      item={item} nodeById={nodeById} wikiData={wikiData} todaySpecies={todaySpecies}
      nodeInsights={nodeInsights} requestNodeInsight={requestNodeInsight}
    />
  )
}
