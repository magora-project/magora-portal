import { useEffect, useRef, useState, useCallback } from 'react'
import { supabase } from '../lib/supabase'
import { useAuth } from '../lib/auth'
import { addQueuedListen } from '../lib/listenQueue'
import { token } from '../lib/tokens'
import { uploadViaFunction } from '../lib/storageUpload'
import { fetchNearbyLife, summarizeGroups, inatTaxonUrl, corroboratedCount } from '../lib/inat'
import {
  AMBER, BUCKET, RECORD_SECONDS, MAX_OPEN_SECONDS, DURATIONS, HABITATS, CANOPY, DISTURBANCE,
  pickAudioMime, reverseGeocode, getPosition, formatClock,
} from '../lib/listen'
import {
  createSession, publishSession, discardSession, aggregateSpecies, centroid, buildSessionInsightPayload,
} from '../lib/listenSession'
import { storeSessionInsight } from '../lib/insightRequests'

const C = {
  bg: 'var(--c-forest-bg)', card: 'var(--c-forest-card)', border: 'var(--c-forest-border)',
  text: 'var(--c-forest-text)', textSub: 'var(--c-forest-text-sub)', textMuted: 'var(--c-forest-text-muted)',
}

// Wait at most this long for the worker before letting the user close with a
// "still working" note (the result will still land in their feed via realtime).
const RESULT_TIMEOUT_MS = 90000

