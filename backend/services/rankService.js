import User from "../models/User.js"
import Order from "../models/Order.js"
import Product from "../models/Product.js"
import Commission from "../commission/commission.model.js"
import PPCSettings from "../models/PPCSettings.js"
import UserRequest from "../models/UserRequest.js"
import { createNotif } from "../utils/notifHelper.js"
import { generateUserId, hasMatchingRoleId } from "../utils/generateUserId.js"
import { provisionMailbox } from "./mailServerClient.js"
import { logAudit } from "../models/AuditLog.js"

const WEEK_MS = 7 * 24 * 60 * 60 * 1000

const NEXT_RANK = {
  user: "seller",
  seller: "super_ds",
  super_ds: "distributor",
  distributor: null,
}

const RANK_LABELS = {
  user: "User (Customer)",
  seller: "Direct Seller (DS)",
  super_ds: "Super DS",
  distributor: "Distributor",
}

/* ── Load productId -> ppcReward map once ── */
export const buildProductPPCMap = async () => {
  const products = await Product.find({}).select("_id ppcReward").lean()
  return new Map(products.map(p => [String(p._id), Number(p.ppcReward ?? 1)]))
}

/* ── Calculate total PPC of a single order ── */
export const calculateOrderPPC = (order, productPPCMap = null) => {
  if (!order || !Array.isArray(order.items) || order.items.length === 0) return 0
  let total = 0
  for (const item of order.items) {
    const pid = item.productId || item._id || item.product
    const qty = Math.max(1, Number(item.qty || item.quantity || 1))
    const unitPPC = (productPPCMap && pid && productPPCMap.has(String(pid)))
      ? productPPCMap.get(String(pid))
      : Number(item.ppcReward ?? 1)
    total += Math.max(0, Number(unitPPC || 0)) * qty
  }
  return Math.round(total * 100) / 100
}

/* ── Determine next upgrade requirement & whether re-upgrade applies ── */
export const getUpgradeRequirement = (user, settings) => {
  const rules = settings?.rankRules || {}
  const nextRole = NEXT_RANK[user?.role] || null
  if (!nextRole) return { nextRole: null, requiredOrderPPC: 0, isReUpgrade: false }

  if (nextRole === "seller") {
    return {
      nextRole: "seller",
      requiredOrderPPC: Number(rules.dsUpgradeOrderPPC ?? 10),
      isReUpgrade: false,
    }
  }

  if (nextRole === "super_ds") {
    const isReUpgrade = Boolean(user.wasDowngradedFromSuperDS || user.downgradedFrom === "super_ds")
    const normalReq = Number(rules.superDsUpgradeOrderPPC ?? 100)
    const reReq = Number(rules.reUpgradeSuperDSPPC ?? 150)
    return {
      nextRole: "super_ds",
      requiredOrderPPC: isReUpgrade ? reReq : normalReq,
      isReUpgrade,
    }
  }

  if (nextRole === "distributor") {
    const isReUpgrade = Boolean(user.wasDowngradedFromDistributor || user.downgradedFrom === "distributor")
    const normalReq = Number(rules.distributorUpgradeOrderPPC ?? 1000)
    const reReq = Number(rules.reUpgradeDistributorPPC ?? 1500)
    return {
      nextRole: "distributor",
      requiredOrderPPC: isReUpgrade ? reReq : normalReq,
      isReUpgrade,
    }
  }

  return { nextRole: null, requiredOrderPPC: 0, isReUpgrade: false }
}

/* ── Compute weekly PPC achieved in [windowStart, windowEnd] ── */
export const getWeeklyAchievedPPC = async (user, windowStart, windowEnd, productPPCMap = null) => {
  const uid = user._id
  const comms = await Commission.find({
    toUser: uid,
    commissionType: "ppc",
    status: { $ne: "rejected" },
    createdAt: { $gte: windowStart, $lte: windowEnd },
  }).select("ppcCount").lean()

  const commPPC = comms.reduce((sum, c) => sum + Number(c.ppcCount || 0), 0)

  // Also check own direct confirmed orders in case no upline/downline commission existed
  const ownOrders = await Order.find({
    status: "confirmed",
    createdAt: { $gte: windowStart, $lte: windowEnd },
    $or: [{ sellerId: uid, userId: null }, { onBehalfOfId: uid }],
  }).select("items").lean()

  let ownOrderPPC = 0
  if (ownOrders.length > 0) {
    const pMap = productPPCMap || (await buildProductPPCMap())
    for (const o of ownOrders) ownOrderPPC += calculateOrderPPC(o, pMap)
  }

  return Math.round(Math.max(commPPC, ownOrderPPC) * 100) / 100
}

