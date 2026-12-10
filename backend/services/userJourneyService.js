import User from "../models/User.js"
import Order from "../models/Order.js"
import UserRequest from "../models/UserRequest.js"
import AuditLog from "../models/AuditLog.js"

const fmtRole = (r) => {
  const m = {
    admin: "Admin",
    semi_admin: "Semi-Admin",
    distributor: "Distributor",
    super_ds: "Super DS",
    seller: "DS (Seller)",
    digital_marketing: "Digital Marketing",
    vendor: "Vendor",
    user: "User",
  }
  return m[r] || r || "-"
}

const snapText = (obj) => {
  if (!obj || typeof obj !== "object") return ""
  return Object.entries(obj)
    .filter(([, v]) => v !== null && v !== undefined && v !== "")
    .map(([k, v]) => `${k}=${String(v)}`)
    .join(", ")
}

export const buildUserJourney = async (targetId) => {
  const user = await User.findById(targetId)
    .select(
      "name fullName email role phone address parentId createdAt updatedAt rankUpdatedAt " +
      "createdById createdByName createdByRole lastActiveDevice lastLoginIP lastLocation lastLocationMapUrl " +
      "termsAcceptedAt lastLoginDate isBlocked isDeleted isVendor rankLocked"
    )
    .populate("parentId", "name fullName role")
    .lean()

  if (!user) return null

  const [requests, audits, orders, parentLogs] = await Promise.all([
    UserRequest.find({
      $or: [
        { createdUserId: user._id },
        { requestedForId: user._id },
        { requestedBy: user._id, type: "rank_upgrade" },
      ],
    })
      .populate("requestedBy", "name fullName role")
      .populate("distributorDecisionBy", "name fullName role")
      .populate("qualifyingOrderId", "total createdAt")
      .sort({ createdAt: 1 })
      .lean(),
    AuditLog.find({ targetUserId: user._id }).sort({ createdAt: 1 }).limit(150).lean(),
    Order.find({
      $or: [{ userId: user._id }, { sellerId: user._id }, { onBehalfOfId: user._id }],
    })
      .populate("sellerId", "name fullName role")
      .populate("userId", "name fullName role")
      .sort({ createdAt: 1 })
      .limit(40)
      .lean(),
    AuditLog.find({ targetUserId: user._id, action: { $in: ["user_created_by_admin", "seller_created_by_admin", "user_created_from_request", "user_signup"] } })
      .sort({ createdAt: 1 })
      .limit(5)
      .lean(),
  ])

  const creationReq = requests.find((r) => r.type !== "rank_upgrade" && String(r.createdUserId || "") === String(user._id))
  const creationLog = parentLogs[0] || null

  let createdBy = {
    name: user.createdByName || creationLog?.actorName || creationReq?.requestedBy?.name || user.parentId?.name || "System / Admin",
    role: user.createdByRole || creationLog?.actorType || creationReq?.requestedBy?.role || user.parentId?.role || "system",
    via: creationReq
      ? creationReq.source === "referral_link"
        ? `Referral Link (${creationReq.referralCode || creationReq.requestedBy?.name}) -> Approved by ${creationReq.decidedByName || "Admin"}`
        : `Account Request -> Approved by ${creationReq.decidedByName || "Admin"}`
      : creationLog?.action === "user_signup"
        ? "Public Signup"
        : "Direct Create",
  }
  createdBy.label = `${createdBy.name} (${fmtRole(createdBy.role)}) - ${createdBy.via}`

  const items = []
  const seenAuditRef = new Set()

  // 1. Account Birth
  const birthTel = creationReq?.securityTelemetry || creationLog?.meta || null
  const hasRankUpgrades = requests.some((r) => r.type === "rank_upgrade")
  const initialRole = creationReq?.type || creationLog?.after?.role || (hasRankUpgrades ? "user" : user.role)
  const initialId = creationReq?.createdUserName || creationLog?.after?.systemId || (hasRankUpgrades ? "Initial User" : user.name)
  items.push({
    id: `birth_${user._id}`,
    timestamp: user.createdAt,
    before: "New Account",
    after: `${fmtRole(initialRole)} (${initialId})`,
    actor: `${createdBy.name} (${fmtRole(createdBy.role)})`,
    summary: `Account Created under ${user.createdByName || user.parentId?.name || "System"} as ${fmtRole(initialRole)}`,
    telemetry: birthTel,
    kind: "account",
  })

  // 2. Requests (creation / rank upgrades)
  for (const r of requests) {
    if (r.type !== "rank_upgrade" && String(r.createdUserId || "") === String(user._id)) {
      if (r._id) seenAuditRef.add(String(r._id))
      continue
    }
    const isRank = r.type === "rank_upgrade"
    items.push({
      id: `req_sub_${r._id}`,
      timestamp: r.createdAt,
      before: isRank ? "Eligible Order" : "Pending Form",
      after: isRank ? `Requested ${fmtRole(r.targetRole)} (${r.qualifyingPPC || 0} PPC)` : `Requested ${fmtRole(r.type)}`,
      actor: r.requestedBy?.name || user.name,
      summary: isRank
        ? `Rank Upgrade Request: -> ${fmtRole(r.targetRole)} (${r.qualifyingPPC || 0} PPC)`
        : `${fmtRole(r.type)} Request Submitted`,
      telemetry: r.securityTelemetry || null,
      kind: "rank",
    })
    if (r.distributorApprovedAt) {
      items.push({
        id: `req_dist_${r._id}`,
        timestamp: r.distributorApprovedAt,
        before: "distributor_pending",
        after: "admin_pending",
        actor: r.distributorDecisionBy?.name || "Distributor",
        summary: `Stage 1 Distributor Approved -> ${fmtRole(r.targetRole)}`,
        telemetry: null,
        kind: "rank",
      })
    }
    if (r.status === "approved" && (r.approvedAt || r.updatedAt)) {
      seenAuditRef.add(String(r._id))
      items.push({
        id: `req_ok_${r._id}`,
        timestamp: r.approvedAt || r.updatedAt,
        before: isRank ? "Pending Upgrade" : r.type,
        after: `${fmtRole(r.targetRole || r.type)} (${r.createdUserName || user.name})`,
        actor: `${r.decidedByName || "Admin"} (${fmtRole(r.decidedByRole || "admin")})`,
        summary: `Final Approved -> ${fmtRole(r.targetRole || r.type)}`,
        telemetry: r.securityTelemetry || null,
        kind: "rank",
      })
    } else if (r.status === "rejected" && (r.rejectedAt || r.updatedAt)) {
      items.push({
        id: `req_no_${r._id}`,
        timestamp: r.rejectedAt || r.updatedAt,
        before: "Pending Upgrade",
        after: `Rejected (${r.adminNote || "-"})`,
        actor: `${r.decidedByName || "Admin"} (${fmtRole(r.decidedByRole || "admin")})`,
        summary: `Request Rejected`,
        telemetry: null,
        kind: "rank",
      })
    }
  }

  // 3. AuditLogs (parent routes, admin rank sets, permission changes, DM routing, DB/AI alerts)
  for (const a of audits) {
    if (a.refModel === "UserRequest" && a.refId && seenAuditRef.has(String(a.refId))) continue
    if (["user_signup", "user_created_by_admin", "seller_created_by_admin", "user_created_from_request", "rank_requested"].includes(a.action)) continue
    items.push({
      id: `aud_${a._id}`,
      timestamp: a.createdAt,
      before: snapText(a.before) || "-",
      after: snapText(a.after) || a.status,
      actor: `${a.actorName || "System"} (${fmtRole(a.actorType)})`,
      summary: a.summary,
      telemetry: a.meta?.deviceLabel || a.meta?.locationLabel || a.meta?.clientIP ? a.meta : null,
      kind: a.isSuspicious ? "alert" : a.category || "audit",
    })
  }

  // 4. Orders
  for (const o of orders) {
    const shortId = `#${String(o._id).slice(-6)}`
    items.push({
      id: `ord_${o._id}`,
      timestamp: o.createdAt,
      before: `Order ${shortId}`,
      after: `${o.status.toUpperCase()} (Rs.${Number(o.total || 0).toLocaleString("en-IN")})`,
      actor: o.placedByName || o.userId?.name || o.sellerId?.name || user.name,
      summary: `Order ${shortId} Rs.${Number(o.total || 0).toLocaleString("en-IN")} | Seller: ${o.sellerId?.name || "-"}`,
      telemetry: o.securityTelemetry || null,
      kind: "order",
    })
  }

  items.sort((a, b) => new Date(a.timestamp || 0) - new Date(b.timestamp || 0))

  return {
    user,
    createdBy,
    journey: items,
  }
}
