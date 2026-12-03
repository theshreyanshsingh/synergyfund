"use client"

import { useEffect, useRef, useState } from "react"
import { io } from "socket.io-client"
import { api, readSession } from "./api"

const listeners = new Map()
const statusListeners = new Set()
let socket = null
let users = 0
let status = "offline"
let starting = null
let retries = 0
let blocked = false
let retryTimer = null

function retryLater(action) {
  clearTimeout(retryTimer)
  const delay = Math.min(60000, 2000 * 2 ** Math.min(retries, 5))
  retries += 1
  retryTimer = setTimeout(() => {
    if (users) action()
  }, delay)
}

function setStatus(next) {
  status = next
  for (const listener of statusListeners) listener(next)
}

// By default the live connection goes to this same site, which passes it to the API.
// A separate socket address can still be set with NEXT_PUBLIC_SOCKET_URL or the API's SOCKET_PUBLIC_URL.
function socketUrl(serverUrl) {
  return process.env.NEXT_PUBLIC_SOCKET_URL || serverUrl || window.location.origin
}

function dispatch(event, payload) {
  for (const listener of listeners.get(event) || []) {
    try {
      listener(payload)
    } catch (error) {
      console.error(`Chat listener for ${event} failed`, error)
    }
  }
}

// Tells the server what this device shows: on screen or not, which chat is open, and its push address.
// The server skips notifications only for a device showing that very chat (or the ringing card),
// and only while this device keeps checking in, so a locked or frozen phone is never left out.
let activeChannel = ""
let pushEndpoint = ""
let heartbeat = null

async function readEndpoint() {
  try {
    const registration = await navigator.serviceWorker?.getRegistration()
    const subscription = await registration?.pushManager?.getSubscription()
    pushEndpoint = subscription?.endpoint || ""
  } catch {
    pushEndpoint = ""
  }
}

// Inside the iPhone app: the phone's call address, so the server knows which page is that phone's.
function nativeToken() {
  const native = typeof window !== "undefined" ? window.SynergiFundNative : null
  return native?.platform === "ios" && native.pushToken ? String(native.pushToken) : ""
}

function reportVisible() {
  if (!socket?.connected || typeof document === "undefined") return
  const visible = document.visibilityState === "visible"
  socket.emit("presence:visible", { visible, endpoint: pushEndpoint, channelId: visible ? activeChannel : "", nativeToken: nativeToken() })
  clearInterval(heartbeat)
  heartbeat = visible ? setInterval(reportVisible, 10000) : null
}

// The conversation open on screen right now ("" when none).
export function activeChatId() {
  return activeChannel
}

// The chat screen calls this with the open conversation ("" when none).
export function setActiveChat(channelId) {
  activeChannel = channelId || ""
  reportVisible()
}

// This device's push address, so the server can tell which device answered or declined a call.
export async function currentPushEndpoint() {
  if (!pushEndpoint) await readEndpoint()
  return pushEndpoint
}

// Called after notifications are turned on or off on this device.
export function refreshPushEndpoint() {
  readEndpoint().then(reportVisible)
}

if (typeof document !== "undefined") {
  document.addEventListener("visibilitychange", reportVisible)
  // The iPhone app has just registered this phone: say so now, not at the next check-in, so a call that comes in
  // meanwhile rings in this page only (not on the phone's call screen over it as well).
  window.addEventListener("synergifund:push-ready", reportVisible)
  window.addEventListener("pagehide", () => {
    clearInterval(heartbeat)
    if (socket?.connected) socket.emit("presence:visible", { visible: false, endpoint: pushEndpoint, channelId: "" })
  })
}

// The live connection's pass. A single "sign in" after a call is usually the cookie not being ready yet, so ask
// once more when the session is still there. Only a session that is really over stops the retries.
async function sessionToken() {
  try {
    return { data: await api("/chat/socket-token") }
  } catch (error) {
    if (error.status === 403) return { blocked: true }
    if (error.status !== 401) return { retry: true }
    const session = await readSession()
    if (session.offline) return { retry: true }
    if (!session.user) return { blocked: true }
    try {
      return { data: await api("/chat/socket-token") }
    } catch (again) {
      return again.status === 401 || again.status === 403 ? { blocked: true } : { retry: true }
    }
  }
}

