import assert from "node:assert/strict"
import { after, before, beforeEach, test } from "node:test"
import { startMongo, testEnv } from "./helpers.js"

// Site photos reach the admins once per visit: a contractor's uploads to one house are gathered until they have been
// quiet for 10 minutes (or an hour has passed since the first), then every admin but the uploader gets one alert.
// It runs from the database, so a second run, or a second server, never sends it again.
testEnv()
process.env.JWT_SECRET = "photo-alerts-test"
process.env.PHOTO_ALERTS = "off"
process.env.SUMMARY_WRITER = "off"
const mongo = await startMongo()
const { default: mongoose } = await import("mongoose")
const { default: express } = await import("express")
const { permissionsFor } = await import("@synergifund/shared")
const { publicUser } = await import("../src/lib/serialize.js")
const { Activity, Notification, PhotoSet, Property, User } = await import("../src/models/index.js")
const { propertiesRouter } = await import("../src/routes/properties.js")
const { workspaceRouter } = await import("../src/routes/workspace.js")
const { PHOTO_ALERT_MAX_WAIT_MS, PHOTO_ALERT_QUIET_MS, claimSets, sendPhotoAlerts } = await import("../src/services/photoAlerts.js")

const MINUTE = 60 * 1000
// The tests' own clock: sets are filed and sweeps run at minutes from here.
const start = Date.now()
const at = (minutes) => new Date(start + minutes * MINUTE)

let server
let base
let as = null
const people = {}
const houses = {}

before(async () => {
  await mongoose.connect(mongo.uri)
  people.ann = await User.create({ name: "Ann", email: "ann@t.test", passwordHash: "x", role: "admin" })
  people.ben = await User.create({ name: "Ben", email: "ben@t.test", passwordHash: "x", role: "admin" })
  people.mike = await User.create({ name: "Mike Torres", email: "mike@t.test", passwordHash: "x", role: "contractor" })
  // The AI teammate's account is an admin here too, and still never gets a notification.
  await User.create({ name: "AI teammate", email: "bot@t.test", passwordHash: "x", role: "admin", bot: true })
  houses.banks = await Property.create({ address: "1882 Banks Rd", city: "Jacksonville", state: "FL", zip: "32209", assignedUserIds: [people.mike._id] })
  houses.oak = await Property.create({ address: "40 Oak St", city: "Jacksonville", state: "FL", zip: "32206", assignedUserIds: [people.mike._id] })
  const app = express()
  app.use(express.json())
  app.use(async (req, res, next) => {
    req.user = await User.findById(as._id)
    req.permissions = permissionsFor(publicUser(req.user))
    next()
  })
  app.use("/properties", propertiesRouter)
  app.use("/", workspaceRouter)
  await new Promise((resolve) => {
    server = app.listen(0, "127.0.0.1", resolve)
  })
  base = `http://127.0.0.1:${server.address().port}`
})

beforeEach(async () => {
  await PhotoSet.deleteMany({})
  await Notification.deleteMany({})
})

after(async () => {
  // (The admins' "Property added" alert is gathered for 1.5 seconds, then sent; let it finish first.)
  await new Promise((resolve) => setTimeout(resolve, 1800))
  server.close()
  await mongoose.disconnect()
  await mongo.stop()
})

// A set as the photo route files it, at a time of the test's choosing (straight to the collection, so createdAt holds).
async function fileSet({ house = houses.banks, by = people.mike, minute, photos = 5, note = "", alertedAt }) {
  const when = at(minute)
  const { insertedId } = await PhotoSet.collection.insertOne({
    propertyId: house._id,
    weekOf: "2026-12-07",
    fileIds: Array.from({ length: photos }, () => new mongoose.Types.ObjectId()),
    uploadedBy: by._id,
    note,
    ...(alertedAt ? { alertedAt } : {}),
    createdAt: when,
    updatedAt: when,
  })
  return insertedId
}

const photoAlerts = () => Notification.find({ event: "property.photos" }).sort({ createdAt: 1 }).lean()
const recipients = async () => (await User.find({ _id: { $in: (await photoAlerts()).map((item) => item.userId) } }).select("email").lean()).map((person) => person.email).sort()

test("the timings are 10 quiet minutes and an hour at most", () => {
  assert.equal(PHOTO_ALERT_QUIET_MS, 10 * MINUTE)
  assert.equal(PHOTO_ALERT_MAX_WAIT_MS, 60 * MINUTE)
})

test("three uploads three minutes apart are one alert, after 10 quiet minutes", async () => {
  await fileSet({ minute: 0, photos: 8, note: "Kitchen tile in" })
  await fileSet({ minute: 3, photos: 7 })
  await fileSet({ minute: 6, photos: 8, note: "  Roof done " })
  // Nothing while they are still uploading, or before 10 minutes have passed since the last one.
  for (const minute of [1, 4, 7, 10, 15]) {
    assert.deepEqual(await sendPhotoAlerts({ now: at(minute) }), { sent: 0 })
  }
  assert.equal((await photoAlerts()).length, 0)

  assert.deepEqual(await sendPhotoAlerts({ now: at(16) }), { sent: 1 })
  const alerts = await photoAlerts()
  assert.deepEqual(await recipients(), ["ann@t.test", "ben@t.test"])
  for (const alert of alerts) {
    assert.equal(alert.title, "New photos at 1882 Banks Rd")
    assert.equal(alert.body, "Mike Torres added 23 photos (3 uploads) · Notes: Kitchen tile in | Roof done")
    assert.equal(alert.href, `/properties/${houses.banks._id}?tab=photos`)
  }
  assert.equal(await PhotoSet.countDocuments({ alertedAt: null }), 0)
  // Nothing more on the next sweep.
  assert.deepEqual(await sendPhotoAlerts({ now: at(17) }), { sent: 0 })
  assert.equal((await photoAlerts()).length, 2)
})

