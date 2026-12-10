import express from "express"
import protect from "../middleware/auth.js"
import allowRoles from "../middleware/allowRoles.js"
import User from "../models/User.js"
import UserRequest from "../models/UserRequest.js"
import PPCSettings from "../models/PPCSettings.js"
import { logAudit, actorIdentity } from "../models/AuditLog.js"
import { notifyNewUserRequest, createNotif } from "../utils/notifHelper.js"
import {
  getRankStatus,
  applyRankTransition,
  checkAndRunWeeklyRankMaintenance,
  findNearestDistributor,
} from "../services/rankService.js"
import { hasMatchingRoleId } from "../utils/generateUserId.js"
import { extractSecurityTelemetry, buildUserTelemetrySet } from "../utils/securityTelemetry.js"

const router = express.Router()

/* ── GET /api/rank/status — Current user's rank, upgrade eligibility & weekly maintenance ── */
router.get("/status", protect, async (req, res) => {
  try {
    const status = await getRankStatus(req.user.id)
    res.json({ success: true, ...status })
  } catch (err) {
    console.error("Rank status error:", err)
    res.status(500).json({ success: false, message: err.message || "Failed to load rank status" })
  }
})

const inFlightRankUpgrade = new Set()

/* ── POST /api/rank/request-upgrade — Push upgrade request to Admin once single-order PPC threshold met ── */
router.post("/request-upgrade", protect, async (req, res) => {
  const uid = String(req.user.id)
  if (inFlightRankUpgrade.has(uid)) {
    return res.status(409).json({ success: false, message: "Upgrade request abhi process ho raha hai" })
  }
  inFlightRankUpgrade.add(uid)
  try {
    const user = await User.findById(req.user.id)
    if (!user || user.isDeleted) return res.status(404).json({ success: false, message: "User not found" })
    if (user.role === "admin" || user.role === "distributor") {
      return res.status(400).json({ success: false, message: "Aap already highest rank par hain." })
    }
    if (user.rankLocked) {
      return res.status(403).json({
        success: false,
        message: "Admin ne aapka rank fixed/lock kar rakha hai. Self-upgrade allowed nahi hai.",
      })
    }

    const status = await getRankStatus(user._id)
    if (!status.nextRole) {
      return res.status(400).json({ success: false, message: "Next rank available nahi hai." })
    }

    if (status.inCooldown) {
      return res.status(400).json({
        success: false,
        message: `Pichli upgrade request reject hui thi — ab aap ${status.cooldownDaysLeft} din baad (${new Date(status.cooldownUntil).toLocaleDateString("en-IN")}) dobara request bhej sakte hain.`,
      })
    }

    if (!status.eligibleForUpgrade) {
      return res.status(400).json({
        success: false,
        message: `${status.nextRoleLabel} ke liye ek confirmed order me kam se kam ${status.requiredOrderPPC} PPC chahiye (abhi best order: ${status.bestOrderPPC} PPC).`,
      })
    }

    if (status.pendingRequest) {
      return res.status(400).json({
        success: false,
        message: status.pendingRequest.approvalStage === "distributor_pending"
          ? "Aapki upgrade request abhi Distributor approval ke liye pending hai."
          : "Aapki upgrade request already Admin review me pending hai.",
      })
    }

    const { error: termsError, telemetry } = await extractSecurityTelemetry(req, { requireTerms: true })
    if (termsError) {
      return res.status(400).json({ success: false, message: termsError })
    }

    const telSet = buildUserTelemetrySet(telemetry)
    if (Object.keys(telSet).length > 0) {
      await User.findByIdAndUpdate(user._id, { $set: telSet })
    }

    // Two-stage flow: if an active Distributor sits upline, Stage 1 = distributor_pending -> Stage 2 = admin_pending
    const nearestDist = user.parentId ? await findNearestDistributor(user.parentId) : null
    const approvalStage = nearestDist ? "distributor_pending" : "admin_pending"

    const newReq = await UserRequest.create({
      type: "rank_upgrade",
      targetRole: status.nextRole,
      approvalStage,
      pendingDistributorId: nearestDist?._id || null,
      qualifyingOrderId: status.bestOrderId || null,
      qualifyingPPC: status.bestOrderPPC || 0,
      isReUpgrade: Boolean(status.isReUpgrade),
      requestedBy: user._id,
      requestedForId: user._id,
      name: user.fullName || user.name,
      email: user.email || "",
      phone: user.phone || "",
      status: "pending",
      securityTelemetry: telemetry,
    })

    try {
      if (nearestDist) {
        await createNotif(
          nearestDist._id,
          "general",
          `🏅 Upgrade Approval Needed: ${user.fullName || user.name} (${user.name}) ne ${status.nextRoleLabel} ke liye request bheji hai. Pehle aap approve/reject karein.`,
          { senderName: user.name, senderRole: user.role, targetPage: "dashboard" }
        )
      } else {
        const admins = await User.find({ role: { $in: ["admin", "semi_admin"] }, isDeleted: { $ne: true } }).select("_id").lean()
        await notifyNewUserRequest({
          request: newReq,
          requesterName: user.name,
          requesterRole: user.role,
          requesterId: user._id,
          adminIds: admins.map(a => a._id),
        })
      }
    } catch (ne) {
      console.warn("Rank upgrade notif error:", ne.message)
    }

    await logAudit({
      category: "rank",
      action: "rank_requested",
      summary: `${user.fullName || user.name} (${user.name}) ne ${status.nextRole} ke liye upgrade request bheji (${status.bestOrderPPC || 0} PPC order)`,
      status: "info",
      actorType: user.role,
      actorId: user._id,
      actorName: user.name,
      targetUserId: user._id,
      targetUserName: user.name,
      amountPPC: Number(status.bestOrderPPC || 0),
      refModel: "UserRequest",
      refId: newReq._id,
      meta: {
        deviceModel: telemetry.deviceModel,
        deviceLabel: telemetry.deviceLabel,
        locationLabel: telemetry.locationLabel,
        mapUrl: telemetry.mapUrl,
        clientIP: telemetry.clientIP,
        termsAcceptedAt: telemetry.termsAcceptedAt,
      },
      before: { role: user.role, systemId: user.name },
      after: { requestedRole: status.nextRole, approvalStage },
    })

    res.status(201).json({
      success: true,
      request: newReq,
      message: nearestDist
        ? `${status.nextRoleLabel} upgrade request pehle Distributor (${nearestDist.fullName || nearestDist.name}) ko bhej di gayi hai — approve hone ke baad Admin final approval karega!`
        : `${status.nextRoleLabel} upgrade request Admin ko bhej di gayi hai!`,
    })
  } catch (err) {
    console.error("Request upgrade error:", err)
    res.status(500).json({ success: false, message: err.message || "Upgrade request failed" })
  } finally {
    inFlightRankUpgrade.delete(uid)
  }
})

