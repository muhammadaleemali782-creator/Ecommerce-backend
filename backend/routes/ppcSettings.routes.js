import express from "express"
import auth from "../middleware/auth.js"
import allowRoles from "../middleware/allowRoles.js"
import PPCSettings from "../models/PPCSettings.js"
import Commission from "../commission/commission.model.js"
import User from "../models/User.js"
import Order from "../models/Order.js"
import { logAudit, actorIdentity } from "../models/AuditLog.js"

const router = express.Router()

// Get settings
router.get("/", auth, async (req, res) => {
  try {
    const settings = await PPCSettings.getSettings()
    res.json(settings)
  } catch (err) {
    res.status(500).json({ message: "Failed to load settings" })
  }
})

// Update settings (Admin & Semi-Admin)
router.post("/update", auth, allowRoles("admin", "semi_admin"), async (req, res) => {
  try {
    
    const {
      basePPCValue,
      distributionRates,
      userOrderDistributionRates,
      minimumWithdrawal,
      levelUpThresholds,
      levelNames,
      levelRewards,
      // ✅ Seller Level Settings (Direct Seller Wallet)
      sellerLevelUpThresholds,
      sellerLevelNames,
      sellerLevelRewards,
      // ✅ User Wallet Level Settings (separate from Direct Seller Wallet)
      userWalletLevelUpThresholds,
      userWalletLevelNames,
      userWalletLevelRewards,
      // ✅ Distributor's OWN Direct Seller Wallet — separate from Seller's Direct Seller Wallet
      distSellerLevelUpThresholds,
      distSellerLevelNames,
      distSellerLevelRewards,
    } = req.body

    let settings = await PPCSettings.getSettings()

    if (basePPCValue !== undefined) settings.basePPCValue = Number(basePPCValue)

    if (req.body.equalThreeWaySplit !== undefined) {
      settings.equalThreeWaySplit = Boolean(req.body.equalThreeWaySplit)
    }

    if (distributionRates) {
      if (distributionRates.direct !== undefined)      settings.distributionRates.direct      = Number(distributionRates.direct)
      if (distributionRates.parent !== undefined)      settings.distributionRates.parent      = Number(distributionRates.parent)
      if (distributionRates.distributor !== undefined) settings.distributionRates.distributor = Number(distributionRates.distributor)
    }

    // ⭐ NEW: User-order split (jab "user" role khud sale kare — no seller involved)
    if (userOrderDistributionRates) {
      if (!settings.userOrderDistributionRates) settings.userOrderDistributionRates = {}
      if (userOrderDistributionRates.directSeller !== undefined)
        settings.userOrderDistributionRates.directSeller = Number(userOrderDistributionRates.directSeller)
      if (userOrderDistributionRates.distributor !== undefined)
        settings.userOrderDistributionRates.distributor = Number(userOrderDistributionRates.distributor)
    }

    if (minimumWithdrawal !== undefined) settings.minimumWithdrawal = Number(minimumWithdrawal)

    if (req.body.googleSheetWebhookUrl !== undefined) {
      settings.googleSheetWebhookUrl = String(req.body.googleSheetWebhookUrl || "").trim()
    }

    // ⭐ Monthly Lifetime Salary Payout Date (1 to 28)
    if (req.body.salaryPayoutDay !== undefined) {
      const day = parseInt(req.body.salaryPayoutDay)
      if (day >= 1 && day <= 28) {
        settings.salaryPayoutDay = day
      }
    }

    // ✅ Dynamic Distributor Level Thresholds
    if (levelUpThresholds && typeof levelUpThresholds === "object") {
      const sanitized = {}
      for (const [k, v] of Object.entries(levelUpThresholds)) {
        if (v !== undefined && v !== null && v !== "") sanitized[k] = Number(v)
      }
      settings.levelUpThresholds = sanitized
      settings.markModified("levelUpThresholds")
    }

    // ✅ Dynamic Distributor Level Names
    if (levelNames && typeof levelNames === "object") {
      const sanitized = {}
      for (const [k, v] of Object.entries(levelNames)) {
        if (v !== undefined && v !== null) sanitized[k] = String(v)
      }
      settings.levelNames = sanitized
      settings.markModified("levelNames")
    }

    // ✅ Dynamic Distributor Level Rewards
    if (levelRewards && typeof levelRewards === "object") {
      const sanitized = {}
      for (const [k, v] of Object.entries(levelRewards)) {
        if (v !== undefined && v !== null) sanitized[k] = String(v)
      }
      settings.levelRewards = sanitized
      settings.markModified("levelRewards")
    }

    // ✅ Dynamic Seller Level Thresholds
    if (sellerLevelUpThresholds && typeof sellerLevelUpThresholds === "object") {
      const sanitized = {}
      for (const [k, v] of Object.entries(sellerLevelUpThresholds)) {
        if (v !== undefined && v !== null && v !== "") sanitized[k] = Number(v)
      }
      settings.sellerLevelUpThresholds = sanitized
      settings.markModified("sellerLevelUpThresholds")
    }

    // ✅ Dynamic Seller Level Names
    if (sellerLevelNames && typeof sellerLevelNames === "object") {
      const sanitized = {}
      for (const [k, v] of Object.entries(sellerLevelNames)) {
        if (v !== undefined && v !== null) sanitized[k] = String(v)
      }
      settings.sellerLevelNames = sanitized
      settings.markModified("sellerLevelNames")
    }

    // ✅ Dynamic Seller Level Rewards
    if (sellerLevelRewards && typeof sellerLevelRewards === "object") {
      const sanitized = {}
      for (const [k, v] of Object.entries(sellerLevelRewards)) {
        if (v !== undefined && v !== null) sanitized[k] = String(v)
      }
      settings.sellerLevelRewards = sanitized
      settings.markModified("sellerLevelRewards")
    }

    // ✅ User Wallet Level Settings (if passed)
    if (userWalletLevelUpThresholds && typeof userWalletLevelUpThresholds === "object") {
      const sanitized = {}
      for (const [k, v] of Object.entries(userWalletLevelUpThresholds)) {
        if (v !== undefined && v !== null && v !== "") sanitized[k] = Number(v)
      }
      settings.userWalletLevelUpThresholds = sanitized
      settings.markModified("userWalletLevelUpThresholds")
    }
    if (userWalletLevelNames && typeof userWalletLevelNames === "object") {
      const sanitized = {}
      for (const [k, v] of Object.entries(userWalletLevelNames)) {
        if (v !== undefined && v !== null) sanitized[k] = String(v)
      }
      settings.userWalletLevelNames = sanitized
      settings.markModified("userWalletLevelNames")
    }
    if (userWalletLevelRewards && typeof userWalletLevelRewards === "object") {
      const sanitized = {}
      for (const [k, v] of Object.entries(userWalletLevelRewards)) {
        if (v !== undefined && v !== null) sanitized[k] = String(v)
      }
      settings.userWalletLevelRewards = sanitized
      settings.markModified("userWalletLevelRewards")
    }

    // ✅ Dist Seller Level Settings (if passed)
    if (distSellerLevelUpThresholds && typeof distSellerLevelUpThresholds === "object") {
      const sanitized = {}
      for (const [k, v] of Object.entries(distSellerLevelUpThresholds)) {
        if (v !== undefined && v !== null && v !== "") sanitized[k] = Number(v)
      }
      settings.distSellerLevelUpThresholds = sanitized
      settings.markModified("distSellerLevelUpThresholds")
    }
    if (distSellerLevelNames && typeof distSellerLevelNames === "object") {
      const sanitized = {}
      for (const [k, v] of Object.entries(distSellerLevelNames)) {
        if (v !== undefined && v !== null) sanitized[k] = String(v)
      }
      settings.distSellerLevelNames = sanitized
      settings.markModified("distSellerLevelNames")
    }
    if (distSellerLevelRewards && typeof distSellerLevelRewards === "object") {
      const sanitized = {}
      for (const [k, v] of Object.entries(distSellerLevelRewards)) {
        if (v !== undefined && v !== null) sanitized[k] = String(v)
      }
      settings.distSellerLevelRewards = sanitized
      settings.markModified("distSellerLevelRewards")
    }

    // ⭐ DRP Global Default Settings (for Direct Sellers / DS)
    if (req.body.drpDefaultType !== undefined && ["percent", "fixed"].includes(req.body.drpDefaultType)) {
      settings.drpDefaultType = req.body.drpDefaultType
    }
    if (req.body.drpDefaultValue !== undefined && req.body.drpDefaultValue !== "") {
      settings.drpDefaultValue = Math.max(0, Number(req.body.drpDefaultValue) || 0)
    }

    // ⭐ Single-ID Rank Upgrade, Weekly Maintenance & Re-Upgrade Settings
    if (req.body.rankRules && typeof req.body.rankRules === "object") {
      if (!settings.rankRules) settings.rankRules = {}
      const r = req.body.rankRules
      const numFields = [
        "dsUpgradeOrderPPC",
        "superDsUpgradeOrderPPC",
        "distributorUpgradeOrderPPC",
        "weeklyMaintainSuperDSPPC",
        "weeklyMaintainDistributorPPC",
        "reUpgradeSuperDSPPC",
        "reUpgradeDistributorPPC",
        "rankCooldownDays",
      ]
      for (const f of numFields) {
        if (r[f] !== undefined && r[f] !== "") settings.rankRules[f] = Math.max(0, Number(r[f]) || 0)
      }
      if (r.weeklyMaintainEnabled !== undefined) {
        settings.rankRules.weeklyMaintainEnabled = Boolean(r.weeklyMaintainEnabled)
      }
      settings.markModified("rankRules")
    }

    // ⭐ Admin Global Creation & Vendor Feature Toggles
    if (req.body.creationControls && typeof req.body.creationControls === "object") {
      if (!settings.creationControls) settings.creationControls = {}
      const c = req.body.creationControls
      if (c.allowAnyUserCreateUser !== undefined) settings.creationControls.allowAnyUserCreateUser = Boolean(c.allowAnyUserCreateUser)
      if (c.allowAnyUserCreateDS !== undefined) settings.creationControls.allowAnyUserCreateDS = Boolean(c.allowAnyUserCreateDS)
      if (c.vendorFeatureEnabled !== undefined) settings.creationControls.vendorFeatureEnabled = Boolean(c.vendorFeatureEnabled)
      settings.markModified("creationControls")
    }

    settings.markModified("levelUpThresholds")
    settings.markModified("levelNames")
    settings.markModified("levelRewards")
    settings.markModified("sellerLevelUpThresholds")
    settings.markModified("sellerLevelNames")
    settings.markModified("sellerLevelRewards")
    settings.markModified("userWalletLevelUpThresholds")
    settings.markModified("userWalletLevelNames")
    settings.markModified("userWalletLevelRewards")
    settings.markModified("distSellerLevelUpThresholds")
    settings.markModified("distSellerLevelNames")
    settings.markModified("distSellerLevelRewards")
    settings.markModified("userOrderDistributionRates")
    
    settings.lastUpdatedBy = req.user.id
    await settings.save()

    const actor = actorIdentity(req.user)
    await logAudit({
      category: "system",
      action: "ppc_settings_updated",
      summary: `${actor.actorName} updated Distribution Wallet / Profit % settings (PPC=Rs.${settings.basePPCValue}, DRP=${settings.drpDefaultValue}${settings.drpDefaultType === "percent" ? "%" : "Rs"})`,
      status: "approved",
      actorType: actor.actorType,
      actorId: actor.actorId,
      actorName: actor.actorName,
      refModel: "PPCSettings",
      refId: settings._id,
      after: {
        basePPCValue: settings.basePPCValue,
        equalThreeWaySplit: settings.equalThreeWaySplit,
        distributionRates: settings.distributionRates,
        userOrderDistributionRates: settings.userOrderDistributionRates,
        drpDefaultType: settings.drpDefaultType,
        drpDefaultValue: settings.drpDefaultValue,
      },
    })
    
    console.log("✅ PPC settings updated")
    
    res.json({ 
      success: true, 
      message: "Settings updated",
      settings 
    })
    
  } catch (err) {
    console.error("Update settings error:", err)
    res.status(500).json({ message: "Failed to update settings" })
  }
})

