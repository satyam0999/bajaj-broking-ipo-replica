// Voice agent UI, built directly on the SquadStack SDK (this replaces the widget).
//
// Idle:    a "Talk to <agent>" pill, bottom-right.
// In call: a panel with status, timer, mic / speaker / end controls, the transcript and a text box.
//
// The SDK is loaded on the first click. Each call is init() + startConversation(); ending a call
// is endConversation() + disconnect(), so the next call starts from a clean init().

import { useCallback, useEffect, useRef, useState } from 'react'
import { AGENT, handleCallStarted, loadSdk, setCallLive } from '../squadstack'

const PRIMARY = '#1a3a6b'

function formatTime(seconds) {
  const m = Math.floor(seconds / 60)
  const s = seconds % 60
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
}

function errorText(e) {
  const raw = e?.message || String(e || 'Something went wrong')
  // init() throws validation errors as a JSON array of messages.
  try {
    const parsed = JSON.parse(raw)
    if (Array.isArray(parsed)) return parsed.join(' ')
  } catch {
    /* not JSON */
  }
  return raw
}

export default function VoiceAgent() {
  const [phase, setPhase] = useState('idle') // idle | connecting | live
  const [error, setError] = useState('')
  const [botSpeaking, setBotSpeaking] = useState(false)
  const [userSpeaking, setUserSpeaking] = useState(false)
  const [micMuted, setMicMuted] = useState(false)
  const [speakerMuted, setSpeakerMuted] = useState(false)
  const [seconds, setSeconds] = useState(0)
  const [messages, setMessages] = useState([])
  const [draft, setDraft] = useState('')
  const [timing, setTiming] = useState({ firstSound: null, ready: null })

  const sdkRef = useRef(null)
  const listenersRef = useRef(null)
  const phaseRef = useRef('idle')
  const clickedAtRef = useRef(0)
  const firstSoundSeenRef = useRef(false)
  const transcriptEndRef = useRef(null)

  const setPhaseBoth = useCallback((next) => {
    phaseRef.current = next
    setCallLive(next === 'live') // page events are only sent during a live call
    setPhase(next)
  }, [])

  const resetCallState = useCallback(() => {
    setBotSpeaking(false)
    setUserSpeaking(false)
    setMicMuted(false)
    setSpeakerMuted(false)
    setSeconds(0)
  }, [])

  // Registers the SDK listeners once (the SDK's emitter is global and outlives each call).
  const attachListeners = useCallback(
    (sdk) => {
      if (listenersRef.current) return
      const refreshMessages = () => setMessages([...(sdk.getMessages() || [])])
      const listeners = {
        'bot-started-speaking': () => {
          setBotSpeaking(true)
          if (!firstSoundSeenRef.current && phaseRef.current !== 'idle') {
            firstSoundSeenRef.current = true
            const ms = Math.round(performance.now() - clickedAtRef.current)
            setTiming((t) => ({ ...t, firstSound: ms }))
            console.log(`[SquadStack] first sound ${ms} ms after the click`)
          }
        },
        'bot-stopped-speaking': () => setBotSpeaking(false),
        'user-started-speaking': () => setUserSpeaking(true),
        'user-stopped-speaking': () => setUserSpeaking(false),
        'bot-ready': () => {
          if (phaseRef.current === 'idle') return
          const ms = Math.round(performance.now() - clickedAtRef.current)
          setTiming((t) => ({ ...t, ready: ms }))
          console.log(`[SquadStack] bot ready ${ms} ms after the click`)
          setPhaseBoth('live')
          handleCallStarted(sdk.getConversationId())
        },
        'call-time': (d) => setSeconds(d?.time ?? 0),
        'microphone-muted': () => setMicMuted(true),
        'microphone-unmuted': () => setMicMuted(false),
        'speaker-muted': () => setSpeakerMuted(true),
        'speaker-unmuted': () => setSpeakerMuted(false),
        'user-transcript-received': refreshMessages,
        'new-bot-message-text': refreshMessages,
        'new-bot-message-complete': refreshMessages,
        error: (e) => {
          // Outside a call the SDK reports things the user did not ask for (e.g. a page event
          // sent with no conversation); only a call's own errors are shown.
          if (phaseRef.current === 'idle') return
          console.error('[SquadStack] error', e)
          setError(errorText(e))
        },
        // The bot left or the session ran out: close the call UI.
        'bot-disconnected': () => endCall(),
        'session-timeout': () => endCall(),
      }
      Object.entries(listeners).forEach(([name, fn]) => sdk.on(name, fn))
      listenersRef.current = listeners
    },
    // endCall is stable (defined below with useCallback and no changing deps).
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [setPhaseBoth]
  )

  const endCall = useCallback(() => {
    const sdk = sdkRef.current
    const wasLive = phaseRef.current === 'live'
    if (phaseRef.current === 'idle') return
    setPhaseBoth('idle')
    resetCallState()
    if (!sdk) return
    // endConversation() tells the bot to leave, which needs a joined call. A call that is still
    // connecting (or failed to) is only disconnected.
    if (wasLive) {
      try {
        sdk.endConversation()
      } catch {
        /* not initialized: nothing to end */
      }
    }
    try {
      sdk.disconnect()
    } catch {
      /* not initialized: nothing to disconnect */
    }
  }, [resetCallState, setPhaseBoth])

  const startCall = useCallback(async () => {
    if (phaseRef.current !== 'idle') return
    clickedAtRef.current = performance.now()
    firstSoundSeenRef.current = false
    setError('')
    setMessages([])
    setTiming({ firstSound: null, ready: null })
    resetCallState()
    setPhaseBoth('connecting')
    try {
      const sdk = await loadSdk()
      sdkRef.current = sdk
      attachListeners(sdk)
      await sdk.init(AGENT.apiKey, AGENT.sdkConfig, AGENT.customer)
      if (phaseRef.current === 'idle') return // closed while loading
      await sdk.startConversation()
    } catch (e) {
      console.error('[SquadStack] could not start the call', e)
      setError(errorText(e))
      endCall()
    }
  }, [attachListeners, endCall, resetCallState, setPhaseBoth])

  // Fetch the SDK bundle as soon as the page is up, so the first click does not wait for the
  // download. Nothing is initialized and no request goes to the backend until the click.
  useEffect(() => {
    loadSdk().catch(() => {
      /* startCall retries and reports the failure */
    })
  }, [])

  // Remove the listeners and drop any live call when the component goes away.
  useEffect(() => {
    return () => {
      const sdk = sdkRef.current
      if (sdk && listenersRef.current) {
        Object.entries(listenersRef.current).forEach(([name, fn]) => sdk.off(name, fn))
        listenersRef.current = null
      }
      endCall()
    }
  }, [endCall])

  useEffect(() => {
    transcriptEndRef.current?.scrollIntoView({ block: 'end' })
  }, [messages])

  const safely = (fn) => () => {
    try {
      fn()
    } catch (e) {
      setError(errorText(e))
    }
  }

  const sendText = (ev) => {
    ev.preventDefault()
    const text = draft.trim()
    if (!text || phase !== 'live') return
    try {
      sdkRef.current?.sendMessage(text)
      setDraft('')
      setMessages([...(sdkRef.current?.getMessages() || [])])
    } catch (e) {
      setError(errorText(e))
    }
  }

  const status =
    phase === 'connecting'
      ? botSpeaking
        ? 'Speaking…'
        : 'Connecting…'
      : botSpeaking
        ? 'Speaking…'
        : userSpeaking
          ? 'Listening…'
          : micMuted
            ? 'You are muted'
            : 'Listening'

  if (phase === 'idle') {
    return (
      <div className="fixed bottom-24 right-5 z-[2147483647] flex flex-col items-end gap-2">
        {error && (
          <div
            role="alert"
            className="max-w-[280px] rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700 shadow"
          >
            {error}
          </div>
        )}
        <button
          type="button"
          data-voice-agent="start"
          onClick={startCall}
          className="flex items-center gap-2 rounded-full py-2 pl-2 pr-4 text-sm font-semibold text-white shadow-lg transition hover:brightness-110 focus:outline-none focus-visible:ring-2 focus-visible:ring-offset-2"
          style={{ backgroundColor: PRIMARY }}
        >
          <img src={AGENT.avatarUrl} alt="" className="h-8 w-8 rounded-full bg-white object-contain" />
          Talk to {AGENT.displayName}
        </button>
      </div>
    )
  }

  return (
    <div
      data-voice-agent="panel"
      className="fixed bottom-24 right-5 z-[2147483647] flex w-[340px] max-w-[calc(100vw-24px)] flex-col overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-2xl"
    >
      <div className="flex items-center gap-3 px-4 py-3 text-white" style={{ backgroundColor: PRIMARY }}>
        <span className="relative flex h-10 w-10 shrink-0">
          {botSpeaking && <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-white/50" />}
          <img
            src={AGENT.avatarUrl}
            alt=""
            className="relative h-10 w-10 rounded-full bg-white object-contain"
          />
        </span>
        <div className="min-w-0 flex-1">
          <div className="truncate text-sm font-semibold">{AGENT.displayName}</div>
          <div className="text-xs text-white/80" data-voice-agent="status" aria-live="polite">
            {status}
          </div>
        </div>
        <div className="text-xs tabular-nums text-white/80">{formatTime(seconds)}</div>
      </div>

      <div className="no-scrollbar h-56 space-y-2 overflow-y-auto bg-slate-50 px-3 py-3 text-sm">
        {messages.length === 0 && (
          <p className="pt-16 text-center text-xs text-slate-400">
            {phase === 'connecting' ? 'Connecting you to the agent…' : 'Say something, or type below.'}
          </p>
        )}
        {messages.map((m, i) => (
          <div key={`${m.timestamp}-${i}`} className={`flex ${m.role === 'user' ? 'justify-end' : 'justify-start'}`}>
            <div
              className={`max-w-[85%] whitespace-pre-wrap rounded-2xl px-3 py-2 ${
                m.role === 'user' ? 'text-white' : 'border border-slate-200 bg-white text-slate-800'
              }`}
              style={m.role === 'user' ? { backgroundColor: PRIMARY } : undefined}
            >
              {m.text}
            </div>
          </div>
        ))}
        <div ref={transcriptEndRef} />
      </div>

      {error && (
        <div role="alert" className="border-t border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700">
          {error}
        </div>
      )}

      <form onSubmit={sendText} className="flex items-center gap-2 border-t border-slate-200 px-3 py-2">
        <input
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          disabled={phase !== 'live'}
          placeholder={phase === 'live' ? 'Type a message' : 'Connecting…'}
          aria-label="Message"
          className="min-w-0 flex-1 rounded-full border border-slate-300 px-3 py-1.5 text-sm outline-none focus:border-slate-500 disabled:bg-slate-100"
        />
        <button
          type="submit"
          disabled={phase !== 'live' || !draft.trim()}
          className="rounded-full px-3 py-1.5 text-sm font-semibold text-white disabled:opacity-40"
          style={{ backgroundColor: PRIMARY }}
        >
          Send
        </button>
      </form>

      <div className="flex items-center justify-between gap-2 border-t border-slate-200 px-3 py-2">
        <div className="flex gap-2">
          <button
            type="button"
            onClick={safely(() => sdkRef.current?.toggleMicrophone())}
            disabled={phase !== 'live'}
            aria-pressed={micMuted}
            className={`rounded-full border px-3 py-1.5 text-xs font-medium disabled:opacity-40 ${
              micMuted ? 'border-amber-300 bg-amber-50 text-amber-800' : 'border-slate-300 text-slate-700'
            }`}
          >
            {micMuted ? 'Unmute mic' : 'Mute mic'}
          </button>
          <button
            type="button"
            onClick={safely(() => sdkRef.current?.toggleSpeaker())}
            disabled={phase !== 'live'}
            aria-pressed={speakerMuted}
            className={`rounded-full border px-3 py-1.5 text-xs font-medium disabled:opacity-40 ${
              speakerMuted ? 'border-amber-300 bg-amber-50 text-amber-800' : 'border-slate-300 text-slate-700'
            }`}
          >
            {speakerMuted ? 'Unmute speaker' : 'Mute speaker'}
          </button>
        </div>
        <button
          type="button"
          data-voice-agent="end"
          onClick={endCall}
          className="rounded-full bg-red-600 px-4 py-1.5 text-xs font-semibold text-white hover:bg-red-700"
        >
          End call
        </button>
      </div>

      {/* Test aid: how long after the click the user first heard the bot. */}
      <div className="border-t border-slate-100 bg-slate-50 px-3 py-1.5 text-[11px] text-slate-500" data-voice-agent="timing">
        First sound: {timing.firstSound === null ? '—' : `${timing.firstSound} ms`} · Bot ready:{' '}
        {timing.ready === null ? '—' : `${timing.ready} ms`}
      </div>
    </div>
  )
}
