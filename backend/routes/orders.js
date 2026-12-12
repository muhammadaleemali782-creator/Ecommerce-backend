import express from "express"
import mongoose from "mongoose"
import protect from "../middleware/auth.js"
import allowRoles from "../middleware/allowRoles.js"
import Order from "../models/Order.js"
import User from "../models/User.js"
import Product from "../models/Product.js"
import PPCSettings from "../models/PPCSettings.js"
import Commission from "../commission/commission.model.js"
import { createPPCCommissionFromOrder, resolveProductDRP, sanitizeOrderItemsForRole } from "../commission/ppcCommission.controller.js"
import {
  notifyNewOrder,
  notifyDistApproved,
  notifyConfirmed,
  notifyRejected,
} from "../utils/notifHelper.js"
import { logAudit, actorIdentity } from "../models/AuditLog.js"
import { isNonSellingRole, extractSecurityTelemetry, buildUserTelemetrySet } from "../utils/securityTelemetry.js"

const router = express.Router()

/* helper: nearest distributor */
const findDistributorId = async (userDoc) => {
  if (!userDoc) return null
  if (userDoc.role === "distributor") return userDoc._id
  if (!userDoc.parentId) return null
  const parent = await User.findById(userDoc.parentId).select("role parentId isDeleted")
  if (!parent || parent.isDeleted) return null
  return findDistributorId(parent)
}

/* helper: walk up tree to nearest DS (seller) or Super DS */
const findNearestSeller = async (userId, visited = new Set()) => {
  if (!userId || visited.has(String(userId))) return null
  visited.add(String(userId))
  const user = await User.findById(userId).select("_id role parentId isDeleted")
  if (!user || user.isDeleted) return null
  if (user.role === "seller" || user.role === "super_ds") return user
  if (isNonSellingRole(user.role)) return null
  return findNearestSeller(user.parentId, visited)
}

/* ── Helper: trigger PPC + Sales after admin final confirm ── */
const triggerFinalConfirm = async (order) => {
  // PPC distribute
  try { await createPPCCommissionFromOrder(order) }
  catch(e) { console.error("PPC err:", e.message) }

  // Seller sales update (atomic $inc prevents lost updates under concurrency)
  try {
    const sellerId = order.sellerId?._id || order.sellerId
    if (sellerId) {
      await User.findByIdAndUpdate(sellerId, { $inc: { sales: order.total || 0 } })
    }
  } catch(e) { console.error("Sales err:", e.message) }
}

