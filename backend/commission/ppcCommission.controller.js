import Commission from "./commission.model.js"
import User from "../models/User.js"
import Product from "../models/Product.js"
import PPCSettings from "../models/PPCSettings.js"
import { RoyaltyPool } from "../models/RoyaltyPool.js"
import { notifyLevelUp } from "../utils/notifHelper.js"
import { logAudit } from "../models/AuditLog.js"

/*
  ═══════════════════════════════════════════════════════════
  DRP + PPC + VENDOR COMMISSION ENGINE
  ───────────────────────────────────────────────────────────
  Roles & Income Rules:
  - user        → No PPC, No DRP
  - seller (DS) → DRP Cash ₹ ONLY (into drpWallet), ZERO PPC
  - super_ds    → PPC Income ONLY (direct / parent shares), ZERO DRP
  - distributor → PPC Income ONLY + Royalty Pool, ZERO DRP
  - vendor      → vendorBasePrice * qty into vendorWallet on any order
  ═══════════════════════════════════════════════════════════
*/

/* ── Walk up tree to find nearest ancestor of given role, stopping at stopAtRoles ── */
const findAncestorByRole = async (userId, targetRole, stopAtRoles = ["admin"], visited = new Set()) => {
  if (!userId || visited.has(String(userId))) return null
  visited.add(String(userId))

  const parent = await User.findById(userId).select("_id role parentId isDeleted name fullName")
  if (!parent || parent.isDeleted) return null
  if (parent.role === targetRole) return parent
  if (stopAtRoles.includes(parent.role)) return null
  return findAncestorByRole(parent.parentId, targetRole, stopAtRoles, visited)
}

/* ── Walk up tree to find nearest role from a set of target roles ── */
const findNearestInRoles = async (userId, targetRoles, stopAtRoles = ["admin"], visited = new Set()) => {
  if (!userId || visited.has(String(userId))) return null
  visited.add(String(userId))

  const parent = await User.findById(userId).select("_id role parentId isDeleted name fullName drpWallet totalDRPEarned userWalletAsSeller sellerWalletAsSeller totalPPCEarned")
  if (!parent || parent.isDeleted) return null
  if (targetRoles.includes(parent.role)) return parent
  if (stopAtRoles.includes(parent.role)) return null
  return findNearestInRoles(parent.parentId, targetRoles, stopAtRoles, visited)
}

/* ── Save one commission ledger entry ── */
const saveCommission = async ({
  commissionType = "ppc",
  fromUser, toUser, orderId,
  ppcCount, ppcBaseRate,
  positionType, percentageShare,
  rupeeValue,
  drpGross = 0,
  discountGiven = 0,
  walletType, level,
  isUserOrder = false,
  chainInfo = {},
}) => {
  if (!toUser) return
  const recipient = await User.findById(toUser).select("role isDeleted isVendor name")
  if (!recipient || recipient.isDeleted) return

  if (commissionType === "vendor") {
    if (recipient.role === "admin") return
  } else if (commissionType === "company_ppc") {
    if (recipient.role !== "admin") return
  } else if (commissionType === "drp") {
    if (!["seller", "super_ds"].includes(recipient.role)) {
      console.log(`🚫 DRP Skipped: ${recipient.name} (${recipient.role}) — DRP is strictly for DS / direct Super DS`)
      return
    }
  } else {
    // Strictly PPC-eligible ranks only: super_ds & distributor
    if (!["super_ds", "distributor"].includes(recipient.role)) {
      console.log(`🚫 PPC Skipped: ${recipient.name} (${recipient.role}) — PPC requires super_ds or distributor`)
      return
    }
  }

  try {
    const createdComm = await Commission.create({
      commissionType,
      fromUser, toUser, orderId,
      ppcCount, ppcBaseRate,
      positionType, percentageShare,
      rupeeValue, amount: rupeeValue,
      drpGross, discountGiven,
      level, status: "approved",
      walletType,
      isUserOrder,
      chainInfo,
    })
    await logAudit({
      category: "money",
      action: `commission_${commissionType || "ppc"}`,
      summary: `${commissionType === "company_ppc" ? `Company (${positionType})` : commissionType === "drp" ? "DRP Cash" : commissionType === "vendor" ? "Vendor Payout" : `PPC (${positionType})`} -> ${recipient.name} (Order #${orderId ? String(orderId).slice(-6) : "N/A"})`,
      status: "approved",
      actorType: "system",
      actorName: "Commission Engine",
      targetUserId: recipient._id,
      targetUserName: recipient.name,
      amountRupees: Number(rupeeValue || 0),
      amountPPC: Number(ppcCount || 0),
      refModel: "Commission",
      refId: createdComm._id,
      meta: { walletType, percentageShare, orderId: orderId ? String(orderId) : null },
    })
    return true
  } catch (err) {
    if (err?.code === 11000) {
      console.log(`⚠️ Duplicate commission prevented (E11000) for order ${orderId} → ${toUser}`)
      return false
    }
    throw err
  }
}

/* ── Level helper: PPC total se current level nikalo ── */
const calcLevel = (ppcTotal, thresholds = {}) => {
  if (!thresholds || typeof thresholds !== "object") return 0
  const sorted = Object.entries(thresholds)
    .map(([k, v]) => ({ n: parseInt(k.replace("level", "")), v: Number(v) }))
    .filter(item => !isNaN(item.n) && !isNaN(item.v))
    .sort((a, b) => b.n - a.n)
  for (const { n, v } of sorted) {
    if (ppcTotal >= v) return n
  }
  return 0
}

