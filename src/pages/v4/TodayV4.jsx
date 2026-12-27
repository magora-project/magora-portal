import { useRef } from 'react'
import { useAuth } from '../../lib/auth'
import { useTodayFeed } from '../../lib/useTodayFeed'
import { heardToday, nodeLink, speciesTodayGloss, tabKeyTarget, todayView, voiceLine } from '../../lib/todaySelectors'
import { toMountainTime } from '../../components/DetectionCard'
import PosterBand from '../../components/v4/PosterBand'
import Banner from '../../components/v4/Banner'
import DoorCard from '../../components/v4/DoorCard'
import LiveDot from '../../components/v4/LiveDot'
import VoiceCard from '../../components/v4/VoiceCard'
import FeedCardV4 from '../../components/v4/FeedCardV4'
import '../../components/v4/v4.css'

const QUIET_TEXT = "Quiet so far today. Go outside. We'll tell you if something sings."
// Shown instead of the quiet-day card when a feed read failed: an empty list then means "unknown", not quiet.
const UNKNOWN_TEXT = "Couldn't check what's been heard today. The feed below will try again."
const TABS = [['global', 'Global'], ['following', 'Following']]

function NowStrip({ item }) {
  const time = item.d?.detected_at ? toMountainTime(item.d.detected_at, false) : ''
  const label = [item.node?.name, time].filter(Boolean).join(' · ')
  const { text } = voiceLine(item.d, time)
  return (
    <div className="v4-today-now">
      <span className="v4-mono-label v4-today-now-label"><LiveDot />{label}</span>
      <span className="v4-today-now-line">{text}</span>
    </div>
  )
}

export default function TodayV4() {
  const { user, openSignIn } = useAuth()
  const {
    nodeById, detections, todaySpecies, wikiData, loading, error, partialFeedError,
    showTabs, activeTab, setTab, feed, nodeInsights, requestNodeInsight, mobileInsight, sessionInsight, retry,
  } = useTodayFeed({ withAci: false })

  const heard = heardToday(detections, nodeById)
  // Not consulted while loading, so a first load never shows the quiet-day card.
  const view = loading ? null : todayView(heard)
  const feedItems = feed.items
  const tabRefs = useRef([])
  // Arrow keys, Home and End move focus only; Enter or Space activates, so arrowing onto Following
  // signed out does not open sign-in.
  const onTabKey = (e, i) => {
    const j = tabKeyTarget(e.key, i, TABS.length)
    if (j === null) return
    e.preventDefault()
    tabRefs.current[j]?.focus()
  }

  function scrollToFeed() {
    document.getElementById('feed')?.scrollIntoView({ behavior: 'smooth', block: 'start' })
  }

  return (
    <div className="v4-today">
      <PosterBand>
        <div className="v4-today-hero">
          <div className="v4-today-hero-text">
            <Banner as="h1">EVERY PLACE IS SPEAKING</Banner>
            <p className="v4-today-sub">
              A network of listening posts, and people with phones, hearing the same places. Pick one and listen in.
            </p>
          </div>
          {loading ? (
            <div className="v4-today-now v4-today-placeholder" aria-hidden="true" />
          ) : view.strip ? (
            <NowStrip item={view.strip} />
          ) : null}
        </div>
      </PosterBand>

      <div className="v4-today-doors">
        <DoorCard image="/icons/live_feed.webp" label="Live feed" gloss={speciesTodayGloss(todaySpecies)} onClick={scrollToFeed} />
        {user ? (
          <DoorCard image="/icons/journal.webp" label="Journal" gloss="Your notes, and the places you follow" to="/journal/me" />
        ) : (
          <DoorCard image="/icons/journal.webp" label="Journal" gloss="Your notes, and the places you follow" onClick={openSignIn} />
        )}
        <DoorCard image="/icons/add_node.webp" label="Add node" gloss="Put a listening post on your land" to="/add-node" />
        <DoorCard image="/icons/about.webp" label="About" gloss="Who we are, and why places come first" to="/about" />
        <DoorCard image="/icons/donate.webp" label="Donate" gloss="Keep the posts listening" to="/donate" />
      </div>

      <section className="v4-today-section" aria-labelledby="v4-heard-today">
        <div id="v4-heard-today"><Banner>Heard today</Banner></div>
        {loading ? (
          <div className="v4-today-placeholder v4-today-heard-ph" aria-hidden="true" />
        ) : view.quiet ? (
          <p className="v4-today-quiet">{error || partialFeedError ? UNKNOWN_TEXT : QUIET_TEXT}</p>
        ) : (
          <div className="v4-today-voices">
            {view.cards.map(({ d, node }) => (
              <VoiceCard key={d.id} d={d} node={node} wiki={wikiData?.[d.species_name]} to={nodeLink(node)} />
            ))}
          </div>
        )}
      </section>

      <section id="feed" className="v4-today-section" aria-labelledby="v4-feed-heading">
        <h2 id="v4-feed-heading" className="v4-today-feed-heading">The ecological record, live</h2>

        {showTabs && (
          <div className="v4-today-tabs" role="tablist" aria-label="Feed">
            {TABS.map(([key, label], i) => (
              <button
                key={key} type="button" role="tab" aria-selected={activeTab === key}
                id={`v4-feed-tab-${key}`} aria-controls="v4-feed-panel" tabIndex={activeTab === key ? 0 : -1}
                ref={el => { tabRefs.current[i] = el }} onKeyDown={e => onTabKey(e, i)}
                className={`v4-today-tab${activeTab === key ? ' v4-active' : ''}`}
                onClick={() => { if (key === 'following' && !user) { openSignIn(); return } setTab(key) }}
              >
                {label}
              </button>
            ))}
          </div>
        )}

        {partialFeedError && (
          <div className="v4-today-notice" role="status">
            Some live-feed sources couldn&apos;t load. Showing what is available.
          </div>
        )}

        <div
          {...(showTabs ? { role: 'tabpanel', id: 'v4-feed-panel', 'aria-labelledby': `v4-feed-tab-${activeTab}` } : {})}
        >
        {feedItems.length > 0 ? (
          <div className="v4-today-feed">
            {feedItems.map(item => (
              <FeedCardV4
                key={item.key} item={item} nodeById={nodeById} wikiData={wikiData} todaySpecies={todaySpecies}
                nodeInsights={nodeInsights} requestNodeInsight={requestNodeInsight}
                mobileInsight={mobileInsight} sessionInsight={sessionInsight}
              />
            ))}
          </div>
        ) : loading ? (
          <div className="v4-today-feed" role="status">
            <span className="v4-visually-hidden">Loading the feed</span>
            <div className="v4-today-placeholder v4-today-heard-ph" aria-hidden="true" />
            <div className="v4-today-placeholder v4-today-heard-ph" aria-hidden="true" />
          </div>
        ) : error ? (
          <div className="v4-today-empty">
            <div className="v4-today-empty-title">Couldn&apos;t reach the network</div>
            <div>This looks like a connection problem, not a quiet soundscape. Check your signal and try again.</div>
            <button type="button" className="v4-today-retry" onClick={retry}>Try again</button>
          </div>
        ) : activeTab === 'following' ? (
          <div className="v4-today-empty">
            Nothing from the places or people you follow in this window. Try the Global tab, or follow more listening posts and journals.
          </div>
        ) : (
          <div className="v4-today-empty">Nothing recorded in this window</div>
        )}
        </div>
      </section>
    </div>
  )
}