/* ═══════════════════════════════════════════════
   POST /orders — Order create karo
═══════════════════════════════════════════════ */
router.post("/", protect, async (req, res) => {
  try {
    if (!req.user?.id) return res.status(401).json({ msg: "Unauthorized" })
    const me = await User.findById(req.user.id)
    if (!me) return res.status(404).json({ msg: "User not found" })

    if (me.role === "digital_marketing") {
      return res.status(403).json({
        msg: "Digital Marketing account ko order lagane ka access nahi hai — sirf users ko assign/route kar sakte ho."
      })
    }

    if (me.role === "vendor") {
      return res.status(403).json({
        msg: "Vendor account se naya order nahi laga sakte — aap sirf apne products ke incoming orders approve/reject kar sakte ho."
      })
    }

    const { onBehalfOfId: rawBehalfId, securityTelemetry: _ignoredTel, termsAccepted: _ignoredTerms, termsAcceptedAt: _ignoredTermsAt, ...orderBody } = req.body
    let behalfUser = null
    if (rawBehalfId) behalfUser = await User.findById(rawBehalfId).select("name role")

    if (behalfUser && isNonSellingRole(behalfUser.role)) {
      return res.status(403).json({
        msg: `"${behalfUser.role}" account ke liye order nahi lagaya ja sakta.`,
        message: `"${behalfUser.role}" account ke liye order nahi lagaya ja sakta.`,
      })
    }

    const { error: termsError, telemetry: orderTelemetry } = await extractSecurityTelemetry(req, { requireTerms: true })
    if (termsError) {
      return res.status(400).json({ msg: termsError, message: termsError })
    }

    // ✅ BLOCK: Distributor apne liye order nahi laga sakta (bina selection ke)
    if (me.role === "distributor" && !behalfUser) {
      return res.status(403).json({
        msg: "Distributor apne liye order nahi laga sakta — kisi seller ya user ko select karo."
      })
    }

    // ✅ BLOCK: Distributor kisi doosre distributor ke liye order nahi laga sakta
    if (me.role === "distributor" && behalfUser && behalfUser.role === "distributor") {
      return res.status(403).json({
        msg: "Distributor ke liye order nahi lagaya ja sakta — sirf seller ya user ke liye laga sakte hain."
      })
    }

    let sellerId = me._id
    let userId   = null

    if (me.role === "user") {
      userId = me._id
      const nearestSeller = await findNearestSeller(me.parentId)
      sellerId = nearestSeller ? nearestSeller._id : me._id
    } else if (behalfUser) {
      // ✅ FIX: Behalf order — sellerId aur userId behalfUser ke role se decide karo
      if (behalfUser.role === "user") {
        // Distributor/seller ne USER ki taraf se order lagaya
        userId   = behalfUser._id
        // behalfUser (user) ke upar wala nearest seller = sellerId
        const behalfUserFull = await User.findById(behalfUser._id).select("parentId")
        const nearestSeller = await findNearestSeller(behalfUserFull?.parentId)
        sellerId = nearestSeller?._id || behalfUser._id
      } else if (behalfUser.role === "seller" || behalfUser.role === "super_ds") {
        // Distributor / Super DS ne SELLER ya Super DS ki taraf se order lagaya
        userId   = null          // koi user nahi — direct seller/super_ds order hai
        sellerId = behalfUser._id  // behalfUser khud seller/super_ds hai
      } else {
        // Fallback
        userId   = behalfUser._id
        sellerId = me._id
      }
    }

    const nearestDistId = await findDistributorId(me)

    const behalfFields = behalfUser ? {
      onBehalfOfId: behalfUser._id, onBehalfOfName: behalfUser.name, onBehalfOfRole: behalfUser.role,
      placedById: me._id, placedByName: me.name, placedByRole: me.role,
    } : { placedById: me._id, placedByName: me.name, placedByRole: me.role }

    // ── Server-verified item pricing, per-product DRP & DS/Super DS Customer Discount ──
    const canGiveDiscount = ["seller", "super_ds"].includes(me.role)
    const rawItems = Array.isArray(orderBody.items) ? orderBody.items : []
    let sanitizedItems = rawItems
    let subtotal = Number(orderBody.total || 0)
    let discountTotal = 0
    let drpGrossTotal = 0
    let drpNetTotal = 0
    let orderVendorIds = []

    if (rawItems.length > 0) {
      const pids = rawItems.map(i => i.productId || i._id || i.product).filter(Boolean)
      const [dbProds, ppcSettings] = await Promise.all([
        pids.length ? Product.find({ _id: { $in: pids } }).select("price ppcReward drpType drpValue title vendorId").lean() : [],
        PPCSettings.getSettings(),
      ])
      const prodMap = new Map(dbProds.map(p => [String(p._id), p]))

      for (const p of dbProds) {
        if (p?.vendorId && String(p.vendorId) === String(me._id)) {
          return res.status(400).json({ msg: "Aap apna hi vendor product khud order nahi kar sakte." })
        }
      }
      orderVendorIds = [...new Set(dbProds.map(p => p?.vendorId).filter(Boolean).map(String))]

      subtotal = 0
      sanitizedItems = rawItems.map((it) => {
        const pid = it.productId || it._id || it.product
        const prod = pid ? prodMap.get(String(pid)) : null
        const qty = Math.max(1, Number(it.qty || it.quantity || 1))
        const unitPrice = prod ? Number(prod.price) : Math.max(0, Number(it.price || 0))
        const lineSubtotal = Math.round(unitPrice * qty * 100) / 100
        const { rawRupees } = resolveProductDRP({ ...(prod || {}), price: unitPrice }, ppcSettings)
        const lineDrpGross = Math.round(rawRupees * qty * 100) / 100
        const requestedDisc = canGiveDiscount ? Math.max(0, Number(it.sellerDiscount || it.discount || 0)) : 0
        const lineDiscount = Math.round(Math.min(requestedDisc, lineDrpGross, lineSubtotal) * 100) / 100
        const lineDrpNet = Math.max(0, Math.round((lineDrpGross - lineDiscount) * 100) / 100)
        const lineTotal = Math.max(0, Math.round((lineSubtotal - lineDiscount) * 100) / 100)

        subtotal += lineSubtotal
        discountTotal += lineDiscount
        drpGrossTotal += lineDrpGross
        drpNetTotal += lineDrpNet

        return {
          ...it,
          productId: pid || it.productId,
          productName: it.productName || prod?.title || it.title || it.name,
          price: unitPrice,
          qty,
          subtotal: lineSubtotal,
          sellerDiscount: lineDiscount,
          drpGross: lineDrpGross,
          drpNet: lineDrpNet,
          total: lineTotal,
        }
      })
      subtotal = Math.round(subtotal * 100) / 100
      discountTotal = Math.round(discountTotal * 100) / 100
      drpGrossTotal = Math.round(drpGrossTotal * 100) / 100
      drpNetTotal = Math.round(drpNetTotal * 100) / 100
    }

    const finalOrderTotal = Math.max(0, Math.round((subtotal - discountTotal) * 100) / 100)

    const order = await Order.create({
      sellerId, userId,
      nearestSellerId: null,
      distributorId:   nearestDistId || null,
      vendorIds:              orderVendorIds,
      requiresVendorApproval: orderVendorIds.length > 0,
      status:          "pending",
      ...behalfFields,
      ...orderBody,
      items:         sanitizedItems,
      subtotal,
      discountTotal,
      drpGrossTotal,
      drpNetTotal,
      discountGivenById:   discountTotal > 0 ? me._id : null,
      discountGivenByRole: discountTotal > 0 ? me.role : "",
      total:         finalOrderTotal,
      securityTelemetry: orderTelemetry,
    })

    try {
      const telSet = buildUserTelemetrySet(orderTelemetry)
      if (Object.keys(telSet).length > 0) {
        await User.findByIdAndUpdate(me._id, { $set: telSet })
      }
      await logAudit({
        category: "order",
        action: "order_placed",
        summary: `Order #${String(order._id).slice(-6)} placed by ${me.fullName || me.name} (${me.name})${behalfUser ? ` for ${behalfUser.name}` : ""} - Rs.${finalOrderTotal.toLocaleString("en-IN")}`,
        status: "info",
        actorType: me.role,
        actorId: me._id,
        actorName: me.name,
        targetUserId: behalfUser?._id || me._id,
        targetUserName: behalfUser?.name || me.name,
        amountRupees: finalOrderTotal,
        refModel: "Order",
        refId: order._id,
        after: { status: "pending", total: finalOrderTotal },
        meta: {
          orderId: String(order._id),
          deviceModel: orderTelemetry.deviceModel,
          deviceLabel: orderTelemetry.deviceLabel,
          locationLabel: orderTelemetry.locationLabel,
          mapUrl: orderTelemetry.mapUrl,
          clientIP: orderTelemetry.clientIP,
          termsAcceptedAt: orderTelemetry.termsAcceptedAt,
          onBehalfOfName: behalfUser?.name || "",
        },
      })
    } catch (telErr) {
      console.warn("Order telemetry/audit notice:", telErr.message)
    }

    console.log("✅ ORDER CREATED:", order._id, "| dist:", nearestDistId)

    // 🔔 Notifications — distributor + admins ko batao
    try {
      const distributor = nearestDistId ? await User.findById(nearestDistId).select("name") : null
      const admins      = await User.find({ role: { $in: ["admin", "semi_admin"] }, isDeleted: { $ne: true } }).select("_id")
      const adminIds    = admins.map(a => a._id)
      await notifyNewOrder({ order, seller: me, distributor, adminIds })
    } catch (ne) { console.error("Notif error:", ne.message) }

    const populatedOrder = await Order.findById(order._id)
      .populate("sellerId",      "name fullName email role phone")
      .populate("userId",        "name fullName email role phone")
      .populate("distributorId", "name fullName email role phone")
      .lean()

    const safeOrder = populatedOrder || (typeof order.toObject === "function" ? order.toObject() : order)
    safeOrder.items = sanitizeOrderItemsForRole(safeOrder.items, me.role)
    if (!["admin", "semi_admin", "seller", "super_ds"].includes(me.role)) {
      delete safeOrder.drpGrossTotal
      delete safeOrder.drpNetTotal
    }
    res.json(safeOrder)
  } catch (err) {
    console.error("❌ ORDER ERROR:", err)
    res.status(500).json({ msg: "Order creation failed" })
  }
})

