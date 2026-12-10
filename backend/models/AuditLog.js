import mongoose from "mongoose"

const auditLogSchema = new mongoose.Schema(
  {
    category: {
      type: String,
      enum: ["rank", "money", "order", "account", "system", "db_change"],
      required: true,
      index: true,
    },
    action: { type: String, required: true, index: true },
    summary: { type: String, required: true },
    status: {
      type: String,
      enum: ["approved", "rejected", "info", "flagged"],
      default: "info",
    },
    actorType: {
      type: String,
      enum: ["user", "seller", "super_ds", "distributor", "digital_marketing", "admin", "system", "ai_or_db_script"],
      default: "system",
      index: true,
    },
    actorId: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
    actorName: { type: String, default: "System" },
    targetUserId: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null, index: true },
    targetUserName: { type: String, default: "" },
    amountRupees: { type: Number, default: 0 },
    amountPPC: { type: Number, default: 0 },
    refModel: { type: String, default: "" },
    refId: { type: mongoose.Schema.Types.ObjectId, default: null, index: true },
    before: { type: mongoose.Schema.Types.Mixed, default: null },
    after: { type: mongoose.Schema.Types.Mixed, default: null },
    meta: { type: mongoose.Schema.Types.Mixed, default: null },
    isSuspicious: { type: Boolean, default: false, index: true },
  },
  { timestamps: true }
)

auditLogSchema.index({ createdAt: -1 })
auditLogSchema.index({ category: 1, createdAt: -1 })

const AuditLog = mongoose.model("AuditLog", auditLogSchema)

// ponytail: best-effort non-throwing logger so audit failures never block orders/payouts
export const logAudit = async (entry) => {
  try {
    if (!entry || !entry.category || !entry.action || !entry.summary) return null
    return await AuditLog.create(entry)
  } catch (err) {
    console.warn("[AuditLog] skip:", err.message)
    return null
  }
}

export default AuditLog
