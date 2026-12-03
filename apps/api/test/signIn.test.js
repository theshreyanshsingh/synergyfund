import assert from "node:assert/strict"
import { after, before, test } from "node:test"
import { startMongo, testEnv } from "./helpers.js"

// Signing in and out: the cookie is https-only on the live site, signing out ends that session on the server, "Sign
// out everywhere" ends the others, and wrong passwords are limited.
testEnv()
process.env.JWT_SECRET = "sign-in-test"
const mongo = await startMongo()
const { default: mongoose } = await import("mongoose")
const { default: express } = await import("express")
const { default: cookieParser } = await import("cookie-parser")
const { default: bcrypt } = await import("bcryptjs")
const { NativeDevice, PushSubscription, User } = await import("../src/models/index.js")
const { authRouter } = await import("../src/routes/auth.js")

let server
let base

before(async () => {
  await mongoose.connect(mongo.uri)
  const passwordHash = await bcrypt.hash("right-password", 4)
  await User.create([
    { name: "Ann", email: "ann@t.test", passwordHash, role: "admin" },
    { name: "Bo", email: "bo@t.test", passwordHash, role: "member" },
    { name: "Cy", email: "cy@t.test", passwordHash, role: "member" },
  ])
  const app = express()
  app.use(express.json())
  app.use(cookieParser())
  app.use("/auth", authRouter)
  await new Promise((resolve) => {
    server = app.listen(0, "127.0.0.1", resolve)
  })
  base = `http://127.0.0.1:${server.address().port}`
})

after(async () => {
  server.close()
  await mongoose.disconnect()
  await mongo.stop()
})