/* ── Walk up parent chain to find nearest active Distributor (stops at admin) ── */
export const findNearestDistributor = async (startParentId, visited = new Set()) => {
  let curId = startParentId
  while (curId && !visited.has(String(curId))) {
    visited.add(String(curId))
    const p = await User.findById(curId).select("_id name fullName role parentId isDeleted isBlocked").lean()
    if (!p || p.isDeleted) return null
    if (p.role === "admin") return null
    if (p.role === "distributor") return p.isBlocked ? null : p
    curId = p.parentId
  }
  return null
}

/* ── Build complete rank, upgrade & weekly maintenance status for a user ── */
export const getRankStatus = async (userId) => {
  const user = await User.findById(userId).select(
    "_id name fullName role parentId rankLocked rankUpdatedAt lastWeeklyCheckAt downgradedFrom downgradedAt wasDowngradedFromDistributor wasDowngradedFromSuperDS"
  )
  if (!user) throw new Error("User not found")
  const rankLocked = Boolean(user.rankLocked)

  const settings = await PPCSettings.getSettings()
  const rules = settings?.rankRules || {}
  const pMap = await buildProductPPCMap()

  const { nextRole, requiredOrderPPC, isReUpgrade } = getUpgradeRequirement(user, settings)

  // Only confirmed orders placed AFTER the user's last downgrade or rank promotion count
  const sinceDate = user.downgradedAt || user.rankUpdatedAt || new Date(0)
  const ownOrderFilter = user.role === "user"
    ? { $or: [{ userId: user._id }, { onBehalfOfId: user._id }, { placedById: user._id, userId: null }] }
    : { $or: [{ sellerId: user._id, userId: null }, { onBehalfOfId: user._id }] }

  const candidateOrders = nextRole
    ? await Order.find({
        status: "confirmed",
        createdAt: { $gte: sinceDate },
        ...ownOrderFilter,
      }).select("_id items total createdAt").sort({ createdAt: -1 }).lean()
    : []

  let bestOrderId = null
  let bestOrderPPC = 0
  let qualifyingOrderId = null
  let qualifyingOrderPPC = 0

  for (const ord of candidateOrders) {
    const ppc = calculateOrderPPC(ord, pMap)
    if (ppc > bestOrderPPC) {
      bestOrderPPC = ppc
      bestOrderId = ord._id
    }
    if (!qualifyingOrderId && requiredOrderPPC > 0 && ppc >= requiredOrderPPC) {
      qualifyingOrderId = ord._id
      qualifyingOrderPPC = ppc
    }
  }

  const pendingRequest = nextRole
    ? await UserRequest.findOne({
        requestedBy: user._id,
        type: "rank_upgrade",
        targetRole: nextRole,
        status: "pending",
      }).select("_id status approvalStage pendingDistributorId distributorApprovedAt targetRole qualifyingPPC createdAt").lean()
    : null

  const now = new Date()
  const activeCooldownReq = nextRole
    ? await UserRequest.findOne({
        requestedBy: user._id,
        type: "rank_upgrade",
        status: "rejected",
        cooldownUntil: { $gt: now },
      }).select("_id targetRole rejectedAt cooldownUntil adminNote").sort({ cooldownUntil: -1 }).lean()
    : null

  const inCooldown = Boolean(activeCooldownReq?.cooldownUntil && new Date(activeCooldownReq.cooldownUntil) > now)
  const cooldownDaysLeft = inCooldown
    ? Math.max(1, Math.ceil((new Date(activeCooldownReq.cooldownUntil).getTime() - now.getTime()) / (24 * 60 * 60 * 1000)))
    : 0

  const eligibleForUpgrade = Boolean(!rankLocked && !inCooldown && nextRole && (requiredOrderPPC === 0 || qualifyingOrderId))
  const nearestDist = (nextRole && user.parentId) ? await findNearestDistributor(user.parentId) : null

  // Weekly maintenance status for super_ds and distributor
  let weeklyMaintenance = null
  if (user.role === "super_ds" || user.role === "distributor") {
    const now = new Date()
    const windowStart = user.lastWeeklyCheckAt || user.rankUpdatedAt || now
    const windowEndsAt = new Date(new Date(windowStart).getTime() + WEEK_MS)
    const daysLeft = Math.max(0, Math.ceil((windowEndsAt.getTime() - now.getTime()) / (24 * 60 * 60 * 1000)))
    const requiredWeeklyPPC = user.role === "distributor"
      ? Number(rules.weeklyMaintainDistributorPPC ?? 500)
      : Number(rules.weeklyMaintainSuperDSPPC ?? 50)
    const achievedPPC = await getWeeklyAchievedPPC(user, windowStart, now, pMap)

    weeklyMaintenance = {
      enabled: rules.weeklyMaintainEnabled !== false,
      requiredPPC: requiredWeeklyPPC,
      achievedPPC,
      met: achievedPPC >= requiredWeeklyPPC,
      windowStart,
      windowEndsAt,
      daysLeft,
      demoteToRole: user.role === "distributor" ? "super_ds" : "seller",
      demoteToLabel: user.role === "distributor" ? RANK_LABELS.super_ds : RANK_LABELS.seller,
    }
  }

  return {
    userId: user._id,
    systemId: user.name,
    currentRole: user.role,
    currentRoleLabel: RANK_LABELS[user.role] || user.role,
    rankLocked,
    nextRole,
    nextRoleLabel: nextRole ? RANK_LABELS[nextRole] : null,
    requiredOrderPPC,
    isReUpgrade,
    bestOrderId: qualifyingOrderId || bestOrderId,
    bestOrderPPC: qualifyingOrderId ? qualifyingOrderPPC : bestOrderPPC,
    eligibleForUpgrade,
    pendingRequest,
    inCooldown,
    cooldownUntil: activeCooldownReq?.cooldownUntil || null,
    cooldownDaysLeft,
    cooldownReason: activeCooldownReq?.adminNote || "",
    rankCooldownDays: Number(rules.rankCooldownDays ?? 7),
    requiresDistributorApproval: Boolean(nearestDist),
    nearestDistributor: nearestDist ? { _id: nearestDist._id, name: nearestDist.name, fullName: nearestDist.fullName } : null,
    wasDowngradedFromDistributor: Boolean(user.wasDowngradedFromDistributor),
    wasDowngradedFromSuperDS: Boolean(user.wasDowngradedFromSuperDS),
    downgradedAt: user.downgradedAt,
    rankUpdatedAt: user.rankUpdatedAt,
    weeklyMaintenance,
  }
}

