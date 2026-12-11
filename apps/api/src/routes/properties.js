import { Router } from "express"
import { z } from "zod"
import { BEHIND_STATUSES, cityLine, lineTracking, loanStatus, loanSummary, PAID_OFF, PAID_OFF_SAVED, policyName, policyPaymentAmount, policyTitle, propertyDrawFigures, propertyUtilities, REFINANCE, resolveBudget, STAGES, taxYears, US_STATES } from "@synergifund/shared"
import { Activity, Bill, CalendarEvent, Company, ConstructionProject, DocumentFile, Draw, DrawBudget, Expense, ExpenseRequest, Lender, Loan, PhotoSet, Property, ReviewItem, Task, User } from "../models/index.js"
import { asyncHandler, blockContractors, requirePermission, sendError } from "../lib/http.js"
import { presentProperty } from "../lib/serialize.js"
import { groupByProperty } from "../lib/group.js"
import { propertyFilter, ownsProperty } from "../services/access.js"
import { deleteStoredFile, saveUploadedFile, upload } from "../services/files.js"
import { ensureLenders } from "../services/lenders.js"
import { loanFields } from "../services/loans.js"
import { clearLoanInsurance, findPolicy, keepEarlierPolicy, POLICY_FIELDS, readPolicy } from "../services/insurance.js"
import { keepEarlierTaxes, readTaxYears, taxYearChanges } from "../services/taxes.js"
import { readTitleCompany, titleCompanyChange, titleCompanyChoices } from "../services/titleCompany.js"
import { presentCapture } from "../services/photoPlace.js"
import { removePropertyRoom } from "../services/chat.js"
import { orderProperties } from "../services/propertyOrder.js"
import { geocode } from "../services/geocode.js"
import { fillAddressParts } from "../services/addressParts.js"
import { recheckCalls } from "../services/calls.js"
import { emitToUsers } from "../services/chatHub.js"
import { changeSummary, notifyPropertyAccess, recordActivity } from "../services/notify.js"
import { presentContractorDraw, presentDraw } from "./draws.js"
import { teamToday } from "../lib/dates.js"
import { nextDueAfter } from "../services/schedule.js"
import { forgetPropertyOnReceipts } from "../services/receiptCleanup.js"
import { forgetHouse, nudgeSummaryWriter } from "../services/agent/summaries.js"

export const propertiesRouter = Router()

const PROPERTY_FIELDS = [
  ["address", "Address"],
  ["city", "City"],
  ["state", "State"],
  ["zip", "ZIP"],
  ["stage", "Status"],
  ["strategy", "Goal"],
  ["nextAction", "Next step"],
  ["deadline", "Deadline"],
  ["ownerEntity", "Owner"],
  ["purchasePrice", "Purchase price", true],
  ["purchaseDate", "Purchase date"],
  ["arv", "ARV", true],
  ["arvMethod", "ARV method"],
  ["sqft", "Square feet"],
  ["beds", "Beds"],
  ["baths", "Baths"],
  ["rehabBudget", "Rehab budget", true],
  ["marketRent", "Market rent", true],
  ["actualRent", "Actual rent", true],
  ["rentStatus", "Rent status"],
  ["customerTerms", "Customer terms"],
  ["labels", "Labels"],
  ["taxParcel", "Tax parcel/account #"],
]

// A price, value or rent: $0 or more, or blank.
const NOT_NEGATIVE = "Enter amounts of $0 or more."
const money = () => z.number().nonnegative({ message: NOT_NEGATIVE }).nullable().optional()

// The message for a failed check: an amount below $0 says so, anything else the route's own message.
function parseMessage(parsed, fallback) {
  return parsed.error.issues.some((issue) => issue.message === NOT_NEGATIVE) ? NOT_NEGATIVE : fallback
}

const writable = z.object({
  address: z.string().min(3),
  city: z.string().optional().default(""),
  state: z.string().optional().default(""),
  zip: z.string().optional().default(""),
  stage: z.string().optional(),
  strategy: z.string().optional().default(""),
  health: z.string().optional(),
  nextAction: z.string().optional().default(""),
  deadline: z.string().optional().default(""),
  ownerEntity: z.string().optional().default(""),
  accessInfo: z.string().optional().default(""),
  purchasePrice: money(),
  houseBoughtPrice: money(),
  purchaseDate: z.string().optional().default(""),
  dealSource: z.string().optional().default(""),
  arv: money(),
  arvDate: z.string().optional(),
  arvMethod: z.string().max(200).optional(),
  sqft: z.number().nonnegative().nullable().optional(),
  beds: z.number().nonnegative().nullable().optional(),
  baths: z.number().nonnegative().nullable().optional(),
  marketRent: money(),
  actualRent: money(),
  rentStatus: z.string().optional().default(""),
  rentMarket: z.string().optional().default(""),
  customerTerms: z.string().optional(),
  rehabBudget: money(),
  // Property Info (the tax years are read on their own, see readTaxYears)
  taxParcel: z.string().max(120).optional(),
  utilities: z.array(z.object({ name: z.string().max(40), provider: z.string().max(120).optional(), account: z.string().max(120).optional() }).passthrough()).max(20).optional(),
})

// A day written YYYY-MM-DD that is on the calendar (blank is allowed: the date is optional).
function dayOrBlank(value) {
  const text = String(value || "")
  if (!text) return true
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text)
  if (!match) return false
  const date = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])))
  return date.getUTCDate() === Number(match[3]) && date.getUTCMonth() === Number(match[2]) - 1
}

// The state as its two-letter code and the ZIP as 5 digits (or ZIP+4). Returns an error to show, or "".
function readPlace(data) {
  if ("city" in data) data.city = String(data.city || "").trim()
  if ("state" in data) {
    data.state = String(data.state || "").trim().toUpperCase()
    if (data.state && !US_STATES.includes(data.state)) return "Choose the state, like FL."
  }
  if ("zip" in data) {
    const digits = String(data.zip || "").replace(/\D/g, "")
    if (digits && digits.length !== 5 && digits.length !== 9) return "Enter a 5-digit ZIP, like 32206."
    data.zip = digits.length === 9 ? `${digits.slice(0, 5)}-${digits.slice(5)}` : digits
  }
  return ""
}

// A missing state or ZIP is filled in from the address after a save, waited for up to 4 seconds (a slower lookup
// finishes in the background and shows next time the property is opened).
async function fillPlace(property) {
  const fill = fillAddressParts(property).catch(() => ({}))
  const set = await Promise.race([fill, new Promise((resolve) => setTimeout(() => resolve({}), 4000))])
  if (Object.keys(set).length) property.set(set)
}

// "" or "none" takes the property out of its company; anything else must be an existing company.
async function readCompanyChoice(value) {
  const id = String(value ?? "").trim()
  if (!id || id === "none") return { companyId: null, company: null }
  if (!/^[a-f0-9]{24}$/i.test(id)) return { error: "That company is not available." }
  const company = await Company.findById(id).select("_id name")
  return company ? { companyId: company._id, company } : { error: "That company is not available." }
}