async function login(email, password = "right-password", address = "203.0.113.1") {
  const response = await fetch(`${base}/auth/login`, { method: "POST", headers: { "Content-Type": "application/json", "CF-Connecting-IP": address }, body: JSON.stringify({ email, password }) })
  const cookie = response.headers.getSetCookie().find((line) => line.startsWith("sf_session=")) || ""
  return { status: response.status, body: await response.json(), cookie, token: cookie.split(";")[0].slice("sf_session=".length) }
}
const me = (token) => fetch(`${base}/auth/me`, { headers: { Authorization: `Bearer ${token}` } }).then((response) => response.status)
const post = (path, token, body = {}) => fetch(`${base}${path}`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` }, body: JSON.stringify(body) })

test("opening the app keeps a session that is close to ending, as the same session", async () => {
  const ann = await User.findOne({ email: "ann@t.test" })
  const jwt = (await import("jsonwebtoken")).default
  const token = jwt.sign({ sub: String(ann._id), sv: Number(ann.sessionVersion) || 0, sid: "renew-me" }, process.env.JWT_SECRET, { expiresIn: "1d" })
  const response = await fetch(`${base}/auth/me`, { headers: { Authorization: `Bearer ${token}` } })
  assert.equal(response.status, 200)
  const cookie = response.headers.getSetCookie().find((line) => line.startsWith("sf_session=")) || ""
  const next = cookie.split(";")[0].slice("sf_session=".length)
  const payload = jwt.verify(next, process.env.JWT_SECRET)
  assert.equal(payload.sid, "renew-me")
  assert.equal(payload.sub, String(ann._id))
  assert.ok(payload.exp > Math.floor(Date.now() / 1000) + 5 * 24 * 60 * 60)
  // A session with most of its week left is left as it is.
  const fresh = jwt.sign({ sub: String(ann._id), sv: 0, sid: "still-new" }, process.env.JWT_SECRET, { expiresIn: "7d" })
  const same = await fetch(`${base}/auth/me`, { headers: { Authorization: `Bearer ${fresh}` } })
  assert.equal(same.status, 200)
  assert.equal(same.headers.getSetCookie().find((line) => line.startsWith("sf_session=")), undefined)
})

test("the sign-in cookie is https-only on the live site, and not in local development", async () => {
  const local = await login("ann@t.test")
  assert.equal(local.status, 200)
  assert.doesNotMatch(local.cookie, /;\s*Secure/i)
  assert.match(local.cookie, /HttpOnly/i)
  const before = process.env.NODE_ENV
  process.env.NODE_ENV = "production"
  try {
    const live = await login("ann@t.test")
    assert.match(live.cookie, /;\s*Secure/i)
    process.env.COOKIE_SECURE = "false"
    assert.doesNotMatch((await login("ann@t.test")).cookie, /;\s*Secure/i)
  } finally {
    process.env.NODE_ENV = before ?? ""
    delete process.env.COOKIE_SECURE
  }
})

test("signing out ends that session on the server; the person's other sessions keep working", async () => {
  const laptop = await login("bo@t.test")
  const phone = await login("bo@t.test")
  assert.equal(await me(laptop.token), 200)
  const out = await post("/auth/logout", laptop.token)
  assert.equal(out.status, 200)
  assert.match(out.headers.getSetCookie().join(""), /sf_session=;/)
  assert.equal(await me(laptop.token), 401)
  assert.equal(await me(phone.token), 200)
  // Signing out twice is fine.
  assert.equal((await post("/auth/logout", laptop.token)).status, 200)
})

test("Sign out everywhere ends the other sessions and their notifications, and keeps this device", async () => {
  const here = await login("cy@t.test")
  const there = await login("cy@t.test")
  const cy = await User.findOne({ email: "cy@t.test" })
  await PushSubscription.create([
    { userId: cy._id, endpoint: "https://push.example/here", p256dh: "k", auth: "a" },
    { userId: cy._id, endpoint: "https://push.example/there", p256dh: "k", auth: "a" },
  ])
  await NativeDevice.create([{ userId: cy._id, token: "phone-here", keyHash: "h1" }, { userId: cy._id, token: "phone-lost", keyHash: "h2" }])
  const response = await post("/auth/sign-out-everywhere", here.token, { keepEndpoint: "https://push.example/here", keepToken: "phone-here" })
  assert.equal(response.status, 200)
  const fresh = response.headers.getSetCookie().find((line) => line.startsWith("sf_session=")).split(";")[0].slice("sf_session=".length)
  assert.equal(await me(there.token), 401)
  assert.equal(await me(here.token), 401)
  assert.equal(await me(fresh), 200)
  assert.deepEqual((await PushSubscription.find({ userId: cy._id })).map((item) => item.endpoint), ["https://push.example/here"])
  assert.deepEqual((await NativeDevice.find({ userId: cy._id })).map((item) => item.token), ["phone-here"])
})

test("after 5 wrong passwords from one address, sign-in waits there, even for the right one; elsewhere still works", async () => {
  for (let i = 0; i < 5; i += 1) assert.equal((await login("ann@t.test", "wrong-password", "198.51.100.7")).status, 401)
  const locked = await login("ann@t.test", "right-password", "198.51.100.7")
  assert.equal(locked.status, 429)
  assert.match(locked.body.error, /Try again in 15 minutes/)
  assert.equal((await login("ann@t.test", "right-password", "198.51.100.8")).status, 200)
  // Wrong passwords sent all at once count too.
  const burst = await Promise.all(Array.from({ length: 8 }, () => login("bo@t.test", "wrong-password", "198.51.100.9")))
  assert.ok(burst.filter((item) => item.status === 429).length >= 3)
})

test("strangers' wrong guesses from many places can't lock the owner out of a device they signed in on before", async () => {
  // Cy signs in on their phone (it is marked as known), then 50 wrong guesses come from 10 other addresses.
  const phone = await fetch(`${base}/auth/login`, { method: "POST", headers: { "Content-Type": "application/json", "CF-Connecting-IP": "192.0.2.50" }, body: JSON.stringify({ email: "cy@t.test", password: "right-password" }) })
  assert.equal(phone.status, 200)
  const known = phone.headers.getSetCookie().find((line) => line.startsWith("sf_known=")).split(";")[0]
  for (let i = 0; i < 50; i += 1) await login("cy@t.test", "wrong-password", `198.18.0.${Math.floor(i / 5)}`)
  // A device that never signed in waits (the email-wide limit)...
  assert.equal((await login("cy@t.test", "right-password", "192.0.2.51")).status, 429)
  // ...and Cy's own phone still signs in.
  const again = await fetch(`${base}/auth/login`, { method: "POST", headers: { "Content-Type": "application/json", "CF-Connecting-IP": "192.0.2.50", Cookie: known }, body: JSON.stringify({ email: "cy@t.test", password: "right-password" }) })
  assert.equal(again.status, 200)
  // A mark for another account (Bo's) doesn't help, nor a made-up one.
  const bo = await fetch(`${base}/auth/login`, { method: "POST", headers: { "Content-Type": "application/json", "CF-Connecting-IP": "192.0.2.53" }, body: JSON.stringify({ email: "bo@t.test", password: "right-password" }) })
  const boMark = bo.headers.getSetCookie().find((line) => line.startsWith("sf_known=")).split(";")[0]
  for (const cookie of [boMark, "sf_known=not-a-real-mark"]) {
    const other = await fetch(`${base}/auth/login`, { method: "POST", headers: { "Content-Type": "application/json", "CF-Connecting-IP": "192.0.2.52", Cookie: cookie }, body: JSON.stringify({ email: "cy@t.test", password: "right-password" }) })
    assert.equal(other.status, 429)
  }
  // Sign out everywhere ends the old marks (say, one a thief got with a stolen password); this device gets a new one.
  const token = again.headers.getSetCookie().find((line) => line.startsWith("sf_session=")).split(";")[0].slice("sf_session=".length)
  const everywhere = await fetch(`${base}/auth/sign-out-everywhere`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` }, body: "{}" })
  assert.equal(everywhere.status, 200)
  const fresh = everywhere.headers.getSetCookie().find((line) => line.startsWith("sf_known=")).split(";")[0]
  assert.notEqual(fresh, known)
  const stale = await fetch(`${base}/auth/login`, { method: "POST", headers: { "Content-Type": "application/json", "CF-Connecting-IP": "192.0.2.54", Cookie: known }, body: JSON.stringify({ email: "cy@t.test", password: "right-password" }) })
  assert.equal(stale.status, 429)
  const renewed = await fetch(`${base}/auth/login`, { method: "POST", headers: { "Content-Type": "application/json", "CF-Connecting-IP": "192.0.2.55", Cookie: fresh }, body: JSON.stringify({ email: "cy@t.test", password: "right-password" }) })
  assert.equal(renewed.status, 200)
})

test("right passwords don't count toward an address's limit, and an IPv6 network counts as one address", async () => {
  // 40 people signing in right from one office address in 15 minutes: none waits.
  for (let i = 0; i < 40; i += 1) assert.equal((await login("bo@t.test", "right-password", "203.0.113.200")).status, 200)
  // Wrong guesses spread across one /64 are counted together.
  for (let i = 0; i < 5; i += 1) await login("ann@t.test", "wrong-password", `2001:db8:5:6::${i + 1}`)
  assert.equal((await login("ann@t.test", "right-password", "2001:db8:5:6::99")).status, 429)
  assert.equal((await login("ann@t.test", "right-password", "2001:db8:5:7::1")).status, 200)
})
