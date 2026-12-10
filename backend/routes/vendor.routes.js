import express from "express"
import mongoose from "mongoose"
import multer from "multer"
import fs from "fs"
import protect from "../middleware/auth.js"
import allowRoles from "../middleware/allowRoles.js"
import Product from "../models/Product.js"
import User from "../models/User.js"
import UserRequest from "../models/UserRequest.js"
import PPCSettings from "../models/PPCSettings.js"
import Commission from "../commission/commission.model.js"
import { logAudit, actorIdentity } from "../models/AuditLog.js"
import { createNotif, notifyNewUserRequest } from "../utils/notifHelper.js"

const router = express.Router()

const uploadDir = "uploads"
if (!fs.existsSync(uploadDir)) fs.mkdirSync(uploadDir)
const storage = multer.diskStorage({
  destination: uploadDir,
  filename: (req, file, cb) => cb(null, Date.now() + "-" + file.originalname),
})
const upload = multer({ storage })

const requireVendorOrAdmin = async (req, res, next) => {
  if (["admin", "semi_admin", "vendor"].includes(req.user?.role) || req.user?.isVendor) return next()
  return res.status(403).json({
    success: false,
    message: "Vendor panel access enabled nahi hai. Admin se approval lein.",
  })
}

/* ── GET /api/vendor/status — Check vendor feature, access & pending request ── */
router.get("/status", protect, async (req, res) => {
  try {
    const [user, settings, pendingRequest] = await Promise.all([
      User.findById(req.user.id).select("name fullName role isVendor vendorWallet totalVendorEarned totalVendorWithdrawn").lean(),
      PPCSettings.getSettings(),
      UserRequest.findOne({ requestedBy: req.user.id, type: "vendor_access", status: "pending" })
        .select("_id status createdAt")
        .lean(),
    ])
    if (!user) return res.status(404).json({ success: false, message: "User not found" })

    res.json({
      success: true,
      vendorFeatureEnabled: settings?.creationControls?.vendorFeatureEnabled !== false,
      isVendor: Boolean(user.isVendor),
      pendingRequest,
      vendorWallet: user.vendorWallet || 0,
      totalVendorEarned: user.totalVendorEarned || 0,
      totalVendorWithdrawn: user.totalVendorWithdrawn || 0,
    })
  } catch (err) {
    res.status(500).json({ success: false, message: err.message })
  }
})

const inFlightVendorAccess = new Set()

/* ── POST /api/vendor/request-access — User/Seller asks Admin for Vendor Panel access ── */
router.post("/request-access", protect, async (req, res) => {
  const uid = String(req.user.id)
  if (inFlightVendorAccess.has(uid)) {
    return res.status(409).json({ success: false, message: "Vendor access request already in progress" })
  }
  inFlightVendorAccess.add(uid)
  try {
    const settings = await PPCSettings.getSettings()
    if (settings?.creationControls?.vendorFeatureEnabled === false) {
      return res.status(403).json({ success: false, message: "Vendor portal abhi Admin ne temporarily disable kiya hua hai." })
    }

    const user = await User.findById(req.user.id)
    if (!user || user.isDeleted) return res.status(404).json({ success: false, message: "User not found" })
    if (user.isVendor) return res.status(400).json({ success: false, message: "Aapka Vendor Panel pehle se active hai." })

    const existing = await UserRequest.findOne({
      requestedBy: user._id,
      type: "vendor_access",
      status: "pending",
    })
    if (existing) {
      return res.status(400).json({ success: false, message: "Aapki Vendor access request pehle se pending hai." })
    }

    const reqDoc = await UserRequest.create({
      requestedBy: user._id,
      requestedForId: user._id,
      type: "vendor_access",
      name: user.fullName || user.name,
      email: user.email || "",
      phone: user.phone || "",
      adminNote: String(req.body?.note || "").trim(),
      status: "pending",
    })

    try {
      const admins = await User.find({ role: { $in: ["admin", "semi_admin"] }, isDeleted: { $ne: true } }).select("_id").lean()
      await notifyNewUserRequest({
        request: reqDoc,
        requesterName: user.name,
        requesterRole: user.role,
        requesterId: user._id,
        adminIds: admins.map(a => a._id),
      })
    } catch (ne) { /* ignore notif errors */ }

    res.status(201).json({
      success: true,
      request: reqDoc,
      message: "Vendor access request Admin ko bhej di gayi hai!",
    })
  } catch (err) {
    res.status(500).json({ success: false, message: err.message })
  } finally {
    inFlightVendorAccess.delete(uid)
  }
})

