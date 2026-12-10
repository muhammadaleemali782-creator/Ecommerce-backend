import User from "../models/User.js"
import Order from "../models/Order.js"
import UserRequest from "../models/UserRequest.js"
import Commission from "../commission/commission.model.js"
import WithdrawalRequest from "../models/WithdrawalRequest.js"
import { RoyaltyDistribution } from "../models/RoyaltyPool.js"
import RewardClaim from "../models/RewardClaim.js"
import SalaryPayout from "../models/SalaryPayout.js"
import AuditLog from "../models/AuditLog.js"

const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100

/**
 * Builds unified Admin Audit & Financial History timeline + runs live DB integrity checks
 * to catch unverified rank changes, fake wallet balances, orphan commissions, or direct DB edits.
 */
export const buildFullAuditHistory = async ({ limit = 500 } = {}) => {
  const [
    auditLogs,
    userRequests,
    orders,
    commissions,
    withdrawals,
    royaltyDists,
    rewardClaims,
    salaryPayouts,
    allUsers,
    confirmedOrderIds,
  ] = await Promise.all([
    AuditLog.find({}).sort({ createdAt: -1 }).limit(limit).lean(),
    UserRequest.find({ status: { $ne: "pending" } })
      .populate("requestedBy", "name fullName role email")
      .populate("requestedForId", "name fullName role")
      .populate("distributorDecisionBy", "name fullName role")
      .populate("qualifyingOrderId", "total createdAt status")
      .sort({ updatedAt: -1 })
      .limit(300)
      .lean(),
    Order.find({ status: { $in: ["confirmed", "rejected"] } })
      .populate("userId", "name fullName role")
      .populate("sellerId", "name fullName role")
      .sort({ updatedAt: -1 })
      .limit(300)
      .lean(),
    Commission.find({ status: { $ne: "rejected" } })
      .populate("fromUser", "name fullName role")
      .populate("toUser", "name fullName role")
      .sort({ createdAt: -1 })
      .limit(400)
      .lean(),
    WithdrawalRequest.find({})
      .populate("userId", "name fullName role")
      .sort({ createdAt: -1 })
      .limit(300)
      .lean(),
    RoyaltyDistribution.find({})
      .populate("disbursedBy", "name fullName role")
      .sort({ createdAt: -1 })
      .limit(100)
      .lean(),
    RewardClaim.find({})
      .populate("userId", "name fullName role")
      .populate("paidBy", "name fullName")
      .sort({ createdAt: -1 })
      .limit(200)
      .lean(),
    SalaryPayout.find({})
      .populate("userId", "name fullName role")
      .sort({ createdAt: -1 })
      .limit(100)
      .lean(),
    User.find({})
      .select("name fullName email role isDeleted isVendor rankLocked drpWallet totalDRPEarned totalDRPWithdrawn vendorWallet totalVendorEarned totalVendorWithdrawn royaltyWallet totalRoyaltyEarned totalRoyaltyWithdrawn companyWallet totalCompanyPPCEarned totalPPCEarned createdAt rankUpdatedAt updatedAt")
      .lean(),
    Order.find({ status: "confirmed" }).select("_id").lean(),
  ])

  const auditRefSet = new Set(
    auditLogs.filter(a => a.refId).map(a => `${a.refModel}:${String(a.refId)}:${a.action}`)
  )
  const auditByActionTarget = new Map()
  for (const a of auditLogs) {
    if (a.targetUserId) {
      const k = `${String(a.targetUserId)}:${a.action}`
      if (!auditByActionTarget.has(k)) auditByActionTarget.set(k, [])
      auditByActionTarget.get(k).push(a)
    }
  }

  const events = []

  // 1. Direct AuditLog entries (captures admin manual changes, AI/DB scripts, resets, nukes, etc.)
  for (const a of auditLogs) {
    events.push({
      id: `audit_${a._id}`,
      source: "audit_log",
      date: a.createdAt,
      category: a.category,
      action: a.action,
      summary: a.summary,
      status: a.isSuspicious ? "flagged" : a.status,
      actorType: a.actorType,
      actorName: a.actorName || "System",
      targetUserName: a.targetUserName || "",
      amountRupees: Number(a.amountRupees || 0),
      amountPPC: Number(a.amountPPC || 0),
      before: a.before || null,
      after: a.after || null,
      meta: a.meta || null,
      isSuspicious: Boolean(a.isSuspicious),
      refId: a.refId ? String(a.refId) : null,
    })
  }

  // 2. Historical UserRequests (when AuditLog wasn't yet written or legacy requests)
  for (const r of userRequests) {
    const actionKey = r.type === "rank_upgrade"
      ? (r.status === "approved" ? "rank_upgrade_approved" : "rank_upgrade_rejected")
      : r.type === "vendor_access"
        ? (r.status === "approved" ? "vendor_approved" : "request_rejected")
        : (r.status === "approved" ? "user_created_from_request" : "request_rejected")
    if (auditRefSet.has(`UserRequest:${String(r._id)}:${actionKey}`)) continue

    const decidedAt = r.approvedAt || r.rejectedAt || r.updatedAt || r.createdAt
    const isRank = r.type === "rank_upgrade"
    events.push({
      id: `req_${r._id}`,
      source: "user_request",
      date: decidedAt,
      submittedAt: r.createdAt,
      category: isRank ? "rank" : "account",
      action: actionKey,
      summary: isRank
        ? `${r.name} (${r.createdUserName || r.requestedBy?.name || ""}) Rank Upgrade -> ${r.targetRole} (${r.status})`
        : `${r.name} (${r.type}) Request ${r.status}`,
      status: r.status === "approved" ? "approved" : "rejected",
      actorType: r.decidedByRole || "admin",
      actorName: r.decidedByName || (r.distributorDecisionBy ? `Admin (via Dist ${r.distributorDecisionBy.name})` : "Admin"),
      targetUserName: r.createdUserName || r.requestedBy?.name || r.name || "",
      targetEmail: r.createdUserEmail || r.email || "",
      amountRupees: Number(r.qualifyingOrderId?.total || 0),
      amountPPC: Number(r.qualifyingPPC || 0),
      before: isRank ? { submittedAt: r.createdAt, qualifyingOrder: r.qualifyingOrderId?._id ? `#${String(r.qualifyingOrderId._id).slice(-6)}` : null } : null,
      after: { role: isRank ? r.targetRole : r.type, systemId: r.createdUserName || "" },
      meta: {
        requestId: String(r._id),
        requestedBy: r.requestedBy?.name || r.name,
        targetRole: r.targetRole || r.type,
        qualifyingPPC: r.qualifyingPPC || 0,
        adminNote: r.adminNote || "",
        securityTelemetry: r.securityTelemetry || null,
      },
      isSuspicious: false,
      refId: String(r._id),
    })
  }

  // 3. Orders (confirmed / rejected)
  for (const o of orders) {
    const actionKey = o.status === "confirmed" ? "order_confirmed" : "order_rejected"
    if (auditRefSet.has(`Order:${String(o._id)}:${actionKey}`)) continue

    const buyerLabel = o.userId?.fullName || o.userId?.name || o.sellerId?.fullName || o.sellerId?.name || "Member"
    const sellerCode = o.sellerId?.name || o.userId?.name || ""
    events.push({
      id: `ord_${o._id}`,
      source: "order",
      date: o.confirmedAt || o.rejectedAt || o.updatedAt || o.createdAt,
      category: "order",
      action: actionKey,
      summary: `Order #${String(o._id).slice(-6)} (${buyerLabel}${sellerCode ? ` / ${sellerCode}` : ""}) ${o.status.toUpperCase()} - Rs.${Number(o.total || 0).toLocaleString("en-IN")}`,
      status: o.status === "confirmed" ? "approved" : "rejected",
      actorType: "admin",
      actorName: o.approvedByAdmin ? "Admin" : "Distributor/Admin",
      targetUserName: sellerCode || buyerLabel,
      amountRupees: Number(o.total || 0),
      amountPPC: 0,
      meta: {
        orderId: String(o._id),
        drpNetTotal: Number(o.drpNetTotal || 0),
        discountTotal: Number(o.discountTotal || 0),
        adminNote: o.adminNote || "",
        securityTelemetry: o.securityTelemetry || null,
      },
      isSuspicious: false,
      refId: String(o._id),
    })
  }

  // 4. Commissions (PPC, DRP, Vendor, Company PPC)
  for (const c of commissions) {
    const actionKey = `commission_${c.commissionType || "ppc"}`
    if (auditRefSet.has(`Commission:${String(c._id)}:${actionKey}`)) continue

    const toName = c.toUser?.name || "Unknown"
    const fromName = c.fromUser?.name || c.chainInfo?.directSellerName || "Member"
    const typeLabel = c.commissionType === "company_ppc"
      ? `Company Slot (${c.positionType})`
      : c.commissionType === "drp"
        ? "DRP Cash Credit"
        : c.commissionType === "vendor"
          ? "Vendor Payout"
          : `PPC Commission (${c.positionType})`
    events.push({
      id: `comm_${c._id}`,
      source: "commission",
      date: c.createdAt,
      category: "money",
      action: actionKey,
      summary: `${typeLabel} -> ${toName} from ${fromName} (Order #${c.orderId ? String(c.orderId).slice(-6) : "N/A"})`,
      status: "approved",
      actorType: "system",
      actorName: "Commission Engine",
      targetUserName: toName,
      amountRupees: Number(c.rupeeValue || c.amount || 0),
      amountPPC: Number(c.ppcCount || 0),
      meta: {
        walletType: c.walletType,
        percentageShare: c.percentageShare,
        orderId: c.orderId ? String(c.orderId) : null,
      },
      isSuspicious: false,
      refId: String(c._id),
    })
  }

  // 5. Withdrawals
  for (const w of withdrawals) {
    const actionKey = `withdrawal_${w.status}`
    if (auditRefSet.has(`WithdrawalRequest:${String(w._id)}:${actionKey}`)) continue

    const rupees = w.rupeeValue || (w.ppcRateAtRequest ? round2(w.amount * w.ppcRateAtRequest * ((w.percentageAtRequest || 50) / 100)) : w.amount)
    events.push({
      id: `wd_${w._id}`,
      source: "withdrawal",
      date: w.approvedAt || w.rejectedAt || w.createdAt,
      category: "money",
      action: actionKey,
      summary: `Withdrawal (${w.walletType}) by ${w.userId?.name || "Member"} - ${w.status.toUpperCase()}${w.utrNumber ? ` [UTR: ${w.utrNumber}]` : ""}`,
      status: w.status === "rejected" ? "rejected" : w.status === "approved" ? "approved" : "info",
      actorType: w.status === "pending" ? "user" : "admin",
      actorName: w.status === "pending" ? (w.userId?.name || "User") : "Admin",
      targetUserName: w.userId?.name || "",
      amountRupees: Number(rupees || 0),
      amountPPC: ["drpWallet", "vendorWallet", "royaltyWallet"].includes(w.walletType) ? 0 : Number(w.amount || 0),
      meta: { utrNumber: w.utrNumber || "", adminNote: w.adminNote || "" },
      isSuspicious: false,
      refId: String(w._id),
    })
  }

  // 6. Royalty Distributions, Reward Claims & Salary Payouts
  for (const rd of royaltyDists) {
    if (!auditRefSet.has(`RoyaltyDistribution:${String(rd._id)}:royalty_disbursed`)) {
      events.push({
        id: `roy_${rd._id}`,
        source: "royalty",
        date: rd.distributedAt || rd.createdAt,
        category: "money",
        action: "royalty_disbursed",
        summary: `Royalty Pool Disbursed (${rd.cycleLabel || "Cycle"}) to ${rd.distributorsCount || 0} distributors`,
        status: "approved",
        actorType: rd.disbursedBy?.role || (rd.disbursedBy ? "admin" : "system"),
        actorName: rd.disbursedBy
          ? `${rd.disbursedBy.role === "semi_admin" ? "Semi-Admin" : "Admin"} (${rd.disbursedBy.name || ""})`
          : "Auto Scheduler",
        targetUserName: "Distributors",
        amountRupees: Number(rd.poolRupees || 0),
        amountPPC: Number(rd.poolPPC || 0),
        isSuspicious: false,
        refId: String(rd._id),
      })
    }
  }

  for (const rc of rewardClaims) {
    const actionKey = `reward_${rc.status}`
    if (!auditRefSet.has(`RewardClaim:${String(rc._id)}:${actionKey}`)) {
      events.push({
        id: `rew_${rc._id}`,
        source: "reward",
        date: rc.paidAt || rc.rejectedAt || rc.requestedAt || rc.createdAt,
        category: "money",
        action: actionKey,
        summary: `Reward Claim Lv.${rc.level} (${rc.rewardText || ""}) by ${rc.userId?.name || "Member"} - ${String(rc.status).toUpperCase()}`,
        status: rc.status === "rejected" ? "rejected" : rc.status === "paid" ? "approved" : "info",
        actorType: rc.status === "pending" ? "user" : "admin",
        actorName: rc.paidBy?.name || (rc.status === "pending" ? (rc.userId?.name || "User") : "Admin"),
        targetUserName: rc.userId?.name || "",
        isSuspicious: false,
        refId: String(rc._id),
      })
    }
  }

  for (const sp of salaryPayouts) {
    if (!auditRefSet.has(`SalaryPayout:${String(sp._id)}:salary_credited`)) {
      events.push({
        id: `sal_${sp._id}`,
        source: "salary",
        date: sp.creditedAt || sp.createdAt,
        category: "money",
        action: "salary_credited",
        summary: `Monthly Salary (${sp.month}) Lv.${sp.level} -> ${sp.userId?.name || "Member"}`,
        status: "approved",
        actorType: "system",
        actorName: sp.creditedBy || "Salary Scheduler",
        targetUserName: sp.userId?.name || "",
        amountRupees: Number(sp.salaryAmount || 0),
        amountPPC: 0,
        isSuspicious: false,
        refId: String(sp._id),
      })
    }
  }

  // ================================================================
  // LIVE INTEGRITY & AI / DIRECT-DB FAKE DATA SCANNER
  // Detects rank changes or wallet balances that lack matching app/request/admin logs.
  // ================================================================
  const integrityAlerts = []
  const approvedReqsByTarget = new Map()
  for (const r of userRequests) {
    if (r.status !== "approved") continue
    const uid = String(r.createdUserId || r.requestedBy?._id || r.requestedBy || "")
    if (!uid) continue
    if (!approvedReqsByTarget.has(uid)) approvedReqsByTarget.set(uid, [])
    approvedReqsByTarget.get(uid).push(r)
  }

  const drpSum = new Map()
  const vendorSum = new Map()
  const ppcSum = new Map()
  let companySum = 0
  const allOrderSet = new Set(confirmedOrderIds.map(o => String(o._id)))

  for (const c of commissions) {
    const tid = String(c.toUser?._id || c.toUser || "")
    if (c.commissionType === "company_ppc") {
      companySum = round2(companySum + Number(c.rupeeValue || c.amount || 0))
    } else if (c.commissionType === "drp") {
      drpSum.set(tid, round2((drpSum.get(tid) || 0) + Number(c.rupeeValue || c.amount || 0)))
    } else if (c.commissionType === "vendor") {
      vendorSum.set(tid, round2((vendorSum.get(tid) || 0) + Number(c.rupeeValue || c.amount || 0)))
    } else if (c.commissionType === "ppc") {
      ppcSum.set(tid, round2((ppcSum.get(tid) || 0) + Number(c.ppcCount || 0)))
    }

    if (c.orderId && !allOrderSet.has(String(c.orderId))) {
      const alert = {
        id: `alert_orphan_comm_${c._id}`,
        source: "integrity_scan",
        date: c.createdAt || new Date(),
        category: "db_change",
        action: "orphan_commission_detected",
        summary: `ALERT: Commission #${String(c._id).slice(-6)} (${c.toUser?.name || tid}) ka confirmed Order DB mein nahi mila (AI/Direct DB entry suspected)`,
        status: "flagged",
        actorType: "ai_or_db_script",
        actorName: "Integrity Guard",
        targetUserName: c.toUser?.name || tid,
        amountRupees: Number(c.rupeeValue || 0),
        amountPPC: Number(c.ppcCount || 0),
        isSuspicious: true,
      }
      integrityAlerts.push(alert)
      events.push(alert)
    }
  }

  const wdApprovedCash = new Map()
  for (const w of withdrawals) {
    if (w.status !== "approved") continue
    const uid = String(w.userId?._id || w.userId || "")
    const k = `${uid}:${w.walletType}`
    wdApprovedCash.set(k, round2((wdApprovedCash.get(k) || 0) + Number(w.amount || 0)))
  }

  const royaltySum = new Map()
  for (const rd of royaltyDists) {
    for (const rec of (rd.recipients || [])) {
      const uid = String(rec.userId || "")
      if (uid) royaltySum.set(uid, round2((royaltySum.get(uid) || 0) + Number(rec.rupeeShare || 0)))
    }
  }
  for (const sp of salaryPayouts) {
    const uid = String(sp.userId?._id || sp.userId || "")
    if (uid) royaltySum.set(uid, round2((royaltySum.get(uid) || 0) + Number(sp.salaryAmount || 0)))
  }

  for (const u of allUsers) {
    if (u.isDeleted) continue
    const uid = String(u._id)

    if (u.role === "admin") {
      if (Math.abs((u.companyWallet || 0) - companySum) > 1) {
        const alert = {
          id: `alert_admin_wallet_${uid}`,
          source: "integrity_scan",
          date: u.updatedAt || new Date(),
          category: "db_change",
          action: "wallet_ledger_mismatch",
          summary: `ALERT: Admin Company Wallet (Rs.${u.companyWallet || 0}) ledger sum (Rs.${companySum}) se match nahi karta (Direct DB/AI change suspected)`,
          status: "flagged",
          actorType: "ai_or_db_script",
          actorName: "Integrity Guard",
          targetUserName: u.name,
          amountRupees: round2((u.companyWallet || 0) - companySum),
          amountPPC: 0,
          before: { ledgerExpected: companySum },
          after: { dbWallet: u.companyWallet || 0 },
          isSuspicious: true,
        }
        integrityAlerts.push(alert)
        events.push(alert)
      }
      continue
    }

    // 1. Rank Provenance Check for seller / super_ds / distributor
    if (["seller", "super_ds", "distributor"].includes(u.role)) {
      const userReqs = approvedReqsByTarget.get(uid) || []
      const hasApprovedRankReq = userReqs.some(r =>
        (r.type === "rank_upgrade" && r.targetRole === u.role) || r.type === u.role
      )
      const adminRoleLogs = [
        ...(auditByActionTarget.get(`${uid}:admin_set_role`) || []),
        ...(auditByActionTarget.get(`${uid}:user_created_by_admin`) || []),
        ...(auditByActionTarget.get(`${uid}:seller_created_by_admin`) || []),
        ...(auditByActionTarget.get(`${uid}:rank_upgrade_approved`) || []),
        ...(auditByActionTarget.get(`${uid}:user_created_from_request`) || []),
      ]
      const hasAuditProof = adminRoleLogs.some(l => (l.after?.role || l.after?.toRole) === u.role)

      if (!hasApprovedRankReq && !hasAuditProof) {
        const alert = {
          id: `alert_unverified_rank_${uid}`,
          source: "integrity_scan",
          date: u.rankUpdatedAt || u.createdAt || new Date(),
          category: "db_change",
          action: "unverified_rank_detected",
          summary: `ALERT: ${u.fullName || u.name} (${u.name}) ka rank '${u.role}' hai par koi approved Rank Request ya Admin Log nahi mila (Direct DB / AI change)`,
          status: "flagged",
          actorType: "ai_or_db_script",
          actorName: "Integrity Guard",
          targetUserName: u.name,
          amountRupees: 0,
          amountPPC: 0,
          after: { role: u.role, systemId: u.name },
          isSuspicious: true,
        }
        integrityAlerts.push(alert)
        events.push(alert)
      }
    }

    // 2. Wallet vs Ledger Cash/PPC Verification
    const expDrp = Math.max(0, round2((drpSum.get(uid) || 0) - (wdApprovedCash.get(`${uid}:drpWallet`) || 0)))
    const expVendor = Math.max(0, round2((vendorSum.get(uid) || 0) - (wdApprovedCash.get(`${uid}:vendorWallet`) || 0)))
    const expRoyalty = Math.max(0, round2((royaltySum.get(uid) || 0) - (wdApprovedCash.get(`${uid}:royaltyWallet`) || 0)))
    const expPPC = round2(ppcSum.get(uid) || 0)

    const mismatches = []
    if (Math.abs((u.drpWallet || 0) - expDrp) > 1) mismatches.push(`DRP DB: Rs.${u.drpWallet || 0} vs Ledger: Rs.${expDrp}`)
    if (Math.abs((u.vendorWallet || 0) - expVendor) > 1) mismatches.push(`Vendor DB: Rs.${u.vendorWallet || 0} vs Ledger: Rs.${expVendor}`)
    if (Math.abs((u.royaltyWallet || 0) - expRoyalty) > 1) mismatches.push(`Royalty DB: Rs.${u.royaltyWallet || 0} vs Ledger: Rs.${expRoyalty}`)
    if (Math.abs((u.totalPPCEarned || 0) - expPPC) > 0.05) mismatches.push(`PPC DB: ${u.totalPPCEarned || 0} vs Ledger: ${expPPC}`)

    if (mismatches.length > 0) {
      const alert = {
        id: `alert_wallet_${uid}`,
        source: "integrity_scan",
        date: new Date(),
        category: "db_change",
        action: "wallet_ledger_mismatch",
        summary: `ALERT: ${u.fullName || u.name} (${u.name}) Wallet mismatch (${mismatches.join(" | ")}) - direct DB / AI change suspected`,
        status: "flagged",
        actorType: "ai_or_db_script",
        actorName: "Integrity Guard",
        targetUserName: u.name,
        amountRupees: round2((u.drpWallet || 0) + (u.vendorWallet || 0) + (u.royaltyWallet || 0) - expDrp - expVendor - expRoyalty),
        amountPPC: round2((u.totalPPCEarned || 0) - expPPC),
        isSuspicious: true,
      }
      integrityAlerts.push(alert)
      events.push(alert)
    }
  }

  events.sort((a, b) => new Date(b.date || 0) - new Date(a.date || 0))

  return {
    events,
    integrityAlerts,
    summary: {
      totalEvents: events.length,
      alertCount: integrityAlerts.length,
      rankEvents: events.filter(e => e.category === "rank" || e.category === "account").length,
      moneyEvents: events.filter(e => e.category === "money").length,
      orderEvents: events.filter(e => e.category === "order").length,
      systemEvents: events.filter(e => e.category === "system").length,
      semiAdminEvents: events.filter(e => e.actorType === "semi_admin").length,
      dbEvents: events.filter(e => e.category === "db_change" || e.actorType === "ai_or_db_script").length,
    },
  }
}