/* ── Level progression notification checker ── */
const checkAndNotifyLevelUp = async (userId, walletKind, oldPPC, newPPC, actualRole = null) => {
  try {
    const settings = await PPCSettings.getSettings()
    const CONFIG = {
      distributorWallet: {
        thresholds: settings.levelUpThresholds || { level1: 100, level2: 500, level3: 1000, level4: 5000 },
        names:      settings.levelNames        || { level1: "Senior Distributor", level2: "Gold Distributor", level3: "Platinum Distributor", level4: "Diamond Distributor" },
        rewards:    settings.levelRewards      || {},
        role:       "distributor",
      },
      distSellerWallet: {
        thresholds: settings.distSellerLevelUpThresholds || { level1: 50, level2: 200, level3: 500, level4: 2000 },
        names:      settings.distSellerLevelNames        || { level1: "Silver Seller", level2: "Gold Seller", level3: "Platinum Seller", level4: "Diamond Seller" },
        rewards:    settings.distSellerLevelRewards      || {},
        role:       "distributor",
      },
      userWallet: {
        thresholds: settings.userWalletLevelUpThresholds || { level1: 50, level2: 200, level3: 500, level4: 2000 },
        names:      settings.userWalletLevelNames        || { level1: "Silver User", level2: "Gold User", level3: "Platinum User", level4: "Diamond User" },
        rewards:    settings.userWalletLevelRewards      || {},
        role:       actualRole || "super_ds",
      },
      sellerWalletAsSeller: {
        thresholds: settings.sellerLevelUpThresholds || { level1: 50, level2: 200, level3: 500, level4: 2000 },
        names:      settings.sellerLevelNames        || { level1: "Silver Seller", level2: "Gold Seller", level3: "Platinum Seller", level4: "Diamond Seller" },
        rewards:    settings.sellerLevelRewards      || {},
        role:       actualRole || "super_ds",
      },
    }

    const cfg = CONFIG[walletKind]
    if (!cfg) return

    const oldLevel = calcLevel(oldPPC, cfg.thresholds)
    const newLevel = calcLevel(newPPC, cfg.thresholds)

    if (newLevel > oldLevel) {
      for (let lvl = oldLevel + 1; lvl <= newLevel; lvl++) {
        const name   = cfg.names[`level${lvl}`] || `Level ${lvl}`
        const reward = cfg.rewards[`level${lvl}`] || ""
        await notifyLevelUp({ userId, role: cfg.role, levelName: name, reward })
      }
    }
  } catch (err) {
    console.error("Level-up notif check error:", err.message)
  }
}

/* ── Shared per-product DRP resolver & role-based visibility shapers ── */
export const resolveProductDRP = (product, settings = null) => {
  const defType = settings?.drpDefaultType || "percent"
  const defVal  = Number(settings?.drpDefaultValue ?? 10)
  const isCustomDrp = product?.drpValue !== null && product?.drpValue !== undefined
  const dType = product?.drpType || defType
  const dVal  = isCustomDrp ? Math.max(0, Number(product.drpValue)) : Math.max(0, defVal)
  const unitPrice = Number(product?.price ?? 0)
  const rawRupees = dType === "fixed" ? dVal : ((unitPrice * dVal) / 100)
  return {
    drpType: dType,
    drpValue: dVal,
    rawRupees: Math.max(0, rawRupees),
    drpRupees: Math.max(0, Math.round(rawRupees * 100) / 100),
    isCustomDrp,
  }
}

export const shapeProductForRole = (product, role, settings = null) => {
  if (!product) return product
  const obj = typeof product.toObject === "function" ? product.toObject() : { ...product }
  if (!["admin", "semi_admin"].includes(role)) delete obj.vendorBasePrice

  if (["admin", "semi_admin", "seller", "super_ds"].includes(role)) {
    const drp = resolveProductDRP(obj, settings)
    obj.effectiveDrpType   = drp.drpType
    obj.effectiveDrpValue  = drp.drpValue
    obj.effectiveDrpRupees = drp.drpRupees
    obj.isCustomDrp        = drp.isCustomDrp
    if (role === "seller" || role === "super_ds") {
      obj.drpType  = drp.drpType
      obj.drpValue = drp.drpValue
    }
    if (role === "seller") {
      delete obj.ppcReward
    }
    return obj
  }

  delete obj.drpType
  delete obj.drpValue
  delete obj.effectiveDrpType
  delete obj.effectiveDrpValue
  delete obj.effectiveDrpRupees
  delete obj.isCustomDrp

  if (role !== "distributor") {
    delete obj.ppcReward
  }
  return obj
}

export const sanitizeOrderItemsForRole = (items, role) => {
  if (!Array.isArray(items) || ["admin", "semi_admin"].includes(role)) return items
  const hidePPC = role === "seller" || role === "user"
  const hideDRP = !["seller", "super_ds"].includes(role)
  return items.map((item) => {
    const clean = typeof item?.toObject === "function" ? item.toObject() : { ...item }
    if (hidePPC) delete clean.ppcReward
    if (hideDRP) {
      delete clean.drpType
      delete clean.drpValue
      delete clean.drpRupees
      delete clean.drpGross
      delete clean.drpNet
    }
    return clean
  })
}

/* ── Compute totalPPC, grossDRP, discountTotal, net totalDRP, and per-vendor payouts ── */
const computeOrderTotals = async (order, settings) => {
  let totalPPC = 0
  let grossDRP = 0
  let totalDiscount = 0
  const vendorMap = new Map()

  const items = Array.isArray(order.items) ? order.items : []
  const productIds = items
    .map(i => i.productId || i._id || i.product)
    .filter(Boolean)

  const products = productIds.length
    ? await Product.find({ _id: { $in: productIds } })
        .select("ppcReward price drpType drpValue vendorId vendorBasePrice title")
        .lean()
    : []
  const prodById = new Map(products.map(p => [String(p._id), p]))

  const defDrpType = settings.drpDefaultType || "percent"
  const defDrpVal  = Number(settings.drpDefaultValue ?? 10)

  if (items.length > 0) {
    for (const item of items) {
      const pid     = item.productId || item._id || item.product
      const product = pid ? prodById.get(String(pid)) : null
      const qty     = Math.max(1, Number(item.qty || item.quantity || 1))

      const ppcUnit = product && product.ppcReward !== undefined && product.ppcReward !== null
        ? Number(product.ppcReward)
        : Number(item.ppcReward ?? 1)
      totalPPC += Math.max(0, ppcUnit) * qty

      const unitPrice = Number(product?.price ?? item.price ?? 0)
      const { rawRupees } = resolveProductDRP({ ...(product || {}), price: unitPrice }, settings)
      const itemGrossDRP = rawRupees * qty
      const itemDisc = Math.min(itemGrossDRP, unitPrice * qty, Math.max(0, Number(item.sellerDiscount || item.discount || 0)))
      grossDRP += itemGrossDRP
      totalDiscount += itemDisc

      if (product?.vendorId && Number(product.vendorBasePrice || 0) > 0) {
        const vKey = String(product.vendorId)
        const baseRupees = Number(product.vendorBasePrice) * qty
        vendorMap.set(vKey, (vendorMap.get(vKey) || 0) + baseRupees)
      }
    }
  } else {
    totalPPC = 1
    const orderTotal = Number(order.total || 0)
    grossDRP = defDrpType === "fixed" ? defDrpVal : ((orderTotal * defDrpVal) / 100)
    totalDiscount = Math.min(grossDRP, Math.max(0, Number(order.discountTotal || 0)))
  }

  const roundedGrossDRP = Math.round(grossDRP * 100) / 100
  const roundedDiscount = Math.round(Math.min(roundedGrossDRP, totalDiscount) * 100) / 100
  const roundedNetDRP   = Math.max(0, Math.round((roundedGrossDRP - roundedDiscount) * 100) / 100)

  return {
    totalPPC: Math.round(totalPPC * 100) / 100,
    grossDRP: roundedGrossDRP,
    totalDiscount: roundedDiscount,
    totalDRP: roundedNetDRP,
    vendorMap,
  }
}