/* ── GET /api/vendor/my-products — Vendor sees own submitted products & live markup price ── */
router.get("/my-products", protect, requireVendorOrAdmin, async (req, res) => {
  try {
    const products = await Product.find({ vendorId: req.user.id }).sort({ createdAt: -1 }).lean()
    res.json({ success: true, products })
  } catch (err) {
    res.status(500).json({ success: false, message: err.message })
  }
})

/* ── POST /api/vendor/products — Vendor submits product (pending_review, hidden from store) ── */
router.post("/products", protect, requireVendorOrAdmin, upload.single("image"), async (req, res) => {
  try {
    const { title, vendorBasePrice, mrp, category, description } = req.body
    const base = Number(vendorBasePrice)
    if (!title || !String(title).trim() || !base || base <= 0) {
      return res.status(400).json({ success: false, message: "Product title aur valid Vendor Base Price zaroori hain." })
    }

    const product = await Product.create({
      title: String(title).trim(),
      vendorBasePrice: base,
      price: base, // Admin review ke time final selling price set/markup karega
      mrp: Number(mrp) || 0,
      category: category ? String(category).trim() : "",
      description: description ? String(description).trim() : "",
      image: req.file ? req.file.filename : "",
      vendorId: req.user.id,
      vendorStatus: "pending_review",
      isActive: false,
      ppcReward: 1,
    })

    try {
      const admins = await User.find({ role: { $in: ["admin", "semi_admin"] }, isDeleted: { $ne: true } }).select("_id").lean()
      for (const a of admins) {
        await createNotif(
          a._id,
          "general",
          `🛍️ Vendor ${req.user.name || "Member"} ne naya product "${product.title}" (Base ₹${base}) review & markup ke liye submit kiya hai.`,
          { senderName: req.user.name || "Vendor", senderRole: req.user.role, targetPage: "admin-products" }
        )
      }
    } catch (ne) { /* ignore */ }

    res.status(201).json({
      success: true,
      product,
      message: "Product review ke liye bhej diya gaya hai! Admin approval & price update ke baad store par live hoga.",
    })
  } catch (err) {
    res.status(500).json({ success: false, message: err.message })
  }
})

/* ── PUT /api/vendor/products/:id — Vendor edits own product (resets to pending_review) ── */
router.put("/products/:id", protect, requireVendorOrAdmin, upload.single("image"), async (req, res) => {
  try {
    const product = await Product.findOne({ _id: req.params.id, vendorId: req.user.id })
    if (!product) return res.status(404).json({ success: false, message: "Product not found" })

    const { title, vendorBasePrice, mrp, category, description } = req.body
    if (title !== undefined && String(title).trim()) product.title = String(title).trim()
    if (vendorBasePrice !== undefined && Number(vendorBasePrice) > 0) {
      product.vendorBasePrice = Number(vendorBasePrice)
      product.price = Math.max(Number(vendorBasePrice), Number(product.price || 0))
    }
    if (mrp !== undefined) product.mrp = Number(mrp) || 0
    if (category !== undefined) product.category = String(category).trim()
    if (description !== undefined) product.description = String(description).trim()
    if (req.file) product.image = req.file.filename

    // Re-require Admin approval whenever vendor modifies details/price
    product.vendorStatus = "pending_review"
    product.isActive = false
    await product.save()

    res.json({ success: true, product, message: "Updated! Ab dobara Admin review ke baad live hoga." })
  } catch (err) {
    res.status(500).json({ success: false, message: err.message })
  }
})

/* ── DELETE /api/vendor/products/:id — Vendor deletes/deactivates own product ── */
router.delete("/products/:id", protect, requireVendorOrAdmin, async (req, res) => {
  try {
    const product = await Product.findOne({ _id: req.params.id, vendorId: req.user.id })
    if (!product) return res.status(404).json({ success: false, message: "Product not found" })

    if (product.vendorStatus === "pending_review" || product.vendorStatus === "rejected") {
      await Product.deleteOne({ _id: product._id })
    } else {
      product.isActive = false
      await product.save()
    }
    res.json({ success: true, message: "Vendor product removed" })
  } catch (err) {
    res.status(500).json({ success: false, message: err.message })
  }
})