/* ── GET /api/ppc-settings/ledger — Full statement history for logged-in user ── */
const describeSlot = (r) => {
  const pt = r.positionType || "direct"
  if (pt === "company_direct") return { slotLabel: "Slot 1: Direct Selling Profit (Unclaimed)", reason: "Order ke waqt buyer/seller par DSP unlocked Super DS/Distributor absent tha, isliye ye hissa Company Account me gaya." }
  if (pt === "company_parent") return { slotLabel: "Slot 2: Direct Team Profit (Unclaimed)", reason: "Upline me team parent (DTP) absent tha, isliye ye hissa Company Account me gaya." }
  if (pt === "company_distributor") return { slotLabel: "Slot 3: Distributorship Profit (Unclaimed)", reason: "Upline me koi Distributor absent tha, isliye ye hissa Company Account me gaya." }
  if (pt === "direct") return { slotLabel: "Direct Selling Profit (DSP) · Slot 1", reason: "Buyer/seller ko direct sale par Direct Selling Profit (DSP) mila." }
  if (pt === "parent") return { slotLabel: "Direct Team Profit (DTP) · Slot 2", reason: "Upline team parent ko Direct Team Profit (DTP) mila." }
  if (pt === "distributor") return { slotLabel: "Distributorship Profit (DP) · Slot 3", reason: "Upline Network Distributor ko Distributorship Profit (DP) share mila." }
  if (pt === "ds_drp") return { slotLabel: "Direct Retail Profit (DRP) Cash", reason: "Direct sale par net cash Direct Retail Profit (DRP) seedha seller/member ke DRP Wallet me gaya." }
  if (pt === "vendor_payout") return { slotLabel: "Vendor Product Cost", reason: "Product owner (Vendor) ko base price payout mila." }
  return { slotLabel: pt, reason: "" }
}

