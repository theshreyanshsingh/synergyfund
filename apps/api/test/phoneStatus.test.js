import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { after, before, test } from "node:test"
import { startMongo, testEnv } from "./helpers.js"

// The call check in Settings for iPhones: whether the server can ring them, which are registered (never their
// addresses), and the test call ringing a locked iPhone through Apple's call push like a real call.
testEnv()
Object.assign(process.env, { APNS_KEY: "", APNS_KEY_FILE: "", APNS_KEY_ID: "", VAPID_PUBLIC_KEY: "", VAPID_PRIVATE_KEY: "" })
const mongo = await startMongo()
const { default: mongoose } = await import("mongoose")
const { default: express } = await import("express")
const { NativeDevice, User } = await import("../src/models/index.js")
const { callsRouter } = await import("../src/routes/calls.js")
const { nativeCallState, nativeDecline } = await import("../src/routes/push.js")
const { resetApns, setApnsTransport } = await import("../src/services/apns.js")
const { ringState, startTestCall } = await import("../src/services/calls.js")

const TOKEN = "ab".repeat(32)
const ALERT = "cd".repeat(32)
const DEVICE_KEY = "phone-key-for-tests"

let server
let base
let mel
let ann

// What the fake Apple saw, and how it answers.
const pushes = []
let answer = () => ({ status: 200 })

before(async () => {
  await mongoose.connect(mongo.uri)
  ;[ann, mel] = await User.create([
    { name: "Ann", email: "ann@t.test", passwordHash: "x", role: "admin" },
    { name: "Mel", email: "mel@t.test", passwordHash: "x", role: "member" },
  ])
  const app = express()
  app.use(express.json())
  app.post("/push/native/call", nativeCallState)
  app.post("/push/native/decline", nativeDecline)
  app.use(async (req, res, next) => {
    req.user = await User.findById(mel._id)
    next()
  })
  app.use("/calls", callsRouter)
  await new Promise((resolve) => {
    server = app.listen(0, "127.0.0.1", resolve)
  })
  base = `http://127.0.0.1:${server.address().port}`
})

after(async () => {
  setApnsTransport(null)
  resetApns()
  server.close()
  await mongoose.disconnect()
  await mongo.stop()
})

