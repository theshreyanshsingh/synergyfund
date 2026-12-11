import { Router } from "express"
import mongoose from "mongoose"
import multer from "multer"
import { Call, CallNote, ChatChannel, ChatMessage, NativeDevice, PushSubscription } from "../models/index.js"
import { asyncHandler, sendError } from "../lib/http.js"
import { configurePush, isApplePush, pushToDevices, sendPush } from "../services/push.js"
import { apnsConfigured, appleKeyState, bundleId } from "../services/apns.js"
import { audience, presentChannel, presentMessage, propertyFor, usesChat, visibleChannels } from "../services/chat.js"
import { AI_NOTES_CONSENT, declineCallFor, liveCall, liveCallsFor, network, relayProvider, silenceCallFor, startTestCall, stopTestCall, testCallRinging } from "../services/calls.js"
import { emitToUsers } from "../services/chatHub.js"
import { recordActivity } from "../services/notify.js"
import { MAX_PIECE_BYTES, acceptPiece, presentNote, retryNotes } from "../services/callNotes.js"

export const callsRouter = Router()

callsRouter.use((req, res, next) => {
  if (usesChat(req.user)) return next()
  sendError(res, 403, "Calls are turned off for your account.")
})

// Call history for the conversations this person can see, newest first, plus calls happening now.
callsRouter.get(
  "/",
  asyncHandler(async (req, res) => {
    const me = String(req.user._id)
    const visible = await visibleChannels(req.user)
    const channels = new Map(visible.map((entry) => [String(entry.channel._id), entry]))
    // Calls in conversations they can see, plus calls they were added to from outside the conversation.
    const calls = await Call.find({
      $or: [
        { channelId: { $in: visible.map((entry) => entry.channel._id) }, startedBy: req.user._id },
        { invitedIds: req.user._id },
        { "participants.userId": req.user._id },
      ],
    }).sort({ startedAt: -1 }).limit(150)
    // AI notes taken on these calls, that this person may open.
    const notes = await CallNote.find({ callId: { $in: calls.map((call) => call._id) } }).select("callId channelId status title participants onAt").sort({ onAt: 1 })
    const notesByCall = new Map()
    for (const note of notes) {
      if (!channels.has(String(note.channelId)) && !note.participants.some((person) => String(person.userId) === me)) continue
      const list = notesByCall.get(String(note.callId)) || []
      list.push({ id: String(note._id), status: note.status, title: note.title || "" })
      notesByCall.set(String(note.callId), list)
    }
    const items = calls.map((call) => {
      const entry = channels.get(String(call.channelId))
      const joined = (call.participants || []).some((person) => String(person.userId) === me)
      const ended = call.status === "ended"
      const names = [...new Set((call.participants || []).map((person) => person.name).filter(Boolean))]
      // Everyone who joined, once each, in the order they first joined (Call info lists them).
      const joinedPeople = []
      for (const person of call.participants || []) {
        const id = String(person.userId)
        if (!joinedPeople.some((entry) => entry.id === id)) joinedPeople.push({ id, name: person.name || "" })
      }
      const others = [...new Set([call.startedByName, ...(call.participants || []).filter((person) => String(person.userId) !== me).map((person) => person.name)].filter((name) => name && name !== req.user.name))]
      return {
        id: String(call._id),
        channelId: String(call.channelId),
        channel: entry ? presentChannel(entry.channel, entry.property) : null,
        // For calls someone added them to, the conversation is not theirs; name the people instead.
        title: entry ? "" : others.join(", ") || "Call",
        media: call.media === "video" ? "video" : "audio",
        startedBy: String(call.startedBy),
        startedByName: call.startedByName || "",
        direction: String(call.startedBy) === me ? "outgoing" : "incoming",
        outcome: ended ? call.outcome || "ended" : "live",
        joined,
        declined: !joined && (call.declinedIds || []).some((id) => String(id) === me),
        missed: ended && !joined && (call.invitedIds || []).some((id) => String(id) === me) && !(call.declinedIds || []).some((id) => String(id) === me),
        participants: names,
        joinedPeople,
        invitedIds: (call.invitedIds || []).map(String),
        declinedIds: (call.declinedIds || []).map(String),
        seconds: call.answeredAt && call.endedAt ? Math.max(0, Math.round((call.endedAt - call.answeredAt) / 1000)) : 0,
        startedAt: call.startedAt,
        endedAt: call.endedAt || null,
        live: ended ? false : Boolean(liveCall(call._id)),
        notes: notesByCall.get(String(call._id)) || [],
      }
    })
    const favorites = (req.user.callFavorites || []).map(String).filter((id) => channels.has(id))
    res.json({ items, live: await liveCallsFor(req.user), favorites })
  }),
)