// ponytail: single-process in-flight order lock + Commission compound unique index prevents duplicates across processes
const inflightOrders = new Set()

/* ══════════════════════════════════════════════════════════
   MAIN FUNCTION: called after Admin final confirms order
══════════════════════════════════════════════════════════ */
export const createPPCCommissionFromOrder = async (order) => {
  const orderKey = order?._id ? String(order._id) : null
  if (!orderKey) return
  if (inflightOrders.has(orderKey)) {
    console.log("⚠️ Concurrent duplicate confirm ignored for order:", orderKey)
    return
  }
  inflightOrders.add(orderKey)
  try {
    console.log("🔥 COMMISSION ENGINE START for order:", order._id)

    const settings = await PPCSettings.getSettings()
    const ppcRate  = Number(settings.basePPCValue || 40)

    const { totalPPC, grossDRP, totalDiscount, totalDRP, vendorMap } = await computeOrderTotals(order, settings)

    // ── 1. VENDOR BASE PAYOUTS (idempotent per order, atomic $inc) ──
    const existingVendor = await Commission.findOne({ orderId: order._id, commissionType: "vendor" }).lean()
    if (!existingVendor && vendorMap.size > 0) {
      for (const [vendorId, vendorRupees] of vendorMap.entries()) {
        const rounded = Math.round(vendorRupees * 100) / 100
        if (rounded <= 0) continue
        const vendor = await User.findById(vendorId).select("name fullName role isDeleted")
        if (!vendor || vendor.isDeleted || vendor.role === "admin") continue

        const saved = await saveCommission({
          commissionType:  "vendor",
          fromUser:        order.userId || order.sellerId,
          toUser:          vendor._id,
          orderId:         order._id,
          ppcCount:        0,
          ppcBaseRate:     ppcRate,
          positionType:    "vendor_payout",
          percentageShare: 100,
          rupeeValue:      rounded,
          walletType:      "vendorWallet",
          level:           0,
          isUserOrder:     Boolean(order.userId),
          chainInfo: {
            directSellerName: vendor.name || "",
            directSellerFullName: vendor.fullName || "",
          },
        })

        if (saved) {
          await User.findByIdAndUpdate(vendor._id, {
            $inc: { vendorWallet: rounded, totalVendorEarned: rounded }
          })
          console.log(`🛍️ Vendor ${vendor.name} → ₹${rounded} → vendorWallet`)
        }
      }
    }

    if (!order.sellerId) {
      console.log("⚠️ No sellerId on order — skipping PPC/DRP distribution")
      return
    }

    // Prevent duplicate PPC/DRP processing for same order
    const existingPpcDrp = await Commission.findOne({
      orderId: order._id,
      commissionType: { $in: ["ppc", "drp", "company_ppc"] }
    }).lean()
    if (existingPpcDrp) {
      console.log("⚠️ PPC/DRP already processed for order:", order._id)
      return
    }

    // ── 2. ACCUMULATE COMPANY-WIDE ROYALTY POOL (Atomic $inc) ──
    if (totalPPC > 0) {
      try {
        const updatedPool = await RoyaltyPool.findOneAndUpdate(
          { isActive: true },
          {
            $inc: {
              "currentCycle.totalCompanyPPC": totalPPC,
              "currentCycle.totalCompanySalesRupees": order.total || 0
            }
          },
          { new: true }
        )
        if (!updatedPool) {
          const pool = await RoyaltyPool.getPool()
          if (pool && pool.isActive) {
            await RoyaltyPool.findByIdAndUpdate(pool._id, {
              $inc: {
                "currentCycle.totalCompanyPPC": totalPPC,
                "currentCycle.totalCompanySalesRupees": order.total || 0
              }
            })
          }
        }
      } catch (poolErr) {
        console.error("Royalty pool accumulation error:", poolErr.message)
      }
    }

    // ── 3. RESOLVE HIERARCHY: DS (seller) → Super DS → Parent Super DS → Distributor ──
    const isUserOrder = Boolean(order.userId)
    let sellerDoc = await User.findById(order.sellerId)
      .select("_id name fullName role parentId")
    if (!sellerDoc) return

    // For nested user chains, walk up until we hit seller (DS) / super_ds / distributor
    if (isUserOrder && sellerDoc.role === "user") {
      const nearest = await findNearestInRoles(sellerDoc.parentId, ["seller", "super_ds", "distributor"])
      if (nearest) sellerDoc = nearest
    }

    const dsNode = sellerDoc.role === "seller" ? sellerDoc : null
    const drpEarner = ["seller", "super_ds"].includes(sellerDoc.role) ? sellerDoc : null

    // Always pick strictly the 2 closest Super DS above (even if 100 Super DS exist in chain)
    const directSuperDS = sellerDoc.role === "super_ds"
      ? sellerDoc
      : (["seller", "user"].includes(sellerDoc.role) && sellerDoc.parentId)
        ? await findAncestorByRole(sellerDoc.parentId, "super_ds", ["admin", "distributor"])
        : null

    const parentSuperDS = directSuperDS?.parentId
      ? await findAncestorByRole(directSuperDS.parentId, "super_ds", ["admin", "distributor"])
      : null

    const distributor = sellerDoc.role === "distributor"
      ? sellerDoc
      : (sellerDoc.parentId ? await findAncestorByRole(sellerDoc.parentId, "distributor", ["admin"]) : null)

    const chainInfo = {
      directSellerName:     (dsNode || directSuperDS)?.name || "",
      directSellerFullName: (dsNode || directSuperDS)?.fullName || "",
      parentSellerName:     (directSuperDS && dsNode ? directSuperDS.name : parentSuperDS?.name) || "",
      parentSellerFullName: (directSuperDS && dsNode ? directSuperDS.fullName : parentSuperDS?.fullName) || "",
      distributorName:      distributor?.name || "",
      distributorFullName:  distributor?.fullName || "",
      isUserOrder,
    }

    // ── 4. DIRECT SELLER (DS or Direct Super DS) DRP COMMISSION (Gross DRP minus Customer Discount) ──
    if (drpEarner && (totalDRP > 0 || totalDiscount > 0)) {
      const effectivePct = order.total > 0 ? Math.round((totalDRP / order.total) * 10000) / 100 : (settings.drpDefaultValue ?? 10)
      const saved = await saveCommission({
        commissionType:  "drp",
        fromUser:        order.userId || order.sellerId,
        toUser:          drpEarner._id,
        orderId:         order._id,
        ppcCount:        0,
        ppcBaseRate:     ppcRate,
        positionType:    "ds_drp",
        percentageShare: effectivePct,
        rupeeValue:      totalDRP,
        drpGross:        grossDRP,
        discountGiven:   totalDiscount,
        walletType:      "drpWallet",
        level:           1,
        isUserOrder,
        chainInfo,
      })

      if (saved && totalDRP > 0) {
        await User.findByIdAndUpdate(drpEarner._id, {
          $inc: { drpWallet: totalDRP, totalDRPEarned: totalDRP }
        })
        console.log(`💵 ${drpEarner.role === "super_ds" ? "Super DS" : "DS"} DRP: ${drpEarner.name} → ₹${totalDRP} (Gross ₹${grossDRP} - Disc ₹${totalDiscount}) → drpWallet`)
      }
    }

    if (totalPPC <= 0) return

    // ── 5. PPC 3-WAY SPLIT (Closest 2 Super DS + Distributor; Unclaimed slots → Company Account) ──
    const poolRupees = Math.round(totalPPC * ppcRate * 100) / 100
    const isEqual3 = settings.equalThreeWaySplit !== false
    const distRates = settings.distributionRates || { direct: 33.34, parent: 33.33, distributor: 33.33 }

    const slot1Pct = isEqual3 ? 33.33 : Number(distRates.direct ?? 33.34)
    const slot2Pct = isEqual3 ? 33.33 : Number(distRates.parent ?? 33.33)
    const slot3Pct = isEqual3 ? 33.34 : Number(distRates.distributor ?? 33.33)

    const slot1PPC = Math.round((isEqual3 ? totalPPC / 3 : totalPPC * (slot1Pct / 100)) * 100) / 100
    const slot2PPC = Math.round((isEqual3 ? totalPPC / 3 : totalPPC * (slot2Pct / 100)) * 100) / 100
    const slot3PPC = isEqual3
      ? Math.max(0, Math.round((totalPPC - slot1PPC - slot2PPC) * 100) / 100)
      : Math.round(totalPPC * (slot3Pct / 100) * 100) / 100

    const slot1Rupees = isEqual3
      ? Math.round((poolRupees / 3) * 100) / 100
      : Math.round(poolRupees * (slot1Pct / 100) * 100) / 100
    const slot2Rupees = isEqual3
      ? Math.round((poolRupees / 3) * 100) / 100
      : Math.round(poolRupees * (slot2Pct / 100) * 100) / 100
    const slot3Rupees = isEqual3
      ? Math.max(0, Math.round((poolRupees - slot1Rupees - slot2Rupees) * 100) / 100)
      : Math.round(poolRupees * (slot3Pct / 100) * 100) / 100

    let cachedCompanyAcc = undefined
    const creditCompanySlot = async (positionType, pct, rupees, level, slotPPC = null) => {
      if (rupees <= 0) return
      const companySlotPPC = slotPPC !== null
        ? slotPPC
        : Math.round(totalPPC * (pct / 100) * 100) / 100
      if (cachedCompanyAcc === undefined) {
        const list = await User.find({ role: "admin", isDeleted: { $ne: true } }).select("_id name fullName").limit(1).lean()
        cachedCompanyAcc = list?.[0] || null
      }
      if (!cachedCompanyAcc?._id) return
      const saved = await saveCommission({
        commissionType:  "company_ppc",
        fromUser:        order.userId || order.sellerId,
        toUser:          cachedCompanyAcc._id,
        orderId:         order._id,
        ppcCount:        companySlotPPC,
        ppcBaseRate:     ppcRate,
        positionType,
        percentageShare: pct,
        rupeeValue:      rupees,
        walletType:      "companyWallet",
        level,
        isUserOrder,
        chainInfo,
      })
      if (saved) {
        await User.findByIdAndUpdate(cachedCompanyAcc._id, {
          $inc: { companyWallet: rupees, totalCompanyPPCEarned: rupees }
        })
        console.log(`🏦 Company Account (${positionType}) → ₹${rupees} (${pct}%) → companyWallet`)
      }
    }

    // A) Closest Super DS share (Slot 1) or Company Account if missing
    if (directSuperDS && slot1Rupees > 0) {
      const saved = await saveCommission({
        commissionType:  "ppc",
        fromUser:        order.userId || order.sellerId,
        toUser:          directSuperDS._id,
        orderId:         order._id,
        ppcCount:        totalPPC,
        ppcBaseRate:     ppcRate,
        positionType:    "direct",
        percentageShare: slot1Pct,
        rupeeValue:      slot1Rupees,
        walletType:      "userWallet",
        level:           1,
        isUserOrder,
        chainInfo,
      })

      if (saved) {
        const updatedSds = await User.findByIdAndUpdate(
          directSuperDS._id,
          { $inc: { userWalletAsSeller: totalPPC, totalPPCEarned: totalPPC } },
          { new: true }
        ).select("userWalletAsSeller role")
        if (updatedSds) {
          const newPPC = updatedSds.userWalletAsSeller || 0
          await checkAndNotifyLevelUp(updatedSds._id, "userWallet", newPPC - totalPPC, newPPC, updatedSds.role)
        }
        console.log(`✅ Direct Super DS #1 ${directSuperDS.name} → ${totalPPC} PPC (${slot1Pct}% = ₹${slot1Rupees})`)
      }
    } else if (slot1Rupees > 0) {
      await creditCompanySlot("company_direct", slot1Pct, slot1Rupees, 1, slot1PPC)
    }

    // B) 2nd Closest Super DS share (Slot 2) or Company Account if missing
    if (parentSuperDS && slot2Rupees > 0) {
      const saved = await saveCommission({
        commissionType:  "ppc",
        fromUser:        order.userId || order.sellerId,
        toUser:          parentSuperDS._id,
        orderId:         order._id,
        ppcCount:        totalPPC,
        ppcBaseRate:     ppcRate,
        positionType:    "parent",
        percentageShare: slot2Pct,
        rupeeValue:      slot2Rupees,
        walletType:      "sellerWalletAsSeller",
        level:           2,
        isUserOrder,
        chainInfo,
      })

      if (saved) {
        const updatedPSds = await User.findByIdAndUpdate(
          parentSuperDS._id,
          { $inc: { sellerWalletAsSeller: totalPPC, totalPPCEarned: totalPPC } },
          { new: true }
        ).select("sellerWalletAsSeller role")
        if (updatedPSds) {
          const newPPC = updatedPSds.sellerWalletAsSeller || 0
          await checkAndNotifyLevelUp(updatedPSds._id, "sellerWalletAsSeller", newPPC - totalPPC, newPPC, updatedPSds.role)
        }
        console.log(`✅ Super DS #2 ${parentSuperDS.name} → ${totalPPC} PPC (${slot2Pct}% = ₹${slot2Rupees})`)
      }
    } else if (slot2Rupees > 0) {
      await creditCompanySlot("company_parent", slot2Pct, slot2Rupees, 2, slot2PPC)
    }

    // C) Distributor share (Slot 3) or Company Account if missing
    if (distributor && distributor.role === "distributor" && slot3Rupees > 0) {
      const saved = await saveCommission({
        commissionType:  "ppc",
        fromUser:        order.userId || order.sellerId,
        toUser:          distributor._id,
        orderId:         order._id,
        ppcCount:        totalPPC,
        ppcBaseRate:     ppcRate,
        positionType:    "distributor",
        percentageShare: slot3Pct,
        rupeeValue:      slot3Rupees,
        walletType:      "sellerWallet",
        level:           3,
        isUserOrder,
        chainInfo,
      })

      if (saved) {
        const updatedDist = await User.findByIdAndUpdate(
          distributor._id,
          { $inc: { sellerWallet: totalPPC, totalPPCEarned: totalPPC } },
          { new: true }
        ).select("sellerWallet parentId")
        if (updatedDist) {
          const newPPC = updatedDist.sellerWallet || 0
          await checkAndNotifyLevelUp(updatedDist._id, "distSellerWallet", newPPC - totalPPC, newPPC, "distributor")

          if (updatedDist.parentId) {
            const updatedPD = await User.findOneAndUpdate(
              { _id: updatedDist.parentId, role: "distributor" },
              { $inc: { distributorWallet: totalPPC } },
              { new: true }
            ).select("distributorWallet")
            if (updatedPD) {
              const newPD = updatedPD.distributorWallet || 0
              await checkAndNotifyLevelUp(updatedPD._id, "distributorWallet", newPD - totalPPC, newPD, "distributor")
            }
          }
        }
        console.log(`✅ Distributor ${distributor.name} → ${totalPPC} PPC (${slot3Pct}% = ₹${slot3Rupees})`)
      }
    } else if (slot3Rupees > 0) {
      await creditCompanySlot("company_distributor", slot3Pct, slot3Rupees, 3, slot3PPC)
    }

    console.log("🎉 COMMISSION ENGINE COMPLETE")
  } catch (err) {
    console.error("❌ Commission Engine error:", err)
  } finally {
    inflightOrders.delete(orderKey)
  }
}