const buildLedgerResponse = async ({ targetUserId, viewerRole, startDate, endDate, walletType }) => {
  const userDoc = await User.findById(targetUserId).select("name fullName role distributorWallet sellerWallet userWalletAsSeller sellerWalletAsSeller drpWallet vendorWallet royaltyWallet companyWallet totalPPCEarned totalDRPEarned totalVendorEarned totalCompanyPPCEarned")
  if (!userDoc) return null

  const query = { toUser: targetUserId, status: { $ne: "rejected" } }
  if (startDate || endDate) {
    query.createdAt = {}
    if (startDate) query.createdAt.$gte = new Date(startDate)
    if (endDate) {
      const e = new Date(endDate)
      e.setHours(23, 59, 59, 999)
      query.createdAt.$lte = e
    }
  }
  if (walletType && walletType !== "all") {
    query.walletType = walletType
  }

  const records = await Commission.find(query)
    .populate("fromUser", "name fullName role phone email")
    .populate("toUser", "name fullName role")
    .populate("orderId", "total subtotal discountTotal drpGrossTotal drpNetTotal status createdAt")
    .sort({ createdAt: -1 })
    .limit(200)

  const orderIds = [...new Set(records.map(r => r.orderId?._id).filter(Boolean))]
  const breakdownByOrder = new Map()
  if (orderIds.length > 0) {
    const splitFilter = { orderId: { $in: orderIds }, status: { $ne: "rejected" } }
    if (!["admin", "semi_admin"].includes(viewerRole)) splitFilter.toUser = targetUserId
    const allSplits = await Commission.find(splitFilter)
      .populate("toUser", "name fullName role")
      .sort({ level: 1, createdAt: 1 })
      .lean()

    for (const s of allSplits) {
      const oid = String(s.orderId)
      if (!breakdownByOrder.has(oid)) breakdownByOrder.set(oid, [])
      const { slotLabel, reason } = describeSlot(s)
      breakdownByOrder.get(oid).push({
        _id: s._id,
        commissionType: s.commissionType || "ppc",
        positionType: s.positionType || "direct",
        slotLabel,
        reason,
        walletType: s.walletType,
        percentageShare: s.percentageShare || 0,
        ppcCount: s.ppcCount || 0,
        rupeeValue: s.rupeeValue || s.amount || 0,
        drpGross: s.drpGross || 0,
        discountGiven: s.discountGiven || 0,
        toUser: s.toUser ? {
          _id: s.toUser._id,
          name: s.toUser.name,
          fullName: s.toUser.fullName || s.toUser.name,
          role: s.toUser.role,
        } : null,
      })
    }
  }

  return {
    success: true,
    user: {
      _id: userDoc._id,
      name: userDoc.name,
      fullName: userDoc.fullName || userDoc.name,
      role: userDoc.role,
      distributorWallet: userDoc.distributorWallet || 0,
      sellerWallet: userDoc.sellerWallet || 0,
      userWalletAsSeller: userDoc.userWalletAsSeller || 0,
      sellerWalletAsSeller: userDoc.sellerWalletAsSeller || 0,
      drpWallet: userDoc.drpWallet || 0,
      vendorWallet: userDoc.vendorWallet || 0,
      royaltyWallet: userDoc.royaltyWallet || 0,
      companyWallet: userDoc.companyWallet || 0,
      totalPPCEarned: userDoc.totalPPCEarned || 0,
      totalDRPEarned: userDoc.totalDRPEarned || 0,
      totalVendorEarned: userDoc.totalVendorEarned || 0,
      totalCompanyPPCEarned: userDoc.totalCompanyPPCEarned || 0,
    },
    totalCount: records.length,
    ledger: records.map(r => {
      const oid = r.orderId?._id ? String(r.orderId._id) : null
      const orderSplits = oid ? (breakdownByOrder.get(oid) || []) : []
      return {
        _id: r._id,
        date: r.createdAt,
        commissionType: r.commissionType || "ppc",
        ppcCount: r.ppcCount || 0,
        ppcBaseRate: r.ppcBaseRate || 40,
        percentageShare: r.percentageShare || 50,
        rupeeValue: r.rupeeValue || 0,
        drpGross: r.drpGross || 0,
        discountGiven: r.discountGiven || 0,
        positionType: r.positionType || "direct",
        walletType: r.walletType,
        isUserOrder: r.isUserOrder || false,
        fromUser: r.fromUser ? {
          _id: r.fromUser._id,
          name: r.fromUser.name,
          fullName: r.fromUser.fullName || r.fromUser.name,
          role: r.fromUser.role,
          phone: r.fromUser.phone,
        } : null,
        order: r.orderId ? {
          _id: r.orderId._id,
          total: r.orderId.total,
          subtotal: r.orderId.subtotal || r.orderId.total,
          discountTotal: r.orderId.discountTotal || 0,
          status: r.orderId.status,
        } : null,
        orderSplits,
        chainInfo: r.chainInfo || {},
      }
    }),
  }
}