/* ═══════════════════════════════════════════════
   GET /orders/pending — Distributor ke pending orders
   (status = "pending" only)
═══════════════════════════════════════════════ */
router.get("/pending", protect, allowRoles("distributor"), async (req, res) => {
  try {
    const limit = req.query.all === "true" ? 0 : Math.min(200, Math.max(10, parseInt(req.query.limit) || 50))
    let q = Order.find({ distributorId: req.user.id, status: "pending" })
      .populate("sellerId",      "name fullName email role phone")
      .populate("userId",        "name fullName email role phone")
      .populate("distributorId", "name fullName email role phone")
      .sort({ createdAt: -1 })
      .lean()
    if (limit > 0) q = q.limit(limit)
    const orders = await q
    res.json(orders.map(o => ({ ...o, items: sanitizeOrderItemsForRole(o.items, req.user.role) })))
  } catch (err) { res.status(500).json({ msg: err.message }) }
})

/* ═══════════════════════════════════════════════
   PUT /orders/dist-approve/:id
   ⭐ STAGE 1: Distributor approve kare
   status: pending → dist_approved
   Body: { note, noteVisible }
═══════════════════════════════════════════════ */
router.put("/dist-approve/:id", protect, allowRoles("distributor"), async (req, res) => {
  try {
    const { note = "", noteVisible = false } = req.body

    const order = await Order.findById(req.params.id)
    if (!order) return res.status(404).json({ msg: "Order not found" })

    const isOwner = String(order.distributorId) === String(req.user.id)
                 || String(order.placedById)    === String(req.user.id)
    if (!isOwner) return res.status(403).json({ msg: "Unauthorized" })

    if (order.status !== "pending") {
      return res.status(400).json({ msg: "Order already processed" })
    }

    // ✅ Stage 1 complete — waiting for admin
    order.status               = "dist_approved"
    order.distributorApproved  = true
    order.distributorApprovedAt = new Date()
    order.distributorNote      = note.trim()
    order.distributorNoteVisible = noteVisible   // ⭐ seller ko dikhana hai ya nahi
    order.adminBypassedDistributor = false
    await order.save()

    // ⚠️ NOTE: PPC/Sales trigger NAHI hoga — sirf admin final confirm pe hoga

    // 🔔 Notification — seller + admins ko batao
    try {
      const distUser = await User.findById(req.user.id).select("name")
      const admins   = await User.find({ role: { $in: ["admin", "semi_admin"] }, isDeleted: { $ne: true } }).select("_id")
      const adminIds = admins.map(a => a._id)
      await notifyDistApproved({ order, distributor: distUser, adminIds })
    } catch (ne) { console.error("Notif error:", ne.message) }

    res.json({ success: true, order, message: "Stage 1 complete — Ab Admin final approve karega" })
  } catch (err) {
    console.error("Dist approve error:", err)
    res.status(500).json({ msg: err.message })
  }
})