async function send(path, { method = "GET", body } = {}) {
  const response = await fetch(`${base}${path}`, { method, headers: body === undefined ? {} : { "Content-Type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) })
  return { status: response.status, text: await response.clone().text(), body: await response.json() }
}

async function melsIphone() {
  await NativeDevice.deleteMany({})
  const keyHash = createHash("sha256").update(DEVICE_KEY).digest("hex")
  await NativeDevice.create([
    { userId: mel._id, token: TOKEN, alertToken: ALERT, platform: "ios", sandbox: false, keyHash, appVersion: "1.0.6", lastSeenAt: new Date() },
    // Someone else's phone is never listed or rung.
    { userId: ann._id, token: "ef".repeat(32), platform: "ios", keyHash: "x", appVersion: "1.0.6", lastSeenAt: new Date() },
  ])
}

function quietly(run) {
  const errors = console.error
  console.error = () => {}
  return Promise.resolve(run()).finally(() => {
    console.error = errors
  })
}

test("phone status: no Apple key on the server, and this person's iPhone without its addresses", async () => {
  setApnsTransport(null)
  resetApns()
  await melsIphone()
  const { status, text, body } = await send("/calls/phone-status")
  assert.equal(status, 200)
  assert.equal(body.appleKey, "missing")
  assert.equal(body.bundleId, "com.synergifund.app")
  assert.equal(body.phones.length, 1)
  assert.deepEqual({ ...body.phones[0], lastSeenAt: Boolean(body.phones[0].lastSeenAt) }, {
    platform: "ios", appVersion: "1.0.6", lastSeenAt: true, sandbox: false, hasCallAddress: true, hasNotificationAddress: true,
  })
  assert.ok(!text.includes(TOKEN) && !text.includes(ALERT) && !text.includes("keyHash"))

  // A key file that can't be read is told apart from no key at all.
  Object.assign(process.env, { APNS_KEY_FILE: "/nowhere/AuthKey.p8", APNS_KEY_ID: "ABC123DEFG" })
  resetApns()
  try {
    await quietly(async () => assert.equal((await send("/calls/phone-status")).body.appleKey, "unreadable"))
  } finally {
    Object.assign(process.env, { APNS_KEY_FILE: "", APNS_KEY_ID: "" })
    resetApns()
  }
})

test("without an Apple key or web push, the test says the iPhone can't ring instead of asking to turn on notifications", async () => {
  setApnsTransport(null)
  resetApns()
  await melsIphone()
  const { status, body } = await send("/calls/test-notification", { method: "POST", body: {} })
  assert.equal(status, 503)
  assert.match(body.error, /Apple push is not set up/)
})

test("the test call rings this person's iPhone through Apple's call push, with no browser notifications at all", async () => {
  pushes.length = 0
  answer = () => ({ status: 200 })
  setApnsTransport((request) => {
    pushes.push(request)
    return answer(request)
  })
  await melsIphone()
  const { status, body } = await send("/calls/test-notification", { method: "POST", body: {} })
  assert.equal(status, 200)
  assert.deepEqual(body.web, { devices: 0, sent: 0, failed: 0 })
  assert.deepEqual(body.iphone, { devices: 1, sent: 1, failed: 0, appleReasons: [] })
  assert.equal(pushes.length, 1)
  const [push] = pushes
  assert.equal(push.push, "voip")
  assert.equal(push.token, TOKEN)
  assert.equal(push.headers["apns-topic"], "com.synergifund.app.voip")
  assert.equal(push.headers["apns-push-type"], "voip")
  assert.equal(push.payload.type, "call")
  assert.match(push.payload.callId, /^test-\d+$/)
  assert.equal(push.payload.ringFor, 15000)
  assert.ok(push.payload.sentAt >= push.payload.ringStartedAt)
  await send("/calls/test-notification/stop", { method: "POST", body: {} })
})

test("Apple's reasons for refusing the test call come back, once each, and the phone is kept", async () => {
  answer = () => ({ status: 403, reason: "TopicDisallowed" })
  await melsIphone()
  const { status, body } = await quietly(() => send("/calls/test-notification", { method: "POST", body: {} }))
  assert.equal(status, 200)
  assert.deepEqual(body.iphone, { devices: 1, sent: 0, failed: 1, appleReasons: ["TopicDisallowed"] })
  assert.equal(await NativeDevice.countDocuments({ token: TOKEN }), 1)
  await send("/calls/test-notification/stop", { method: "POST", body: {} })
})

test("a ringing iPhone asking about the test call: ringing for the test, then over; Decline stops it", async () => {
  answer = () => ({ status: 200 })
  pushes.length = 0
  await melsIphone()
  await send("/calls/test-notification", { method: "POST", body: {} })
  const callId = pushes[0].payload.callId
  const ask = (id = callId) => send("/push/native/call", { method: "POST", body: { token: TOKEN, deviceKey: DEVICE_KEY, callId: id } })

  const ringing = (await ask()).body
  assert.equal(ringing.state, "ringing")
  assert.ok(ringing.ringLeft > 0 && ringing.ringLeft <= 15000)
  // An older test, or one that never was, is over.
  assert.equal((await ask("test-1")).body.state, "ended")

  const declined = await send("/push/native/decline", { method: "POST", body: { token: TOKEN, deviceKey: DEVICE_KEY, callId } })
  assert.deepEqual(declined, { status: 200, text: JSON.stringify({ ok: true }), body: { ok: true } })
  assert.equal((await ask()).body.state, "declined")

  // Past its length, a test nobody answered is missed (the phone stops ringing).
  startTestCall(mel._id, "test-2", Date.now() - 20000, 15000)
  assert.equal(ringState(mel._id, "test-2").state, "missed")
  // Stopped from a browser (Answer or Decline on its notification): over on the phone too.
  await send("/calls/test-notification", { method: "POST", body: {} })
  const next = pushes[pushes.length - 1].payload.callId
  await send("/calls/test-notification/stop", { method: "POST", body: {} })
  assert.equal((await ask(next)).body.state, "ended")
})