export default function ListenModal({ onClose }) {
  const { user, listener, promptHandleClaim } = useAuth()
  const [step, setStep] = useState('ready') // ready | recording | pending | results | error
  const [place, setPlace] = useState(null)
  const [coords, setCoords] = useState(null)
  const [locError, setLocError] = useState(null)
  const [durationSecs, setDurationSecs] = useState(RECORD_SECONDS) // null = open-ended
  const [elapsed, setElapsed] = useState(0)
  // Every completed capture in this outing: { id, species, lat, lon }. The session
  // reads them as one community (aggregateSpecies) for display + the insight.
  const [captures, setCaptures] = useState([])
  const [errorMsg, setErrorMsg] = useState(null)
  const [queuedOffline, setQueuedOffline] = useState(false)

  // Optional ecological metadata (Results step)
  const [habitat, setHabitat] = useState(null)
  const [canopy, setCanopy] = useState(null)
  const [water, setWater] = useState(null)
  const [disturbance, setDisturbance] = useState(null)
  const [notes, setNotes] = useState('')
  const [savingMeta, setSavingMeta] = useState(false)
  const [insightText, setInsightText] = useState(null)
  const [insightBusy, setInsightBusy] = useState(false)
  const [insightError, setInsightError] = useState(false)

  // "The wider web here" — ambient iNaturalist nearby life (Tier 0), loaded on results
  const [nearby, setNearby] = useState(null)
  const [nearbyBusy, setNearbyBusy] = useState(false)
  const [expandedGroup, setExpandedGroup] = useState(null) // iconic taxon name, or null

  const streamRef = useRef(null)
  const recorderRef = useRef(null)
  const chunksRef = useRef([])
  const audioCtxRef = useRef(null)
  const rafRef = useRef(null)
  const canvasRef = useRef(null)
  const countdownRef = useRef(null)
  const channelRef = useRef(null)
  const timeoutRef = useRef(null)
  const sessionIdRef = useRef(null)     // the outing; created lazily on the first capture
  const nearbyLoadedRef = useRef(false) // load the iNat "wider web" once per session

  // ── Cleanup everything (recorder, audio graph, realtime, timers) ────────────
  const teardown = useCallback(() => {
    if (rafRef.current) cancelAnimationFrame(rafRef.current)
    if (countdownRef.current) clearInterval(countdownRef.current)
    if (timeoutRef.current) clearTimeout(timeoutRef.current)
    if (recorderRef.current && recorderRef.current.state !== 'inactive') {
      try { recorderRef.current.stop() } catch { /* ignore */ }
    }
    streamRef.current?.getTracks().forEach(t => t.stop())
    if (audioCtxRef.current && audioCtxRef.current.state !== 'closed') {
      audioCtxRef.current.close().catch(() => {})
    }
    if (channelRef.current) supabase.removeChannel(channelRef.current)
  }, [])

  useEffect(() => () => teardown(), [teardown])

  // ── Step 1: get location for the Ready screen ───────────────────────────────
  // Retryable: in-app browsers (opening the link from Instagram/Messages/etc.)
  // often block geolocation, which otherwise dead-ends this screen.
  async function requestLocation() {
    setLocError(null)
    setCoords(null)
    try {
      const { lat, lon } = await getPosition()
      setCoords({ lat, lon })
      setPlace(await reverseGeocode(lat, lon))
    } catch (err) {
      // GeolocationPositionError.PERMISSION_DENIED === 1
      setLocError(err?.code === 1
        ? 'Location is blocked for this site. On iPhone: Settings → Privacy & Security → Location Services — make sure it’s on and Safari is set to “Ask” or “While Using,” then reload and tap Try again. (If you opened Magora from a link inside another app, open it in Safari first.)'
        : 'Couldn’t get your location. Make sure Location Services are on for your browser (iPhone: Settings → Privacy & Security → Location Services), then tap Try again.')
    }
  }

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    requestLocation()
  }, [])

  // ── Waveform drawing during recording ───────────────────────────────────────
  function drawWaveform(analyser) {
    const canvas = canvasRef.current
    if (!canvas) return
    const ctx = canvas.getContext('2d')
    const buf = new Uint8Array(analyser.frequencyBinCount)
    // A canvas cannot resolve var(): read the colour once, when recording starts.
    const stroke = token('c-amber-light')
    const render = () => {
      rafRef.current = requestAnimationFrame(render)
      analyser.getByteTimeDomainData(buf)
      ctx.clearRect(0, 0, canvas.width, canvas.height)
      ctx.lineWidth = 2
      ctx.strokeStyle = stroke
      ctx.beginPath()
      const slice = canvas.width / buf.length
      for (let i = 0; i < buf.length; i++) {
        const y = (buf[i] / 128.0) * (canvas.height / 2)
        const x = i * slice
        i === 0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y)
      }
      ctx.stroke()
    }
    render()
  }

  // ── Step 2: record ──────────────────────────────────────────────────────────
  async function beginListening() {
    setErrorMsg(null)
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true })
      streamRef.current = stream

      const { mime } = pickAudioMime()
      const recorder = mime ? new MediaRecorder(stream, { mimeType: mime }) : new MediaRecorder(stream)
      recorderRef.current = recorder
      chunksRef.current = []
      recorder.ondataavailable = (e) => { if (e.data.size) chunksRef.current.push(e.data) }
      recorder.onstop = () => {
        const blob = new Blob(chunksRef.current, { type: recorder.mimeType || mime || 'audio/webm' })
        uploadAndProcess(blob)
      }

      // Live waveform
      const AudioCtx = window.AudioContext || window.webkitAudioContext
      const audioCtx = new AudioCtx()
      audioCtxRef.current = audioCtx
      const analyser = audioCtx.createAnalyser()
      analyser.fftSize = 1024
      audioCtx.createMediaStreamSource(stream).connect(analyser)

      const cap = durationSecs ?? MAX_OPEN_SECONDS // hard stop (fixed length, or the open-ended safety cap)
      setStep('recording')
      setElapsed(0)
      recorder.start(1000) // emit chunks every 1s so long recordings don't buffer one huge blob
      requestAnimationFrame(() => drawWaveform(analyser))

      countdownRef.current = setInterval(() => {
        setElapsed((e) => {
          const next = e + 1
          if (next >= cap) { clearInterval(countdownRef.current); stopRecording(); return cap }
          return next
        })
      }, 1000)
    } catch {
      setErrorMsg('Microphone access was blocked. Enable it in your browser settings to Listen.')
      setStep('error')
    }
  }

  function stopRecording() {
    if (countdownRef.current) clearInterval(countdownRef.current)
    if (rafRef.current) cancelAnimationFrame(rafRef.current)
    if (recorderRef.current && recorderRef.current.state !== 'inactive') recorderRef.current.stop()
    streamRef.current?.getTracks().forEach(t => t.stop())
  }

  // ── Step 3: upload + create row + subscribe for the result ──────────────────
  async function uploadAndProcess(blob) {
    if (!coords) { setErrorMsg('We could not read your location, so this recording can’t be placed.'); setStep('error'); return }
    setStep('pending')

    const { ext } = pickAudioMime()
    const id = crypto.randomUUID()
    const path = `${user.id}/${id}.${ext}`

    try {
      if (!navigator.onLine) {
        await addQueuedListen({
          id,
          user_id: user.id,
          lat: coords.lat,
          lon: coords.lon,
          audio_blob: blob,
          audio_ext: ext,
          audio_type: blob.type,
          device_info: { ua: navigator.userAgent, tz_offset: new Date().getTimezoneOffset(), tz: Intl.DateTimeFormat().resolvedOptions().timeZone },
          detected_at: new Date().toISOString(),
        })
        setQueuedOffline(true)
        return
      }

      // Contract: upload the audio FIRST, then insert the row — the DB trigger
      // enqueues the inference job on insert, so the audio must already exist.
      // Via the storage-upload function (see uploadViaFunction) because direct
      // Storage uploads fail token validation on this project's Storage version.
      await uploadViaFunction({ bucket: BUCKET, filename: `${id}.${ext}`, file: blob })

      // Open the outing's session on the first capture; later captures reuse it.
      if (!sessionIdRef.current) {
        sessionIdRef.current = await createSession({ userId: user.id, coords })
      }

      const ins = await supabase.from('mobile_detections').insert({
        id,
        user_id: user.id,
        lat: coords.lat,
        lon: coords.lon,
        status: 'pending',
        audio_path: path,
        // Stamp the recorder's wall-clock offset so a later insight regeneration
        // uses the recorder's local time, not a viewer's (surfaced via the view).
        device_info: { ua: navigator.userAgent, tz_offset: new Date().getTimezoneOffset(), tz: Intl.DateTimeFormat().resolvedOptions().timeZone },
        session_id: sessionIdRef.current,
      })
      if (ins.error) throw ins.error

      subscribeForResult(id)
    } catch (e) {
      setErrorMsg(e.message || 'Upload failed. Please try again.')
      setStep('error')
    }
  }

  function finishWithResult(row) {
    if (timeoutRef.current) clearTimeout(timeoutRef.current)
    if (channelRef.current) { supabase.removeChannel(channelRef.current); channelRef.current = null }
    if (row.status === 'failed') {
      // A failed capture shouldn't sink the whole outing: if earlier captures
      // landed, fall back to the session; if it was the first, show the error.
      if (captures.length > 0) { setStep('results') }
      else {
        setErrorMsg('We couldn’t identify anything in that recording. Try again somewhere quieter.')
        setStep('error')
      }
      return
    }
    // Add this capture to the outing. A new capture invalidates any insight already
    // generated over the smaller set, so clear it to regenerate over everything.
    setCaptures(prev => [...prev, {
      id: row.id,
      species: Array.isArray(row.species) ? row.species : [],
      lat: row.lat, lon: row.lon,
    }])
    setInsightText(null)
    setInsightError(false)
    setStep('results')
    // Ambient enrichment (iNat "wider web"), loaded once per session, best-effort.
    if (coords && !nearbyLoadedRef.current) {
      nearbyLoadedRef.current = true
      setNearbyBusy(true)
      fetchNearbyLife(coords.lat, coords.lon).then((d) => {
        setNearby(d)
        setNearbyBusy(false)
      })
    }
  }

  function subscribeForResult(id) {
    const channel = supabase
      .channel(`md-${id}`)
      .on('postgres_changes',
        { event: 'UPDATE', schema: 'public', table: 'mobile_detections', filter: `id=eq.${id}` },
        (payload) => {
          const s = payload.new.status
          if (s === 'complete' || s === 'failed') finishWithResult(payload.new)
        },
      )
      .subscribe()
    channelRef.current = channel

    // Fallback: if realtime misses the update, poll the row once after a while.
    timeoutRef.current = setTimeout(async () => {
      const { data } = await supabase.from('mobile_detections').select('*').eq('id', id).single()
      if (data && (data.status === 'complete' || data.status === 'failed')) finishWithResult(data)
      else { setErrorMsg('Still identifying — your recording will appear in your feed shortly.'); setStep('error') }
    }, RESULT_TIMEOUT_MS)
  }

  // Ecological insight for the WHOLE session: the community heard across every
  // capture + the place metadata and notes. Generated here (not on the card) so it
  // can use the private notes. This text is only a preview; the server generates and
  // stores the public session's insight after publish.
  async function generateInsight() {
    setInsightBusy(true)
    setInsightError(false)
    try {
      const res = await fetch('/api/insight', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(buildSessionInsightPayload({
          captures,
          center: centroid(captures),
          metadata: { habitat, canopy, water, disturbance, notes },
          nearby,
        })),
      })
      if (!res.ok) throw new Error()
      const data = await res.json()
      setInsightText(data.insight)
    } catch {
      setInsightError(true)
    } finally {
      setInsightBusy(false)
    }
  }

  // Record another spot in the same outing: keep the session + its captures, drop
  // the stale insight, and go back for a fresh location for the next capture.
  function recordAnotherSpot() {
    setInsightText(null)
    setInsightError(false)
    setElapsed(0)
    setStep('ready')
    requestLocation()
  }

  // ── Step 4: publish the whole session (metadata; the server then stores its insight) or discard it ─────
  async function publishListen() {
    if (!sessionIdRef.current) { onClose(); return }
    setSavingMeta(true)
    await publishSession(sessionIdRef.current, {
      center: centroid(captures),
      metadata: { habitat, canopy, water, disturbance, notes },
    })
    // Fire and forget: never throws, and closing the modal should not wait on it.
    storeSessionInsight(sessionIdRef.current)
    setSavingMeta(false)
    onClose()
    // Natural moment to nudge for a journal handle: they just posted their first
    // Listen. No-op if they already have one.
    if (!listener?.handle) promptHandleClaim()
  }

  async function discardListen() {
    setSavingMeta(true)
    if (sessionIdRef.current) await discardSession(sessionIdRef.current)
    setSavingMeta(false)
    onClose()
  }

  // ── Render ──────────────────────────────────────────────────────────────────
  const heard = aggregateSpecies(captures) // every species this outing has heard, as one community
  return (
    <div onClick={onClose} style={S.overlay}>
      <div onClick={e => e.stopPropagation()} style={S.sheet}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '14px' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', color: AMBER.light, fontWeight: 700, fontSize: '15px' }}>
            <span style={{ fontSize: '18px' }}>〰</span> Listen
          </div>
          <button onClick={onClose} style={S.close} aria-label="Close">✕</button>
        </div>

        {step === 'ready' && (
          <>
            <h2 style={S.h2}>{captures.length > 0 ? 'Record another spot' : 'Every place is speaking.'}</h2>
            <p style={S.sub}>
              {captures.length > 0
                ? `Spot ${captures.length + 1} of this session. Move to a new spot and capture it, or review and post what you’ve gathered so far.`
                : 'Record 15 seconds of the world around you. We’ll listen for the birds, then you decide whether to post it to the map.'}
            </p>
            <div style={S.locBox}>
              {locError
                ? <span style={{ color: 'var(--c-forest-error)' }}>{locError}</span>
                : place
                  ? <><span style={{ color: C.textMuted }}>You’re near</span> <strong style={{ color: C.text }}>{place}</strong></>
                  : <span style={{ color: C.textMuted }}>Finding your location…</span>}
            </div>

            <label style={S.metaLabel}>Recording length</label>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: '6px', marginBottom: '6px' }}>
              {DURATIONS.map(opt => {
                const active = durationSecs === opt.secs
                return (
                  <button key={opt.label} onClick={() => setDurationSecs(opt.secs)}
                    style={{
                      padding: '6px 14px', borderRadius: '14px', fontSize: '13px', fontWeight: 700, cursor: 'pointer',
                      border: `1px solid ${active ? AMBER.base : C.border}`,
                      background: active ? AMBER.base : 'transparent',
                      color: active ? C.bg : C.textSub,
                    }}>
                    {opt.label}
                  </button>
                )
              })}
            </div>
            <p style={{ fontSize: '11px', color: C.textMuted, margin: '0 0 16px' }}>
              {durationSecs === null
                ? `Records until you tap stop (up to ${MAX_OPEN_SECONDS / 60} min).`
                : 'Longer clips can pick up more species.'}
            </p>

            {coords ? (
              <button onClick={beginListening} style={S.amberBtn(false)}>Begin listening</button>
            ) : locError ? (
              <button onClick={requestLocation} style={S.amberBtn(false)}>Try location again</button>
            ) : (
              <button disabled style={S.amberBtn(true)}>Waiting for location…</button>
            )}
            {captures.length > 0 && (
              <button onClick={() => setStep('results')} style={S.ghostBtn}>
                Review &amp; post ({captures.length} {captures.length === 1 ? 'spot' : 'spots'})
              </button>
            )}
          </>
        )}

        {step === 'recording' && (() => {
          const isOpen = durationSecs === null
          const remaining = isOpen ? null : Math.max(0, durationSecs - elapsed)
          const progress = isOpen ? (elapsed / MAX_OPEN_SECONDS) * 100 : (elapsed / durationSecs) * 100
          return (
            <div style={{ textAlign: 'center' }}>
              <canvas ref={canvasRef} width={320} height={90} style={S.canvas} />
              <div style={{ fontFamily: 'var(--font-display)', fontSize: '2.6rem', fontWeight: 900, color: AMBER.light, lineHeight: 1 }}>
                {isOpen ? formatClock(elapsed) : `${remaining}s`}
              </div>
              <div style={{ height: '5px', background: C.border, borderRadius: '3px', margin: '14px 0', overflow: 'hidden' }}>
                <div style={{ height: '100%', width: `${progress}%`, background: AMBER.base, transition: 'width 1s linear' }} />
              </div>
              <p style={S.sub}>
                {isOpen
                  ? `Listening to ${place || 'this place'}… tap stop when you’re done`
                  : `Listening to ${place || 'this place'}…`}
              </p>
              <button onClick={stopRecording} style={isOpen ? S.amberBtn(false) : S.ghostBtn}>
                {isOpen ? 'Stop & identify' : 'Stop early'}
              </button>
            </div>
          )
        })()}

        {step === 'pending' && (
          <div style={{ textAlign: 'center', padding: '10px 0' }}>
            <div style={S.pulse}>〰</div>
            <h2 style={S.h2}>{queuedOffline ? 'Saved offline' : 'Got your recording'}</h2>
            <p style={S.sub}>
              {queuedOffline
                ? 'Your recording is saved locally and will sync automatically when your device reconnects.'
                : 'Identifying species… nothing is posted automatically. Stay here to review it and choose whether to post.'}
            </p>
            <button onClick={onClose} style={S.ghostBtn}>{queuedOffline ? 'Close' : 'Cancel'}</button>
          </div>
        )}

        {step === 'results' && (
          <>
            <h2 style={S.h2}>{heard.length ? 'Here’s what we heard' : 'No birds this time'}</h2>
            {captures.length > 1 && (
              <p style={{ ...S.metaLabel, marginBottom: '8px' }}>Across {captures.length} spots this session</p>
            )}
            <p style={S.sub}>
              {heard.length === 0
                ? 'No confident bird IDs in that clip. Nothing’s been posted — discard it, or post it as a Listen anyway.'
                : 'Nothing’s posted yet. Add a little about the place if you like, then post it to the map — or discard it.'}
            </p>
            <div style={{ display: 'flex', flexDirection: 'column', gap: '8px', margin: '6px 0 16px' }}>
              {heard.map((s, i) => (
                <div key={i} style={S.speciesRow}>
                  <div>
                    <div style={{ color: C.text, fontWeight: 700, fontSize: '14px' }}>{s.common_name}</div>
                    <div style={{ color: C.textMuted, fontSize: '12px', fontStyle: 'italic' }}>{s.scientific_name}</div>
                  </div>
                  <div style={{ color: AMBER.light, fontWeight: 700, fontSize: '13px' }}>{Math.round(s.confidence * 100)}%</div>
                </div>
              ))}
            </div>

            {/* The wider web here — ambient iNaturalist context (Tier 0 / "the surrounding wild") */}
            {(nearbyBusy || nearby) && (
              <div style={S.web}>
                <div style={S.webHead}>〰 The wider web here</div>
                {nearbyBusy && !nearby ? (
                  <div style={{ fontSize: '12px', color: C.textMuted }}>Looking around this place…</div>
                ) : nearby && nearby.total_species > 0 ? (
                  <>
                    <div style={{ fontSize: '13px', color: C.textSub, lineHeight: 1.6, marginBottom: '8px' }}>
                      {heard.length > 0
                        ? 'Beyond the birds we just heard, here is the wider web of life around you: '
                        : 'Here is the web of life around you: '}
                      <strong style={{ color: C.text }}>{nearby.total_species.toLocaleString()}</strong> wild species that people have photographed and verified within {nearby.location.radius_km} km, through the community-science project{' '}
                      <a href="https://www.inaturalist.org/" target="_blank" rel="noreferrer" style={{ color: AMBER.light }}>iNaturalist</a>. Tap a group to see what else lives here.
                    </div>

                    {/* Tie the surrounding web back to what the mic actually heard */}
                    {heard.length > 0 && (() => {
                      const n = corroboratedCount(heard, nearby)
                      return n > 0 ? (
                        <div style={S.webCorroboration}>
                          ✓ {n} of the {heard.length} {heard.length === 1 ? 'bird' : 'birds'} you heard {n === 1 ? 'is' : 'are'} verified here on iNaturalist too.
                        </div>
                      ) : null
                    })()}

                    <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
                      {summarizeGroups(nearby.groups).map((g) => {
                        const open = expandedGroup === g.iconic
                        const list = nearby.groups[g.iconic] || []
                        return (
                          <div key={g.iconic}>
                            <button onClick={() => setExpandedGroup(open ? null : g.iconic)} style={S.webGroupBtn}>
                              <span>{g.emoji} <strong style={{ color: C.textSub }}>{g.count}</strong> {g.label}</span>
                              <span style={{ color: C.textMuted }}>{open ? '▾' : '▸'}</span>
                            </button>
                            {open && (
                              <div style={{ display: 'flex', flexDirection: 'column', gap: '4px', padding: '6px 0 2px' }}>
                                {list.slice(0, 12).map((t) => (
                                  <a key={t.id} href={inatTaxonUrl(t.id)} target="_blank" rel="noreferrer" style={S.webSpeciesRow}>
                                    {t.photo
                                      ? <img src={t.photo} alt="" width={28} height={28} style={S.webThumb} />
                                      : <span style={S.webThumbFallback}>{g.emoji}</span>}
                                    <span style={{ flex: 1, color: C.textSub, fontSize: '12px', lineHeight: 1.3 }}>{t.common || t.name}</span>
                                    <span style={{ color: C.textMuted, fontSize: '11px' }}>×{t.count}</span>
                                    <span style={{ color: AMBER.dark, fontSize: '11px' }}>↗</span>
                                  </a>
                                ))}
                                {list.length > 12 && (
                                  <div style={{ fontSize: '11px', color: C.textMuted, padding: '2px 2px 0' }}>+{list.length - 12} more {g.label} nearby</div>
                                )}
                              </div>
                            )}
                          </div>
                        )
                      })}
                    </div>
                    <div style={{ fontSize: '10px', color: C.textMuted, marginTop: '10px' }}>{nearby.attribution}</div>
                  </>
                ) : (
                  <div style={{ fontSize: '12px', color: C.textMuted }}>No research-grade observations logged near here yet — you could be the first on iNaturalist.</div>
                )}
              </div>
            )}

            <div style={S.details}>
              <div style={{ ...S.summary, marginBottom: '12px' }}>Tell us about this place (optional)</div>
              <Chips label="Habitat" options={HABITATS} value={habitat} onPick={setHabitat} />
              <Chips label="Canopy cover" options={CANOPY} value={canopy} onPick={setCanopy} />
              <Chips label="Water nearby?" options={['Yes', 'No']} value={water} onPick={setWater} />
              <Chips label="Disturbance" options={DISTURBANCE} value={disturbance} onPick={setDisturbance} />
              <label style={S.metaLabel}>Notes</label>
              <textarea value={notes} onChange={e => setNotes(e.target.value)} rows={2}
                placeholder="Anything you noticed about this place…" style={S.textarea} />
            </div>

            {/* Whole-capture ecological insight */}
            {insightText ? (
              <div style={{ fontSize: '13px', color: C.textSub, lineHeight: 1.65, borderLeft: `3px solid ${AMBER.base}`, paddingLeft: '12px', margin: '4px 0 16px' }}>
                {insightText}
              </div>
            ) : (heard.length > 0 || (nearby && nearby.total_species > 0)) && (
              <button onClick={generateInsight} disabled={insightBusy} style={{ ...S.ghostBtn, marginTop: 0, marginBottom: '16px', color: AMBER.light, borderColor: AMBER.dark }}>
                {insightBusy ? '🔍 Reading the soundscape…' : insightError ? 'Try again' : "What's the ecosystem saying?"}
              </button>
            )}

            <button onClick={recordAnotherSpot} disabled={savingMeta} style={{ ...S.ghostBtn, marginTop: 0, marginBottom: '10px', color: AMBER.light, borderColor: AMBER.dark }}>
              ＋ Record another spot
            </button>
            <button onClick={publishListen} disabled={savingMeta} style={S.amberBtn(savingMeta)}>
              {savingMeta ? 'Posting…' : captures.length > 1 ? 'Post session to the map' : 'Post to the map'}
            </button>
            <button onClick={discardListen} disabled={savingMeta} style={S.ghostBtn}>
              Discard
            </button>
          </>
        )}

        {step === 'error' && (
          <div style={{ textAlign: 'center', padding: '8px 0' }}>
            <p style={{ ...S.sub, color: 'var(--c-forest-error)' }}>{errorMsg}</p>
            <button onClick={onClose} style={S.ghostBtn}>Close</button>
          </div>
        )}
      </div>
    </div>
  )
}