/* STAGE 2 (when vendor products exist): PUT /orders/vendor-approve/:id */
router.put("/vendor-approve/:id", protect, async (req, res) => {
  try {
    const { note = "" } = req.body
    const order = await Order.findById(req.params.id)
    if (!order) return res.status(404).json({ msg: "Order not found" })

    const isAdmin = ["admin", "semi_admin"].includes(req.user.role)
    let isVendorOwner = Array.isArray(order.vendorIds) && order.vendorIds.some(v => String(v) === String(req.user.id))
    if (!isVendorOwner && Array.isArray(order.items) && order.items.length > 0) {
      const pids = order.items.map(i => i.productId || i._id || i.product).filter(Boolean)
      const owned = pids.length ? await Product.findOne({ _id: { $in: pids }, vendorId: req.user.id }).select("_id").lean() : null
      if (owned) isVendorOwner = true
    }

    if (!isVendorOwner && !isAdmin) {
      return res.status(403).json({ msg: "Sirf is order ke product ke Vendor hi approve kar sakte hain." })
    }
    if (order.status === "confirmed") return res.status(400).json({ msg: "Order already confirmed" })
    if (order.status === "rejected") return res.status(400).json({ msg: "Rejected order approve nahi ho sakta" })
    if (order.status === "vendor_approved" || order.vendorApproved) {
      return res.status(400).json({ msg: "Vendor approval pehle hi complete ho chuka hai" })
    }
    if (!isAdmin && order.distributorId && !order.distributorApproved && order.status === "pending") {
      return res.status(400).json({ msg: "Pehle Distributor approval zaroori hai — uske baad Vendor approve kar sakega." })
    }

    order.status = "vendor_approved"
    order.requiresVendorApproval = true
    order.vendorApproved = true
    order.vendorApprovedAt = new Date()
    order.vendorApprovedBy = req.user.id
    order.vendorNote = String(note || "").trim()
    order.adminBypassedVendor = false
    await order.save()

    try {
      const [{ notifyVendorApproved }, admins] = await Promise.all([
        import("../utils/notifHelper.js"),
        User.find({ role: { $in: ["admin", "semi_admin"] }, isDeleted: { $ne: true } }).select("_id"),
      ])
      const vendorUser = await User.findById(req.user.id).select("name fullName")
      await notifyVendorApproved({ order, vendor: vendorUser, adminIds: admins.map(a => a._id) })
    } catch (ne) { console.error("Vendor approve notif error:", ne.message) }

    res.json({ success: true, order, message: "Vendor approval complete — Ab Admin Final Approval ke baad payout credit hoga." })
  } catch (err) {
    console.error("Vendor approve error:", err)
    res.status(500).json({ msg: err.message })
  }
})

