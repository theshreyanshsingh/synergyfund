import mongoose from "mongoose"
import { PERMISSIONS, permissionsFor } from "@synergifund/shared"
import { ChatChannel, ChatMessage, ChatRead, DocumentFile, Property, User } from "../models/index.js"
import { publicUser } from "../lib/serialize.js"

export const MAX_MESSAGE = 8000
const MENTION = /<@([a-f0-9]{24})>/g

export function isGuest(user) {
  return user?.role === "contractor"
}

function readsProperties(user) {
  return permissionsFor(publicUser(user)).includes(PERMISSIONS.propertiesRead)
}

export function usesChat(user) {
  return Boolean(user) && permissionsFor(publicUser(user)).includes(PERMISSIONS.chatUse)
}

export function assignedTo(user, property) {
  return (property?.assignedUserIds || []).some((id) => String(id) === String(user._id))
}

function inPropertyRoom(user, property) {
  if (!property || !readsProperties(user)) return false
  // The AI teammate works in every property's chat.
  return user.role === "admin" || Boolean(user.bot) || assignedTo(user, property)
}

export function isMember(channel, user) {
  const id = String(user._id)
  return (channel.memberIds || []).some((member) => String(member) === id)
}

// Direct messages, private channels and channels made with a member list include only their members.
export function hasMemberList(channel) {
  return channel.kind === "direct" || Boolean(channel.private) || Boolean(channel.memberList)
}

// A house's chat room or its Billing room (the same people see both).
export function houseRoom(channel) {
  return channel?.kind === "property" || channel?.kind === "billing"
}

export function canSee(user, channel, property) {
  if (!channel || channel.archivedAt || !usesChat(user)) return false
  if (channel.kind === "direct") return isMember(channel, user)
  if (houseRoom(channel)) return inPropertyRoom(user, property)
  if (channel.private || channel.memberList) return isMember(channel, user)
  return !isGuest(user)
}

export function canManage(user, channel) {
  if (channel.kind === "direct" || houseRoom(channel)) return false
  if (user.role === "admin") return true
  return channel.kind === "channel" && String(channel.createdBy) === String(user._id)
}

let generalReady = false

function ignoreDuplicates(error) {
  const codes = [error?.code, ...(error?.writeErrors || []).map((item) => item.code ?? item.err?.code)]
  if (!codes.every((code) => code === 11000)) throw error
}

export async function ensureGeneral() {
  if (generalReady) return
  if (!(await ChatChannel.exists({ kind: "general", name: "general" }))) {
    await ChatChannel.create({ kind: "general", name: "general", topic: "Company-wide announcements and work talk" }).catch(ignoreDuplicates)
  }
  generalReady = true
}

// Every house has its chat room and its Billing room, made the first time chat is opened by someone who can see the
// house (so every existing house gets them, and each new one too).
export async function ensurePropertyChannels(properties) {
  if (!properties.length) return
  const existing = await ChatChannel.find({ kind: { $in: ["property", "billing"] }, propertyId: { $in: properties.map((property) => property._id) } }).select("kind propertyId name")
  const byProperty = new Map(existing.filter((channel) => channel.kind === "property").map((channel) => [String(channel.propertyId), channel]))
  const billed = new Set(existing.filter((channel) => channel.kind === "billing").map((channel) => String(channel.propertyId)))
  const missing = properties.filter((property) => !byProperty.has(String(property._id)))
  const missingBilling = properties.filter((property) => !billed.has(String(property._id)))
  const renamed = properties.filter((property) => {
    const channel = byProperty.get(String(property._id))
    return channel && property.address && channel.name !== property.address
  })
  // The one-per-house indexes must be built before rooms are added, or two people opening chat at once (say, just
  // after a deploy adds Billing rooms) could make two; once built, this returns at once.
  if (missing.length || missingBilling.length) await ChatChannel.init().catch((error) => console.error("Chat room indexes", error))
  if (missing.length) {
    await ChatChannel.insertMany(
      missing.map((property) => ({ kind: "property", propertyId: property._id, name: property.address || "Property" })),
      { ordered: false },
    ).catch(ignoreDuplicates)
  }
  if (missingBilling.length) {
    await ChatChannel.insertMany(
      missingBilling.map((property) => ({ kind: "billing", propertyId: property._id, name: "Billing", topic: "Invoices and amounts owed" })),
      { ordered: false },
    ).catch(ignoreDuplicates)
  }
  if (renamed.length) {
    await ChatChannel.bulkWrite(renamed.map((property) => ({ updateOne: { filter: { kind: "property", propertyId: property._id }, update: { $set: { name: property.address } } } })), { ordered: false })
  }
}

