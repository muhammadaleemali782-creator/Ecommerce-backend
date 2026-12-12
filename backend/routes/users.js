import express from "express"
import bcrypt from "bcryptjs"
import auth from "../middleware/auth.js"
import allowRoles from "../middleware/allowRoles.js"
import User from "../models/User.js"
import Commission from "../commission/commission.model.js"
import { provisionMailbox } from "../services/mailServerClient.js"
import { logAudit, actorIdentity } from "../models/AuditLog.js"
import { extractSecurityTelemetry, buildUserTelemetrySet } from "../utils/securityTelemetry.js"

const router = express.Router()

console.log("✅ users.routes.js loaded")

/*
=====================================================
SAVE FCM TOKEN — Android app login/token-refresh pe call karta hai
=====================================================
*/
router.post("/fcm-token", auth, async (req, res) => {
  try {
    const { token } = req.body
    if (!token) {
      return res.status(400).json({ success: false, message: "Token required" })
    }
    await User.findByIdAndUpdate(req.user.id, { fcmToken: token })
    res.json({ success: true })
  } catch (err) {
    console.error("❌ Save FCM token error:", err.message)
    res.status(500).json({ success: false, message: "Server error" })
  }
})

/*
=====================================================
CREATE SELLER / DISTRIBUTOR BY PARENT
=====================================================
*/
router.post(
  "/create-seller",
  auth,
  allowRoles("admin", "semi_admin"),
  async (req, res) => {
    try {
      console.log("👤 Create seller by:", req.user?.id)

      const { name, email, password, fullName, phone, address } = req.body

      if (!name || !email || !password) {
        return res.status(400).json({
          success: false,
          message: "All fields are required"
        })
      }

      const cleanEmail = email.trim().toLowerCase()

      const existingUser = await User.findOne({ email: cleanEmail })
      if (existingUser) {
        return res.status(409).json({
          success: false,
          message: "Email already exists"
        })
      }

      const hash = await bcrypt.hash(password, 10)
      const { telemetry } = await extractSecurityTelemetry(req, { requireTerms: false })
      const creatorActor = actorIdentity(req.user)

      const seller = await User.create({
        name: name.trim(),
        fullName: (fullName || name || "").trim(),
        phone: (phone || "").trim(),
        address: (address || "").trim(),
        email: cleanEmail,
        password: hash,
        role: "seller",
        parentId: req.user.id,
        createdById: creatorActor.actorId,
        createdByName: creatorActor.actorName,
        createdByRole: creatorActor.actorType,
        ...(telemetry ? buildUserTelemetrySet(telemetry) : {}),
        coinBalance: 0,
        walletBalance: 0
      })

      // Auto-provision EDUCA Mailbox
      try {
        await provisionMailbox({ identifier: seller.email, password })
        if (seller.name && seller.name !== seller.email) {
          await provisionMailbox({ identifier: seller.name, password })
        }
        console.log(`📧 EDUCA Mailbox provisioned for seller: ${seller.email} / ${seller.name}`)
      } catch (mailErr) {
        console.warn("Mailbox provisioning notice:", mailErr.message)
      }

      console.log("✅ Seller created:", seller.email)

      const actor = actorIdentity(req.user)
      await logAudit({
        category: "account",
        action: "seller_created_by_admin",
        summary: `${actor.actorName} directly created DS (${seller.fullName || seller.name} / ${seller.name})`,
        status: "approved",
        actorType: actor.actorType,
        actorId: actor.actorId,
        actorName: actor.actorName,
        targetUserId: seller._id,
        targetUserName: seller.name,
        refModel: "User",
        refId: seller._id,
        after: { role: "seller", systemId: seller.name },
      })

      res.status(201).json({
        success: true,
        seller
      })

    } catch (err) {
      console.error("❌ Create seller error:", err.message)
      res.status(500).json({
        success: false,
        message: "Server error"
      })
    }
  }
)