/* ── DISTRIBUTOR STAGE 1 APPROVAL QUEUE & DECISIONS ── */
router.get("/distributor-requests", protect, allowRoles("distributor"), async (req, res) => {
  try {
    const [requests, settings] = await Promise.all([
      UserRequest.find({
        type: "rank_upgrade",
        status: "pending",
        approvalStage: "distributor_pending",
        pendingDistributorId: req.user.id,
      })
        .populate("requestedBy", "name fullName role email phone")
        .populate("qualifyingOrderId", "total items createdAt")
        .sort({ createdAt: -1 })
        .lean(),
      PPCSettings.getSettings(),
    ])
    res.json({
      success: true,
      requests,
      cooldownDays: Number(settings?.rankRules?.rankCooldownDays ?? 7),
    })
  } catch (err) {
    res.status(500).json({ success: false, message: err.message })
  }
})

router.post("/distributor-approve/:id", protect, allowRoles("distributor"), async (req, res) => {
  const reqKey = `dist:${req.params.id}`
  if (inFlightRankUpgrade.has(reqKey)) {
    return res.status(409).json({ success: false, message: "Approval already in progress" })
  }
  inFlightRankUpgrade.add(reqKey)
  try {
    const reqDoc = await UserRequest.findById(req.params.id)
    if (!reqDoc || reqDoc.type !== "rank_upgrade") {
      return res.status(404).json({ success: false, message: "Upgrade request not found" })
    }
    if (reqDoc.status !== "pending" || reqDoc.approvalStage !== "distributor_pending") {
      return res.status(400).json({ success: false, message: `Request already ${reqDoc.approvalStage || reqDoc.status}` })
    }
    if (String(reqDoc.pendingDistributorId) !== String(req.user.id)) {
      return res.status(403).json({ success: false, message: "Ye request aapke network ke liye nahi hai" })
    }

    reqDoc.approvalStage = "admin_pending"
    reqDoc.distributorDecisionBy = req.user.id
    reqDoc.distributorApprovedAt = new Date()
    await reqDoc.save()

    try {
      const [admins, distDoc, requester] = await Promise.all([
        User.find({ role: { $in: ["admin", "semi_admin"] }, isDeleted: { $ne: true } }).select("_id").lean(),
        User.findById(req.user.id).select("name fullName").lean(),
        User.findById(reqDoc.requestedBy).select("name role").lean(),
      ])
      await notifyNewUserRequest({
        request: reqDoc,
        requesterName: requester?.name || reqDoc.name,
        requesterRole: requester?.role || "user",
        requesterId: reqDoc.requestedBy,
        adminIds: admins.map(a => a._id),
      })
      await createNotif(
        reqDoc.requestedBy,
        "general",
        `✅ Distributor (${distDoc?.fullName || distDoc?.name || req.user.name}) ne aapki upgrade request approve kar di hai — ab Admin final approval ke liye bhej di gayi hai!`,
        { senderName: req.user.name, senderRole: "distributor", targetPage: "ppc-wallet" }
      )
    } catch (ne) { console.warn("Dist approve notif err:", ne.message) }

    res.json({ success: true, message: "✅ Request approved aur Admin ke final approval ke liye bhej di gayi!", request: reqDoc })
  } catch (err) {
    res.status(500).json({ success: false, message: err.message })
  } finally {
    inFlightRankUpgrade.delete(reqKey)
  }
})

