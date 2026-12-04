// SquadStack Voice Agent — page <-> bot wiring, SDK-direct (no widget).
//
// The headless SDK bundle is loaded once (loadSdk) and driven by
// src/components/VoiceAgent.jsx, which renders the call UI.
//
// PAGE -> BOT (we send):
//   "ipo-page-loaded"  — current screen, sent on page load AND again the moment
//                        the WebRTC call connects (onCallStarted), so the bot
//                        always has the on-screen IPOs when the conversation starts.
//   "ipo-tab-switched" — sent when the user (or the bot) switches tab.
//
// BOT -> PAGE (we listen, via the SDK's "conversationalagent:agent-event" DOM event):
//   "switch-tab"       — bot navigates the page to a tab (renders that component).
//   "apply-filter"     — bot applies the All/MainBoard/SME filter.
//   "request-ipo-data" — bot asks for the current screen; we reply with it.

import {
  getName,
  getType,
  biddingPeriod,
  priceRange,
  ipoSize,
  slugify,
} from './format'

const DEBUG = true // logs each event to the console (guide's recommended verification aid)

// --- SDK config ----------------------------------------------------------
// Which SDK bundle to load. Default is the test build of SDK 0.6.0 on the CDN (it has the
// instant greeting). Set VITE_SS_SDK_URL to use another one, e.g. the released bundle:
//   VITE_SS_SDK_URL=https://d1iba7cd9se7zf.cloudfront.net/main.js
const SDK_URL = import.meta.env.VITE_SS_SDK_URL || 'https://d1iba7cd9se7zf.cloudfront.net/main_test_ss.js'

export const AGENT = {
  apiKey: '8e4584836ed94c0a41f2011f8e982bbc923f5659cf477c9d',
  displayName: 'Bajaj Broking Blu',
  avatarUrl: 'https://complogosapi.cmots.com/complogodata/FusionCXLtd_51200132_95471.png',
  sdkConfig: {
    agentName: 'Ananya',
    botType: 'omnichannel',
    script: 'tagging',
    agentConfigReferenceId: 'VYIULWKL1S',
    promptReferenceId: 'SX4874',
    // Instant greeting: the SDK asks /bot/connect for the greeting clip and plays it while the
    // call connects. Needs call_config.instant_greeting enabled on the agent too; with that off
    // (or VITE_SS_INSTANT_GREETING=false here) the bot speaks its greeting as before.
    instantGreeting: import.meta.env.VITE_SS_INSTANT_GREETING !== 'false',
    debug: DEBUG,
  },
  customer: {
    name: 'Anonymous',
    email: 'anonymous@example.com',
    phone: '8588069477',
  },
}

function getSdk() {
  if (typeof window === 'undefined') return null
  return window.conversationalAgentSDK || window.squadStackBotSDK || null
}

// Loads the SDK bundle once and resolves with its global.
let sdkPromise = null
export function loadSdk() {
  if (getSdk()) return Promise.resolve(getSdk())
  if (sdkPromise) return sdkPromise
  sdkPromise = new Promise((resolve, reject) => {
    const el = document.createElement('script')
    el.type = 'module' // the SDK is built as an ES bundle
    el.src = SDK_URL
    el.onload = () => {
      const sdk = getSdk()
      if (sdk) resolve(sdk)
      else reject(new Error('SquadStack SDK loaded but its global is missing'))
    }
    el.onerror = () => reject(new Error(`Could not load the SquadStack SDK from ${SDK_URL}`))
    document.head.appendChild(el)
  }).catch((e) => {
    sdkPromise = null // let the next click retry
    throw e
  })
  return sdkPromise
}

// Page events ride the WebRTC/RTVI data channel, which exists only while a call
// is live (from the SDK's "bot-ready" until the call ends). VoiceAgent reports
// that through setCallLive(). Outside it there is nobody to send to, and the SDK
// would raise an error, so the event is skipped; the current screen is sent
// again the moment the call goes live (handleCallStarted).
let callLive = false
export function setCallLive(live) {
  callLive = live
}

function sendPageEvent(name, payload) {
  try {
    const sdk = getSdk()
    if (!sdk || !callLive) {
      if (DEBUG) console.log('[WebRTC → bot] not sent (no live call) →', name)
      return
    }
    sdk.sendPageEvent(name, payload)
    // Console view of EXACTLY what we push onto the WebRTC data channel.
    if (DEBUG) {
      console.log(
        '%c[WebRTC → bot] sendPageEvent',
        'color:#0b5fff;font-weight:bold',
        name,
        JSON.parse(JSON.stringify(payload ?? {}))
      )
    }
  } catch (e) {
    if (DEBUG) console.log('[WebRTC → bot] NOT delivered (start a call first) →', name, '·', e?.message)
  }
}