async function start() {
  if (socket || starting) return starting
  starting = (async () => {
    setStatus("connecting")
    const firstTry = await sessionToken()
    if (!firstTry.data) {
      setStatus("offline")
      starting = null
      blocked = Boolean(firstTry.blocked)
      if (!blocked) retryLater(start)
      return
    }
    const first = firstTry.data
    blocked = false
    if (!users) {
      setStatus("offline")
      starting = null
      return
    }
    let token = first.token
    socket = io(socketUrl(first.url), {
      path: "/socket.io",
      addTrailingSlash: false,
      // Start with plain requests (they pass every proxy), then upgrade to a WebSocket when the network allows it.
      transports: ["polling", "websocket"],
      reconnectionDelay: 1000,
      reconnectionDelayMax: 10000,
      auth: (done) => {
        if (token) {
          done({ token })
          token = ""
          return
        }
        sessionToken().then((next) => {
          blocked = Boolean(next.blocked)
          done({ token: next.data?.token || "" })
        })
      },
    })
    socket.on("connect", () => {
      retries = 0
      setStatus("live")
      readEndpoint().then(reportVisible)
      dispatch("reconnect", {})
    })
    socket.on("disconnect", (reason) => {
      setStatus("connecting")
      if (reason === "io server disconnect" && !blocked) retryLater(() => socket?.connect())
    })
    socket.on("connect_error", () => {
      setStatus("connecting")
      if (blocked) setStatus("offline")
      else if (socket && !socket.active) retryLater(() => socket?.connect())
    })
    // A call is about to ring this person's iPhone: the server asks whether this page shows it on screen right now
    // (then it rings here, and the phone does not ring as well).
    socket.on("call:on-screen", (data, ack) => {
      if (typeof ack === "function") ack({ onScreen: document.visibilityState === "visible" })
    })
    socket.onAny((event, payload) => dispatch(event, payload))
    starting = null
  })()
  return starting
}

function stop() {
  clearInterval(heartbeat)
  heartbeat = null
  clearTimeout(retryTimer)
  retries = 0
  socket?.disconnect()
  socket = null
  setStatus("offline")
}

export function emitChat(event, payload) {
  if (socket?.connected) socket.emit(event, payload)
}

// Sends an event and waits for the server's reply. Waits briefly for the connection if it is still starting.
export function requestChat(event, payload, timeout = 12000) {
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + timeout
    function attempt() {
      if (socket?.connected) {
        socket.timeout(Math.max(1000, deadline - Date.now())).emit(event, payload, (error, reply) => {
          if (error) reject(new Error("The server did not answer. Check your connection and try again."))
          else resolve(reply || {})
        })
        return
      }
      if (Date.now() > deadline) {
        reject(new Error("Not connected. Check your connection and try again."))
        return
      }
      setTimeout(attempt, 250)
    }
    attempt()
  })
}

export function chatSocketId() {
  return socket?.connected ? socket.id : ""
}

export function useChatEvents(handlers, enabled = true) {
  const ref = useRef(handlers)
  ref.current = handlers
  useEffect(() => {
    if (!enabled) return undefined
    users += 1
    start()
    const bound = new Map()
    for (const event of Object.keys(ref.current)) {
      const listener = (payload) => ref.current[event]?.(payload)
      bound.set(event, listener)
      if (!listeners.has(event)) listeners.set(event, new Set())
      listeners.get(event).add(listener)
    }
    return () => {
      for (const [event, listener] of bound) listeners.get(event)?.delete(listener)
      users -= 1
      if (!users) setTimeout(() => {
        if (!users) stop()
      }, 2000)
    }
    // Event names are fixed per component, so subscribing once per enabled state is enough.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled])
}

export function useChatStatus() {
  const [value, setValue] = useState(status)
  useEffect(() => {
    setValue(status)
    statusListeners.add(setValue)
    return () => statusListeners.delete(setValue)
  }, [])
  return value
}