router.post("/distributor-reject/:id", protect, allowRoles("distributor"), async (req, res) => {
  const reqKey = `dist:${req.params.id}`
  if (inFlightRankUpgrade.has(reqKey)) {
    return res.status(409).json({ success: false, message: "Action already in progress" })
  }
  inFlightRankUpgrade.add(reqKey)
  try {
    const reqDoc = await UserRequest.findById(req.params.id)
    if (!reqDoc || reqDoc.type !== "rank_upgrade") {
      return res.status(404).json({ success: false, message: "Upgrade request not found" })
    }
    if (reqDoc.status !== "pending" || reqDoc.approvalStage !== "distributor_pending") {
      return res.status(400).json({ success: false, message: `Request already ${reqDoc.approvalStage || reqDoc.status}` })
    }
    if (String(reqDoc.pendingDistributorId) !== String(req.user.id)) {
      return res.status(403).json({ success: false, message: "Ye request aapke network ke liye nahi hai" })
    }

    const settings = await PPCSettings.getSettings()
    const cooldownDays = Math.max(1, Number(settings?.rankRules?.rankCooldownDays ?? 7))
    const now = new Date()
    const cooldownUntil = new Date(now.getTime() + cooldownDays * 24 * 60 * 60 * 1000)

    reqDoc.status = "rejected"
    reqDoc.approvalStage = "rejected"
    reqDoc.rejectedAt = now
    reqDoc.cooldownUntil = cooldownUntil
    reqDoc.distributorDecisionBy = req.user.id
    reqDoc.adminNote = String(req.body?.reason || "Rejected by Distributor").trim()
    await reqDoc.save()

    try {
      await createNotif(
        reqDoc.requestedBy,
        "rejected",
        `❌ Distributor ne aapki upgrade request reject kar di hai. Ab aap ${cooldownDays} din baad (${cooldownUntil.toLocaleDateString("en-IN")}) dobara request bhej sakte hain.`,
        { senderName: req.user.name, senderRole: "distributor", targetPage: "ppc-wallet" }
      )
    } catch (ne) { console.warn("Dist reject notif err:", ne.message) }

    res.json({ success: true, cooldownDays, cooldownUntil, message: `❌ Request rejected (${cooldownDays} din ka cooldown lagu ho gaya).` })
  } catch (err) {
    res.status(500).json({ success: false, message: err.message })
  } finally {
    inFlightRankUpgrade.delete(reqKey)
  }
})