/* ═══════════════════════════════════════════════
   PUT /orders/admin-approve/:id
   ⭐ STAGE 2: Admin FINAL approve kare
   Kaam karta hai chahe dist approve kiya ho ya na kiya ho
   status: any → confirmed
   Body: { note, noteVisible }
   ⭐ Yahan PPC + Sales trigger hoti hai
═══════════════════════════════════════════════ */
router.put("/admin-approve/:id", protect, allowRoles("admin", "semi_admin"), async (req, res) => {
  try {
    const { note = "", noteVisible = false } = req.body

    const existing = await Order.findById(req.params.id).select("status distributorApproved vendorApproved requiresVendorApproval")
    if (!existing) return res.status(404).json({ msg: "Order not found" })
    if (existing.status === "confirmed") return res.status(400).json({ msg: "Already confirmed" })
    if (existing.status === "rejected")  return res.status(400).json({ msg: "Rejected order approve nahi ho sakta" })

    // ✅ ATOMIC FINAL CONFIRM — prevents duplicate PPC trigger under concurrent Admin clicks
    const order = await Order.findOneAndUpdate(
      { _id: req.params.id, status: { $nin: ["confirmed", "rejected"] } },
      {
        $set: {
          status: "confirmed",
          confirmedAt: new Date(),
          adminApproved: true,
          adminApprovedAt: new Date(),
          adminNote: note.trim(),
          adminNoteVisible: noteVisible,
          approvedByAdmin: true,
          adminBypassedDistributor: !existing.distributorApproved,
          adminBypassedVendor: Boolean(existing.requiresVendorApproval && !existing.vendorApproved),
        }
      },
      { new: true }
    )
      .populate("sellerId", "name email role sales")
      .populate("distributorId", "name")

    if (!order) return res.status(400).json({ msg: "Order already confirmed or rejected" })

    // ⭐⭐ YAHAN PPC + SALES TRIGGER HOTI HAIN ⭐⭐
    await triggerFinalConfirm(order)

    // 🔔 Notification — seller + distributor ko batao
    try {
      await notifyConfirmed({ order })
    } catch (ne) { console.error("Notif error:", ne.message) }

    const actor = actorIdentity(req.user)
    await logAudit({
      category: "order",
      action: "order_confirmed",
      summary: `${actor.actorName} confirmed Order #${String(order._id).slice(-6)} (Seller: ${order.sellerId?.name || "-"}) - Rs.${Number(order.total || 0).toLocaleString("en-IN")}`,
      status: "approved",
      actorType: actor.actorType,
      actorId: actor.actorId,
      actorName: actor.actorName,
      targetUserId: order.sellerId?._id || order.userId || null,
      targetUserName: order.sellerId?.name || "",
      amountRupees: Number(order.total || 0),
      refModel: "Order",
      refId: order._id,
    })

    console.log("✅ ADMIN FINAL APPROVED:", order._id, "| PPC distributed")
    res.json({ success: true, order, message: "✅ Final confirm — PPC distribute ho gayi, Sales update ho gayi" })
  } catch (err) {
    console.error("Admin approve error:", err)
    res.status(500).json({ msg: err.message })
  }
})

