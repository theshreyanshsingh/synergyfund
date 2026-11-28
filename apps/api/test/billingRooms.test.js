import assert from "node:assert/strict"
import { after, before, test } from "node:test"
import { startMongo, testEnv } from "./helpers.js"

// Each house's Billing room: beside its chat room, for invoices and amounts owed. The same people, the same messages
// and files, one per house (every house, old and new), its own unread count, and it goes when the house goes.
testEnv()
process.env.JWT_SECRET = "billing-rooms-test"
const mongo = await startMongo()
const { default: mongoose } = await import("mongoose")
const { default: express } = await import("express")
const { permissionsFor } = await import("@synergifund/shared")
const { publicUser } = await import("../src/lib/serialize.js")
const { ChatChannel, ChatMessage, DocumentFile, Property, User } = await import("../src/models/index.js")
const { chatRouter } = await import("../src/routes/chat.js")
const { removePropertyRoom } = await import("../src/services/chat.js")

let server
let base
const people = {}
let house
let other

before(async () => {
  await mongoose.connect(mongo.uri)
  await ChatChannel.init()
  for (const [key, role] of [["ann", "admin"], ["mel", "member"], ["rae", "contractor"], ["cy", "contractor"]]) {
    people[key] = await User.create({ name: key[0].toUpperCase() + key.slice(1), email: `${key}@t.test`, passwordHash: "x", role, createdAt: new Date(Date.now() - 86400000) })
  }
  house = await Property.create({ address: "88 Demo Rd", city: "Jacksonville", assignedUserIds: [people.rae._id] })
  other = await Property.create({ address: "12 Other St", assignedUserIds: [people.cy._id] })
  const app = express()
  app.use(express.json())
  app.use("/chat", async (req, res, next) => {
    req.user = await User.findById(people[req.headers["x-as"] || "ann"]._id)
    req.permissions = permissionsFor(publicUser(req.user))
    next()
  }, chatRouter)
  await new Promise((resolve) => {
    server = app.listen(0, "127.0.0.1", resolve)
  })
  base = `http://127.0.0.1:${server.address().port}`
})

after(async () => {
  await new Promise((resolve) => setTimeout(resolve, 1000))
  server.close()
  await mongoose.disconnect()
  await mongo.stop()
})

const call = (as, method, path, body) => fetch(`${base}/chat${path}`, { method, headers: { "Content-Type": "application/json", "x-as": as }, body: body === undefined ? undefined : JSON.stringify(body) })
  .then(async (response) => ({ status: response.status, body: await response.json() }))
const rooms = async (as) => (await call(as, "GET", "/bootstrap")).body.channels
const billingOf = (channels, propertyId) => channels.find((channel) => channel.kind === "billing" && channel.propertyId === String(propertyId))

test("every house gets a Billing room beside its chat room, seen by the same people", async () => {
  const annRooms = await rooms("ann")
  for (const property of [house, other]) {
    const billing = billingOf(annRooms, property._id)
    assert.ok(billing, `Billing for ${property.address}`)
    assert.ok(annRooms.some((channel) => channel.kind === "property" && channel.propertyId === String(property._id)))
  }
  const billing = billingOf(annRooms, house._id)
  assert.equal(billing.name, "88 Demo Rd · Billing")
  assert.equal(billing.address, "88 Demo Rd")
  assert.equal(billing.city, "Jacksonville")
  // Rae works on 88 Demo Rd only: its Billing, not the other house's.
  const raeRooms = await rooms("rae")
  assert.ok(billingOf(raeRooms, house._id))
  assert.ok(!billingOf(raeRooms, other._id))
  assert.equal((await call("cy", "GET", `/channels/${billing.id}/messages`)).status, 404)
  // Opening chat again makes no second one.
  await rooms("ann")
  assert.equal(await ChatChannel.countDocuments({ kind: "billing", propertyId: house._id }), 1)
})

test("a house added later gets one too", async () => {
  const fresh = await Property.create({ address: "5 New Ln" })
  assert.ok(billingOf(await rooms("ann"), fresh._id))
})

test("a contractor sends an amount owed with the invoice attached; staff see it unread there", async () => {
  const billing = billingOf(await rooms("rae"), house._id)
  const form = new FormData()
  form.append("file", new Blob(["%PDF-1.4 invoice"], { type: "application/pdf" }), "Invoice 1042.pdf")
  const uploaded = await fetch(`${base}/chat/channels/${billing.id}/files`, { method: "POST", headers: { "x-as": "rae" }, body: form }).then((response) => response.json())
  assert.ok(uploaded.file?.id, JSON.stringify(uploaded))
  const sent = await call("rae", "POST", `/channels/${billing.id}/messages`, { text: "Tile work done: $2,400 owed. Invoice attached.", fileIds: [uploaded.file.id] })
  assert.equal(sent.status, 201)
  assert.equal(sent.body.message.attachments[0].name, "Invoice 1042.pdf")
  // Ann sees it unread in Billing, and the house's chat room itself has nothing new.
  const annRooms = await rooms("ann")
  assert.equal(billingOf(annRooms, house._id).unread, 1)
  assert.equal(annRooms.find((channel) => channel.kind === "property" && channel.propertyId === String(house._id)).unread, 0)
  // The file opens for people in the room, not for others.
  const file = await fetch(`${base}/chat/files/${uploaded.file.id}`, { headers: { "x-as": "ann" } })
  assert.equal(file.status, 200)
  assert.equal((await fetch(`${base}/chat/files/${uploaded.file.id}`, { headers: { "x-as": "cy" } })).status, 404)
  // Billing rooms can't be renamed or archived like a channel.
  assert.equal((await call("ann", "PATCH", `/channels/${billing.id}`, { name: "Money" })).status, 403)
})

test("a deleted house takes its Billing room, messages and files with it", async () => {
  const billing = await ChatChannel.findOne({ kind: "billing", propertyId: house._id })
  const removed = await removePropertyRoom(house)
  assert.equal(removed.channelIds.length, 2)
  assert.ok(removed.channelIds.includes(String(billing._id)))
  assert.equal(await ChatChannel.countDocuments({ propertyId: house._id }), 0)
  assert.equal(await ChatMessage.countDocuments({ channelId: billing._id }), 0)
  assert.equal(await DocumentFile.countDocuments({ kind: "chat", name: "Invoice 1042.pdf" }), 0)
})