export async function propertyFor(channel) {
  if (!houseRoom(channel) || !channel.propertyId) return null
  return Property.findById(channel.propertyId).select("_id address city assignedUserIds")
}

export async function loadChannel(user, channelId) {
  if (!mongoose.isValidObjectId(channelId)) return null
  const channel = await ChatChannel.findById(channelId)
  if (!channel) return null
  const property = await propertyFor(channel)
  return canSee(user, channel, property) ? { channel, property } : null
}

export async function visibleChannels(user) {
  if (!usesChat(user)) return []
  await ensureGeneral()
  const filter = user.role === "admin" ? {} : { assignedUserIds: user._id }
  const properties = readsProperties(user) ? await Property.find(filter).select("_id address city assignedUserIds") : []
  await ensurePropertyChannels(properties)
  const or = [
    { kind: "direct", memberIds: user._id },
    { kind: "channel", memberIds: user._id, $or: [{ private: true }, { memberList: true }] },
  ]
  if (!isGuest(user)) or.push({ kind: "general" }, { kind: "channel", private: false, memberList: { $ne: true } })
  if (properties.length) or.push({ kind: { $in: ["property", "billing"] }, propertyId: { $in: properties.map((property) => property._id) } })
  const channels = await ChatChannel.find({ archivedAt: null, $or: or })
  const byId = new Map(properties.map((property) => [String(property._id), property]))
  return channels.map((channel) => ({ channel, property: channel.propertyId ? byId.get(String(channel.propertyId)) : null }))
}

export async function audience(channel, property) {
  if (hasMemberList(channel)) {
    const members = await User.find({ _id: { $in: channel.memberIds || [] } }).select("_id name email role extraPermissions deniedPermissions createdAt bot")
    return members.filter(usesChat)
  }
  const people = await User.find().select("_id name email role extraPermissions deniedPermissions createdAt bot")
  const resolved = property === undefined ? await propertyFor(channel) : property
  return people.filter((person) => canSee(person, channel, resolved))
}

export function mentionsIn(text, people) {
  const allowed = new Set(people.map((person) => String(person._id)))
  const ids = new Set()
  for (const match of String(text || "").matchAll(MENTION)) if (allowed.has(match[1])) ids.add(match[1])
  return [...ids]
}

export function presentChannel(channel, property, extra = {}) {
  return {
    id: String(channel._id),
    kind: channel.kind,
    // A Billing room is named for its house: "88 Demo Rd · Billing".
    name: channel.kind === "property" ? property?.address || channel.name : channel.kind === "billing" ? `${property?.address || "Property"} · Billing` : channel.name,
    address: houseRoom(channel) ? property?.address || "" : "",
    topic: channel.topic || "",
    private: Boolean(channel.private),
    propertyId: channel.propertyId ? String(channel.propertyId) : "",
    city: property?.city || "",
    memberIds: hasMemberList(channel) ? (channel.memberIds || []).map(String) : [],
    memberList: hasMemberList(channel),
    createdBy: channel.createdBy ? String(channel.createdBy) : "",
    lastMessageAt: channel.lastMessageAt || null,
    createdAt: channel.createdAt,
    ...extra,
  }
}