/* ── Helper: build unified level progression summary ── */
const buildLevelSummary = (ppcTotal, thresholds, names, rewards, defaultZeroName) => {
  const sortedLevels = Object.entries(thresholds)
    .map(([k, v]) => ({ n: parseInt(k.replace("level", "")), v: Number(v) }))
    .filter(l => !isNaN(l.n) && !isNaN(l.v))
    .sort((a, b) => a.n - b.n)

  let currentLevel = 0
  sortedLevels.forEach(({ n, v }) => {
    if (ppcTotal >= v) currentLevel = n
  })

  const nextLvl = sortedLevels.find(l => l.n > currentLevel)
  const nextLevel = nextLvl ? nextLvl.n : null
  const nextThreshold = nextLvl ? nextLvl.v : null
  const prevThreshold = currentLevel > 0 ? (thresholds[`level${currentLevel}`] || 0) : 0
  const progress = nextThreshold
    ? Math.min(100, Math.round(((ppcTotal - prevThreshold) / (nextThreshold - prevThreshold)) * 100))
    : 100

  return {
    totalPPC: ppcTotal,
    currentLevel,
    currentLevelName: names[`level${currentLevel}`] || defaultZeroName,
    nextLevelName: nextLevel ? (names[`level${nextLevel}`] || `Level ${nextLevel}`) : null,
    nextThreshold,
    prevThreshold,
    progress,
    thresholds,
    levelNames: names,
    levelRewards: rewards,
  }
}