/*
=====================================================
GET USER NETWORK TREE  ⭐ FINAL FIX
=====================================================
*/
router.get("/tree", auth, async (req, res) => {
  try {
    console.log("🌐 Network tree requested by:", req.user?.id, req.user?.role)

    if (req.user.role === "digital_marketing") {
      return res.json({ success: true, tree: [], isRoutingOnly: true })
    }

    const allUsers = await User.find({ isDeleted: { $ne: true } }, "name fullName email role parentId createdAt").sort({ createdAt: 1 }).lean()
    const dmIds = new Set(allUsers.filter(u => u.role === "digital_marketing").map(u => String(u._id)))
    const users = allUsers.filter(u =>
      !["digital_marketing", "vendor"].includes(u.role) &&
      !(u.parentId && dmIds.has(String(u.parentId)) && !["admin", "semi_admin"].includes(u.role))
    )

    const buildTree = (pid) =>
      users
        .filter(u => String(u.parentId) === String(pid))
        .map(u => ({
          id: String(u._id),
          name: u.name,
          fullName: u.fullName || "",
          email: u.email || "",
          role: u.role,
          children: buildTree(String(u._id))
        }))

    const buildDmSubtree = (pid) =>
      allUsers
        .filter(u => String(u.parentId) === String(pid) && !["admin", "semi_admin", "digital_marketing"].includes(u.role))
        .map(u => ({
          id: String(u._id),
          name: u.name,
          fullName: u.fullName || "",
          email: u.email || "",
          role: u.role,
          children: buildDmSubtree(String(u._id))
        }))

    const dmTrees = allUsers
      .filter(u => u.role === "digital_marketing")
      .map(dm => {
        const children = buildDmSubtree(String(dm._id))
        return {
          id: String(dm._id),
          name: dm.name,
          fullName: dm.fullName || "",
          email: dm.email || "",
          role: "digital_marketing",
          isRoutingDesk: true,
          leadCount: children.length,
          children
        }
      })

    const vendorTrees = allUsers
      .filter(u => u.role === "vendor")
      .map(v => ({
        id: String(v._id),
        name: v.name,
        fullName: v.fullName || "",
        email: v.email || "",
        role: "vendor",
        isVendorDesk: true,
        children: []
      }))

    /* ================= ADMIN ================= */
    if (["admin", "semi_admin"].includes(req.user.role)) {
      console.log("👉 Admin full tree")
      const adminUser = users.find(u => u.role === "admin")
      const adminId = adminUser ? String(adminUser._id) : null
      const nonAdminIds = new Set(users.filter(u => u.role !== "admin").map(u => String(u._id)))
      let topLevel = users.filter(u => {
        if (u.role === "admin") return false
        const pid = u.parentId ? String(u.parentId) : null
        if (!pid || pid === "null" || pid === "") return true
        if (adminId && pid === adminId) return true
        if (!nonAdminIds.has(pid)) return true
        return false
      }).map(u => ({
        id: String(u._id),
        name: u.name,
        fullName: u.fullName || "",
        email: u.email || "",
        role: u.role,
        children: buildTree(String(u._id))
      }))
      const semiRoots = topLevel.filter(u => u.role === "semi_admin")
      const directSalesRoots = topLevel.filter(u => u.role !== "semi_admin")
      if (semiRoots.length > 0) {
        if (directSalesRoots.length > 0) {
          semiRoots[0].children = [...(semiRoots[0].children || []), ...directSalesRoots]
        }
        topLevel = semiRoots
      }
      console.log("🌳 Admin topLevel:", topLevel.length)
      return res.json({
        success: true,
        tree: [{ id: adminId || "admin", name: adminUser?.name || "Admin", fullName: adminUser?.fullName || "Administrator", role: "admin", children: topLevel }],
        dmTrees,
        vendorTrees
      })
    }

    /* ================= DISTRIBUTOR / SELLER ================= */

    const me = users.find(
      u => String(u._id) === String(req.user.id)
    )

    if (!me) {
      console.log("❌ User not found in DB")
      return res.json({ success: true, tree: [] })
    }

    return res.json({
      success: true,
      tree: [
        {
          id: String(me._id),
          name: me.name,
          fullName: me.fullName || "",
          email: me.email || "",
          role: me.role,
          children: buildTree(String(me._id))
        }
      ]
    })

  } catch (err) {
    console.error("❌ Tree error:", err)
    return res.status(500).json({
      success: false,
      message: "Server error"
    })
  }
})

/*
=====================================================
GET ALL USERS CREATED BY CURRENT USER
=====================================================
*/
router.get("/my-users", auth, async (req, res) => {
  try {
    const users = await User.find({
      parentId: req.user.id,
      isDeleted: { $ne: true }
    }).select("name fullName email role phone address createdAt").lean()

    res.json({
      success: true,
      users
    })

  } catch (err) {
    console.error("❌ My users error:", err.message)
    res.status(500).json({
      success: false,
      message: "Server error"
    })
  }
})

/*
=====================================================
SELLER / DISTRIBUTOR → WALLET + HISTORY
=====================================================
*/
router.get("/wallet", auth, async (req, res) => {
  try {
    const [user, history] = await Promise.all([
      User.findById(req.user.id)
        .select("coinBalance walletBalance totalCommissionEarned totalCoinEarned")
        .lean(),
      Commission.find({ toUser: req.user.id })
        .sort({ createdAt: -1 })
        .limit(50)
        .lean(),
    ])
    if (!user) {
      return res.status(404).json({
        success: false,
        message: "User not found"
      })
    }

    res.json({
      success: true,
      coinBalance: user.coinBalance || 0,
      walletBalance: user.walletBalance || 0,
      totalCommissionEarned: user.totalCommissionEarned || 0,
      totalCoinEarned: user.totalCoinEarned || 0,
      history
    })

  } catch (err) {
      console.error("❌ Wallet API error:", err.message)
      res.status(500).json({
        success: false,
        message: "Failed to load wallet"
      })
  }
})