// "SME" | "Mainboard" (short form the bot prompt expects)
function typeShort(item) {
  return getType(item) === 'sme' ? 'SME' : 'Mainboard'
}

// A human-readable status per bucket, refined with bid dates where we can.
function statusFor(item, bucket) {
  const today = new Date().toISOString().slice(0, 10) // YYYY-MM-DD
  switch (bucket) {
    case 'current': {
      if (item.bidEndDt && item.bidEndDt === today) return 'Closing today'
      if (item.bidStartDt && item.bidStartDt > today) return 'Opening soon'
      return 'Active'
    }
    case 'upcoming':
      return 'Opening soon'
    case 'closed':
      return item.listedDt ? 'Listed' : 'Closed'
    case 'performance':
      return 'Listed'
    default:
      return ''
  }
}

// Map one API record -> the IPO shape sent to the bot.
// IMPORTANT: we include `id` (the real Bajaj ipoId) so the bot can call its
// fetch_bajaj_ipo_details({ ipo_id }) tool with a REAL id instead of
// hallucinating one. Without this the LLM guesses an id and gets not_found.
export function mapIpo(item, bucket) {
  return {
    id: item.id ?? null,
    name: getName(item),
    bidding: biddingPeriod(item),
    priceRange: priceRange(item),
    size: ipoSize(item),
    status: statusFor(item, bucket),
    type: typeShort(item),
    slug: slugify(item),
  }
}

// --- Fire logic ----------------------------------------------------------
// Each tab is its own client-side route that remounts IPOPage, so a tab
// switch looks like a fresh render. We fire "ipo-page-loaded" for the very
// first list view and "ipo-tab-switched" for every subsequent tab view.
let firstLoadDone = false
let lastView = null // dedupes StrictMode double-mounts / re-renders of the same tab

// Snapshot of whatever IPO screen is currently open. Kept up to date on every
// page/tab render so we can hand it to the bot the instant a call connects.
let currentView = null

export function notifyIPOView({ pageType /*, bucket, filter, items */ }) {
  // We intentionally send ONLY the tab name — no IPO list. The bot fetches the
  // actual IPO data itself (via its own tools) using the tab we tell it about.
  currentView = { pageType }

  if (lastView === pageType) return // same tab already reported this view
  lastView = pageType

  if (!firstLoadDone) {
    firstLoadDone = true
    // Event 1 — Page load (delivered to the bot only if a call is already live;
    // otherwise harmlessly dropped — onCallStarted re-sends it on connect).
    sendPageEvent('ipo-page-loaded', { pageType })
  } else {
    // Event 3 — Tab switch
    sendPageEvent('ipo-tab-switched', { tab: pageType })
  }
}

// --- Call connect: hand the bot the current screen -----------------------
// Called by VoiceAgent on the SDK's "bot-ready" event — the moment the WebRTC
// call is live and the first instant sendPageEvent is actually delivered. We
// resend the current screen as "ipo-page-loaded" so the bot opens the
// conversation already knowing which IPOs are on screen.
export function handleCallStarted(conversationId) {
  if (DEBUG) console.log('[SquadStack] call connected →', conversationId, '· sending current tab')
  const v = currentView
  if (v) sendPageEvent('ipo-page-loaded', { pageType: v.pageType })
}

// --- Bot -> page control -------------------------------------------------
// The SDK dispatches a DOM CustomEvent ("conversationalagent:agent-event", plus
// the deprecated alias "squadstack:agent-event" with the same detail) whenever
// the bot wants the page to do something. We listen to one of them only, so an
// action is not handled twice. We drive the real UI by clicking the matching
// tab/filter element (tagged with data-tab / data-filter).
function handleAgentEvent(e) {
  const d = e?.detail || {}
  const eventName = d.eventName || d.name || d.type
  const payload = d.payload || d.data || {}
  if (DEBUG) console.log('[SquadStack] agent-event ←', eventName, payload)

  if (eventName === 'switch-tab' && payload.tab) {
    const el = document.querySelector(`[data-tab="${payload.tab}"]`)
    if (el) el.click()
    return
  }
  if (eventName === 'apply-filter' && payload.filter) {
    const el = document.querySelector(`[data-filter="${payload.filter}"]`)
    if (el) el.click()
    return
  }
  if (eventName === 'request-ipo-data') {
    const v = currentView
    if (v) sendPageEvent('ipo-data', { pageType: v.pageType })
  }
}

// Wire the bridge once. Called from <App> on mount.
let bridgeReady = false
export function initSquadStackBridge() {
  if (bridgeReady || typeof window === 'undefined') return
  bridgeReady = true
  document.addEventListener('conversationalagent:agent-event', handleAgentEvent)
  if (DEBUG) console.log('[SquadStack] bridge ready (agent-event listener)')
}