/* ── POST /api/rank/admin/run-weekly-check — Admin manually triggers weekly maintenance check ── */
router.post("/admin/run-weekly-check", protect, allowRoles("admin", "semi_admin"), async (req, res) => {
  try {
    const result = await checkAndRunWeeklyRankMaintenance({ force: Boolean(req.body?.force) })
    const actor = actorIdentity(req.user)
    await logAudit({
      category: "rank",
      action: "weekly_rank_check_triggered",
      summary: `${actor.actorName} ran weekly rank check (checked: ${result?.checked || 0}, maintained: ${result?.maintained || 0}, demoted: ${result?.demoted || 0})`,
      status: "info",
      actorType: actor.actorType,
      actorId: actor.actorId,
      actorName: actor.actorName,
      meta: result,
    })
    res.json({ success: true, ...result })
  } catch (err) {
    console.error("Manual weekly check error:", err)
    res.status(500).json({ success: false, message: err.message })
  }
})

/* ── PUT /api/rank/admin/set-role/:id — Admin manually promotes/demotes single-ID rank ── */
router.put("/admin/set-role/:id", protect, allowRoles("admin", "semi_admin"), async (req, res) => {
  try {
    const { targetRole, rankLocked } = req.body
    if (!["user", "seller", "super_ds", "distributor"].includes(targetRole)) {
      return res.status(400).json({ success: false, message: "Invalid targetRole" })
    }

    const target = await User.findById(req.params.id)
    if (!target || target.isDeleted) return res.status(404).json({ success: false, message: "User not found" })
    if (["admin", "semi_admin", "vendor"].includes(target.role)) {
      return res.status(400).json({ success: false, message: `${target.role} role cannot be converted via rank conversion` })
    }

    if (rankLocked !== undefined) target.rankLocked = Boolean(rankLocked)

    const needsIdSync = !hasMatchingRoleId(target.name, targetRole)
    if (target.role === targetRole && !needsIdSync) {
      if (rankLocked !== undefined) await target.save()
      return res.json({ success: true, user: target, message: "Rank & lock status updated" })
    }

    const rankOrder = { user: 1, seller: 2, super_ds: 3, distributor: 4 }
    const isDowngrade = rankOrder[targetRole] < rankOrder[target.role]
    const prevRole = target.role
    const prevName = target.name
    await applyRankTransition(target, targetRole, { isDowngrade })

    const actor = actorIdentity(req.user)
    await logAudit({
      category: "rank",
      action: "admin_set_role",
      summary: `${actor.actorName} manually changed ${target.fullName || prevName} (${prevName} -> ${target.name}): ${prevRole} -> ${targetRole}${rankLocked !== undefined ? (target.rankLocked ? " [Locked]" : " [Unlocked]") : ""}`,
      status: "approved",
      actorType: actor.actorType,
      actorId: actor.actorId,
      actorName: actor.actorName,
      targetUserId: target._id,
      targetUserName: target.name,
      refModel: "User",
      refId: target._id,
      before: { role: prevRole, systemId: prevName },
      after: { role: targetRole, systemId: target.name, rankLocked: Boolean(target.rankLocked) },
    })

    // Clear any pending upgrade requests or prior rejection cooldowns when Admin directly updates rank
    await UserRequest.updateMany(
      { requestedBy: target._id, type: "rank_upgrade", status: "pending" },
      { $set: { status: "approved", approvalStage: "approved", approvedAt: new Date() } }
    )
    await UserRequest.updateMany(
      { requestedBy: target._id, type: "rank_upgrade", status: "rejected", cooldownUntil: { $gt: new Date() } },
      { $set: { cooldownUntil: null } }
    )

    try {
      await createNotif(
        target._id,
        "general",
        `🛡️ Admin ne aapki ID (${target.name}) ka rank "${targetRole === "seller" ? "Direct Seller (DS)" : targetRole}" par update kar diya hai.`,
        { senderName: actor.actorName, senderRole: actor.actorType, targetPage: "ppc-wallet" }
      )
    } catch (ne) { /* ignore notif fail */ }

    res.json({
      success: true,
      user: { _id: target._id, name: target.name, role: target.role, rankLocked: target.rankLocked, rankUpdatedAt: target.rankUpdatedAt },
      message: prevName !== target.name
        ? `Rank updated to ${targetRole} (ID: ${prevName} -> ${target.name})`
        : `Rank updated to ${targetRole} (ID: ${target.name})`,
    })
  } catch (err) {
    console.error("Admin set-role error:", err)
    res.status(500).json({ success: false, message: err.message })
  }
})

export default router