async function companyNames(ids) {
  const wanted = [...new Set(ids.filter(Boolean).map(String))]
  const companies = wanted.length ? await Company.find({ _id: { $in: wanted } }).select("name") : []
  return new Map(companies.map((company) => [String(company._id), company.name]))
}

propertiesRouter.get(
  "/",
  requirePermission("properties.read"),
  asyncHandler(async (req, res) => {
    const filter = propertyFilter(req.user)
    if (req.query.stage) filter.stage = req.query.stage
    if (req.query.important === "1") filter.health = "Needs attention"
    const query = Property.find(filter)
    if (req.query.q) {
      const expression = new RegExp(String(req.query.q).replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i")
      // The owner is the company, so its name finds the property too (not for contractors, who never see companies).
      const owners = req.user.role === "contractor" ? [] : await Company.find({ name: expression }).select("_id")
      query.where({ $or: [{ address: expression }, { city: expression }, { ownerEntity: expression }, { zip: expression }, ...(owners.length ? [{ companyId: { $in: owners.map((company) => company._id) } }] : [])] })
    }
    const items = orderProperties(await query)
    if (req.user.role === "contractor") {
      res.json({ items: items.map((item) => presentProperty(item, req.user)) })
      return
    }
    const ids = items.map((item) => item._id)
    const [loans, companies, draws, budgets] = await Promise.all([
      Loan.find({ propertyId: { $in: ids } }).select("propertyId status balance payment"),
      companyNames(items.map((item) => item.companyId)),
      Draw.find({ propertyId: { $in: ids } }).select("propertyId amount lines"),
      DrawBudget.find({ propertyId: { $in: ids } }).select("propertyId budget"),
    ])
    const loansOf = groupByProperty(loans)
    const drawsOf = groupByProperty(draws)
    const budgetOf = new Map()
    for (const budget of budgets) if (!budgetOf.has(String(budget.propertyId))) budgetOf.set(String(budget.propertyId), budget)
    res.json({
      items: items.map((item) => {
        const summary = loanSummary(loansOf.get(String(item._id)) || [])
        const companyId = item.companyId ? String(item.companyId) : ""
        // The rehab budget as the property page and Draws show it (the draw budget, the line items or the draws when
        // none is entered on the property), so the list and the page agree.
        const budget = resolveBudget({ rehabBudget: item.rehabBudget, recordBudget: budgetOf.get(String(item._id))?.budget, scopeLines: item.scopeLines || [], draws: drawsOf.get(String(item._id)) || [] })
        return { ...presentProperty(item, req.user), company: companies.get(companyId) || "", loanStatus: summary.status, loanBalance: summary.balance, budgetShown: budget.budget, budgetEstimated: budget.estimated }
      }),
    })
  }),
)

const COMP_TEXT = ["address", "city", "saleDate", "purchaseDate", "zillowUrl", "notes"]
const COMP_NUMBERS = ["salePrice", "purchasePrice", "beds", "baths", "sqft"]

function compFields(body) {
  const fields = {}
  for (const key of COMP_TEXT) {
    if (key in body) fields[key] = String(body[key] ?? "").trim().slice(0, key === "notes" ? 1000 : 300)
  }
  for (const key of COMP_NUMBERS) {
    if (!(key in body)) continue
    const raw = String(body[key] ?? "").replace(/[$,\s]/g, "")
    if (!raw) {
      fields[key] = undefined
      continue
    }
    const value = Number(raw)
    if (!Number.isFinite(value) || value < 0) return { error: `Enter a valid number for ${key === "salePrice" ? "sale price" : key === "purchasePrice" ? "purchase price" : key}.` }
    fields[key] = value
  }
  for (const key of ["saleDate", "purchaseDate"]) {
    if (fields[key] && !/^\d{4}-\d{2}-\d{2}$/.test(fields[key])) return { error: "Dates need to be in YYYY-MM-DD form." }
  }
  if (fields.zillowUrl && !/^https:\/\/(www\.)?zillow\.com\//i.test(fields.zillowUrl)) return { error: "The Zillow link needs to start with https://www.zillow.com/." }
  if ("include" in body) fields.include = Boolean(body.include)
  return { fields }
}

async function loadForComps(req, res) {
  const property = /^[a-f0-9]{24}$/.test(String(req.params.id)) ? await Property.findById(req.params.id) : null
  if (!property || !ownsProperty(req.user, property)) {
    sendError(res, 404, "That property is not available.")
    return null
  }
  return property
}

async function placeComp(comp, property) {
  const spot = await geocode(comp.address, comp.city || property.city)
  comp.lat = spot?.lat
  comp.lng = spot?.lng
}

propertiesRouter.get(
  "/:id/location",
  requirePermission("properties.read"),
  asyncHandler(async (req, res) => {
    const property = await loadForComps(req, res)
    if (!property) return
    if (property.lat == null || property.lng == null) {
      const spot = await geocode(property.address, cityLine(property))
      if (spot) {
        await Property.updateOne({ _id: property._id }, { $set: { lat: spot.lat, lng: spot.lng } }, { timestamps: false })
        property.lat = spot.lat
        property.lng = spot.lng
      }
    }
    const missing = (property.comps || []).filter((comp) => comp.lat == null || comp.lng == null).slice(0, 10)
    for (const comp of missing) {
      const spot = await geocode(comp.address, comp.city || property.city)
      if (!spot) continue
      await Property.updateOne({ _id: property._id, "comps._id": comp._id }, { $set: { "comps.$.lat": spot.lat, "comps.$.lng": spot.lng } }, { timestamps: false })
      comp.lat = spot.lat
      comp.lng = spot.lng
    }
    res.json({
      subject: property.lat != null ? { lat: property.lat, lng: property.lng } : null,
      comps: (property.comps || []).map((comp) => ({ id: String(comp._id), lat: comp.lat ?? null, lng: comp.lng ?? null })),
    })
  }),
)

propertiesRouter.post(
  "/:id/comps",
  requirePermission("properties.write"),
  asyncHandler(async (req, res) => {
    const property = await loadForComps(req, res)
    if (!property) return
    const { fields, error } = compFields(req.body)
    if (error) return sendError(res, 400, error)
    if (!fields.address) return sendError(res, 400, "Enter the comp's address.")
    if ((property.comps || []).length >= 25) return sendError(res, 400, "A property can have up to 25 comps.")
    property.comps.push(fields)
    const comp = property.comps[property.comps.length - 1]
    await placeComp(comp, property)
    property.compsUpdatedAt = new Date()
    await property.save()
    await recordActivity({ user: req.user, title: "Comp added", detail: `${property.address}: ${comp.address}${comp.salePrice ? ` sold for $${comp.salePrice.toLocaleString("en-US")}` : ""}`, propertyId: property._id })
    res.status(201).json({ property: presentProperty(property, req.user) })
  }),
)

// Saves an Agent ARV analysis to the ARV tab: the comps it used (any not there yet), how each was adjusted, and the
// ARV (the average of their adjusted prices, rounded to the nearest thousand). Missing size and rooms are filled in.
propertiesRouter.post(
  "/:id/arv-analysis",
  requirePermission("properties.write"),
  asyncHandler(async (req, res) => {
    const property = await loadForComps(req, res)
    if (!property) return
    const incoming = (Array.isArray(req.body.comps) ? req.body.comps : []).slice(0, 12)
    const key = (address) => String(address || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim()
    const have = new Set((property.comps || []).map((comp) => key(comp.address)))
    const prices = []
    let added = 0
    for (const raw of incoming) {
      const adjusted = Number(raw?.adjustedPrice)
      if (Number.isFinite(adjusted) && adjusted > 0) prices.push(adjusted)
      if (have.has(key(raw?.address)) || (property.comps || []).length >= 25) continue
      const url = String(raw?.url || "")
      const notes = [
        "From the Agent's ARV analysis",
        (raw?.adjustments || []).length ? `adjusted ${(raw.adjustments || []).map((item) => `${item.amount < 0 ? "-" : "+"}$${Math.abs(Number(item.amount) || 0).toLocaleString("en-US")} (${item.label})`).join(", ")}, used $${Math.round(adjusted).toLocaleString("en-US")}` : "no adjustment",
        raw?.distanceMiles != null ? `${raw.distanceMiles} mi away` : "",
        raw?.note || "",
        url && !/zillow\.com/i.test(url) ? url : "",
      ].filter(Boolean).join(" · ")
      const { fields, error } = compFields({
        address: raw?.address,
        city: raw?.city || property.city || "",
        salePrice: raw?.salePrice ?? "",
        saleDate: /^\d{4}-\d{2}-\d{2}$/.test(String(raw?.saleDate || "")) ? raw.saleDate : "",
        beds: raw?.beds ?? "",
        baths: raw?.baths ?? "",
        sqft: raw?.sqft ?? "",
        zillowUrl: /^https:\/\/(www\.)?zillow\.com\//i.test(url) ? url : "",
        notes,
        include: true,
      })
      if (error || !fields.address) continue
      property.comps.push(fields)
      await placeComp(property.comps[property.comps.length - 1], property)
      have.add(key(fields.address))
      added += 1
    }
    if (!prices.length) return sendError(res, 400, "There are no comps with a price to save.")
    const subject = req.body.subject || {}
    for (const field of ["sqft", "beds", "baths"]) {
      const value = Number(subject[field])
      if (property[field] == null && Number.isFinite(value) && value > 0) property[field] = value
    }
    property.arv = Math.round(prices.reduce((sum, value) => sum + value, 0) / prices.length / 1000) * 1000
    property.arvMethod = `Agent ARV analysis: average of ${prices.length} adjusted comps (team ARV rules)`
    property.arvDate = teamToday()
    property.compsUpdatedAt = new Date()
    property.updatedBy = req.user.name
    await property.save()
    await recordActivity({ user: req.user, title: "ARV saved from the Agent", detail: `${property.address}: $${property.arv.toLocaleString("en-US")} from ${prices.length} comps${added ? `, ${added} added to the ARV tab` : ""}`, propertyId: property._id })
    res.json({ property: presentProperty(property, req.user), added, arv: property.arv })
  }),
)

propertiesRouter.patch(
  "/:id/comps/:compId",
  requirePermission("properties.write"),
  asyncHandler(async (req, res) => {
    const property = await loadForComps(req, res)
    if (!property) return
    const comp = property.comps.id(req.params.compId)
    if (!comp) return sendError(res, 404, "That comp is not on this property.")
    const { fields, error } = compFields(req.body)
    if (error) return sendError(res, 400, error)
    if ("address" in fields && !fields.address) return sendError(res, 400, "Enter the comp's address.")
    const moved = ("address" in fields && fields.address !== comp.address) || ("city" in fields && fields.city !== comp.city)
    comp.set(fields)
    if (moved) await placeComp(comp, property)
    property.compsUpdatedAt = new Date()
    await property.save()
    await recordActivity({ user: req.user, title: "Comp updated", detail: `${property.address}: ${comp.address}`, propertyId: property._id })
    res.json({ property: presentProperty(property, req.user) })
  }),
)

propertiesRouter.delete(
  "/:id/comps/:compId",
  requirePermission("properties.write"),
  asyncHandler(async (req, res) => {
    const property = await loadForComps(req, res)
    if (!property) return
    const comp = property.comps.id(req.params.compId)
    if (!comp) return sendError(res, 404, "That comp is not on this property.")
    const files = await DocumentFile.find({ _id: { $in: comp.photoFileIds || [] }, kind: "comp" })
    await Promise.all(files.map((file) => deleteStoredFile(file).catch(() => {})))
    await DocumentFile.deleteMany({ _id: { $in: files.map((file) => file._id) } })
    const address = comp.address
    comp.deleteOne()
    property.compsUpdatedAt = new Date()
    await property.save()
    await recordActivity({ user: req.user, title: "Comp removed", detail: `${property.address}: ${address}`, propertyId: property._id })
    res.json({ property: presentProperty(property, req.user) })
  }),
)

propertiesRouter.post(
  "/:id/comps/:compId/photos",
  requirePermission("properties.write"),
  upload.array("photos", 12),
  asyncHandler(async (req, res) => {
    const property = await loadForComps(req, res)
    if (!property) return
    const comp = property.comps.id(req.params.compId)
    if (!comp) return sendError(res, 404, "That comp is not on this property.")
    const images = (req.files || []).filter((file) => /^image\/(jpeg|png|webp|gif|heic|avif)$/i.test(file.mimetype || ""))
    if (!images.length) return sendError(res, 400, "Choose at least one photo (JPG, PNG, WEBP or HEIC).")
    if ((comp.photoFileIds || []).length + images.length > 20) return sendError(res, 400, "A comp can have up to 20 photos.")
    for (const file of images) {
      const saved = await saveUploadedFile(file, req.user, { propertyId: property._id, kind: "comp" })
      comp.photoFileIds.push(saved._id)
    }
    property.compsUpdatedAt = new Date()
    await property.save()
    res.status(201).json({ property: presentProperty(property, req.user) })
  }),
)

propertiesRouter.delete(
  "/:id/comps/:compId/photos/:fileId",
  requirePermission("properties.write"),
  asyncHandler(async (req, res) => {
    const property = await loadForComps(req, res)
    if (!property) return
    const comp = property.comps.id(req.params.compId)
    if (!comp) return sendError(res, 404, "That comp is not on this property.")
    const keep = (comp.photoFileIds || []).filter((id) => String(id) !== String(req.params.fileId))
    if (keep.length === (comp.photoFileIds || []).length) return sendError(res, 404, "That photo is not on this comp.")
    comp.photoFileIds = keep
    const file = await DocumentFile.findOne({ _id: req.params.fileId, kind: "comp" })
    if (file) {
      await deleteStoredFile(file).catch(() => {})
      await file.deleteOne()
    }
    property.compsUpdatedAt = new Date()
    await property.save()
    res.json({ property: presentProperty(property, req.user) })
  }),
)

propertiesRouter.put(
  "/order",
  requirePermission("properties.write"),
  asyncHandler(async (req, res) => {
    const wanted = (Array.isArray(req.body.ids) ? req.body.ids : []).map(String).filter((id) => /^[a-f0-9]{24}$/.test(id))
    if (!wanted.length) {
      sendError(res, 400, "Send the properties in their new order.")
      return
    }
    const all = orderProperties(await Property.find(propertyFilter(req.user)).select("_id address position createdAt"))
    const byId = new Map(all.map((property) => [String(property._id), property]))
    const seen = new Set()
    const ordered = []
    for (const id of wanted) {
      if (byId.has(id) && !seen.has(id)) {
        seen.add(id)
        ordered.push(byId.get(id))
      }
    }
    for (const property of all) if (!seen.has(String(property._id))) ordered.push(property)
    const changes = ordered
      .map((property, index) => ({ property, index }))
      .filter(({ property, index }) => property.position !== index)
    if (changes.length) {
      await Property.bulkWrite(changes.map(({ property, index }) => ({ updateOne: { filter: { _id: property._id }, update: { $set: { position: index } }, timestamps: false } })))
      await recordActivity({ user: req.user, title: "Properties reordered", detail: `New order starts with ${ordered.slice(0, 3).map((property) => property.address).join(", ")}` })
      const users = await User.find().select("_id")
      emitToUsers(users.map((user) => String(user._id)), "properties:reordered", { ids: ordered.map((property) => String(property._id)) })
    }
    res.json({ ids: ordered.map((property) => String(property._id)) })
  }),
)

// The title companies already entered on properties (with their contact details), offered while typing one.
propertiesRouter.get(
  "/title-companies",
  requirePermission("properties.read"),
  blockContractors,
  asyncHandler(async (req, res) => {
    const properties = await Property.find({ ...propertyFilter(req.user), "titleCompany.name": { $nin: [null, ""] } }).select("titleCompany updatedAt")
    res.json({ items: titleCompanyChoices(properties) })
  }),
)

propertiesRouter.get(
  "/:id",
  requirePermission("properties.read"),
  asyncHandler(async (req, res) => {
    const property = await Property.findById(req.params.id)
    if (!property || !ownsProperty(req.user, property)) {
      sendError(res, 404, "That property is not available.")
      return
    }
    const canDraws = req.permissions.includes("draws.read")
    const [spent, pending, draws, budgets] = await Promise.all([
      Expense.aggregate([{ $match: { propertyId: property._id, costTreatment: { $ne: "Exclude from construction margin" } } }, { $group: { _id: null, total: { $sum: "$amount" } } }]),
      ExpenseRequest.aggregate([{ $match: { propertyId: property._id, status: { $in: ["Submitted", "Needs information", "Needs second approval"] } } }, { $group: { _id: null, total: { $sum: "$amount" } } }]),
      canDraws ? Draw.find({ propertyId: property._id }).sort({ createdAt: -1 }) : [],
      canDraws ? DrawBudget.find({ propertyId: property._id }) : [],
    ])
    const rehabSpent = spent[0]?.total || 0
    // The same figures as the Draws page.
    const figures = propertyDrawFigures({ property, budgetRecord: budgets[0], draws })
    const internal = req.user.role !== "contractor"
    if (internal) await ensureLenders()
    const [expenseDocs, requestDocs, photos, people, loans, bills, company] = await Promise.all([
      req.permissions.includes("expenses.read") ? Expense.find({ propertyId: property._id }).sort({ createdAt: -1 }) : [],
      req.permissions.includes("expenses.read") ? ExpenseRequest.find({ propertyId: property._id }).sort({ createdAt: -1 }) : [],
      DocumentFile.find({ propertyId: property._id, kind: "photo" }).sort({ createdAt: -1 }),
      User.find({ _id: { $in: property.assignedUserIds || [] } }).select("name email"),
      internal ? Loan.find({ propertyId: property._id }) : [],
      internal && req.permissions.includes("expenses.read") ? Bill.find({ propertyId: property._id, status: { $ne: "Paid" } }).sort({ due: 1 }) : [],
      internal && property.companyId ? Company.findById(property.companyId).select("name entityType stateOfFormation") : null,
    ])
    if (!internal) {
      const ownRequests = new Set(requestDocs.filter((item) => String(item.requestedBy) === String(req.user._id)).map((item) => String(item._id)))
      res.json({
        property: presentProperty(property, req.user),
        photos: photos.map(presentPhoto),
        // Same rule as the Expenses page: a contractor sees only costs that came from their own requests.
        expenses: expenseDocs.filter((item) => (item.drawId || item.scopeLineId) && ownRequests.has(String(item.requestId || ""))).map(presentCost),
        requests: requestDocs.filter((item) => String(item.requestedBy) === String(req.user._id)).map(presentCost),
        draws: canDraws ? { items: draws.map(presentContractorDraw) } : null,
      })
      return
    }
    res.json({
      property: presentProperty(property, req.user),
      company: company ? { id: String(company._id), name: company.name, entityType: company.entityType || "", stateOfFormation: company.stateOfFormation || "" } : null,
      rehabSpent,
      pendingExpenses: pending[0]?.total || 0,
      contractors: people.map((person) => ({ id: String(person._id), name: person.name, email: person.email })),
      // Staff also get who took each photo, and when and where (contractors never do).
      photos: await presentStaffPhotos(photos),
      expenses: expenseDocs.map(presentCost),
      requests: requestDocs.map(presentCost),
      loans: await presentPropertyLoans(loans),
      upcoming: bills.filter((bill) => bill.due).map((bill) => ({
        id: String(bill._id),
        title: bill.title,
        amount: bill.amount ?? null,
        due: bill.due || "",
        category: bill.category || "",
        // Unpaid and past its day (the team's date), as Home and the calendar call it.
        overdue: Boolean(bill.due) && bill.due < teamToday(),
      })),
      draws: canDraws ? {
        figures,
        received: figures.received,
        // A total kept on the draw budget record (from a draw sheet import) when the property has none of its own.
        recordBudget: Number(budgets.find((item) => Number(item.budget) > 0)?.budget) || null,
        undrawn: figures.available,
        items: draws.map(presentDraw),
      } : null,
    })
  }),
)

propertiesRouter.post(
  "/",
  requirePermission("properties.write"),
  upload.array("photos", 60),
  asyncHandler(async (req, res) => {
    const parsed = writable.safeParse({ ...req.body, purchasePrice: numberOrNull(req.body.purchasePrice), arv: numberOrNull(req.body.arv), rehabBudget: numberOrNull(req.body.rehabBudget), houseBoughtPrice: numberOrNull(req.body.houseBoughtPrice), actualRent: numberOrNull(req.body.actualRent), marketRent: numberOrNull(req.body.marketRent) })
    if (!parsed.success) {
      sendError(res, 400, parseMessage(parsed, "A property needs an address."))
      return
    }
    const placeError = readPlace(parsed.data)
    if (placeError) {
      sendError(res, 400, placeError)
      return
    }
    const choice = await readCompanyChoice(req.body.companyId)
    if (choice.error) {
      sendError(res, 404, choice.error)
      return
    }
    const scopeLines = parseList(req.body.scopeLines).flatMap((line) => {
      const next = scopeLineFrom(line)
      return next ? [next] : []
    })
    const property = await Property.create({
      ...parsed.data,
      companyId: choice.companyId || undefined,
      labels: cleanLabelList(parseList(req.body.labels)),
      scopeLines,
      stage: STAGES.includes(parsed.data.stage) ? parsed.data.stage : "Under contract",
      updatedBy: req.user.name,
    })
    // Its summary is written soon.
    nudgeSummaryWriter()
    // (Ids only: the property is saved by now, so a bad one must not fail the request and invite a duplicate retry.)
    const contractorIds = parseList(req.body.assignedUserIds).map(String).filter((id) => /^[a-f0-9]{24}$/i.test(id))
    if (contractorIds.length) {
      const people = await User.find({ _id: { $in: contractorIds }, role: "contractor" })
      property.assignedUserIds = people.map((person) => person._id)
      await property.save()
      for (const person of people) {
        const current = new Set((person.propertyIds || []).map(String))
        current.add(String(property._id))
        person.propertyIds = [...current]
        await person.save()
      }
      for (const person of people) await notifyPropertyAccess({ actor: req.user, person, properties: [property] })
    }
    const photos = []
    for (const file of req.files || []) {
      photos.push(await saveUploadedFile(file, req.user, { propertyId: property._id, kind: "photo" }))
    }
    if (photos.length) {
      await PhotoSet.create({
        propertyId: property._id,
        weekOf: teamToday(),
        fileIds: photos.map((file) => file._id),
        uploadedBy: req.user._id,
        note: "Added with the property",
        // The "Property added" alert below already tells the admins; no separate photo alert (services/photoAlerts.js).
        alertedAt: new Date(),
      })
    }
    await fillPlace(property)
    await recordActivity({ user: req.user, title: "Property added", detail: [property.address, choice.company ? `in ${choice.company.name}` : ""].filter(Boolean).join(" · "), propertyId: property._id })
    res.status(201).json({ property: presentProperty(property, req.user) })
  }),
)

propertiesRouter.patch(
  "/:id",
  requirePermission("properties.write"),
  asyncHandler(async (req, res) => {
    const property = await Property.findById(req.params.id)
    if (!property || !ownsProperty(req.user, property)) {
      sendError(res, 404, "That property is not available.")
      return
    }
    const parsed = writable.partial().safeParse(req.body)
    if (!parsed.success) {
      sendError(res, 400, parseMessage(parsed, "Those property details could not be saved."))
      return
    }
    if ("stage" in parsed.data && !STAGES.includes(parsed.data.stage)) {
      sendError(res, 400, "Choose a status from the list.")
      return
    }
    const placeError = readPlace(parsed.data)
    if (placeError) {
      sendError(res, 400, placeError)
      return
    }
    if (!req.permissions.includes("internal.pricing")) delete parsed.data.houseBoughtPrice
    // A page from before the tax years sends one tax amount and a due date: it has to be reloaded first.
    if ("taxAmount" in req.body || "taxDueDate" in req.body) {
      sendError(res, 400, "Taxes are kept by year now. Reload the page and enter them again.")
      return
    }
    const taxRead = "taxYears" in req.body ? readTaxYears(req.body.taxYears, taxYears(property)) : null
    if (taxRead?.error) {
      sendError(res, 400, taxRead.error)
      return
    }
    // Contractors do not see the title company, so they cannot change it either.
    const titleRead = "titleCompany" in req.body && req.user.role !== "contractor" ? readTitleCompany(req.body.titleCompany) : null
    if (titleRead?.error) {
      sendError(res, 400, titleRead.error)
      return
    }
    if ("taxParcel" in parsed.data) parsed.data.taxParcel = String(parsed.data.taxParcel || "").trim()
    // Water and Electric always stay; the rest are kept as entered (one per name).
    if ("utilities" in parsed.data) parsed.data.utilities = propertyUtilities(parsed.data.utilities).map(({ fixed, ...utility }) => utility)
    let companyChange = ""
    if ("companyId" in req.body && req.user.role !== "contractor") {
      const choice = await readCompanyChoice(req.body.companyId)
      if (choice.error) {
        sendError(res, 404, choice.error)
        return
      }
      const current = property.companyId ? String(property.companyId) : ""
      const next = choice.companyId ? String(choice.companyId) : ""
      if (current !== next) {
        const names = await companyNames([current])
        companyChange = `Company ${names.get(current) || "none"} → ${choice.company?.name || "none"}`
        property.companyId = choice.companyId || undefined
      }
    }
    const before = property.toObject()
    Object.assign(property, parsed.data, { updatedBy: req.user.name })
    if (taxRead) {
      keepEarlierTaxes(property)
      property.taxYears = taxRead.rows
    }
    if (titleRead) property.titleCompany = titleRead.value
    // An ARV typed over one from comps or the Agent is no longer that analysis.
    if ("arv" in parsed.data && parsed.data.arv !== before.arv && !("arvMethod" in parsed.data)) {
      property.arvMethod = parsed.data.arv == null ? undefined : "Entered by hand"
      property.arvDate = parsed.data.arv == null ? undefined : teamToday()
    }
    // Removing the rehab budget removes it everywhere: a copy kept on the draw budget record (from a draw sheet
    // import or when lender funding was first set) would otherwise keep showing as the budget. Only when a budget
    // is really being removed (a form that just leaves the field empty does not touch the draw record).
    if ("rehabBudget" in req.body && parsed.data.rehabBudget == null && (before.rehabBudget != null || req.body.clearDrawBudget === true)) {
      await DrawBudget.updateMany({ propertyId: property._id, budget: { $ne: null } }, { $unset: { budget: 1 } })
    }
    if (["address", "city", "state", "zip"].some((key) => key in parsed.data && parsed.data[key] !== (before[key] ?? ""))) {
      property.lat = undefined
      property.lng = undefined
    }
    if ("labels" in req.body) property.labels = cleanLabelList(parseList(req.body.labels))
    if ("scopeLines" in req.body) {
      const kept = new Map((property.scopeLines || []).map((line) => [String(line._id), line]))
      property.scopeLines = parseList(req.body.scopeLines).flatMap((line) => {
        const next = scopeLineFrom(line, true)
        return next ? [{ ...lineTracking(next._id && kept.get(String(next._id))), ...next }] : []
      })
    }
    await property.save()
    const after = property.toObject()
    const changes = [
      changeSummary(before, after, PROPERTY_FIELDS),
      // Access info (lockbox and door codes) is encrypted, so the log and the admin alert only say it changed.
      (before.accessInfo || "") !== (after.accessInfo || "") ? "Access info changed" : "",
      taxRead ? taxYearChanges(before, after) : "",
      titleRead ? titleCompanyChange(before, after) : "",
      companyChange,
      before.houseBoughtPrice !== after.houseBoughtPrice ? "Internal pricing changed" : "",
      "scopeLines" in req.body ? `Scope of work now ${after.scopeLines.length} lines` : "",
      "utilities" in req.body && JSON.stringify(propertyUtilities(before.utilities)) !== JSON.stringify(propertyUtilities(after.utilities)) ? "Utilities updated" : "",
    ].filter(Boolean).join(" · ")
    await recordActivity({ user: req.user, title: "Property updated", detail: changes || "Saved with no changes", propertyId: property._id })
    await fillPlace(property)
    res.json({ property: presentProperty(property, req.user) })
  }),
)

// Mark an insurance policy or a year's property taxes paid (Property Info): the payment goes on the cost sheet as a
// holding cost. The tax year keeps the day it was paid. A policy counts one more payment in No. of Payments Paid; an
// annual policy that was renewed moves its dates on a year (the old expiration date becomes the effective date).
propertiesRouter.post(
  "/:id/paid",
  requirePermission("expenses.approve"),
  asyncHandler(async (req, res) => {
    const property = await Property.findById(req.params.id)
    if (!property || !ownsProperty(req.user, property)) {
      sendError(res, 404, "That property is not available.")
      return
    }
    const kind = req.body?.kind === "tax" ? "tax" : req.body?.kind === "insurance" ? "insurance" : ""
    if (!kind) {
      sendError(res, 400, "Say whether the insurance or the tax was paid.")
      return
    }
    const policy = kind === "insurance" ? findPolicy(property, req.body?.policyId) : null
    if (kind === "insurance" && !policy) {
      sendError(res, 404, "That insurance policy was not found. Reload the page and try again.")
      return
    }
    // The tax year paid: the one chosen, or the newest year with property taxes entered.
    let taxRow = null
    if (kind === "tax") {
      const rows = keepEarlierTaxes(property)
      const year = req.body?.year == null || req.body.year === "" ? null : Number(req.body.year)
      taxRow = year == null ? rows.find((row) => row.propertyTaxes != null) : rows.find((row) => row.year === year)
      if (!taxRow) {
        sendError(res, 400, `Enter the property taxes${year == null ? "" : ` for ${year}`} on Property Info first.`)
        return
      }
    }
    const stored = kind === "tax" ? taxRow.propertyTaxes : policyPaymentAmount(policy)
    const amount = req.body?.amount == null || req.body.amount === "" ? stored : Number(String(req.body.amount).replace(/[$,\s]/g, ""))
    if (!(Number(amount) > 0)) {
      sendError(res, 400, `Enter the ${kind === "tax" ? "tax" : "insurance"} amount paid.`)
      return
    }
    const paidOn = String(req.body?.date || teamToday())
    if (!dayOrBlank(paidOn) || !paidOn) {
      sendError(res, 400, "Enter the day it was paid as a date.")
      return
    }
    // One payment per tap: the same payment (kind, year or policy, amount, day) again within a minute is a double tap.
    // Claimed in one step on the property, so two taps at once can't both pass.
    const paidKey = [kind, kind === "tax" ? taxRow.year : String(policy._id), Math.round(Number(amount) * 100), paidOn].join(":")
    const claimed = await Property.updateOne(
      { _id: property._id, $or: [{ "paidMark.key": { $ne: paidKey } }, { "paidMark.at": { $lt: new Date(Date.now() - 60 * 1000) } }] },
      { $set: { paidMark: { key: paidKey, at: new Date() } } },
      { timestamps: false },
    )
    if (!claimed.modifiedCount) {
      sendError(res, 409, "That payment was just marked paid.")
      return
    }
    const renew = kind === "insurance" && req.body?.renew === true && policy.billing === "Annual" && Boolean(policy.expirationDate)
    const next = renew ? nextDueAfter(policy.expirationDate, "Yearly") : ""
    const expense = await Expense.create({
      propertyId: property._id,
      title: kind === "tax" ? `Property taxes ${taxRow.year}${property.taxParcel ? ` · Parcel ${property.taxParcel}` : ""}` : `${policyTitle(policy)}${policy.policyNumber ? ` · Policy ${policy.policyNumber}` : ""}`,
      amount: Math.round(Number(amount) * 100) / 100,
      category: kind === "tax" ? "Property taxes" : "Insurance",
      vendor: kind === "tax" ? "" : policy.carrier || "",
      date: paidOn,
      entity: "Investment company",
      costTreatment: "Exclude from construction margin",
      postedBy: req.user._id,
    })
    if (kind === "tax") {
      taxRow.paidOn = paidOn
    } else {
      policy.paidOn = paidOn
      policy.paymentsPaid = (Number(policy.paymentsPaid) || 0) + 1
      if (next) {
        policy.effectiveDate = policy.expirationDate
        policy.expirationDate = next
      }
    }
    property.updatedBy = req.user.name
    await property.save()
    if (kind === "insurance") await clearLoanInsurance(property._id)
    const money = `$${expense.amount.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
    const count = kind === "insurance" ? `Payment ${policy.paymentsPaid}${policy.paymentsTotal > 0 ? ` of ${policy.paymentsTotal}` : ""}` : ""
    await recordActivity({ user: req.user, title: kind === "tax" ? "Property tax paid" : "Insurance paid", detail: [expense.title, money, `Paid ${paidOn}`, count, next ? `Renewed, now expires ${next}` : ""].filter(Boolean).join(" · "), propertyId: property._id })
    res.status(201).json({
      property: presentProperty(property, req.user),
      expense: { id: String(expense._id), amount: expense.amount, date: expense.date, title: expense.title },
      expires: next,
      ...(kind === "tax" ? { year: taxRow.year } : { paymentsPaid: policy.paymentsPaid, paymentsTotal: policy.paymentsTotal || 0 }),
    })
  }),
)

// Insurance policies (Property Info), added, changed and removed one at a time. Each one's expiration date shows on
// the calendar and in Needs attention.
function policyLine(policy) {
  const monthly = policy.monthlyPayment == null ? "" : `$${Number(policy.monthlyPayment).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} / month`
  return [policyName(policy), policy.policyNumber ? `Policy ${policy.policyNumber}` : "", monthly, policy.expirationDate ? `expires ${policy.expirationDate}` : ""].filter(Boolean).join(" · ")
}

async function insuranceProperty(req, res) {
  const property = await Property.findById(req.params.id).catch(() => null)
  if (!property || !ownsProperty(req.user, property)) {
    sendError(res, 404, "That property is not available.")
    return null
  }
  return property
}

propertiesRouter.post(
  "/:id/insurance",
  requirePermission("properties.write"),
  blockContractors,
  asyncHandler(async (req, res) => {
    const property = await insuranceProperty(req, res)
    if (!property) return
    const read = readPolicy(req.body)
    if (read.error) {
      sendError(res, 400, read.error)
      return
    }
    keepEarlierPolicy(property)
    property.insurancePolicies.push(read.policy)
    property.updatedBy = req.user.name
    await property.save()
    await clearLoanInsurance(property._id)
    await recordActivity({ user: req.user, title: "Property updated", detail: `Insurance policy added: ${policyLine(read.policy)}`, propertyId: property._id })
    res.status(201).json({ property: presentProperty(property, req.user) })
  }),
)

propertiesRouter.patch(
  "/:id/insurance/:policyId",
  requirePermission("properties.write"),
  blockContractors,
  asyncHandler(async (req, res) => {
    const property = await insuranceProperty(req, res)
    if (!property) return
    const policy = findPolicy(property, req.params.policyId)
    if (!policy) {
      sendError(res, 404, "That insurance policy was not found. Reload the page and try again.")
      return
    }
    const before = policy.toObject()
    const read = readPolicy(req.body, before)
    if (read.error) {
      sendError(res, 400, read.error)
      return
    }
    policy.set(read.policy)
    property.updatedBy = req.user.name
    await property.save()
    await clearLoanInsurance(property._id)
    const changes = changeSummary(before, policy.toObject(), POLICY_FIELDS)
    await recordActivity({ user: req.user, title: "Property updated", detail: `Insurance policy ${policyName(policy)}: ${changes || "saved with no changes"}`, propertyId: property._id })
    res.json({ property: presentProperty(property, req.user) })
  }),
)

propertiesRouter.delete(
  "/:id/insurance/:policyId",
  requirePermission("properties.write"),
  blockContractors,
  asyncHandler(async (req, res) => {
    const property = await insuranceProperty(req, res)
    if (!property) return
    const policy = findPolicy(property, req.params.policyId)
    if (!policy) {
      sendError(res, 404, "That insurance policy was not found. Reload the page and try again.")
      return
    }
    const line = policyLine(policy)
    property.insurancePolicies.pull(policy._id)
    property.updatedBy = req.user.name
    await property.save()
    await clearLoanInsurance(property._id)
    await recordActivity({ user: req.user, title: "Property updated", detail: `Insurance policy removed: ${line}`, propertyId: property._id })
    res.json({ property: presentProperty(property, req.user) })
  }),
)

// The BRRRR refinance stage (one stage per property: the Financing tab, the banner and the Properties list all read it).
// Marking it Refinanced marks the loans still open Paid off; the new loan is then added with Add loan. Moving it back
// from Refinanced puts those loans back the way they were.
propertiesRouter.patch(
  "/:id/refinance",
  requirePermission("properties.write"),
  asyncHandler(async (req, res) => {
    const property = await Property.findById(req.params.id)
    if (!property || !ownsProperty(req.user, property)) {
      sendError(res, 404, "That property is not available.")
      return
    }
    const stage = String(req.body?.stage || "")
    if (!REFINANCE.stages.includes(stage)) {
      sendError(res, 400, `Choose ${REFINANCE.stages.join(", ")}.`)
      return
    }
    if (!REFINANCE.readyStages.includes(property.stage)) {
      sendError(res, 400, `Not ready for refinance: the property is ${property.stage || "not set"}. Refinancing starts once it is ${REFINANCE.readyStages.join(", ").replace(/, ([^,]*)$/, " or $1")}.`)
      return
    }
    const before = REFINANCE.stages.includes(property.refinanceStage) ? property.refinanceStage : REFINANCE.stages[0]
    const name = (loan) => [loan.lender && loan.lender !== "Not provided" ? loan.lender : "Loan", loan.loanNumber ? `#${loan.loanNumber}` : ""].filter(Boolean).join(" ")
    const done = REFINANCE.stages[REFINANCE.stages.length - 1]
    let paidOff = []
    let restored = []
    if (stage === done && before !== done) {
      paidOff = await Loan.find({ propertyId: property._id, status: { $nin: PAID_OFF_SAVED } }).sort({ createdAt: 1, _id: 1 })
      property.refinanceClosedLoans = paidOff.map((loan) => ({ loanId: loan._id, status: loanStatus(loan.status), paymentsBehind: loan.paymentsBehind ?? undefined, pastDueAmount: loan.pastDueAmount ?? undefined }))
      property.refinanceClosedAt = new Date()
      if (paidOff.length) await Loan.updateMany({ _id: { $in: paidOff.map((loan) => loan._id) } }, { $set: { status: PAID_OFF }, $unset: { paymentsBehind: 1, pastDueAmount: 1 } })
    } else if (stage !== done && before === done) {
      const closed = property.refinanceClosedLoans || []
      const still = closed.length ? await Loan.find({ _id: { $in: closed.map((entry) => entry.loanId) }, status: { $in: PAID_OFF_SAVED } }).sort({ createdAt: 1, _id: 1 }) : []
      for (const loan of still) {
        const entry = closed.find((item) => String(item.loanId) === String(loan._id))
        loan.status = loanStatus(entry?.status)
        // A Late or Delinquent loan gets its missed payments back too (they are cleared while it is paid off).
        if (BEHIND_STATUSES.includes(loan.status)) {
          loan.paymentsBehind = entry?.paymentsBehind ?? undefined
          loan.pastDueAmount = entry?.pastDueAmount ?? undefined
        }
        await loan.save()
      }
      restored = still
      property.refinanceClosedLoans = []
      property.refinanceClosedAt = undefined
    }
    property.refinanceStage = stage
    property.updatedBy = req.user.name
    await property.save()
    if (before !== stage) {
      await recordActivity({
        user: req.user,
        title: "Refinance updated",
        detail: [`Refinance ${before} → ${stage}`, paidOff.length ? `Paid off: ${paidOff.map(name).join(", ")}` : "", restored.length ? `Back as before: ${restored.map(name).join(", ")}` : ""].filter(Boolean).join(" · "),
        propertyId: property._id,
      })
    }
    res.json({ property: presentProperty(property, req.user), paidOff: paidOff.map((loan) => String(loan._id)), restored: restored.map((loan) => String(loan._id)) })
  }),
)

// What deleting a house would take with it: its money records (loans, draws, costs, expense requests, payments) and the
// rest. Shown before the delete, so it is never a surprise.
async function deletionCounts(property) {
  const id = property._id
  const [loans, draws, costs, costTotal, requests, bills, tasks, documents] = await Promise.all([
    Loan.countDocuments({ propertyId: id }),
    Draw.countDocuments({ propertyId: id }),
    Expense.countDocuments({ propertyId: id }),
    Expense.aggregate([{ $match: { propertyId: id } }, { $group: { _id: null, total: { $sum: "$amount" } } }]),
    ExpenseRequest.countDocuments({ propertyId: id }),
    Bill.countDocuments({ propertyId: id }),
    Task.countDocuments({ propertyId: id }),
    DocumentFile.countDocuments({ propertyId: id }),
  ])
  const counts = { loans, draws, costs, costTotal: Math.round((costTotal[0]?.total || 0) * 100) / 100, requests, bills, tasks, documents }
  return { ...counts, money: loans + draws + costs + requests + bills > 0 }
}

function sameAddress(typed, address) {
  const clean = (value) => String(value || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim()
  return Boolean(clean(typed)) && clean(typed) === clean(address)
}

propertiesRouter.get(
  "/:id/delete-check",
  requirePermission("properties.write"),
  asyncHandler(async (req, res) => {
    const property = await Property.findById(req.params.id).catch(() => null)
    if (!property || !ownsProperty(req.user, property)) return sendError(res, 404, "That property is not available.")
    res.json({ address: property.address, canDelete: req.user.role === "admin", ...(await deletionCounts(property)) })
  }),
)

// Deleting a house removes everything filed on it, for good. Only an admin can, and a house with money records (loans,
// draws, costs, expense requests, payments) needs its address typed to confirm. The team's activity log keeps its
// entries (with the address). Most houses should move to Exit or Complete instead.
propertiesRouter.delete(
  "/:id",
  requirePermission("properties.write"),
  asyncHandler(async (req, res) => {
    const property = await Property.findById(req.params.id).catch(() => null)
    if (!property || !ownsProperty(req.user, property)) {
      sendError(res, 404, "That property is not available.")
      return
    }
    if (req.user.role !== "admin") return sendError(res, 403, "Only an admin can delete a property. To take it off the active lists, move it to Exit or Complete.")
    const counts = await deletionCounts(property)
    if (counts.money && !sameAddress(req.body?.confirm, property.address)) {
      return res.status(409).json({ error: `Type the address (${property.address}) to delete it with its loans, draws, costs and payments.`, ...counts })
    }
    const files = await DocumentFile.find({ propertyId: property._id })
    await Promise.all(files.map((file) => deleteStoredFile(file).catch(() => {})))
    const room = await removePropertyRoom(property)
    await Promise.all(room.files.map((file) => deleteStoredFile(file).catch(() => {})))
    // Its chat room and Billing room close for everyone in them.
    for (const channelId of room.channelIds || (room.channelId ? [room.channelId] : [])) {
      emitToUsers(room.userIds, "channel:remove", { id: channelId })
      recheckCalls(channelId).catch((error) => console.error("Call check failed", error))
    }
    await Promise.all([
      Loan.deleteMany({ propertyId: property._id }),
      Draw.deleteMany({ propertyId: property._id }),
      DrawBudget.deleteMany({ propertyId: property._id }),
      Expense.deleteMany({ propertyId: property._id }),
      ExpenseRequest.deleteMany({ propertyId: property._id }),
      Task.deleteMany({ propertyId: property._id }),
      Bill.deleteMany({ propertyId: property._id }),
      ReviewItem.deleteMany({ propertyId: property._id }),
      PhotoSet.deleteMany({ propertyId: property._id }),
      DocumentFile.deleteMany({ propertyId: property._id }),
      // The activity log keeps the house's history, with its address.
      Activity.updateMany({ propertyId: property._id }, { $set: { propertyName: property.address } }),
      ConstructionProject.deleteMany({ propertyId: property._id }),
      CalendarEvent.updateMany({ propertyId: property._id }, { $unset: { propertyId: 1 } }),
    ])
    await forgetPropertyOnReceipts(property._id)
    // Its summary and the team's notes on it.
    await forgetHouse(property._id)
    await property.deleteOne()
    const plural = (count, one, many) => `${count} ${count === 1 ? one : many}`
    const taken = [
      counts.loans && plural(counts.loans, "loan", "loans"),
      counts.draws && plural(counts.draws, "draw", "draws"),
      counts.costs && `${plural(counts.costs, "cost", "costs")} ($${counts.costTotal.toLocaleString("en-US")})`,
      counts.requests && plural(counts.requests, "expense request", "expense requests"),
      counts.bills && plural(counts.bills, "payment", "payments"),
      counts.documents && plural(counts.documents, "file", "files"),
    ].filter(Boolean)
    await recordActivity({ user: req.user, title: "Property deleted", detail: [property.address, taken.length ? `with ${taken.join(", ")}` : ""].filter(Boolean).join(" · ") })
    res.json({ ok: true })
  }),
)

// addedOn is the day it was added on the team's clock, so everyone sees the same date.
function presentPhoto(file) {
  return { id: String(file._id), name: file.name, addedOn: file.createdAt ? teamToday(file.createdAt) : "" }
}

// A property's photos for staff: each with who added it and, for one taken in the app's camera, when and where it was
// taken (services/photoPlace.js). Never sent to contractors.
async function presentStaffPhotos(photos) {
  const ids = [...new Set(photos.map((file) => String(file.uploadedBy || "")).filter(Boolean))]
  const people = ids.length ? await User.find({ _id: { $in: ids } }).select("name") : []
  const names = new Map(people.map((person) => [String(person._id), person.name]))
  return photos.map((file) => ({
    ...presentPhoto(file),
    takenBy: file.uploadedBy ? names.get(String(file.uploadedBy)) || "" : "",
    capture: presentCapture(file.capture),
  }))
}

function presentCost(item) {
  const proofFileIds = (item.proofFileIds || []).map(String)
  if (item.proofFileId && !proofFileIds.includes(String(item.proofFileId))) proofFileIds.unshift(String(item.proofFileId))
  return {
    id: String(item._id),
    title: item.title,
    amount: item.amount,
    status: item.status || "Approved",
    scopeLineId: item.scopeLineId || "",
    category: item.category || "",
    costTreatment: item.costTreatment || "",
    vendor: item.vendor || "",
    date: item.date || "",
    drawId: item.drawId ? String(item.drawId) : "",
    proofFileIds,
  }
}

async function presentPropertyLoans(loans) {
  const lenders = loans.length ? await Lender.find({ _id: { $in: loans.map((loan) => loan.lenderId).filter(Boolean) } }) : []
  const byId = new Map(lenders.map((lender) => [String(lender._id), lender]))
  return loans.map((loan) => {
    // The old "Not provided" placeholder lender counts as no lender.
    const found = byId.get(String(loan.lenderId || ""))
    const lender = found && found.name !== "Not provided" ? found : null
    return {
      id: String(loan._id),
      lenderId: lender ? String(lender._id) : "",
      lender: lender?.name || (loan.lender && loan.lender !== "Not provided" ? loan.lender : "No lender"),
      lenderTerms: lender?.terms || "",
      loanNumber: loan.loanNumber || "",
      balance: loan.balance ?? null,
      payment: loan.payment ?? null,
      maturity: loan.maturity || "",
      termsStatus: loan.termsStatus || "",
      ...loanFields(loan),
    }
  })
}

function cleanLabelList(value) {
  const list = Array.isArray(value) ? value : []
  const labels = []
  for (const item of list) {
    const label = String(item || "").trim().replace(/\s+/g, " ").slice(0, 32)
    if (!label || labels.some((existing) => existing.toLowerCase() === label.toLowerCase())) continue
    labels.push(label)
    if (labels.length === 8) break
  }
  return labels
}

function scopeLineFrom(line, keepId = false) {
  const title = String(line?.title || "").trim()
  if (!title) return null
  const next = { title, description: String(line?.description || "").trim(), budget: numberOrNull(line.budget), status: line.status || "Not started" }
  if (keepId && (line.id || line._id)) next._id = line.id || line._id
  return next
}

function parseList(value) {
  if (Array.isArray(value)) return value
  if (typeof value !== "string" || !value.trim()) return []
  try {
    const parsed = JSON.parse(value)
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return []
  }
}

function numberOrNull(value) {
  if (value === "" || value == null) return null
  // "250,000" and "$400,000" are numbers too.
  const number = Number(String(value).replace(/[$,\s]/g, ""))
  return Number.isFinite(number) ? number : null
}
