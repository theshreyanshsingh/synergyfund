import assert from "node:assert/strict"
import { after, before, test } from "node:test"
import { startMongo, testEnv } from "./helpers.js"

// "Ask for info" on an expense request: offered only when whoever filed it can answer (its contractor, while on the
// house), and the question stays with the request once answered.
testEnv()
process.env.JWT_SECRET = "expense-questions-test"
const mongo = await startMongo()
const { default: mongoose } = await import("mongoose")
const { default: express } = await import("express")
const { permissionsFor } = await import("@synergifund/shared")
const { publicUser } = await import("../src/lib/serialize.js")
const { ExpenseRequest, Property, User } = await import("../src/models/index.js")
const { expensesRouter } = await import("../src/routes/expenses.js")

let server
let base
const people = {}
let house

before(async () => {
  await mongoose.connect(mongo.uri)
  for (const [key, role] of [["ann", "admin"], ["mel", "member"], ["rae", "contractor"], ["cy", "contractor"]]) {
    people[key] = await User.create({ name: key[0].toUpperCase() + key.slice(1), email: `${key}@t.test`, passwordHash: "x", role })
  }
  house = await Property.create({ address: "88 Demo Rd", assignedUserIds: [people.rae._id] })
  const app = express()
  app.use(express.json())
  app.use("/expenses", async (req, res, next) => {
    req.user = await User.findById(people[req.headers["x-as"] || "ann"]._id)
    req.permissions = permissionsFor(publicUser(req.user))
    next()
  }, expensesRouter)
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

const call = (as, method, path, body) => fetch(`${base}/expenses${path}`, { method, headers: { "Content-Type": "application/json", "x-as": as }, body: body === undefined ? undefined : JSON.stringify(body) })
  .then(async (response) => ({ status: response.status, body: await response.json() }))
const request = (fields) => ExpenseRequest.create({ propertyId: house._id, title: "Tile", amount: 400, category: "Materials", status: "Submitted", ...fields })

test("Ask is offered for the house's contractor, not for someone who can't answer", async () => {
  const fromRae = await request({ title: "Rae's tile", requestedBy: people.rae._id })
  const fromMel = await request({ title: "Mel's tile", requestedBy: people.mel._id })
  const fromCy = await request({ title: "Cy's tile (off the house now)", requestedBy: people.cy._id })
  const listed = new Map((await call("ann", "GET", "/")).body.requests.map((item) => [item.id, item]))
  assert.equal(listed.get(String(fromRae._id)).canAnswer, true)
  assert.equal(listed.get(String(fromRae._id)).requesterName, "Rae")
  assert.equal(listed.get(String(fromMel._id)).canAnswer, false)
  assert.equal(listed.get(String(fromCy._id)).canAnswer, false)
  const refused = await call("ann", "POST", `/${fromMel._id}/decision`, { action: "needs_information", note: "Which store?" })
  assert.equal(refused.status, 400)
  assert.equal((await ExpenseRequest.findById(fromMel._id)).status, "Submitted")
  const asked = await call("ann", "POST", `/${fromRae._id}/decision`, { action: "needs_information", note: "Which store?" })
  assert.equal(asked.status, 200)
  assert.equal(asked.body.request.status, "Needs information")
})

test("once the contractor answers, the request goes back for review with the question still on it", async () => {
  const asked = await request({ title: "Rae's grout", requestedBy: people.rae._id, proofFileIds: [new mongoose.Types.ObjectId()] })
  assert.equal((await call("ann", "POST", `/${asked._id}/decision`, { action: "needs_information", note: "Which store?" })).status, 200)
  const answered = await call("rae", "PATCH", `/${asked._id}`, { note: "Home Depot on Main St" })
  assert.equal(answered.status, 200, JSON.stringify(answered.body))
  const now = await ExpenseRequest.findById(asked._id)
  assert.equal(now.status, "Submitted")
  assert.equal(now.reviewNote, "Asked: Which store?")
  assert.equal(now.note, "Home Depot on Main St")
})