// Favourites on the Calls page: conversations this person can see, in the order given.
const MAX_FAVORITES = 30
callsRouter.put(
  "/favorites",
  asyncHandler(async (req, res) => {
    const asked = Array.isArray(req.body?.channelIds) ? req.body.channelIds.map(String) : null
    if (!asked) return sendError(res, 400, "Send the favourites as a list.")
    const visible = new Set((await visibleChannels(req.user)).map((entry) => String(entry.channel._id)))
    const favorites = [...new Set(asked)].filter((id) => visible.has(id))
    if (favorites.length > MAX_FAVORITES) return sendError(res, 400, `Keep up to ${MAX_FAVORITES} favourites.`)
    req.user.callFavorites = favorites
    await req.user.save()
    res.json({ favorites })
  }),
)

// AI notes: open to the people who were on the call and to everyone who can see the conversation it was in
// (they are posted there).
async function openNote(req, res) {
  if (!mongoose.isValidObjectId(req.params.id)) {
    sendError(res, 404, "Those call notes were not found.")
    return null
  }
  const note = await CallNote.findById(req.params.id)
  if (!note) {
    sendError(res, 404, "Those call notes were not found.")
    return null
  }
  const me = String(req.user._id)
  if (note.participants.some((person) => String(person.userId) === me)) return note
  const visible = await visibleChannels(req.user)
  if (visible.some((entry) => String(entry.channel._id) === String(note.channelId))) return note
  sendError(res, 404, "Those call notes were not found.")
  return null
}

const notesUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_PIECE_BYTES, files: 1 } })

// A piece of someone's own speech while AI notes are on (a short WAV file), transcribed and then thrown away.
callsRouter.post(
  "/notes/:id/audio",
  (req, res, next) => notesUpload.single("audio")(req, res, (error) => (error ? sendError(res, 413, "That piece of audio is too long.") : next())),
  asyncHandler(async (req, res) => {
    if (!mongoose.isValidObjectId(req.params.id)) return sendError(res, 404, "Those call notes were not found.")
    // Someone who hasn't agreed to the AI notice has their speech left out of the notes.
    if (!req.user.aiConsentAt) return sendError(res, 403, AI_NOTES_CONSENT)
    const audio = req.file?.buffer
    if (!audio || audio.length < 44 || audio.toString("ascii", 0, 4) !== "RIFF" || audio.toString("ascii", 8, 12) !== "WAVE") return sendError(res, 400, "Send the audio as a WAV file.")
    const result = await acceptPiece({ user: req.user, noteId: req.params.id, audio, durationMs: req.body?.durationMs, endedAgoMs: req.body?.endedAgoMs })
    if (result.error) return sendError(res, result.status, result.error)
    res.status(202).json({ ok: true })
  }),
)

callsRouter.get(
  "/notes/:id",
  asyncHandler(async (req, res) => {
    const note = await openNote(req, res)
    if (!note) return
    const me = String(req.user._id)
    res.json({ note: { ...presentNote(note, { full: true }), canManage: req.user.role === "admin" || String(note.startedBy) === me } })
  }),
)