function Chips({ label, options, value, onPick }) {
  return (
    <div style={{ marginBottom: '12px' }}>
      <label style={S.metaLabel}>{label}</label>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: '6px' }}>
        {options.map(o => (
          <button key={o} onClick={() => onPick(value === o ? null : o)}
            style={{
              padding: '6px 12px', borderRadius: '14px', fontSize: '12px', fontWeight: 600, cursor: 'pointer',
              border: `1px solid ${value === o ? AMBER.base : C.border}`,
              background: value === o ? AMBER.base : 'transparent',
              color: value === o ? C.bg : C.textSub,
            }}>
            {o}
          </button>
        ))}
      </div>
    </div>
  )
}

const S = {
  overlay: { position: 'fixed', inset: 0, zIndex: 1000, background: 'rgba(0,0,0,0.7)', display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '20px' },
  // The sheet itself scrolls, capped to the viewport (dvh accounts for mobile browser
  // chrome), so its top is always reachable. Scrolling the overlay while centering it
  // clips the top on tall content and can't be scrolled back up.
  sheet: { background: C.bg, border: `1px solid ${C.border}`, borderRadius: '18px', padding: '22px', width: '100%', maxWidth: '400px', maxHeight: 'calc(100dvh - 40px)', overflowY: 'auto' },
  close: { background: 'none', border: 'none', color: C.textMuted, fontSize: '16px', cursor: 'pointer', padding: '4px 8px' },
  h2: { fontFamily: 'var(--font-display)', fontSize: '1.5rem', fontWeight: 900, color: C.text, textTransform: 'uppercase', letterSpacing: '-0.01em', margin: '0 0 8px' },
  sub: { fontSize: '13px', color: C.textMuted, lineHeight: 1.6, margin: '0 0 16px' },
  locBox: { background: C.card, border: `1px solid ${C.border}`, borderRadius: '10px', padding: '12px 14px', fontSize: '13px', marginBottom: '16px', lineHeight: 1.5 },
  amberBtn: (busy) => ({ width: '100%', padding: '13px', borderRadius: '10px', background: busy ? C.border : AMBER.base, border: 'none', color: busy ? C.textMuted : AMBER.ink, fontSize: '15px', fontWeight: 800, cursor: busy ? 'default' : 'pointer', fontFamily: 'var(--font-body)' }),
  ghostBtn: { width: '100%', marginTop: '10px', padding: '10px', borderRadius: '10px', background: 'transparent', border: `1px solid ${C.border}`, color: C.textSub, fontSize: '13px', fontWeight: 700, cursor: 'pointer' },
  canvas: { width: '100%', maxWidth: '320px', height: '90px', background: C.card, border: `1px solid ${C.border}`, borderRadius: '10px', marginBottom: '12px' },
  pulse: { fontSize: '40px', color: AMBER.light, animation: 'pulse 1.4s ease-in-out infinite', marginBottom: '6px' },
  speciesRow: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', background: C.card, border: `1px solid ${C.border}`, borderRadius: '10px', padding: '10px 12px' },
  details: { background: C.card, border: `1px solid ${C.border}`, borderRadius: '10px', padding: '12px 14px', marginBottom: '16px' },
  web: { background: C.card, border: `1px solid ${C.border}`, borderRadius: '10px', padding: '12px 14px', marginBottom: '16px' },
  webHead: { fontSize: '11px', fontWeight: 700, color: AMBER.light, textTransform: 'uppercase', letterSpacing: '0.05em', marginBottom: '10px' },
  webCorroboration: { fontSize: '12px', color: AMBER.light, background: C.bg, border: `1px solid ${AMBER.dark}`, borderRadius: '8px', padding: '7px 10px', marginBottom: '10px', lineHeight: 1.45 },
  webGroupBtn: { width: '100%', display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px', background: C.bg, border: `1px solid ${C.border}`, borderRadius: '8px', padding: '8px 10px', fontSize: '13px', fontWeight: 600, color: C.textSub, cursor: 'pointer', fontFamily: 'var(--font-body)' },
  webSpeciesRow: { display: 'flex', alignItems: 'center', gap: '8px', textDecoration: 'none', padding: '4px 6px', borderRadius: '8px', background: C.card },
  webThumb: { borderRadius: '6px', objectFit: 'cover', flexShrink: 0, background: C.border },
  webThumbFallback: { width: '28px', height: '28px', display: 'grid', placeItems: 'center', fontSize: '14px', background: C.card, border: `1px solid ${C.border}`, borderRadius: '6px', flexShrink: 0 },
  summary: { cursor: 'pointer', color: C.textSub, fontSize: '13px', fontWeight: 700 },
  metaLabel: { display: 'block', fontSize: '11px', fontWeight: 700, color: C.textMuted, textTransform: 'uppercase', letterSpacing: '0.05em', marginBottom: '6px' },
  textarea: { width: '100%', background: C.bg, border: `1px solid ${C.border}`, borderRadius: '8px', color: C.text, padding: '8px 10px', fontFamily: 'var(--font-body)', fontSize: '13px', resize: 'vertical' },
}