/* ═══════════════════════════════════════════════
   PUT /orders/change-seller/:id
   ⭐ Admin can change the seller of ANY order (pending, dist_approved, confirmed, rejected)
   Body: { newSellerId } (ObjectId or User name/ID like "DB001/DS005")
   ⭐ If confirmed:
      - Reverts old PPC commissions and old seller sales
      - Re-distributes PPC and sales to new seller & their chain
      - Updates order.sellerId, placedBy / onBehalfOf, and distributorId
═══════════════════════════════════════════════ */
router.put("/change-seller/:id", protect, allowRoles("admin", "semi_admin"), async (req, res) => {
  try {
    const { newSellerId } = req.body
    if (!newSellerId) {
      return res.status(400).json({ msg: "Naya seller ID / selection zaroori hai" })
    }

    const order = await Order.findById(req.params.id)
    if (!order) return res.status(404).json({ msg: "Order not found" })

    // Find new seller by _id or name/ID (e.g. DB001/DS005) or email
    const trimmedId = String(newSellerId).trim()
    const query = mongoose.isValidObjectId(trimmedId)
      ? { $or: [{ _id: trimmedId }, { name: trimmedId }, { email: trimmedId.toLowerCase() }] }
      : { $or: [{ name: trimmedId }, { email: trimmedId.toLowerCase() }] }

    const newSeller = await User.findOne(query)
    if (!newSeller) {
      return res.status(404).json({ msg: `Seller '${trimmedId}' nahi mila. Kripya valid ID ya naam dalein.` })
    }

    if (newSeller.isDeleted) {
      return res.status(400).json({ msg: "Yeh seller account deleted hai." })
    }

    if (isNonSellingRole(newSeller.role)) {
      return res.status(400).json({ msg: `"${newSeller.role}" account ko order ka seller assign nahi kiya ja sakta.` })
    }

    const oldSellerId = order.sellerId

    if (String(newSeller._id) === String(oldSellerId)) {
      return res.status(400).json({ msg: "Order pehle se hi is seller ke paas hai." })
    }

    // ── 1. IF ORDER WAS ALREADY CONFIRMED: REVERT OLD PPC/DRP COMMISSIONS & SALES (preserve Vendor payouts) ──
    if (order.status === "confirmed") {
      const oldCommissions = await Commission.find({ orderId: order._id, commissionType: { $ne: "vendor" } })
      for (const comm of oldCommissions) {
        if (comm.toUser) {
          const recipient = await User.findById(comm.toUser)
          if (recipient) {
            if (comm.commissionType === "drp") {
              const rupeeAmt = Number(comm.rupeeValue || comm.amount || 0)
              recipient.drpWallet = Math.max(0, (recipient.drpWallet || 0) - rupeeAmt)
              recipient.totalDRPEarned = Math.max(0, (recipient.totalDRPEarned || 0) - rupeeAmt)
            } else if (comm.commissionType === "company_ppc") {
              const rupeeAmt = Number(comm.rupeeValue || comm.amount || 0)
              recipient.companyWallet = Math.max(0, (recipient.companyWallet || 0) - rupeeAmt)
              recipient.totalCompanyPPCEarned = Math.max(0, (recipient.totalCompanyPPCEarned || 0) - rupeeAmt)
            } else {
              const ppc = Number(comm.ppcCount || 0)
              if (comm.walletType === "userWallet") {
                recipient.userWalletAsSeller = Math.max(0, (recipient.userWalletAsSeller || 0) - ppc)
              } else if (comm.walletType === "sellerWalletAsSeller") {
                recipient.sellerWalletAsSeller = Math.max(0, (recipient.sellerWalletAsSeller || 0) - ppc)
              } else if (comm.walletType === "sellerWallet") {
                recipient.sellerWallet = Math.max(0, (recipient.sellerWallet || 0) - ppc)
              }
              recipient.totalPPCEarned = Math.max(0, (recipient.totalPPCEarned || 0) - ppc)
            }
            await recipient.save()
          }
        }
      }

      // Revert sales from old seller
      if (oldSellerId) {
        const oldSeller = await User.findById(oldSellerId)
        if (oldSeller) {
          oldSeller.sales = Math.max(0, (oldSeller.sales || 0) - (order.total || 0))
          await oldSeller.save()
        }
      }

      // Delete old PPC/DRP commissions so createPPCCommissionFromOrder can regenerate for new seller (preserve vendor payout records)
      await Commission.deleteMany({ orderId: order._id, commissionType: { $ne: "vendor" } })
    }

    // ── 2. UPDATE ORDER SELLER AND HIERARCHY ──
    order.sellerId = newSeller._id

    // If placedById was old seller or placedBy was seller/super_ds role, update to new seller
    if (!order.placedById || String(order.placedById) === String(oldSellerId) || ["seller", "super_ds"].includes(order.placedByRole)) {
      order.placedById   = newSeller._id
      order.placedByName = newSeller.name
      order.placedByRole = newSeller.role
    }

    // If onBehalfOfId was old seller, update to new seller
    if (String(order.onBehalfOfId) === String(oldSellerId) || ["seller", "super_ds"].includes(order.onBehalfOfRole)) {
      order.onBehalfOfId   = newSeller._id
      order.onBehalfOfName = newSeller.name
      order.onBehalfOfRole = newSeller.role
    }

    // Update distributor for new seller
    const newDistId = await findDistributorId(newSeller)
    if (newDistId) {
      order.distributorId = newDistId
    }

    await order.save()

    // ── 3. IF CONFIRMED: RE-DISTRIBUTE PPC & SALES TO NEW SELLER ──
    if (order.status === "confirmed") {
      const freshOrder = await Order.findById(order._id)
        .populate("sellerId")
        .populate("distributorId")
        .populate("userId")
      await triggerFinalConfirm(freshOrder)
    }

    const updatedOrder = await Order.findById(order._id)
      .populate("sellerId",      "name fullName email role phone")
      .populate("userId",        "name fullName email role phone")
      .populate("distributorId", "name fullName email role phone")

    console.log(`✅ Order ${order._id} seller changed from ${oldSellerId} to ${newSeller._id} (${newSeller.name})`)

    const actor = actorIdentity(req.user)
    await logAudit({
      category: "order",
      action: "order_seller_changed",
      summary: `${actor.actorName} changed seller on Order #${String(order._id).slice(-6)} to ${newSeller.fullName || newSeller.name} (${newSeller.name})`,
      status: "approved",
      actorType: actor.actorType,
      actorId: actor.actorId,
      actorName: actor.actorName,
      targetUserId: newSeller._id,
      targetUserName: newSeller.name,
      amountRupees: Number(order.total || 0),
      refModel: "Order",
      refId: order._id,
      before: { sellerId: oldSellerId ? String(oldSellerId) : null },
      after: { sellerId: String(newSeller._id), sellerName: newSeller.name },
    })

    res.json({
      success: true,
      order: updatedOrder,
      message: `Seller successfully changed to ${newSeller.fullName || newSeller.name} (${newSeller.name}). PPC and Sales transferred.`
    })
  } catch (err) {
    console.error("Change seller error:", err)
    res.status(500).json({ msg: err.message || "Seller change karne mein error aaya" })
  }
})