/* ── GET /api/vendor/my-sales — Vendor payout history ── */
router.get("/my-sales", protect, requireVendorOrAdmin, async (req, res) => {
  try {
    const records = await Commission.find({ toUser: req.user.id, commissionType: "vendor", status: { $ne: "rejected" } })
      .populate("orderId", "items total status createdAt")
      .sort({ createdAt: -1 })
      .limit(150)
      .lean()

    res.json({ success: true, sales: records })
  } catch (err) {
    res.status(500).json({ success: false, message: err.message })
  }
})

/* ── GET /api/vendor/admin/products — Admin lists all vendor products ── */
router.get("/admin/products", protect, allowRoles("admin", "semi_admin"), async (req, res) => {
  try {
    const products = await Product.find({ vendorId: { $ne: null } })
      .populate("vendorId", "name fullName role email phone")
      .sort({ createdAt: -1 })
      .lean()

    // Put pending_review items first for Admin convenience
    products.sort((a, b) => {
      if (a.vendorStatus === "pending_review" && b.vendorStatus !== "pending_review") return -1
      if (b.vendorStatus === "pending_review" && a.vendorStatus !== "pending_review") return 1
      return new Date(b.createdAt) - new Date(a.createdAt)
    })

    res.json({ success: true, products })
  } catch (err) {
    res.status(500).json({ success: false, message: err.message })
  }
})

router.put("/admin/review/:id", protect, allowRoles("admin", "semi_admin"), async (req, res) => {
  try {
    const product = await Product.findById(req.params.id)
    if (!product || !product.vendorId) {
      return res.status(404).json({ success: false, message: "Vendor product not found" })
    }

    const {
      action, // "approve" | "reject"
      price,
      mrp,
      discountBadge,
      ppcReward,
      drpType,
      drpValue,
      category,
      description,
      vendorNote,
      assignAllUsers,
      userIds,
    } = req.body

    if (!["approve", "reject"].includes(action)) {
      return res.status(400).json({ success: false, message: "Action must be 'approve' or 'reject'" })
    }

    const actor = actorIdentity(req.user)
    product.reviewedBy = req.user.id
    product.reviewedAt = new Date()
    product.vendorNote = vendorNote !== undefined ? String(vendorNote).trim() : product.vendorNote

    if (action === "reject") {
      product.vendorStatus = "rejected"
      product.isActive = false
      await product.save()

      await logAudit({
        category: "system",
        action: "vendor_product_rejected",
        summary: `${actor.actorName} rejected vendor product "${product.title}"${product.vendorNote ? ` (${product.vendorNote})` : ""}`,
        status: "rejected",
        actorType: actor.actorType,
        actorId: actor.actorId,
        actorName: actor.actorName,
        targetUserId: product.vendorId,
        refModel: "Product",
        refId: product._id,
      })

      try {
        await createNotif(
          product.vendorId,
          "rejected",
          `❌ Aapka vendor product "${product.title}" reject ho gaya hai.${product.vendorNote ? ` Reason: ${product.vendorNote}` : ""}`,
          { senderName: actor.actorName, senderRole: actor.actorType, targetPage: "vendor-panel" }
        )
      } catch (ne) { /* ignore */ }

      return res.json({ success: true, product, message: "Vendor product rejected" })
    }

    // Approve & go live with optional Admin markup
    const base = Number(product.vendorBasePrice || product.price || 0)
    const finalPrice = price !== undefined && price !== "" ? Number(price) : base
    if (finalPrice < base) {
      return res.status(400).json({
        success: false,
        message: `Store price (₹${finalPrice}) vendor base price (₹${base}) se kam nahi ho sakta.`,
      })
    }

    product.price = finalPrice
    if (mrp !== undefined && mrp !== "") product.mrp = Number(mrp) || 0
    if (discountBadge !== undefined) product.discountBadge = String(discountBadge).trim()
    if (ppcReward !== undefined && ppcReward !== "") product.ppcReward = Math.max(0, Number(ppcReward))
    const parsedDrpVal = (drpValue !== undefined && drpValue !== "" && drpValue !== null) ? Math.max(0, Number(drpValue)) : null
    if (drpValue !== undefined) product.drpValue = parsedDrpVal
    if (drpType !== undefined) {
      product.drpType = ["percent", "fixed"].includes(drpType) ? drpType : (parsedDrpVal !== null ? "fixed" : null)
    } else if (parsedDrpVal !== null && !product.drpType) {
      product.drpType = "fixed"
    }
    if (category !== undefined) product.category = String(category).trim()
    if (description !== undefined) product.description = String(description).trim()
    product.vendorStatus = "approved"
    product.isActive = true
    await product.save()

    await logAudit({
      category: "system",
      action: "vendor_product_approved",
      summary: `${actor.actorName} approved & published vendor product "${product.title}" (Vendor Base Rs.${base} -> Store Rs.${product.price})`,
      status: "approved",
      actorType: actor.actorType,
      actorId: actor.actorId,
      actorName: actor.actorName,
      targetUserId: product.vendorId,
      amountRupees: Number(product.price || 0),
      amountPPC: Number(product.ppcReward ?? 1),
      refModel: "Product",
      refId: product._id,
      after: { vendorStatus: "approved", price: product.price, vendorBasePrice: base, ppcReward: product.ppcReward },
    })

    // Assign approved vendor product to store users (default all if assignAllUsers requested)
    try {
      const assignAll = assignAllUsers === true || assignAllUsers === "true" || assignAllUsers === undefined
      if (assignAll) {
        await User.updateMany(
          { role: { $in: ["seller", "super_ds", "distributor", "user"] } },
          { $addToSet: { assignedProducts: product._id } }
        )
      } else {
        const ids = typeof userIds === "string" ? JSON.parse(userIds) : (Array.isArray(userIds) ? userIds : [])
        if (Array.isArray(ids) && ids.length > 0) {
          await User.updateMany(
            { _id: { $in: ids.map(id => new mongoose.Types.ObjectId(id)) } },
            { $addToSet: { assignedProducts: product._id } }
          )
        }
      }
    } catch (ae) {
      console.warn("Vendor product assign err:", ae.message)
    }

    try {
      await createNotif(
        product.vendorId,
        "general",
        `✅ Aapka product "${product.title}" approve hokar store par ₹${product.price} me live ho gaya hai! Har sale par aapko aapka base price ₹${base} milega.`,
        { senderName: actor.actorName, senderRole: actor.actorType, targetPage: "vendor-panel" }
      )
    } catch (ne) { /* ignore */ }

    res.json({ success: true, product, message: "Vendor product approved & published to store!" })
  } catch (err) {
    console.error("Vendor review error:", err)
    res.status(500).json({ success: false, message: err.message })
  }
})