const buildGlobalLedgerResponse = async ({ startDate, endDate, walletType }) => {
  const rootAdmin = await User.findOne({ role: "admin", isDeleted: { $ne: true } })
    .sort({ createdAt: 1 })
    .select("name fullName role companyWallet totalCompanyPPCEarned")
    .lean()

  const query = { orderId: { $ne: null }, status: { $ne: "rejected" } }
  if (startDate || endDate) {
    query.createdAt = {}
    if (startDate) query.createdAt.$gte = new Date(startDate)
    if (endDate) {
      const e = new Date(endDate)
      e.setHours(23, 59, 59, 999)
      query.createdAt.$lte = e
    }
  }
  if (walletType && walletType !== "all") {
    query.walletType = walletType
  }

  const allRecords = await Commission.find(query)
    .populate("fromUser", "name fullName role phone email")
    .populate("toUser", "name fullName role")
    .populate("orderId", "total subtotal discountTotal drpGrossTotal drpNetTotal status createdAt")
    .sort({ createdAt: -1, level: 1 })
    .limit(1000)
    .lean()

  const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100
  const orderMap = new Map()
  const ledger = []

  for (const r of allRecords) {
    const ord = r.orderId
    if (!ord?._id) continue
    if (ord.status && ord.status !== "confirmed") continue
    const oid = String(ord._id)
    let entry = orderMap.get(oid)
    const { slotLabel, reason } = describeSlot(r)
    const slice = {
      _id: r._id,
      commissionType: r.commissionType || "ppc",
      positionType: r.positionType || "direct",
      slotLabel,
      reason,
      walletType: r.walletType,
      percentageShare: r.percentageShare || 0,
      ppcCount: r.ppcCount || 0,
      rupeeValue: r.rupeeValue || r.amount || 0,
      drpGross: r.drpGross || 0,
      discountGiven: r.discountGiven || 0,
      toUser: r.toUser ? {
        _id: r.toUser._id,
        name: r.toUser.name,
        fullName: r.toUser.fullName || r.toUser.name,
        role: r.toUser.role,
      } : null,
    }
    if (!entry) {
      entry = {
        _id: `global_${oid}`,
        date: ord.createdAt || r.createdAt,
        isGlobalMerged: true,
        commissionType: "global_merged",
        ppcCount: 0,
        ppcBaseRate: r.ppcBaseRate || 40,
        percentageShare: 0,
        rupeeValue: 0,
        companyPPC: 0,
        companyRupees: 0,
        memberPPC: 0,
        memberRupees: 0,
        drpRupees: 0,
        vendorRupees: 0,
        slotCount: 0,
        positionType: "global_merged",
        walletType: "global",
        isUserOrder: Boolean(r.isUserOrder),
        fromUser: r.fromUser ? {
          _id: r.fromUser._id,
          name: r.fromUser.name,
          fullName: r.fromUser.fullName || r.fromUser.name,
          role: r.fromUser.role,
          phone: r.fromUser.phone,
        } : null,
        order: {
          _id: ord._id,
          total: ord.total,
          subtotal: ord.subtotal || ord.total,
          discountTotal: ord.discountTotal || 0,
          status: ord.status,
        },
        orderSplits: [],
        chainInfo: r.chainInfo || {},
      }
      orderMap.set(oid, entry)
      ledger.push(entry)
    }
    const rAmt = Number(r.rupeeValue || r.amount || 0)
    const rPpc = Number(r.ppcCount || 0)
    entry.orderSplits.push(slice)
    entry.slotCount += 1
    if (slice.commissionType === "company_ppc") {
      entry.companyPPC = round2(entry.companyPPC + rPpc)
      entry.companyRupees = round2(entry.companyRupees + rAmt)
      entry.ppcCount = round2(entry.ppcCount + rPpc)
      entry.rupeeValue = round2(entry.rupeeValue + rAmt)
    } else if (slice.commissionType === "drp") {
      entry.drpRupees = round2(entry.drpRupees + rAmt)
      entry.memberRupees = round2(entry.memberRupees + rAmt)
      entry.rupeeValue = round2(entry.rupeeValue + rAmt)
    } else if (slice.commissionType === "vendor") {
      entry.vendorRupees = round2(entry.vendorRupees + rAmt)
    } else {
      entry.memberPPC = round2(entry.memberPPC + rPpc)
      entry.memberRupees = round2(entry.memberRupees + rAmt)
      entry.ppcCount = round2(entry.ppcCount + rPpc)
      entry.rupeeValue = round2(entry.rupeeValue + rAmt)
    }
  }

  return {
    success: true,
    isGlobalView: true,
    user: {
      _id: rootAdmin?._id || null,
      name: rootAdmin?.name || "Admin",
      fullName: rootAdmin?.fullName || "Company Account",
      role: "admin",
      companyWallet: rootAdmin?.companyWallet || 0,
      totalCompanyPPCEarned: rootAdmin?.totalCompanyPPCEarned || 0,
    },
    totalCount: ledger.length,
    ledger,
  }
}

