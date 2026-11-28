import jwt from "jsonwebtoken"
import { Server } from "socket.io"
import { SignedOutSession, User } from "../models/index.js"
import { audience, loadChannel, usesChat } from "./chat.js"
import { leaveCallsFor, recheckCalls, registerCallHandlers } from "./calls.js"
import { defaultOrigin, trustedOrigin } from "./appUrl.js"

const SOCKET_PURPOSE = "chat-socket"
const online = new Map()
const adminIds = new Set()
let io = null

function announce(userId, isAdmin, isOnline) {
  if (!io) return
  const room = isAdmin ? io.to(["staff", "guests"]) : io.to("staff")
  room.emit("presence:change", { userId, online: isOnline })
}

// With the session's version: a token from before a password reset or change no longer connects.
// `sid`: the sign-in session the page connects for, so signing out of it ends its live connection too.
export function socketToken(user, sid = "") {
  return jwt.sign({ sub: String(user._id), purpose: SOCKET_PURPOSE, sv: Number(user.sessionVersion) || 0, ...(sid ? { sid: String(sid) } : {}) }, process.env.JWT_SECRET, { expiresIn: "10m" })
}

export function allowedOrigins() {
  return String(process.env.WEB_ORIGIN || defaultOrigin()).split(",").map((origin) => origin.trim().replace(/\/+$/, "")).filter(Boolean)
}

function originAllowed(origin) {
  if (!origin) return true
  const clean = origin.replace(/\/+$/, "")
  if (allowedOrigins().includes(clean)) return true
  // The company's own addresses (admin.synergifund.com) even when WEB_ORIGIN is mistyped, and local ones in development.
  return Boolean(trustedOrigin(clean))
}

export function attachChatSockets(server) {
  io = new Server(server, {
    path: "/socket.io",
    // Accept "/socket.io?..." as well as "/socket.io/?...", so it works through the website's proxy without a redirect.
    addTrailingSlash: false,
    cors: { origin: (origin, done) => done(null, originAllowed(origin)), credentials: true },
    pingInterval: 20000,
    pingTimeout: 20000,
  })

  io.use(async (socket, next) => {
    try {
      const payload = jwt.verify(String(socket.handshake.auth?.token || ""), process.env.JWT_SECRET)
      if (payload.purpose !== SOCKET_PURPOSE) throw new Error("Wrong token")
      const user = await User.findById(payload.sub)
      if (!user || !usesChat(user)) throw new Error("No user")
      if ((Number(payload.sv) || 0) !== (Number(user.sessionVersion) || 0)) throw new Error("Signed out")
      if (payload.sid && (await SignedOutSession.exists({ sid: String(payload.sid) }))) throw new Error("Signed out")
      socket.data.user = user
      socket.data.sid = payload.sid ? String(payload.sid) : ""
      next()
    } catch {
      next(new Error("unauthorized"))
    }
  })

  io.on("connection", (socket) => {
    const user = socket.data.user
    const id = String(user._id)
    const guest = user.role === "contractor"
    socket.join(`user:${id}`)
    if (socket.data.sid) socket.join(`sid:${socket.data.sid}`)
    socket.join(guest ? "guests" : "staff")
    const before = online.get(id) || 0
    online.set(id, before + 1)
    const visibleTo = () => (guest ? onlineIds().filter((other) => other === id || adminIds.has(other) || alwaysOnline.has(other)) : onlineIds())
    if (user.role === "admin") adminIds.add(id)
    socket.emit("presence", { online: visibleTo() })
    if (!before) announce(id, user.role === "admin", true)

    socket.on("presence:get", () => socket.emit("presence", { online: visibleTo() }))
    // What this device is showing: on screen or not, which chat is open, and its push address.
    // Devices check in every ~15 seconds while on screen; a frozen or locked phone stops checking in and soon counts as away.
    socket.data.visible = false
    socket.data.visibleAt = 0
    socket.data.endpoint = ""
    socket.data.channelId = ""
    // Inside the iPhone app: the phone's call address, so a call can skip ringing the phone while the app shows it.
    socket.data.nativeToken = ""
    socket.on("presence:visible", (data) => {
      const info = data && typeof data === "object" ? data : {}
      socket.data.visible = Boolean(info.visible)
      socket.data.visibleAt = Date.now()
      socket.data.endpoint = typeof info.endpoint === "string" && info.endpoint.length < 1000 ? info.endpoint : ""
      socket.data.channelId = typeof info.channelId === "string" && /^[a-f0-9]{24}$/i.test(info.channelId) ? info.channelId : ""
      socket.data.nativeToken = typeof info.nativeToken === "string" && /^[0-9a-fA-F]{32,200}$/.test(info.nativeToken) ? info.nativeToken : ""
    })
    registerCallHandlers(socket)

    socket.on("typing", async (data = {}) => {
      try {
        const found = await loadChannel(user, data.channelId)
        if (!found) return
        const people = await audience(found.channel, found.property)
        emitToUsers(people.map((person) => person._id).filter((person) => String(person) !== id), "typing", {
          channelId: String(found.channel._id),
          parentId: data.parentId ? String(data.parentId) : "",
          userId: id,
          name: user.name,
        })
      } catch {}
    })

    socket.on("disconnect", () => {
      leaveCallsFor(socket).catch((error) => console.error("Leaving calls failed", error))
      const left = (online.get(id) || 1) - 1
      if (left > 0) online.set(id, left)
      else {
        online.delete(id)
        announce(id, user.role === "admin", false)
      }
    })
  })
  return io
}