/* GET /api/vendor/profile — Vendor details, bank/UPI payment details & KYC */
router.get("/profile", protect, requireVendorOrAdmin, async (req, res) => {
  try {
    const u = await User.findById(req.user.id)
      .select("name fullName email phone address role isVendor createdAt vendorWallet totalVendorEarned totalVendorWithdrawn vendorPaymentDetails vendorBusinessDetails")
      .lean()
    if (!u) return res.status(404).json({ success: false, message: "Vendor not found" })
    res.json({ success: true, profile: u })
  } catch (err) {
    res.status(500).json({ success: false, message: err.message })
  }
})

/* PUT /api/vendor/profile — Update Vendor profile, payment & KYC/MOU details */
router.put("/profile", protect, requireVendorOrAdmin, async (req, res) => {
  try {
    const { fullName, phone, address, vendorPaymentDetails, vendorBusinessDetails, acceptMou } = req.body
    const user = await User.findById(req.user.id)
    if (!user) return res.status(404).json({ success: false, message: "Vendor not found" })

    if (fullName !== undefined) user.fullName = String(fullName).trim()
    if (phone !== undefined) user.phone = String(phone).trim()
    if (address !== undefined) user.address = String(address).trim()

    if (vendorPaymentDetails && typeof vendorPaymentDetails === "object") {
      user.vendorPaymentDetails = {
        accountHolder: String(vendorPaymentDetails.accountHolder || user.vendorPaymentDetails?.accountHolder || "").trim(),
        accountNumber: String(vendorPaymentDetails.accountNumber || user.vendorPaymentDetails?.accountNumber || "").trim(),
        ifsc: String(vendorPaymentDetails.ifsc || user.vendorPaymentDetails?.ifsc || "").trim().toUpperCase(),
        bankName: String(vendorPaymentDetails.bankName || user.vendorPaymentDetails?.bankName || "").trim(),
        upiId: String(vendorPaymentDetails.upiId || user.vendorPaymentDetails?.upiId || "").trim(),
      }
    }

    if (vendorBusinessDetails && typeof vendorBusinessDetails === "object") {
      user.vendorBusinessDetails = {
        businessName: String(vendorBusinessDetails.businessName || user.vendorBusinessDetails?.businessName || "").trim(),
        gstNumber: String(vendorBusinessDetails.gstNumber || user.vendorBusinessDetails?.gstNumber || "").trim().toUpperCase(),
        panNumber: String(vendorBusinessDetails.panNumber || user.vendorBusinessDetails?.panNumber || "").trim().toUpperCase(),
        aadharNumber: String(vendorBusinessDetails.aadharNumber || user.vendorBusinessDetails?.aadharNumber || "").trim(),
        mouAcceptedAt: user.vendorBusinessDetails?.mouAcceptedAt || null,
        certificateIssuedAt: user.vendorBusinessDetails?.certificateIssuedAt || user.createdAt || new Date(),
      }
    }

    if (acceptMou === true) {
      const existingBiz = user.vendorBusinessDetails?.toObject?.() || user.vendorBusinessDetails || {}
      user.vendorBusinessDetails = {
        ...existingBiz,
        mouAcceptedAt: existingBiz.mouAcceptedAt || new Date(),
        certificateIssuedAt: existingBiz.certificateIssuedAt || user.createdAt || new Date(),
      }
    }

    await user.save()
    const fresh = await User.findById(user._id)
      .select("name fullName email phone address role isVendor createdAt vendorWallet totalVendorEarned totalVendorWithdrawn vendorPaymentDetails vendorBusinessDetails")
      .lean()
    res.json({ success: true, profile: fresh, message: "Vendor profile & payment details saved." })
  } catch (err) {
    res.status(500).json({ success: false, message: err.message })
  }
})