router.get("/ledger", auth, allowRoles("distributor", "super_ds", "seller", "user", "admin", "semi_admin"), async (req, res) => {
  try {
    const { startDate, endDate, walletType, scope } = req.query
    if (["admin", "semi_admin"].includes(req.user.role) && scope !== "company") {
      const globalData = await buildGlobalLedgerResponse({ startDate, endDate, walletType })
      return res.json(globalData)
    }
    let effectiveTargetUserId = req.user.id
    if (req.user.role === "semi_admin") {
      const rootAdmin = await User.findOne({ role: "admin", isDeleted: { $ne: true } })
        .sort({ createdAt: 1 })
        .select("_id")
        .lean()
      if (rootAdmin?._id) effectiveTargetUserId = rootAdmin._id
    }
    const data = await buildLedgerResponse({
      targetUserId: effectiveTargetUserId,
      viewerRole: req.user.role,
      startDate,
      endDate,
      walletType,
    })
    if (!data) return res.status(404).json({ success: false, message: "User not found" })
    res.json(data)
  } catch (err) {
    console.error("Ledger error:", err)
    res.status(500).json({ success: false, message: "Failed to load PPC ledger" })
  }
})

router.get("/ledger/:userId", auth, allowRoles("admin", "semi_admin"), async (req, res) => {
  try {
    const { startDate, endDate, walletType } = req.query
    const data = await buildLedgerResponse({
      targetUserId: req.params.userId,
      viewerRole: "admin",
      startDate,
      endDate,
      walletType,
    })
    if (!data) return res.status(404).json({ success: false, message: "User not found" })
    res.json(data)
  } catch (err) {
    console.error("Admin user ledger error:", err)
    res.status(500).json({ success: false, message: "Failed to load user PPC ledger" })
  }
})

