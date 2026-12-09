import { randomUUID } from "node:crypto"
import { PhotoSet, Property, User } from "../models/index.js"
import { devServer } from "../lib/runtime.js"
import { notify } from "./notify.js"

// The admins hear about site photos once per visit, not once per upload. A contractor on site often sends a few
// batches over twenty minutes; each one is a PhotoSet. Sets for the same property by the same person are gathered
// until that person has gone quiet for PHOTO_ALERT_QUIET_MS, then every admin (except the uploader) gets one
// notification: "New photos at 1882 Banks", "Mike Torres added 23 photos (3 uploads)". A long session still alerts
// PHOTO_ALERT_MAX_WAIT_MS after its first set. Different properties stay separate alerts.
//
// It runs from the database, not from memory, so a restart or a deploy neither loses nor repeats an alert: each set is
// marked alertedAt once it has been reported. Only sets from the last PHOTO_ALERT_LOOKBACK_MS are looked at, so the
// first run after this shipped never alerts on old history.
//
// PHOTO_ALERTS=off turns it off. `npm run dev` (lib/runtime.js) leaves it to the server unless PHOTO_ALERTS=on, so a
// laptop on the live database never sends the team's alerts (or claims them before the server does).
export const PHOTO_ALERT_QUIET_MS = 10 * 60 * 1000
export const PHOTO_ALERT_MAX_WAIT_MS = 60 * 60 * 1000
export const PHOTO_ALERT_LOOKBACK_MS = 24 * 60 * 60 * 1000
const CHECK_MS = 60 * 1000
const MAX_BODY = 300

const plural = (count, one, many) => `${count} ${count === 1 ? one : many}`

// Whether a gathered visit is ready to report at `now`: quiet long enough, or open too long.
function visitDue(sets, now) {
  const times = sets.map((set) => new Date(set.createdAt).getTime())
  return now - Math.max(...times) >= PHOTO_ALERT_QUIET_MS || now - Math.min(...times) >= PHOTO_ALERT_MAX_WAIT_MS
}

function alertBody(name, sets) {
  const photos = sets.reduce((total, set) => total + (set.fileIds || []).length, 0)
  const uploads = sets.length > 1 ? ` (${sets.length} uploads)` : ""
  const notes = [...new Set(sets.map((set) => String(set.note || "").trim()).filter(Boolean))]
  const said = notes.length ? ` · ${notes.length === 1 ? "Note" : "Notes"}: ${notes.join(" | ")}` : ""
  const body = `${name} added ${plural(photos, "photo", "photos")}${uploads}${said}`
  return body.length > MAX_BODY ? `${body.slice(0, MAX_BODY - 1)}…` : body
}

// Takes the sets for this alert so no other run (a second server process, an overlapping tick) can report them too:
// only sets still unmarked are marked, with this run's claim, and the alert is built from exactly the sets this run
// got. Marking first means a crash between the claim and the send drops that one alert rather than sending it twice.
export async function claimSets(ids, now) {
  const claim = randomUUID()
  const result = await PhotoSet.updateMany({ _id: { $in: ids }, alertedAt: null }, { $set: { alertedAt: now, alertClaim: claim } }, { timestamps: false })
  if (!result.modifiedCount) return []
  return PhotoSet.find({ alertClaim: claim }).sort({ createdAt: 1 }).lean()
}

// One pass: every visit that is ready gets its alert. `now` is a Date (tests pass their own clock).
let sending = false

export async function sendPhotoAlerts({ now = new Date() } = {}) {
  // (One at a time in this process, too: a slow pass and the next tick never overlap.)
  if (sending) return { skipped: "already sending" }
  sending = true
  try {
    const at = now.getTime()
    const waiting = await PhotoSet.find({ alertedAt: null, createdAt: { $gte: new Date(at - PHOTO_ALERT_LOOKBACK_MS), $lte: now } })
      .select("_id propertyId uploadedBy createdAt")
      .lean()
    const visits = new Map()
    for (const set of waiting) {
      const key = `${set.propertyId}|${set.uploadedBy || ""}`
      if (!visits.has(key)) visits.set(key, [])
      visits.get(key).push(set)
    }
    let sent = 0
    for (const sets of visits.values()) {
      if (!visitDue(sets, at)) continue
      const claimed = await claimSets(sets.map((set) => set._id), now)
      if (!claimed.length) continue
      const { propertyId, uploadedBy } = claimed[0]
      // A house deleted meanwhile takes its photo sets with it; nothing to open, so nothing to say.
      const property = await Property.findById(propertyId).select("_id address").lean()
      if (!property) continue
      const uploader = uploadedBy ? await User.findById(uploadedBy).select("_id name").lean() : null
      await notify({
        roles: ["admin"],
        exceptUserIds: [uploadedBy],
        title: `New photos at ${property.address}`,
        body: alertBody(uploader?.name || "Someone", claimed),
        href: `/properties/${property._id}?tab=photos`,
        event: "property.photos",
        email: false,
      })
      sent += 1
    }
    return { sent }
  } finally {
    sending = false
  }
}

let timer = null

export function startPhotoAlerts() {
  const setting = String(process.env.PHOTO_ALERTS || "").toLowerCase()
  if (setting === "off" || timer || (devServer() && setting !== "on")) return
  const tick = () => sendPhotoAlerts().catch((error) => console.error("Photo alerts failed", error))
  timer = setInterval(tick, CHECK_MS)
  timer.unref?.()
}