/* ══════════════════════════════════════════════════════════
   GET MY PPC & DRP & VENDOR WALLET — role-based wallet view
══════════════════════════════════════════════════════════ */
export const getMyPPCWallet = async (req, res) => {
  try {
    if (!req.user?.id) return res.status(401).json({ message: "Unauthorized" })

    const user = await User.findById(req.user.id).select(
      "name fullName role isVendor distributorWallet sellerWallet sellerWalletAsSeller userWalletAsSeller " +
      "royaltyWallet totalRoyaltyEarned totalRoyaltyWithdrawn drpWallet totalDRPEarned totalDRPWithdrawn " +
      "vendorWallet totalVendorEarned totalVendorWithdrawn totalPPCEarned totalWithdrawn"
    )
    if (!user) return res.status(404).json({ message: "User not found" })

    const settings = await PPCSettings.getSettings()
    const rate     = Number(settings.basePPCValue || 40)

    const allCommissions = await Commission.find({ toUser: user._id, status: { $ne: "rejected" } })
      .populate("fromUser", "name role fullName")
      .populate("toUser",   "name role fullName")
      .populate("orderId",  "items total subtotal discountTotal drpGrossTotal drpNetTotal createdAt")
      .sort({ createdAt: 1 })
      .lean()

    // Isolate PPC FIFO deduction so DRP and Vendor ₹ entries are never consumed by PPC withdrawals
    const ppcComms  = allCommissions.filter(c => (c.commissionType || "ppc") === "ppc")
    const cashComms = allCommissions.filter(c => c.commissionType === "drp" || c.commissionType === "vendor")

    let toDeduct = user.totalWithdrawn || 0
    const processedPPC = ppcComms.map(c => {
      const earned = c.ppcCount || 0
      if (toDeduct <= 0) return { ...c, remainingPPC: earned }
      if (earned <= toDeduct) {
        toDeduct -= earned
        return { ...c, remainingPPC: 0 }
      }
      const remaining = earned - toDeduct
      toDeduct = 0
      return { ...c, remainingPPC: remaining }
    })

    const activeHistory = [
      ...processedPPC.filter(c => c.remainingPPC > 0),
      ...cashComms.map(c => ({ ...c, remainingPPC: 0 })),
    ].sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))

    // Only query needed product IDs from activeHistory instead of scanning full Product / User tables
    const neededProductIds = new Set()
    for (const h of activeHistory) {
      for (const it of (h.orderId?.items || [])) {
        if (it.ppcReward === undefined) {
          const pId = it.productId || it.product || it._id
          if (pId) neededProductIds.add(String(pId))
        }
      }
    }

    const productMap = new Map()
    if (neededProductIds.size > 0) {
      const prods = await Product.find({ _id: { $in: Array.from(neededProductIds) } }).select("_id title name ppcReward").lean()
      for (const p of prods) {
        const reward = p.ppcReward !== undefined ? p.ppcReward : 1
        productMap.set(String(p._id), reward)
        if (p.title) productMap.set(p.title.trim().toLowerCase(), reward)
        if (p.name) productMap.set(p.name.trim().toLowerCase(), reward)
      }
    }

    const userCache = new Map()
    const getCachedUser = async (uid) => {
      if (!uid) return null
      const k = String(uid)
      if (userCache.has(k)) return userCache.get(k)
      const doc = await User.findById(k).select("_id name fullName role parentId").lean()
      userCache.set(k, doc || null)
      return doc || null
    }

    const findAncestorLazy = async (userId, targetRole, visited = new Set()) => {
      if (!userId || visited.has(String(userId))) return null
      visited.add(String(userId))
      const u = await getCachedUser(userId)
      if (!u || u.role === "admin") return null
      if (u.role === targetRole) return u
      return findAncestorLazy(u.parentId, targetRole, visited)
    }

    const walletLabelFor = (h) => {
      if (h.commissionType === "drp" || h.walletType === "drpWallet") return "DRP Cash Commission"
      if (h.commissionType === "vendor" || h.walletType === "vendorWallet") return "Vendor Product Payout"
      if (h.walletType === "userWallet") return `Direct PPC (${h.percentageShare || 50}%)`
      if (h.walletType === "sellerWalletAsSeller") return `Team Super DS PPC (${h.percentageShare || 25}%)`
      if (h.walletType === "sellerWallet") return `Distributor PPC (${h.percentageShare || 25}%)`
      return h.walletType
    }

    const history = []
    for (const h of activeHistory) {
      const chain = { ...(h.chainInfo || {}) }
      if (!chain.directSellerName) {
        const fromUserId = h.fromUser?._id || h.fromUser
        const fromUserDoc = fromUserId ? await getCachedUser(fromUserId) : null
        if (fromUserDoc) {
          const isOrdUser = h.isUserOrder || chain.isUserOrder || fromUserDoc.role === "user"
          const ds = isOrdUser
            ? (await findAncestorLazy(fromUserDoc.parentId, "seller") || await findAncestorLazy(fromUserDoc.parentId, "super_ds"))
            : fromUserDoc
          const ps = ds?.parentId ? await findAncestorLazy(ds.parentId, "super_ds") : null
          const dist = ds?.parentId ? await findAncestorLazy(ds.parentId, "distributor") : null
          chain.directSellerName     = ds?.name || ""
          chain.directSellerFullName = ds?.fullName || ""
          chain.parentSellerName     = ps?.name || ""
          chain.parentSellerFullName = ps?.fullName || ""
          chain.distributorName      = dist?.name || ""
          chain.distributorFullName  = dist?.fullName || ""
        }
      }

      const isFromUser = h.isUserOrder || chain.isUserOrder || (h.fromUser?.role === "user")
      history.push({
        ...h,
        commissionType: h.commissionType || "ppc",
        items: (h.orderId?.items || []).map(it => {
          const pId = it.productId || it.product || it._id
          const pName = it.productName || it.title || it.name || "Product"
          const reward = it.ppcReward !== undefined
            ? it.ppcReward
            : (productMap.get(String(pId)) || productMap.get(pName.trim().toLowerCase()) || 1)
          const itemOut = { ...it, productName: pName, title: pName, name: pName, qty: it.qty || 1 }
          if (user.role !== "seller") itemOut.ppcReward = reward
          else delete itemOut.ppcReward
          return itemOut
        }),
        ppcCount:        h.ppcCount || 0,
        remainingPPC:    h.remainingPPC || 0,
        rupeeValue:      h.rupeeValue || 0,
        drpGross:        Number(h.drpGross || h.orderId?.drpGrossTotal || h.rupeeValue || 0),
        discountGiven:   Number(h.discountGiven || h.orderId?.discountTotal || 0),
        orderSubtotal:   Number(h.orderId?.subtotal || h.orderId?.total || 0),
        orderTotal:      Number(h.orderId?.total || 0),
        positionType:    h.positionType || "direct",
        sourceRole:      isFromUser ? "user" : "seller",
        sourceLabel:     isFromUser ? "Direct User" : "Direct Seller",
        percentageShare: h.percentageShare || 0,
        isUserOrder:     Boolean(isFromUser),
        toUserName:      h.toUser?.name || "",
        toUserFullName:  h.toUser?.fullName || "",
        fromUserName:    h.fromUser?.name || "",
        fromUserFullName: h.fromUser?.fullName || "",
        chainInfo:       chain,
        walletLabel:     walletLabelFor(h),
        earnedAt:        h.createdAt,
      })
    }

    const drpComms = cashComms.filter(c => c.commissionType === "drp")
    const drpSummary = {
      grossDRPEarned:     Math.round(drpComms.reduce((s, c) => s + Number(c.drpGross || c.rupeeValue || 0), 0) * 100) / 100,
      totalDiscountGiven: Math.round(drpComms.reduce((s, c) => s + Number(c.discountGiven || 0), 0) * 100) / 100,
      netDRPEarned:       Math.round(drpComms.reduce((s, c) => s + Number(c.rupeeValue || 0), 0) * 100) / 100,
    }

    const calcAvgPct = (comms, fallback = 33.33) => {
      const totalP  = comms.reduce((s, h) => s + (h.ppcCount || 0), 0)
      const weightP = comms.reduce((s, h) => s + (h.percentageShare || fallback) * (h.ppcCount || 0), 0)
      return totalP > 0 ? weightP / totalP : fallback
    }

    const defPct = settings.equalThreeWaySplit !== false ? 33.33 : (settings.distributionRates?.direct || 50)
    const avgDistPct   = calcAvgPct(ppcComms.filter(h => h.walletType === "sellerWallet"), defPct)
    const avgUserPct   = calcAvgPct(ppcComms.filter(h => h.walletType === "userWallet"), defPct)
    const avgSellerPct = calcAvgPct(ppcComms.filter(h => h.walletType === "sellerWalletAsSeller"), defPct)

    const response = {
      name:             user.name,
      fullName:         user.fullName || "",
      role:             user.role,
      isVendor:         Boolean(user.isVendor),
      totalPPCEarned:   user.totalPPCEarned || 0,
      totalWithdrawn:   user.totalWithdrawn || 0,
      drpWallet:        user.drpWallet || 0,
      totalDRPEarned:   user.totalDRPEarned || 0,
      totalDRPWithdrawn:user.totalDRPWithdrawn || 0,
      drpSummary,
      vendorWallet:     user.vendorWallet || 0,
      totalVendorEarned:user.totalVendorEarned || 0,
      royaltyWallet:    user.royaltyWallet || 0,
      currentPPCRate:   rate,
      distributionRates: settings.distributionRates,
      history,
      wallets: {},
    }

    if (user.role === "distributor") {
      const thresholds = settings.levelUpThresholds || { level1: 100, level2: 500, level3: 1000, level4: 5000 }
      const levelNames = settings.levelNames || { level0: "Distributor", level1: "Senior Distributor", level2: "Gold Distributor", level3: "Platinum Distributor", level4: "Diamond Distributor" }
      const levelRewards = settings.levelRewards || {}
      const distSummary = buildLevelSummary(user.distributorWallet || 0, thresholds, levelNames, levelRewards, "Distributor")

      response.wallets.distributorWallet = {
        label: "Distributor Wallet",
        ppcCount: user.distributorWallet || 0,
        withdrawable: false,
        note: "Level progression ke liye — withdraw nahi ho sakta",
        ...distSummary,
      }
      response.wallets.sellerWallet = {
        label: "Seller Wallet",
        ppcCount: user.sellerWallet || 0,
        percentage: Math.round(avgDistPct),
        estimatedValue: (user.sellerWallet || 0) * rate * (avgDistPct / 100),
        withdrawable: true,
        note: "Super DS / Network PPC sales se aaya — withdraw ho sakta hai",
      }
      response.wallets.royaltyWallet = {
        label: "Royalty & Salary Cash Wallet",
        isCash: true,
        ppcCount: 0,
        rupeeBalance: user.royaltyWallet || 0,
        estimatedValue: user.royaltyWallet || 0,
        withdrawable: true,
        note: "Lifetime Royalty Pool & Salary cash ₹ — withdraw ho sakta hai",
      }
      // Preserve prior rank wallets if non-zero after single-ID upgrade
      if ((user.userWalletAsSeller || 0) > 0) {
        response.wallets.userWallet = {
          label: "Prior Super DS PPC Wallet",
          ppcCount: user.userWalletAsSeller,
          percentage: Math.round(avgUserPct),
          estimatedValue: user.userWalletAsSeller * rate * (avgUserPct / 100),
          withdrawable: true,
          note: "Pichli Super DS rank ka balance — withdraw kar sakte hain",
        }
      }
      if ((user.sellerWalletAsSeller || 0) > 0) {
        response.wallets.sellerWalletAsSeller = {
          label: "Prior Team Super DS PPC Wallet",
          ppcCount: user.sellerWalletAsSeller,
          percentage: Math.round(avgSellerPct),
          estimatedValue: user.sellerWalletAsSeller * rate * (avgSellerPct / 100),
          withdrawable: true,
          note: "Pichli Super DS team ka balance — withdraw kar sakte hain",
        }
      }
      if ((user.drpWallet || 0) > 0) {
        response.wallets.drpWallet = {
          label: "Prior DRP Cash Wallet",
          isCash: true,
          ppcCount: 0,
          rupeeBalance: user.drpWallet,
          estimatedValue: user.drpWallet,
          withdrawable: true,
          note: "Pichli DS rank ka DRP cash ₹ — withdraw kar sakte hain",
        }
      }
    } else if (user.role === "super_ds") {
      response.wallets.userWallet = {
        label: "Direct PPC Wallet",
        ppcCount: user.userWalletAsSeller || 0,
        percentage: Math.round(avgUserPct),
        estimatedValue: (user.userWalletAsSeller || 0) * rate * (avgUserPct / 100),
        withdrawable: true,
        note: "Aapki aur aapki DS team ki sales par Super DS PPC share",
      }
      response.wallets.sellerWallet = {
        label: "Team Super DS Wallet",
        ppcCount: user.sellerWalletAsSeller || 0,
        percentage: Math.round(avgSellerPct),
        estimatedValue: (user.sellerWalletAsSeller || 0) * rate * (avgSellerPct / 100),
        withdrawable: true,
        note: "Neeche wale Super DS ki sales se mila parent PPC share",
      }
      response.wallets.drpWallet = {
        label: "DRP Cash Wallet (Direct Sale)",
        isCash: true,
        ppcCount: 0,
        rupeeBalance: user.drpWallet || 0,
        estimatedValue: user.drpWallet || 0,
        withdrawable: true,
        note: "Direct sell par mila DRP cash ₹ (customer discount yahin se cut hota hai) + team/sales par PPC!",
      }
      if ((user.sellerWallet || 0) > 0) {
        response.wallets.distBalanceWallet = {
          label: "Prior Distributor PPC Balance",
          ppcCount: user.sellerWallet,
          percentage: Math.round(avgDistPct),
          estimatedValue: user.sellerWallet * rate * (avgDistPct / 100),
          withdrawable: true,
          note: "Pichli Distributor rank ka PPC balance",
        }
      }
      if ((user.royaltyWallet || 0) > 0) {
        response.wallets.royaltyWallet = {
          label: "Cash Royalty / Salary Wallet",
          isCash: true,
          ppcCount: 0,
          rupeeBalance: user.royaltyWallet,
          estimatedValue: user.royaltyWallet,
          withdrawable: true,
          note: "Salary / Royalty cash balance ₹",
        }
      }

      const totalSellerPPC = (user.userWalletAsSeller || 0) + (user.sellerWalletAsSeller || 0)
      const thresholds   = settings.sellerLevelUpThresholds || { level1: 50, level2: 200, level3: 500, level4: 2000 }
      const levelNames   = settings.sellerLevelNames || { level0: "Super DS", level1: "Silver Seller", level2: "Gold Seller", level3: "Platinum Seller", level4: "Diamond Seller" }
      const levelRewards = settings.sellerLevelRewards || {}
      response.totalSellerPPC = totalSellerPPC
      response.unifiedSellerReward = buildLevelSummary(totalSellerPPC, thresholds, levelNames, levelRewards, "Super DS")
      response.sellerLevelUpThresholds = thresholds
      response.sellerLevelNames        = levelNames
      response.sellerLevelRewards      = levelRewards
    } else if (user.role === "seller") {
      // DS earns DRP cash ONLY (no new PPC income)
      response.wallets.drpWallet = {
        label: "DRP Cash Wallet (Direct Seller)",
        isCash: true,
        ppcCount: 0,
        rupeeBalance: user.drpWallet || 0,
        estimatedValue: user.drpWallet || 0,
        withdrawable: true,
        note: "Direct Seller (DS) ko har sale par DRP cash ₹ milta hai (Super DS banne par PPC shuru hota hai)",
      }
      // Show prior PPC / Royalty balances only if non-zero (after downgrade)
      if ((user.userWalletAsSeller || 0) > 0) {
        response.wallets.userWallet = {
          label: "Prior PPC Wallet",
          ppcCount: user.userWalletAsSeller,
          percentage: Math.round(avgUserPct),
          estimatedValue: user.userWalletAsSeller * rate * (avgUserPct / 100),
          withdrawable: true,
          note: "Pichli rank ka bacha hua PPC balance — withdraw ho sakta hai",
        }
      }
      if ((user.sellerWalletAsSeller || 0) > 0) {
        response.wallets.sellerWallet = {
          label: "Prior Team PPC Wallet",
          ppcCount: user.sellerWalletAsSeller,
          percentage: Math.round(avgSellerPct),
          estimatedValue: user.sellerWalletAsSeller * rate * (avgSellerPct / 100),
          withdrawable: true,
          note: "Pichli rank ka bacha hua team PPC balance",
        }
      }
      if ((user.royaltyWallet || 0) > 0) {
        response.wallets.royaltyWallet = {
          label: "Cash Salary / Royalty Wallet",
          isCash: true,
          ppcCount: 0,
          rupeeBalance: user.royaltyWallet,
          estimatedValue: user.royaltyWallet,
          withdrawable: true,
          note: "Earned cash ₹ — withdraw ho sakta hai",
        }
      }
    }

    // Any vendor (dedicated vendor role, isVendor flag, or positive wallet) sees their Vendor Cash Wallet
    if (user.role === "vendor" || user.isVendor || (user.vendorWallet || 0) > 0) {
      response.wallets.vendorWallet = {
        label: "Vendor Product Cash Wallet",
        isCash: true,
        ppcCount: 0,
        rupeeBalance: user.vendorWallet || 0,
        estimatedValue: user.vendorWallet || 0,
        withdrawable: true,
        note: "Aapke approved vendor products ki bikri par mila base price ₹ payout",
      }
    }

    res.json(response)
  } catch (err) {
    console.error("Get wallet error:", err)
    res.status(500).json({ message: "Failed to load wallet" })
  }
}