/* ═══════════════════════════════════════════════
   PUT /orders/reject/:id
   Distributor ya Admin reject kar sakta hai
   Body: { note, noteVisible }
═══════════════════════════════════════════════ */
router.put("/reject/:id", protect, async (req, res) => {
  try {
    const { note = "", noteVisible = false } = req.body
    const order = await Order.findById(req.params.id)
    if (!order) return res.status(404).json({ msg: "Order not found" })

    const isDistributor = req.user.role === "distributor" &&
      (String(order.distributorId) === String(req.user.id) || String(order.placedById) === String(req.user.id))
    const isAdmin = ["admin", "semi_admin"].includes(req.user.role)
    let isVendorOwner = Array.isArray(order.vendorIds) && order.vendorIds.some(v => String(v) === String(req.user.id))
    if (!isVendorOwner && Array.isArray(order.items) && order.items.length > 0) {
      const pids = order.items.map(i => i.productId || i._id || i.product).filter(Boolean)
      const owned = pids.length ? await Product.findOne({ _id: { $in: pids }, vendorId: req.user.id }).select("_id").lean() : null
      if (owned) isVendorOwner = true
    }

    if (!isDistributor && !isVendorOwner && !isAdmin) return res.status(403).json({ msg: "Unauthorized" })
    if (order.status === "confirmed") return res.status(400).json({ msg: "Confirmed order reject nahi hoga" })

    order.status     = "rejected"
    order.rejectedAt = new Date()
    order.rejectedBy = req.user.id
    if (isVendorOwner && !isAdmin && !isDistributor) {
      order.vendorRejectedBy = req.user.id
      order.vendorNote = note.trim()
    }

    if (isDistributor) {
      order.distributorRejectedAt   = new Date()
      order.distributorRejectedNote = note.trim()
      order.distributorNote         = note.trim()
      order.distributorNoteVisible  = noteVisible
    } else {
      order.adminNote        = note.trim()
      order.adminNoteVisible = noteVisible
    }

    await order.save()

    // 🔔 Notification — seller ko batao
    try {
      const rejector = await User.findById(req.user.id).select("name role")
      await notifyRejected({
        order,
        rejectorName: rejector?.name || "Admin/Distributor",
        rejectorRole: rejector?.role || req.user.role,
      })
    } catch (ne) { console.error("Notif error:", ne.message) }

    res.json({ success: true, order })
  } catch (err) { res.status(500).json({ msg: err.message }) }
})

