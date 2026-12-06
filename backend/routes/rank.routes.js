import express from "express"
import protect from "../middleware/auth.js"
import allowRoles from "../middleware/allowRoles.js"
import User from "../models/User.js"
import UserRequest from "../models/UserRequest.js"
import { notifyNewUserRequest, createNotif } from "../utils/notifHelper.js"
import {
  getRankStatus,
  applyRankTransition,
  checkAndRunWeeklyRankMaintenance,
} from "../services/rankService.js"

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

    if (!status.eligibleForUpgrade) {
      return res.status(400).json({
        success: false,
        message: `${status.nextRoleLabel} ke liye ek confirmed order me kam se kam ${status.requiredOrderPPC} PPC chahiye (abhi best order: ${status.bestOrderPPC} PPC).`,
      })
    }

    if (status.pendingRequest) {
      return res.status(400).json({
        success: false,
        message: "Aapki upgrade request already Admin review me pending hai.",
      })
    }

    const newReq = await UserRequest.create({
      type: "rank_upgrade",
      targetRole: status.nextRole,
      qualifyingOrderId: status.bestOrderId || null,
      qualifyingPPC: status.bestOrderPPC || 0,
      isReUpgrade: Boolean(status.isReUpgrade),
      requestedBy: user._id,
      requestedForId: user._id,
      name: user.fullName || user.name,
      email: user.email || "",
      phone: user.phone || "",
      status: "pending",
    })

    try {
      const admins = await User.find({ role: "admin", isDeleted: { $ne: true } }).select("_id").lean()
      await notifyNewUserRequest({
        request: newReq,
        requesterName: user.name,
        requesterRole: user.role,
        requesterId: user._id,
        adminIds: admins.map(a => a._id),
      })
    } catch (ne) {
      console.warn("Rank upgrade notif error:", ne.message)
    }

    res.status(201).json({
      success: true,
      request: newReq,
      message: `${status.nextRoleLabel} upgrade request Admin ko bhej di gayi hai!`,
    })
  } catch (err) {
    console.error("Request upgrade error:", err)
    res.status(500).json({ success: false, message: err.message || "Upgrade request failed" })
  } finally {
    inFlightRankUpgrade.delete(uid)
  }
})

/* ── POST /api/rank/admin/run-weekly-check — Admin manually triggers weekly maintenance check ── */
router.post("/admin/run-weekly-check", protect, allowRoles("admin"), async (req, res) => {
  try {
    const result = await checkAndRunWeeklyRankMaintenance({ force: Boolean(req.body?.force) })
    res.json({ success: true, ...result })
  } catch (err) {
    console.error("Manual weekly check error:", err)
    res.status(500).json({ success: false, message: err.message })
  }
})

/* ── PUT /api/rank/admin/set-role/:id — Admin manually promotes/demotes single-ID rank ── */
router.put("/admin/set-role/:id", protect, allowRoles("admin"), async (req, res) => {
  try {
    const { targetRole, rankLocked } = req.body
    if (!["user", "seller", "super_ds", "distributor"].includes(targetRole)) {
      return res.status(400).json({ success: false, message: "Invalid targetRole" })
    }

    const target = await User.findById(req.params.id)
    if (!target || target.isDeleted) return res.status(404).json({ success: false, message: "User not found" })
    if (target.role === "admin") return res.status(400).json({ success: false, message: "Admin rank cannot be changed" })

    if (rankLocked !== undefined) target.rankLocked = Boolean(rankLocked)

    if (target.role === targetRole) {
      if (rankLocked !== undefined) await target.save()
      return res.json({ success: true, user: target, message: "Rank & lock status updated" })
    }

    const rankOrder = { user: 1, seller: 2, super_ds: 3, distributor: 4 }
    const isDowngrade = rankOrder[targetRole] < rankOrder[target.role]
    await applyRankTransition(target, targetRole, { isDowngrade })

    try {
      await createNotif(
        target._id,
        "general",
        `🛡️ Admin ne aapki ID (${target.name}) ka rank "${targetRole === "seller" ? "Direct Seller (DS)" : targetRole}" par update kar diya hai.`,
        { senderName: "Admin", senderRole: "admin", targetPage: "ppc-wallet" }
      )
    } catch (ne) { /* ignore notif fail */ }

    res.json({
      success: true,
      user: { _id: target._id, name: target.name, role: target.role, rankLocked: target.rankLocked, rankUpdatedAt: target.rankUpdatedAt },
      message: `Rank updated to ${targetRole} (ID ${target.name} preserved)`,
    })
  } catch (err) {
    console.error("Admin set-role error:", err)
    res.status(500).json({ success: false, message: err.message })
  }
})

export default router
