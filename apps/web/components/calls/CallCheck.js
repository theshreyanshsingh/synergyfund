"use client"

import { useEffect, useState } from "react"
import { api } from "../../lib/api"

// Finds the ways this device can reach others in a call: directly, through the internet (STUN), and through a relay (TURN).
async function gather(iceServers) {
  const found = { host: false, srflx: false, relay: false }
  const pc = new RTCPeerConnection({ iceServers })
  pc.createDataChannel("check")
  const done = new Promise((resolve) => {
    const timer = setTimeout(resolve, 9000)
    pc.onicecandidate = (event) => {
      if (!event.candidate) {
        clearTimeout(timer)
        resolve()
        return
      }
      const type = event.candidate.type || (/ typ (\w+)/.exec(event.candidate.candidate) || [])[1]
      if (type in found) found[type] = true
    }
  })
  await pc.setLocalDescription(await pc.createOffer())
  await done
  pc.close()
  return found
}

// What Apple's answer to the test call push means, in one sentence each (the same sentence once, however many phones).
const APPLE_REASONS = {
  TopicDisallowed: "The Apple push key on the server isn't allowed for calls: it must be a Production, Team Scoped (All Topics) key.",
  BadEnvironmentKeyInToken: "The Apple push key on the server isn't allowed for calls: it must be a Production, Team Scoped (All Topics) key.",
  InvalidProviderToken: "The Apple key id or team id on the server doesn't match the key.",
  DeviceTokenNotForTopic: "The server's bundle id doesn't match the app.",
  BadDeviceToken: "The phone's call address was out of date. Reopen the app on the iPhone, then test again.",
  Unregistered: "Apple says the app is no longer on that iPhone, or its call address changed. Reopen the app, then test again.",
  NoAnswer: "The server couldn't reach Apple.",
}

function appleSentences(reasons) {
  return [...new Set((reasons || []).map((reason) => APPLE_REASONS[reason] || `Apple refused it (${reason}).`))]
}

function ago(value) {
  if (!value) return "never"
  const minutes = Math.round((Date.now() - new Date(value).getTime()) / 60000)
  if (Number.isNaN(minutes)) return "never"
  if (minutes < 1) return "just now"
  if (minutes < 60) return `${minutes} min ago`
  if (minutes < 48 * 60) return `${Math.round(minutes / 60)} h ago`
  return `${Math.round(minutes / 1440)} days ago`
}

// The iPhone part of the check: whether the server can ring iPhones at all, and which iPhones this account has.
function iphoneLines(status, admin) {
  const where = admin ? " (see APP_STORE.md › Calls › Setup)" : ""
  const key = {
    set: { ok: true, text: "Apple push key: set on the server." },
    missing: { ok: false, text: `Apple push key: missing on the server. iPhones can't ring until it's added${where}.` },
    unreadable: { ok: false, text: `Apple push key: set on the server, but it can't be read (a wrong file path or a damaged key). iPhones can't ring until it's fixed${where}.` },
  }[status.appleKey] || { ok: false, text: "Apple push key: unknown." }
  const iphones = (status.phones || []).filter((phone) => phone.platform === "ios")
  const phones = iphones.length
    ? iphones.map((phone) => ({
      ok: phone.hasCallAddress,
      text: `This account's iPhone: registered, app ${phone.appVersion || "version unknown"}${phone.sandbox ? " (test build)" : ""}, last seen ${ago(phone.lastSeenAt)}${phone.hasNotificationAddress ? "" : ". Message notifications are off on it"}.`,
    }))
    : [{ ok: false, text: "No iPhone registered for this account: open the iPhone app while signed in." }]
  return [key, ...phones]
}

// Only people it concerns see the iPhone lines: admins, anyone with an iPhone registered, and the iPhone app itself.
function showsIphone(status, admin) {
  const inIphoneApp = typeof window !== "undefined" && window.SynergiFundNative?.platform === "ios"
  return Boolean(status && (admin || inIphoneApp || (status.phones || []).some((phone) => phone.platform === "ios")))
}

function isAndroid() {
  return typeof navigator !== "undefined" && /android/i.test(navigator.userAgent)
}