// Write the notes again after the AI model failed.
callsRouter.post(
  "/notes/:id/retry",
  asyncHandler(async (req, res) => {
    const note = await openNote(req, res)
    if (!note) return
    if (note.status !== "failed") return sendError(res, 400, "These notes are not waiting to be written again.")
    const started = await retryNotes(note._id)
    const fresh = await CallNote.findById(note._id)
    const me = String(req.user._id)
    res.json({ ok: started, note: { ...presentNote(fresh, { full: true }), canManage: req.user.role === "admin" || String(fresh.startedBy) === me } })
  }),
)

// Whoever turned the notes on, or an admin, can delete them (and their post in the conversation).
callsRouter.delete(
  "/notes/:id",
  asyncHandler(async (req, res) => {
    const note = await openNote(req, res)
    if (!note) return
    if (req.user.role !== "admin" && String(note.startedBy) !== String(req.user._id)) return sendError(res, 403, "Only whoever turned these notes on, or an admin, can delete them.")
    if (note.status === "recording" || note.status === "writing") return sendError(res, 409, "These notes are still being taken. Turn AI notes off first.")
    // Their card in the conversation goes too, for everyone looking at it.
    const message = note.messageId ? await ChatMessage.findByIdAndUpdate(note.messageId, { $set: { deletedAt: new Date(), text: "" } }, { new: true }) : null
    if (message) {
      const channel = await ChatChannel.findById(message.channelId)
      if (channel) {
        const people = await audience(channel, await propertyFor(channel)).catch(() => [])
        emitToUsers(people.map((person) => String(person._id)), "message:update", { message: presentMessage(message) })
      }
    }
    await note.deleteOne()
    await recordActivity({ user: req.user, title: "Call notes deleted", detail: note.title || "AI notes" })
    res.json({ ok: true })
  }),
)

// Lets a phone notification's Decline button decline without opening the app.
// The device sends its push address so its own notification is not replaced a second time.
callsRouter.post(
  "/:id/decline",
  asyncHandler(async (req, res) => {
    await declineCallFor(req.user, req.params.id, typeof req.body?.endpoint === "string" ? req.body.endpoint : "")
    res.json({ ok: true })
  }),
)

// The ringing notification was swiped away: stop re-sending it. The call keeps ringing in the app.
callsRouter.post(
  "/:id/silence",
  asyncHandler(async (req, res) => {
    res.json({ ok: silenceCallFor(req.user, req.params.id) })
  }),
)

// Used by the connection test in Settings: which servers calls use, and whether a relay is set up.
callsRouter.get(
  "/network",
  asyncHandler(async (req, res) => {
    res.json({ ...(await network()), provider: relayProvider() })
  }),
)

// Used by the call check in Settings: whether iPhones can ring for calls (the server's Apple key) and which phones are
// registered for this person. Never their push addresses or the key itself.
callsRouter.get(
  "/phone-status",
  asyncHandler(async (req, res) => {
    const devices = await NativeDevice.find({ userId: req.user._id }).sort({ lastSeenAt: -1 })
    res.json({
      appleKey: appleKeyState(),
      bundleId: bundleId(),
      phones: devices.map((device) => ({
        platform: device.platform || "android",
        appVersion: device.appVersion || "",
        lastSeenAt: device.lastSeenAt || null,
        sandbox: Boolean(device.sandbox),
        hasCallAddress: Boolean(device.token),
        hasNotificationAddress: Boolean(device.alertToken),
      })),
    })
  }),
)

// Test rings in progress, per person, so Answer, Decline or a new test stops the old one.
const testRings = new Map()
const TEST_RING_MS = 15000
const NONE = { sent: 0, failed: 0 }

function stopTestRing(userId) {
  for (const timer of testRings.get(userId) || []) clearTimeout(timer)
  testRings.delete(userId)
  stopTestCall(userId)
}