/* ── Apply rank change on Single User ID (keeps user.name & wallets intact) ── */
export const applyRankTransition = async (user, targetRole, { isDowngrade = false } = {}) => {
  const prevRole = user.role
  const now = new Date()
  const oldName = user.name
  const shouldRename = prevRole !== targetRole || !hasMatchingRoleId(oldName, targetRole)

  let newName = oldName
  if (shouldRename && ["user", "seller", "super_ds", "distributor", "digital_marketing"].includes(targetRole)) {
    let parentName = null
    if (user.parentId) {
      const parent = await User.findById(user.parentId).select("name role").lean()
      if (parent && !["admin", "semi_admin", "digital_marketing"].includes(parent.role)) parentName = parent.name
    }
    newName = await generateUserId(targetRole, User, parentName)
  }

  user.role = targetRole
  user.name = newName
  user.rankUpdatedAt = now
  user.lastWeeklyCheckAt = now

  if (isDowngrade) {
    user.downgradedFrom = prevRole === "distributor" || prevRole === "super_ds" ? prevRole : null
    user.downgradedAt = now
    if (prevRole === "distributor") user.wasDowngradedFromDistributor = true
    if (prevRole === "super_ds") user.wasDowngradedFromSuperDS = true
  } else {
    // Promoted back to or above previous tier
    user.downgradedFrom = null
    if (targetRole === "super_ds") user.wasDowngradedFromSuperDS = false
    if (targetRole === "distributor") user.wasDowngradedFromDistributor = false
  }

  await user.save()

  if (newName !== oldName) {
    try {
      const withPass = await User.findById(user._id).select("+password").lean()
      if (withPass?.password) {
        await provisionMailbox({ identifier: newName, passwordHash: withPass.password })
      }
    } catch (mailErr) {
      console.warn("[RankTransition] Mailbox sync notice:", mailErr.message)
    }
    console.log(`\u{1F194} [RankTransition] ${oldName} -> ${newName} (${prevRole} -> ${targetRole})`)
  }
  return user
}