// ⭐ Admin triggers monthly lifetime salary payout manually
router.post("/run-salary-payout", auth, allowRoles("admin", "semi_admin"), async (req, res) => {
  try {
    const { executeMonthlySalaryPayout } = await import("../services/salaryPayoutService.js")
    const actor = actorIdentity(req.user)
    const result = await executeMonthlySalaryPayout({ triggeredBy: `${actor.actorType}_manual` })
    await logAudit({
      category: "money",
      action: "salary_payout_triggered",
      summary: `${actor.actorName} ran Monthly Salary Payout (${result?.creditedCount || 0} users, Rs.${result?.totalAmountCredited || 0})`,
      status: "approved",
      actorType: actor.actorType,
      actorId: actor.actorId,
      actorName: actor.actorName,
      amountRupees: Number(result?.totalAmountCredited || 0),
      meta: result,
    })
    res.json(result)
  } catch (err) {
    res.status(500).json({ success: false, message: err.message })
  }
})

// ⭐ Admin views Company Account (Unclaimed PPC Wallet + ledger)
router.get("/company-account", auth, allowRoles("admin", "semi_admin"), async (req, res) => {
  try {
    const adminAcc = await User.findOne({ role: "admin", isDeleted: { $ne: true } })
      .sort({ createdAt: 1 })
      .select("_id name fullName email companyWallet totalCompanyPPCEarned")
      .lean()
    const ledger = await Commission.find({ commissionType: "company_ppc", status: { $ne: "rejected" } })
      .populate("fromUser", "name fullName role")
      .populate("orderId", "total createdAt")
      .sort({ createdAt: -1 })
      .limit(100)
      .lean()
    res.json({
      success: true,
      companyWallet: adminAcc?.companyWallet || 0,
      totalCompanyPPCEarned: adminAcc?.totalCompanyPPCEarned || 0,
      accountName: adminAcc?.fullName || adminAcc?.name || "Company Account",
      ledger,
    })
  } catch (err) {
    res.status(500).json({ success: false, message: err.message })
  }
})