// Settings › App: rings your own devices like a real call for about 15 seconds and reports what each push service
// said to the first notification. Browsers get web push; iPhones with the app get the same call push a real call
// sends (so a locked iPhone rings on its call screen), and Apple's reason when it refuses one. Either is enough.
callsRouter.post(
  "/test-notification",
  asyncHandler(async (req, res) => {
    const webReady = configurePush()
    const subscriptions = webReady ? await PushSubscription.find({ userId: req.user._id }) : []
    const iphones = await NativeDevice.find({ userId: req.user._id, platform: "ios" })
    const appleReady = apnsConfigured()
    if (!subscriptions.length && !(iphones.length && appleReady)) {
      if (iphones.length) return sendError(res, 503, "Your iPhone is registered, but Apple push is not set up on the server (APNS_KEY_ID and APNS_KEY_FILE), so it can't ring.")
      if (!webReady) return sendError(res, 503, "Push notifications are not set up on the server (VAPID keys are missing), and no iPhone is registered for your account.")
      return sendError(res, 400, "No device has notifications turned on for your account, and no iPhone is registered for it. Turn notifications on above, or open the iPhone app while signed in, then try again.")
    }
    const me = String(req.user._id)
    stopTestRing(me)
    const startedAt = Date.now()
    // The iPhone asks the server about the call it rings for, so its test call has an id the server knows.
    const phoneCallId = `test-${startedAt}`
    startTestCall(me, phoneCallId, startedAt, TEST_RING_MS)
    const message = {
      kind: "call",
      test: true,
      callId: "test",
      media: "audio",
      tag: "call-test",
      title: "SynergiFund is calling you",
      body: "Test call. It rings like a real call. Tap Answer or Decline to stop it.",
      href: "/settings",
      ringStartedAt: startedAt,
    }
    const appleReasons = []
    const [web, iphone] = await Promise.all([
      subscriptions.length ? sendPush(subscriptions, { ...message, repeat: 0, sentAt: startedAt, ringFor: TEST_RING_MS }, { TTL: 60, urgency: "high" }) : { ...NONE, errors: [] },
      iphones.length && appleReady
        ? pushToDevices(iphones, { ...message, callId: phoneCallId, caller: "SynergiFund test call", ringFor: TEST_RING_MS }, { TTL: 60, urgency: "high", appleReasons }).catch((error) => {
          console.error("Test call push to iPhone failed", error)
          return { sent: 0, failed: iphones.length }
        })
        : NONE,
    ])
    // Ring again on the same schedule as a real call: every 3 seconds, every 5 on Apple devices.
    const timers = []
    for (const [apple, every] of [[false, 3000], [true, 5000]]) {
      const group = subscriptions.filter((subscription) => isApplePush(subscription.endpoint) === apple)
      if (!group.length) continue
      for (let at = every; at < TEST_RING_MS; at += every) {
        timers.push(setTimeout(async () => {
          if (!testRings.has(me) || !testCallRinging(me)) return
          const fresh = await PushSubscription.find({ _id: { $in: group.map((subscription) => subscription._id) } }).catch(() => [])
          await sendPush(fresh, { ...message, repeat: Math.round(at / every), sentAt: Date.now(), ringFor: TEST_RING_MS - at }, { TTL: Math.ceil((every * 2) / 1000), urgency: "high" }).catch(() => {})
        }, at))
      }
    }
    timers.push(setTimeout(() => testRings.delete(me), TEST_RING_MS))
    testRings.set(me, timers)
    res.json({
      devices: subscriptions.length + iphones.length,
      sent: web.sent + iphone.sent,
      failed: web.failed + iphone.failed,
      errors: web.errors || [],
      ringsFor: TEST_RING_MS / 1000,
      web: { devices: subscriptions.length, sent: web.sent, failed: web.failed },
      iphone: { devices: iphones.length, sent: iphone.sent, failed: iphone.failed, appleReasons: [...new Set(appleReasons)] },
    })
  }),
)

// Answer, Decline, a tap or a swipe on the test notification stops the test ringing.
callsRouter.post(
  "/test-notification/stop",
  asyncHandler(async (req, res) => {
    stopTestRing(String(req.user._id))
    res.json({ ok: true })
  }),
)