/* ── Periodic & Manual Weekly Rank Maintenance Checker ── */
export const checkAndRunWeeklyRankMaintenance = async ({ force = false } = {}) => {
  const settings = await PPCSettings.getSettings()
  const rules = settings?.rankRules || {}

  if (!force && rules.weeklyMaintainEnabled === false) {
    return { skipped: true, reason: "Weekly maintenance disabled in settings", checked: 0, demoted: 0, maintained: 0 }
  }

  const now = new Date()
  const pMap = await buildProductPPCMap()

  const candidates = await User.find({
    role: { $in: ["distributor", "super_ds"] },
    rankLocked: { $ne: true },
    isDeleted: { $ne: true },
    isBlocked: { $ne: true },
  })

  let checked = 0
  let demoted = 0
  let maintained = 0
  const details = []

  for (const user of candidates) {
    // Initialize anchor cleanly for pre-existing accounts so they receive a fair 7-day cycle first
    if (!user.lastWeeklyCheckAt && !user.rankUpdatedAt) {
      user.rankUpdatedAt = now
      user.lastWeeklyCheckAt = now
      await user.save()
      if (!force) continue
    }

    const windowStart = user.lastWeeklyCheckAt || user.rankUpdatedAt || now
    const elapsedMs = now.getTime() - new Date(windowStart).getTime()

    if (!force && elapsedMs < WEEK_MS) {
      continue
    }

    checked++
    const requiredPPC = user.role === "distributor"
      ? Number(rules.weeklyMaintainDistributorPPC ?? 500)
      : Number(rules.weeklyMaintainSuperDSPPC ?? 50)

    const evalStart = force && elapsedMs < WEEK_MS
      ? new Date(now.getTime() - WEEK_MS)
      : windowStart

    const achievedPPC = await getWeeklyAchievedPPC(user, evalStart, now, pMap)

    if (achievedPPC < requiredPPC) {
      const prevRole = user.role
      const newRole = prevRole === "distributor" ? "super_ds" : "seller"
      const reUpgradeReq = newRole === "super_ds"
        ? Number(rules.reUpgradeDistributorPPC ?? 1500)
        : Number(rules.reUpgradeSuperDSPPC ?? 150)

      await applyRankTransition(user, newRole, { isDowngrade: true })
      demoted++
      details.push({ name: user.name, action: "demoted", from: prevRole, to: newRole, achievedPPC, requiredPPC })
      await logAudit({
        category: "rank",
        action: "weekly_demotion",
        summary: `Weekly Target Missed (${achievedPPC}/${requiredPPC} PPC): ${user.fullName || user.name} (${user.name}) demoted ${prevRole} -> ${newRole}`,
        status: "info",
        actorType: "system",
        actorName: "Weekly Maintenance",
        targetUserId: user._id,
        targetUserName: user.name,
        amountPPC: achievedPPC,
        refModel: "User",
        refId: user._id,
        before: { role: prevRole },
        after: { role: newRole, systemId: user.name, reUpgradeReq },
      })

      try {
        await createNotif(
          user._id,
          "general",
          `⚠️ Weekly Target Missed (${achievedPPC}/${requiredPPC} PPC): Aapki ID ${user.name} ko ${RANK_LABELS[prevRole]} se ${RANK_LABELS[newRole]} par downgrade kar diya gaya hai. Wapas ${RANK_LABELS[prevRole]} banne ke liye ek order me ${reUpgradeReq} PPC karna hoga.`,
          { senderName: "Rank System", senderRole: "system", targetPage: "ppc-wallet" }
        )
      } catch (ne) {
        console.warn("[RankMaintenance] Notif err:", ne.message)
      }
    } else {
      user.lastWeeklyCheckAt = now
      await user.save()
      maintained++
      details.push({ name: user.name, action: "maintained", role: user.role, achievedPPC, requiredPPC })
    }
  }

  console.log(`📆 [WeeklyRankMaintenance] checked=${checked} demoted=${demoted} maintained=${maintained}`)
  return { checked, demoted, maintained, details }
}