export function CallCheck({ admin }) {
  const [result, setResult] = useState(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  const [ring, setRing] = useState(null)
  const [ringing, setRinging] = useState(false)
  const [phones, setPhones] = useState(null)

  function loadPhones() {
    api("/calls/phone-status").then(setPhones).catch(() => setPhones(null))
  }

  useEffect(loadPhones, [])

  async function testRing() {
    setRinging(true)
    setRing(null)
    try {
      const reply = await api("/calls/test-notification", { method: "POST", body: {} })
      setRing(reply)
    } catch (err) {
      setRing({ error: err.message })
    } finally {
      setRinging(false)
      // A phone Apple no longer knows is forgotten by the test, so the list may have changed.
      loadPhones()
    }
  }

  async function run() {
    setBusy(true)
    setError("")
    setResult(null)
    try {
      if (typeof RTCPeerConnection === "undefined") throw new Error("This browser cannot make calls.")
      const net = await api("/calls/network")
      const found = await gather(net.iceServers || [])
      setResult({ ...found, provider: net.provider, relayConfigured: Boolean(net.relay) })
    } catch (err) {
      setError(err.message || "The test could not run.")
    } finally {
      setBusy(false)
    }
  }

  const rows = result ? [
    { label: "This device", ok: result.host, text: result.host ? "Ready for calls." : "No network found." },
    { label: "Direct connection", ok: result.srflx, text: result.srflx ? "Calls can connect directly on most networks." : "This network blocks direct calls." },
    {
      label: "Relay",
      ok: result.relay,
      text: result.relay
        ? "On. Calls connect even on mobile data and strict office networks."
        : result.relayConfigured
          ? "Set up, but this device could not reach it. Check the relay keys."
          : "Not set up. Calls with people on some networks (mobile data, office Wi‑Fi) will not connect.",
    },
  ] : []
  const web = ring?.web || { devices: ring?.devices || 0, sent: ring?.sent || 0, failed: ring?.failed || 0 }
  const iphone = ring?.iphone || null

  return (
    <div className="settings-row call-check">
      <div>
        <h2>Call connection</h2>
        <p>Test whether calls can connect from this device and network, and whether incoming calls ring your devices. To check a locked iPhone, lock it and tap Test call notification on a computer.</p>
        {error && <p className="banner">{error}</p>}
        {result && (
          <ul className="call-check-list">
            {rows.map((row) => (
              <li key={row.label} className={row.ok ? "is-ok" : "is-bad"}>
                <span aria-hidden="true">{row.ok ? "✓" : "✕"}</span>
                <strong>{row.label}</strong>
                <em>{row.text}</em>
              </li>
            ))}
          </ul>
        )}
        {showsIphone(phones, admin) && (
          <ul className="call-check-list">
            {iphoneLines(phones, admin).map((line, index) => (
              <li key={index} className={line.ok ? "is-ok" : "is-bad"}>
                <span aria-hidden="true">{line.ok ? "✓" : "✕"}</span>
                <strong>iPhone calls</strong>
                <em>{line.text}</em>
              </li>
            ))}
          </ul>
        )}
        {ring?.error && <p className="banner">{ring.error}</p>}
        {ring && !ring.error && web.devices > 0 && (
          <p className={web.failed ? "banner" : "settings-note"}>
            {web.failed
              ? `Browsers: sent to ${web.sent} of ${web.devices}. ${(ring.errors || []).map((item) => `${item.service}: ${item.reason}`).join(" · ")}`
              : `Browsers: sent to ${web.devices} ${web.devices === 1 ? "device" : "devices"}. It rings for about ${ring.ringsFor || 15} seconds, like a real call. Answer or Decline stops it.`}
          </p>
        )}
        {iphone && iphone.devices > 0 && (
          <p className={iphone.sent ? "settings-note" : "banner"}>
            {iphone.sent
              ? `iPhone: Apple took the call push${iphone.failed ? ` for ${iphone.sent} of ${iphone.devices} iPhones` : ""}. A locked iPhone rings on its call screen for about ${ring.ringsFor || 15} seconds.`
              : iphone.failed
                ? "iPhone: Apple refused the call push."
                : "iPhone: nothing was sent, because Apple push is not set up on the server."}
            {appleSentences(iphone.appleReasons).map((sentence) => ` ${sentence}`).join("")}
          </p>
        )}
        {ring && !ring.error && isAndroid() && (
          <p className="call-check-tip">Want calls to have their own ringtone? Open your phone’s Settings › Apps › SynergiFund › Notifications and pick a sound. Websites cannot choose the sound themselves.</p>
        )}
        {admin && result && !result.relayConfigured && (
          <div className="call-check-help">
            <strong>Turn on the relay (Cloudflare, free allowance each month)</strong>
            <ol>
              <li>In the Cloudflare dashboard open <b>Realtime</b> → <b>TURN Server</b> and create a TURN key.</li>
              <li>Copy its <b>Key ID</b> and <b>API token</b>.</li>
              <li>On the API server set <code>CLOUDFLARE_TURN_KEY_ID</code> and <code>CLOUDFLARE_TURN_API_TOKEN</code>, then restart the API.</li>
              <li>Run this test again. Relay should show a tick.</li>
            </ol>
          </div>
        )}
      </div>
      <div className="call-check-actions">
        <button type="button" className="primary" disabled={busy} onClick={run}>{busy ? "Testing…" : result ? "Test again" : "Test"}</button>
        <button type="button" className="import-button" disabled={ringing} onClick={testRing}>{ringing ? "Sending…" : "Test call notification"}</button>
      </div>
    </div>
  )
}