export function presentMessage(message) {
  const deleted = Boolean(message.deletedAt)
  return {
    id: String(message._id),
    channelId: String(message.channelId),
    userId: message.userId ? String(message.userId) : "",
    userName: message.userName || "",
    kind: message.kind || "message",
    text: deleted ? "" : message.text || "",
    parentId: message.parentId ? String(message.parentId) : "",
    replyCount: message.replyCount || 0,
    replyUserIds: (message.replyUserIds || []).map(String),
    lastReplyAt: message.lastReplyAt || null,
    reactions: deleted ? [] : (message.reactions || []).filter((reaction) => reaction.userIds?.length).map((reaction) => ({ emoji: reaction.emoji, userIds: reaction.userIds.map(String) })),
    attachments: deleted ? [] : (message.attachments || []).map((file) => ({ id: String(file.fileId), name: file.name, mime: file.mime || "", size: file.size || 0, url: `/api/chat/files/${file.fileId}` })),
    mentionIds: (message.mentionIds || []).map(String),
    mentionsChannel: Boolean(message.mentionsChannel),
    noteId: message.noteId ? String(message.noteId) : "",
    editedAt: message.editedAt || null,
    deleted,
    createdAt: message.createdAt,
  }
}

function readStart(user, channel) {
  if (channel.kind === "direct" || channel.private) return new Date(0)
  return user.createdAt || new Date(0)
}

export async function unreadFor(user, entries) {
  const reads = await ChatRead.find({ userId: user._id, channelId: { $in: entries.map((entry) => entry.channel._id) } })
  const readMap = new Map(reads.map((read) => [String(read.channelId), read.lastReadAt]))
  const counts = await Promise.all(entries.map(async ({ channel }) => {
    if (!channel.lastMessageAt) return { unread: 0, mentions: 0, lastReadAt: readMap.get(String(channel._id)) || null }
    const since = readMap.get(String(channel._id)) || readStart(user, channel)
    if (channel.lastMessageAt <= since) return { unread: 0, mentions: 0, lastReadAt: since }
    const base = { channelId: channel._id, createdAt: { $gt: since }, userId: { $ne: user._id }, deletedAt: null }
    const [unread, mentions] = await Promise.all([
      ChatMessage.countDocuments({ ...base, parentId: null }),
      channel.kind === "direct"
        ? ChatMessage.countDocuments(base)
        : ChatMessage.countDocuments({ ...base, $or: [{ mentionIds: user._id }, { mentionsChannel: true }] }),
    ])
    return { unread, mentions, lastReadAt: since }
  }))
  return counts
}

// What the menu badges show: mentions in channels and property rooms, and unread direct messages.
export async function unreadSplit(user) {
  const entries = await visibleChannels(user)
  const counts = await unreadFor(user, entries)
  const split = { channels: 0, direct: 0 }
  counts.forEach((count, index) => {
    split[entries[index].channel.kind === "direct" ? "direct" : "channels"] += count.mentions
  })
  return split
}

// A deleted house's rooms go with it: its chat room and its Billing room, their messages and files.
export async function removePropertyRoom(property) {
  const billing = await ChatChannel.findOne({ kind: "billing", propertyId: property._id })
  const billed = billing ? await removeRoom(billing, property) : null
  const channel = await ChatChannel.findOne({ kind: "property", propertyId: property._id })
  if (!channel) return billed || { channelId: "", userIds: [], files: [], channelIds: [] }
  const room = await removeRoom(channel, property)
  return { ...room, files: [...room.files, ...(billed?.files || [])], channelIds: [room.channelId, ...(billed ? [billed.channelId] : [])] }
}

async function removeRoom(channel, property) {
  const people = await audience(channel, property)
  const messages = await ChatMessage.find({ channelId: channel._id }).select("attachments")
  const fileIds = messages.flatMap((message) => (message.attachments || []).map((file) => file.fileId))
  const files = fileIds.length ? await DocumentFile.find({ _id: { $in: fileIds }, kind: "chat" }) : []
  await Promise.all([
    ChatMessage.deleteMany({ channelId: channel._id }),
    ChatRead.deleteMany({ channelId: channel._id }),
    DocumentFile.deleteMany({ _id: { $in: files.map((file) => file._id) } }),
  ])
  await channel.deleteOne()
  return { channelId: String(channel._id), userIds: people.map((person) => String(person._id)), files }
}

export function directKey(ids) {
  return [...new Set(ids.map(String))].sort().join(":")
}

export function escapeRegex(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}