/* GET /api/vendor/orders — Pending & Past Orders containing this vendor's products */
router.get("/orders", protect, requireVendorOrAdmin, async (req, res) => {
  try {
    const Order = (await import("../models/Order.js")).default
    const myProds = await Product.find({ vendorId: req.user.id }).select("_id title vendorBasePrice price").lean()
    const myProdMap = new Map(myProds.map(p => [String(p._id), p]))
    const myProdIds = myProds.map(p => p._id)

    const orders = await Order.find({
      $or: [
        { vendorIds: req.user.id },
        { "items.productId": { $in: myProdIds } },
      ],
    })
      .populate("userId", "name fullName phone")
      .populate("sellerId", "name fullName role")
      .populate("distributorId", "name fullName role")
      .sort({ createdAt: -1 })
      .limit(200)
      .lean()

    const shaped = orders.map((o) => {
      const vendorItems = []
      let vendorPayoutTotal = 0
      for (const it of (o.items || [])) {
        const pid = String(it.productId || it._id || it.product || "")
        const p = myProdMap.get(pid)
        if (p) {
          const qty = Math.max(1, Number(it.qty || it.quantity || 1))
          const unitBase = Number(p.vendorBasePrice ?? p.price ?? 0)
          const payout = Math.round(unitBase * qty * 100) / 100
          vendorPayoutTotal += payout
          vendorItems.push({
            productId: p._id,
            title: p.title || it.productName || "Product",
            qty,
            unitBasePrice: unitBase,
            payoutAmount: payout,
          })
        }
      }
      return {
        _id: o._id,
        status: o.status,
        createdAt: o.createdAt,
        confirmedAt: o.confirmedAt,
        rejectedAt: o.rejectedAt,
        customerName: o.customerName,
        phone: o.phone,
        address: o.address,
        distributorApproved: Boolean(o.distributorApproved),
        distributorApprovedAt: o.distributorApprovedAt,
        vendorApproved: Boolean(o.vendorApproved),
        vendorApprovedAt: o.vendorApprovedAt,
        vendorNote: o.vendorNote || "",
        approvedByAdmin: Boolean(o.approvedByAdmin),
        requiresVendorApproval: Boolean(o.requiresVendorApproval),
        hasDistributor: Boolean(o.distributorId),
        distributor: o.distributorId ? { name: o.distributorId.name, fullName: o.distributorId.fullName } : null,
        seller: o.sellerId ? { name: o.sellerId.name, fullName: o.sellerId.fullName, role: o.sellerId.role } : null,
        vendorItems,
        vendorPayoutTotal: Math.round(vendorPayoutTotal * 100) / 100,
      }
    })

    res.json({ success: true, orders: shaped })
  } catch (err) {
    res.status(500).json({ success: false, message: err.message })
  }
})

export default router