// Distribution Wallet (DPC Daily / DPM Monthly / DPQ Quarterly Point Counters) & Closing Profit Summary
router.get("/distribution-wallet", auth, allowRoles("admin", "semi_admin"), async (req, res) => {
  try {
    const [settings, { RoyaltyPool, RoyaltyDistribution, syncRoyaltyCycleFromCommissions }, ProductMod] = await Promise.all([
      PPCSettings.getSettings(),
      import("../models/RoyaltyPool.js"),
      import("../models/Product.js"),
    ])
    const Product = ProductMod.default
    const pool = await RoyaltyPool.getPool()
    await syncRoyaltyCycleFromCommissions(pool, Commission, Number(settings.basePPCValue || 40))

    const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000
    const istNow = new Date(Date.now() + IST_OFFSET_MS)
    const y = istNow.getUTCFullYear()
    const m = istNow.getUTCMonth()
    const d = istNow.getUTCDate()
    const qStartMonth = Math.floor(m / 3) * 3
    const dpcStart = new Date(Date.UTC(y, m, d, 0, 0, 0) - IST_OFFSET_MS)
    const dpmStart = new Date(Date.UTC(y, m, 1, 0, 0, 0) - IST_OFFSET_MS)
    const dpqStart = new Date(Date.UTC(y, qStartMonth, 1, 0, 0, 0) - IST_OFFSET_MS)

    const [confirmedOrders, allComms, products, recentClosings] = await Promise.all([
      Order.find({ status: "confirmed" }).select("total items confirmedAt createdAt").lean(),
      Commission.find({ status: { $ne: "rejected" } })
        .select("commissionType positionType ppcCount rupeeValue amount createdAt")
        .lean(),
      Product.find({}).select("_id ppcReward").lean(),
      RoyaltyDistribution.find().sort({ createdAt: -1 }).limit(12).lean(),
    ])

    const prodPPCMap = new Map(products.map(p => [String(p._id), Number(p.ppcReward ?? 1)]))
    const calcOrderPPC = (ord) => {
      const items = Array.isArray(ord.items) ? ord.items : []
      if (!items.length) return 1
      let sum = 0
      for (const it of items) {
        const pid = it.productId || it._id || it.product
        const unit = prodPPCMap.get(String(pid)) ?? Number(it.ppcReward ?? 1)
        sum += Math.max(0, unit) * Math.max(1, Number(it.qty || it.quantity || 1))
      }
      return Math.round(sum * 100) / 100
    }

    const makeBucket = () => ({
      orders: 0,
      salesRupees: 0,
      totalPPC: 0,
      directRetailProfit: 0,
      directSellingProfit: 0,
      directTeamProfit: 0,
      distributorshipProfit: 0,
      unclaimedCompanyRupees: 0,
      vendorPayoutRupees: 0,
      royaltyPoolEstimateRupees: 0,
    })

    const dpc = makeBucket()
    const dpm = makeBucket()
    const dpq = makeBucket()
    const allTime = makeBucket()

    for (const o of confirmedOrders) {
      const dt = new Date(o.confirmedAt || o.createdAt || 0)
      const ppc = calcOrderPPC(o)
      const rupees = Number(o.total || 0)
      const targets = [allTime]
      if (dt >= dpqStart) targets.push(dpq)
      if (dt >= dpmStart) targets.push(dpm)
      if (dt >= dpcStart) targets.push(dpc)
      for (const b of targets) {
        b.orders += 1
        b.salesRupees += rupees
        b.totalPPC += ppc
      }
    }

    for (const c of allComms) {
      const dt = new Date(c.createdAt || 0)
      const rupees = Number(c.rupeeValue || c.amount || 0)
      const targets = [allTime]
      if (dt >= dpqStart) targets.push(dpq)
      if (dt >= dpmStart) targets.push(dpm)
      if (dt >= dpcStart) targets.push(dpc)
      for (const b of targets) {
        if (c.commissionType === "drp") b.directRetailProfit += rupees
        else if (c.commissionType === "vendor") b.vendorPayoutRupees += rupees
        else if (c.commissionType === "company_ppc") b.unclaimedCompanyRupees += rupees
        else if (c.commissionType === "ppc") {
          if (c.positionType === "direct") b.directSellingProfit += rupees
          else if (c.positionType === "parent") b.directTeamProfit += rupees
          else if (c.positionType === "distributor") b.distributorshipProfit += rupees
        }
      }
    }

    const roundBucket = (b) => {
      for (const k of Object.keys(b)) {
        b[k] = Math.round((Number(b[k]) || 0) * 100) / 100
      }
      b.royaltyPoolEstimateRupees = Math.round((b.totalPPC * Number(pool.poolMultiplier ?? 10)) * 100) / 100
      return b
    }

    res.json({
      success: true,
      windows: {
        dpcStart,
        dpmStart,
        dpqStart,
        currentQuarter: Math.floor(m / 3) + 1,
      },
      counters: {
        dpc: roundBucket(dpc),
        dpm: roundBucket(dpm),
        dpq: roundBucket(dpq),
        allTime: roundBucket(allTime),
      },
      rates: {
        basePPCValue: Number(settings.basePPCValue || 40),
        equalThreeWaySplit: settings.equalThreeWaySplit !== false,
        distributionRates: settings.distributionRates || { direct: 33.34, parent: 33.33, distributor: 33.33 },
        userOrderDistributionRates: settings.userOrderDistributionRates || { direct: 66.67, distributor: 33.33 },
        drpDefaultType: settings.drpDefaultType || "percent",
        drpDefaultValue: Number(settings.drpDefaultValue ?? 10),
        salaryPayoutDay: Number(settings.salaryPayoutDay || 1),
        poolMultiplier: Number(pool.poolMultiplier ?? 10),
      },
      closing: {
        cycleStart: pool.currentCycle?.startDate || null,
        lastDistributedAt: pool.lastDistributedAt || null,
        openCyclePoolRupees: Number(pool.currentCycle?.accumulatedPoolRupees || 0),
        openCycleTotalPPC: Number(pool.currentCycle?.totalCompanyPPC || 0),
        recentClosings,
      },
    })
  } catch (err) {
    console.error("Distribution wallet error:", err)
    res.status(500).json({ success: false, message: err.message })
  }
})

// ⭐ Admin triggers weekly rank maintenance check manually
router.post("/run-weekly-check", auth, allowRoles("admin", "semi_admin"), async (req, res) => {
  try {
    const { checkAndRunWeeklyRankMaintenance } = await import("../services/rankService.js")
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
    res.status(500).json({ success: false, message: err.message })
  }
})

export default router