/*
=====================================================
ADMIN → ALL USERS WALLET
=====================================================
*/
router.get(
  "/wallet/all",
  auth,
  allowRoles("admin", "semi_admin"),
  async (req, res) => {
    try {
      const users = await User.find()
        .select("name email role coinBalance walletBalance totalCommissionEarned totalCoinEarned")
        .lean()

      res.json({
        success: true,
        users
      })
    } catch (err) {
      console.error("❌ Wallet all error:", err.message)
      res.status(500).json({
        success: false,
        message: "Failed to load wallets"
      })
    }
  }
)

/* =====================================================
   ⭐ GET MY PROFILE
===================================================== */
router.get("/me", auth, async (req, res) => {
  try {
    const user = await User.findById(req.user.id)
      .select(
        "name fullName email role phone address parentId coinBalance walletBalance " +
        "isVendor canCreateUsers canCreateDS rankLocked drpWallet totalDRPEarned totalDRPWithdrawn " +
        "vendorWallet totalVendorEarned totalVendorWithdrawn vendorPaymentDetails vendorBusinessDetails " +
        "royaltyWallet totalRoyaltyEarned totalRoyaltyWithdrawn " +
        "rankUpdatedAt lastWeeklyCheckAt downgradedFrom downgradedAt wasDowngradedFromDistributor wasDowngradedFromSuperDS createdAt"
      )
      .populate("parentId", "name role")
      .lean()

    if (!user) return res.status(404).json({ msg: "User not found" })

    res.json(user)
  } catch (err) {
    res.status(500).json({ msg: err.message })
  }
})

/* =====================================================
   ⭐ UPDATE MY PROFILE
===================================================== */
router.put("/profile/update", auth, async (req, res) => {
  try {
    const { fullName, phone, address } = req.body

    const user = await User.findByIdAndUpdate(
      req.user.id,
      { fullName: fullName?.trim() || "", phone: phone?.trim() || "", address: address?.trim() || "" },
      { new: true }
    ).select("name fullName email role phone address")

    if (!user) return res.status(404).json({ msg: "User not found" })

    res.json({ success: true, user })
  } catch (err) {
    res.status(500).json({ msg: err.message })
  }
})

/* =====================================================
   ⭐ ADMIN UPDATE ANY USER PROFILE (FullName, Phone, Address, Name)
===================================================== */
router.put("/admin/update/:id", auth, allowRoles("admin", "semi_admin"), async (req, res) => {
  try {
    const { fullName, phone, address, name } = req.body
    if (req.user.role === "semi_admin") {
      const targetUser = await User.findById(req.params.id).select("role").lean()
      if (targetUser && ["admin", "semi_admin"].includes(targetUser.role)) {
        return res.status(403).json({ msg: "Semi-Admin cannot modify Admin accounts" })
      }
    }
    const updateData = {}
    if (fullName !== undefined) updateData.fullName = fullName.trim()
    if (phone !== undefined)    updateData.phone    = phone.trim()
    if (address !== undefined)  updateData.address  = address.trim()
    if (name !== undefined && name.trim()) updateData.name = name.trim()

    const user = await User.findByIdAndUpdate(
      req.params.id,
      updateData,
      { new: true }
    ).select("name fullName email role phone address")

    if (!user) return res.status(404).json({ msg: "User not found" })
    const actor = actorIdentity(req.user)
    await logAudit({
      category: "account",
      action: "user_profile_updated",
      summary: `${actor.actorName} updated profile for ${user.fullName || user.name} (${user.name})`,
      status: "info",
      actorType: actor.actorType,
      actorId: actor.actorId,
      actorName: actor.actorName,
      targetUserId: user._id,
      targetUserName: user.name,
      refModel: "User",
      refId: user._id,
      after: updateData,
    })
    res.json({ success: true, user })
  } catch (err) {
    res.status(500).json({ msg: err.message })
  }
})

/* =====================================================
   ⭐ MY DOWNLINE FLAT — for order on behalf of
   Returns all users below the logged-in seller/distributor
===================================================== */
router.get("/my-downline", auth, async (req, res) => {
  try {
    const me = await User.findById(req.user.id).select("name role")
    if (!me) return res.status(404).json({ msg: "User not found" })

    // Single query for all active users — 100x faster than recursive DB roundtrips
    const allUsers = await User.find({ isDeleted: { $ne: true } })
      .select("name fullName role _id parentId phone createdAt")
      .lean()

    const userMap = new Map()
    for (const u of allUsers) {
      const pid = u.parentId ? String(u.parentId) : "root"
      if (!userMap.has(pid)) userMap.set(pid, [])
      userMap.get(pid).push(u)
    }

    const getDownline = (parentId, level = 1) => {
      const children = userMap.get(String(parentId)) || []
      const result = []
      for (const child of children) {
        if (!["digital_marketing", "vendor", "admin", "semi_admin"].includes(child.role)) {
          result.push({ ...child, level })
        }
        result.push(...getDownline(child._id, level + 1))
      }
      return result
    }

    const downline = getDownline(req.user.id)
    res.json({ me: { _id: me._id, name: me.name, role: me.role }, downline })
  } catch (err) {
    console.error("Downline fetch error:", err)
    res.status(500).json({ msg: "Failed" })
  }
})

export default router