/* ═══════════════════════════════════════════════
   GET /orders/distributor — Distributor ke saare orders
   (pending + dist_approved + confirmed + rejected)
═══════════════════════════════════════════════ */
router.get("/distributor", protect, allowRoles("distributor"), async (req, res) => {
  try {
    const limit = req.query.all === "true" ? 0 : Math.min(200, Math.max(10, parseInt(req.query.limit) || 50))
    let q = Order.find({ distributorId: req.user.id })
      .populate("sellerId",      "name fullName email role phone")
      .populate("userId",        "name fullName email role phone")
      .populate("distributorId", "name fullName email role phone")
      .sort({ createdAt: -1 })
      .lean()
    if (limit > 0) q = q.limit(limit)
    const orders = await q
    res.json(orders.map(o => ({ ...o, items: sanitizeOrderItemsForRole(o.items, req.user.role) })))
  } catch (err) { res.status(500).json({ msg: err.message }) }
})

/* ═══════════════════════════════════════════════
   GET /orders/mine — Seller/User orders
   ⭐ Note visibility filter — sirf visible notes dikhao
═══════════════════════════════════════════════ */
router.get("/mine", protect, allowRoles("seller", "super_ds", "user"), async (req, res) => {
  try {
    const uid = new mongoose.Types.ObjectId(req.user.id)
    const rawOrders = await Order.find({
      $or: [
        { placedById:   uid },
        { onBehalfOfId: uid },
        { sellerId:     uid },
        { userId:       uid },
      ]
    })
      .populate("sellerId",      "name fullName email role phone")
      .populate("userId",        "name fullName email role phone")
      .populate("distributorId", "name fullName email role phone")
      .sort({ createdAt: -1 })
      .lean()

    // ⭐ Note visibility filter — agar noteVisible false hai to hide karo
    const hideOrderDRP = !["admin", "seller", "super_ds"].includes(req.user.role)
    const orders = rawOrders.map(o => {
      const obj = { ...o, items: sanitizeOrderItemsForRole(o.items, req.user.role) }
      if (hideOrderDRP) {
        delete obj.drpGrossTotal
        delete obj.drpNetTotal
      }
      if (!obj.distributorNoteVisible) {
        obj.distributorNote = ""
        obj.distributorRejectedNote = ""
      }
      if (!obj.adminNoteVisible) {
        obj.adminNote = ""
      }
      return obj
    })

    res.json(orders)
  } catch (err) { res.status(500).json({ msg: err.message }) }
})

/* ═══════════════════════════════════════════════
   GET /orders/admin — Admin all orders with all details
═══════════════════════════════════════════════ */
router.get("/admin", protect, allowRoles("admin", "semi_admin"), async (req, res) => {
  try {
    const { status } = req.query
    const query = status && status !== "all" ? { status } : {}
    const orders = await Order.find(query)
      .populate("sellerId",      "name fullName email role phone")
      .populate("userId",        "name fullName email role phone")
      .populate("distributorId", "name fullName email role phone")
      .sort({ createdAt: -1 })
      .limit(500)
      .lean()
    res.json(orders)
  } catch (err) { res.status(500).json({ msg: err.message }) }
})


// ✅ GET /orders/team — Seller/Super DS/Distributor ke downline ke orders
router.get("/team", protect, allowRoles("seller", "super_ds", "distributor"), async (req, res) => {
  try {
    const User = (await import("../models/User.js")).default
    const me = req.user.id

    // Single query for all users — 100x faster than recursive DB queries
    const allUsers = await User.find({ isDeleted: { $ne: true } })
      .select("_id name role parentId")
      .lean()

    const userMap = new Map()
    for (const u of allUsers) {
      const pid = u.parentId ? String(u.parentId) : "root"
      if (!userMap.has(pid)) userMap.set(pid, [])
      userMap.get(pid).push(u)
    }

    const getDownline = (parentId) => {
      const children = userMap.get(String(parentId)) || []
      const result = []
      for (const child of children) {
        result.push(child)
        result.push(...getDownline(child._id))
      }
      return result
    }

    const downline = getDownline(me)
    const dlIds = downline.map(u => u._id)

    const limit = req.query.all === "true" ? 0 : Math.min(200, Math.max(10, parseInt(req.query.limit) || 50))
    let q = Order.find({
      $or: [
        { sellerId: { $in: dlIds } },
        { userId:   { $in: dlIds } },
      ]
    })
    .populate("sellerId", "name role")
    .populate("userId", "name role")
    .sort({ createdAt: -1 })
    .lean()

    if (limit > 0) q = q.limit(limit)
    const orders = await q

    res.json({
      orders: orders.map(o => ({ ...o, items: sanitizeOrderItemsForRole(o.items, req.user.role) })),
      downline
    })
  } catch (err) {
    console.error("Team orders error:", err)
    res.status(500).json({ msg: err.message })
  }
})

export default router