// Devices check in every 10 seconds while on screen; after 20 seconds without one, the device counts as away.
const FRESH_MS = 20000

function onScreen(socket) {
  return Boolean(socket.data.visible) && Date.now() - (socket.data.visibleAt || 0) < FRESH_MS
}

// True when the person has SynergiFund open and on screen on some device right now.
export async function hasVisibleDevice(userId) {
  if (!io) return false
  const sockets = await io.in(`user:${userId}`).fetchSockets()
  return sockets.some(onScreen)
}

// Push addresses of this person's devices that are on screen right now, optionally only those showing one chat.
// Those devices already show the message or call in the app, so they are left out of the push.
export async function screenEndpoints(userIds, channelId = "") {
  const endpoints = new Set()
  if (!io) return endpoints
  for (const userId of userIds) {
    const sockets = await io.in(`user:${userId}`).fetchSockets()
    for (const socket of sockets) {
      if (!onScreen(socket) || !socket.data.endpoint) continue
      if (channelId && socket.data.channelId !== String(channelId)) continue
      endpoints.add(socket.data.endpoint)
    }
  }
  return endpoints
}

// iPhones (call addresses) of these people whose open app shows SynergiFund on screen right now. Each such page is
// asked directly: a page iOS has frozen in the background cannot answer in time, so its phone still rings.
export async function phonesShowing(userIds, callId, waitMs = 1500) {
  const tokens = new Set()
  if (!io || !userIds.length) return tokens
  const sockets = (await io.in(userIds.map((id) => `user:${id}`)).fetchSockets()).filter((socket) => socket.data.nativeToken)
  await Promise.all(sockets.map(async (socket) => {
    try {
      const reply = await socket.timeout(waitMs).emitWithAck("call:on-screen", { callId })
      if (reply?.onScreen === true) tokens.add(socket.data.nativeToken)
    } catch {}
  }))
  return tokens
}

export function chatIo() {
  return io
}

// The AI teammate (while it is turned on) shows as online to everyone, like a colleague who is always around.
const alwaysOnline = new Set()

export function setAlwaysOnline(ids) {
  alwaysOnline.clear()
  for (const id of ids) alwaysOnline.add(String(id))
}

export function onlineIds() {
  return [...new Set([...online.keys(), ...alwaysOnline])]
}

export function isOnline(userId) {
  return online.has(String(userId)) || alwaysOnline.has(String(userId))
}

export function refreshChat(userIds) {
  const ids = userIds.map(String)
  refreshSocketUsers(ids)
    .catch((error) => console.error("Socket user refresh failed", error))
    .finally(() => {
      emitToUsers(ids, "chat:refresh", {})
      // Access changed (role, permissions, assignments): drop anyone from live calls they can no longer see.
      recheckCalls().catch((error) => console.error("Call access check failed", error))
    })
}

// A socket keeps the person as they were when it connected, and the chat and call handlers hold that copy. After an
// access change it is updated in place, so a lost role or property stops working at once (not at the next reconnect).
async function refreshSocketUsers(ids) {
  if (!io || !ids.length) return
  const fresh = new Map((await User.find({ _id: { $in: ids } })).map((user) => [String(user._id), user]))
  for (const socket of await io.in(ids.map((id) => `user:${id}`)).fetchSockets()) {
    const current = socket.data?.user
    const next = current && fresh.get(String(current._id))
    if (!next) continue
    for (const key of ["name", "role", "title", "extraPermissions", "deniedPermissions", "propertyIds"]) current[key] = next[key]
  }
}

export function disconnectChat(userIds) {
  if (!io) return
  for (const id of userIds.map(String)) io.in(`user:${id}`).disconnectSockets(true)
}

// Ends the live connections of one signed-out session (its page, and any copy of its token).
export function disconnectSession(sid) {
  if (!io || !sid) return
  io.in(`sid:${sid}`).disconnectSockets(true)
}

export function emitToUsers(userIds, event, payload) {
  if (!io) return
  const rooms = [...new Set(userIds.map((userId) => `user:${userId}`))]
  if (rooms.length) io.to(rooms).emit(event, payload)
}