test("one upload reads as photos, without an upload count", async () => {
  await fileSet({ minute: 0, photos: 1 })
  await sendPhotoAlerts({ now: at(10) })
  const [alert] = await photoAlerts()
  assert.equal(alert.body, "Mike Torres added 1 photo")
})

test("a session that never goes quiet still alerts an hour after its first upload", async () => {
  for (let minute = 0; minute <= 55; minute += 5) await fileSet({ minute, photos: 2 })
  for (let minute = 5; minute < 60; minute += 5) {
    assert.deepEqual(await sendPhotoAlerts({ now: at(minute) }), { sent: 0 })
  }
  assert.deepEqual(await sendPhotoAlerts({ now: at(60) }), { sent: 1 })
  const [alert] = await photoAlerts()
  assert.equal(alert.body, "Mike Torres added 24 photos (12 uploads)")
  // What comes after starts a new visit, with its own alert.
  await fileSet({ minute: 62, photos: 3 })
  assert.deepEqual(await sendPhotoAlerts({ now: at(70) }), { sent: 0 })
  assert.deepEqual(await sendPhotoAlerts({ now: at(72) }), { sent: 1 })
  assert.equal((await photoAlerts()).at(-1).body, "Mike Torres added 3 photos")
})

test("two houses in the same window are two alerts", async () => {
  await fileSet({ house: houses.banks, minute: 0, photos: 4 })
  await fileSet({ house: houses.oak, minute: 2, photos: 6 })
  assert.deepEqual(await sendPhotoAlerts({ now: at(15) }), { sent: 2 })
  const titles = [...new Set((await photoAlerts()).map((item) => item.title))].sort()
  assert.deepEqual(titles, ["New photos at 1882 Banks Rd", "New photos at 40 Oak St"])
})

test("whoever uploaded is not told about their own photos", async () => {
  await fileSet({ by: people.ann, minute: 0, photos: 3 })
  assert.deepEqual(await sendPhotoAlerts({ now: at(10) }), { sent: 1 })
  assert.deepEqual(await recipients(), ["ben@t.test"])
  assert.equal((await photoAlerts())[0].body, "Ann added 3 photos")
})

test("sweeps run twice, or at once, send it once", async () => {
  const ids = [await fileSet({ minute: 0 }), await fileSet({ minute: 1 })]
  const results = await Promise.all([sendPhotoAlerts({ now: at(12) }), sendPhotoAlerts({ now: at(12) })])
  assert.equal(results.reduce((total, result) => total + (result.sent || 0), 0), 1)
  assert.deepEqual(await sendPhotoAlerts({ now: at(13) }), { sent: 0 })
  assert.equal((await photoAlerts()).length, 2)
  // Two servers: each set is taken by exactly one of them, never both.
  await PhotoSet.updateMany({ _id: { $in: ids } }, { $set: { alertedAt: null } })
  const [first, second] = await Promise.all([claimSets(ids, at(14)), claimSets(ids, at(14))])
  const claimed = [...first, ...second].map((set) => String(set._id)).sort()
  assert.deepEqual(claimed, ids.map(String).sort())
})

test("sets from more than a day ago never alert (so old history stays quiet on deploy)", async () => {
  await fileSet({ minute: -(24 * 60 + 5), photos: 9 })
  assert.deepEqual(await sendPhotoAlerts({ now: at(0) }), { sent: 0 })
  assert.equal((await photoAlerts()).length, 0)
})

test("photos added with a new property don't get their own alert", async () => {
  as = people.ann
  const form = new FormData()
  for (const [key, value] of Object.entries({ address: "7 New Ln", city: "Jacksonville", state: "FL", zip: "32210" })) form.set(key, value)
  form.append("photos", new File([new Uint8Array([0xff, 0xd8, 0xff, 0xd9])], "front.jpg", { type: "image/jpeg" }))
  const response = await fetch(`${base}/properties`, { method: "POST", body: form })
  assert.equal(response.status, 201)
  const set = await PhotoSet.findOne({ note: "Added with the property" }).lean()
  assert.ok(set.alertedAt)
  assert.deepEqual(await sendPhotoAlerts({ now: new Date(Date.now() + 2 * PHOTO_ALERT_MAX_WAIT_MS) }), { sent: 0 })
  assert.equal((await photoAlerts()).length, 0)
})

test("filing photos records the activity but no longer alerts at once; the sweep does", async () => {
  as = people.mike
  const form = new FormData()
  form.set("propertyId", String(houses.banks._id))
  form.set("weekOf", "2026-12-07")
  for (const name of ["a.jpg", "b.jpg"]) form.append("photos", new File([new Uint8Array([0xff, 0xd8, 0xff, 0xd9])], name, { type: "image/jpeg" }))
  const response = await fetch(`${base}/photo-sets`, { method: "POST", body: form })
  assert.equal(response.status, 201)
  assert.ok(await Activity.findOne({ title: "Photos added", actorId: people.mike._id }))
  // The old alert came 1.5 seconds after the upload.
  await new Promise((resolve) => setTimeout(resolve, 1800))
  assert.equal((await photoAlerts()).length, 0)
  assert.deepEqual(await sendPhotoAlerts({ now: new Date(Date.now() + PHOTO_ALERT_QUIET_MS + MINUTE) }), { sent: 1 })
  assert.deepEqual(await recipients(), ["ann@t.test", "ben@t.test"])
  assert.equal((await photoAlerts())[0].body, "Mike Torres added 2 photos")
})
