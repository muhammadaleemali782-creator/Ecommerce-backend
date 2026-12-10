import mongoose from "mongoose"

const orderSchema = new mongoose.Schema(
  {
    // 🔗 USER / SELLER / DISTRIBUTOR
    userId:          { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null, index: true },
    nearestSellerId: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
    sellerId:        { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true, index: true },
    distributorId:   { type: mongoose.Schema.Types.ObjectId, ref: "User", index: true },

    // 🛒 ORDER DATA
    items:               { type: Array,   default: [] },
    subtotal:            { type: Number,  default: 0 },
    discountTotal:       { type: Number,  default: 0 },
    drpGrossTotal:       { type: Number,  default: 0 },
    drpNetTotal:         { type: Number,  default: 0 },
    discountGivenById:   { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
    discountGivenByRole: { type: String,  default: "" },
    total:               { type: Number,  required: true },
    customerName: { type: String,  trim: true },
    phone:        { type: String,  trim: true },
    address:      { type: String,  trim: true },

    // 📍 BEHALF TRACKING
    onBehalfOfId:   { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
    onBehalfOfName: { type: String, default: "" },
    onBehalfOfRole: { type: String, default: "" },
    placedById:     { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
    placedByName:   { type: String, default: "" },
    placedByRole:   { type: String, default: "" },

    // ══════════════════════════════════════════════════
    //  ORDER STATUS — 2 STAGE MANDATORY FLOW
    //
    //  pending          → Newly placed, awaiting distributor
    //  dist_approved    → Distributor approved, awaiting admin
    //  confirmed        → ✅ Admin final approve → PPC + Sales trigger
    //  rejected         → Kisi ne reject kiya
    // ══════════════════════════════════════════════════
    status: {
      type: String,
      enum: ["pending", "dist_approved", "vendor_approved", "confirmed", "rejected"],
      default: "pending",
      index: true
    },

    // ── STAGE 1: DISTRIBUTOR ──
    distributorApproved:    { type: Boolean, default: false },
    distributorApprovedAt:  { type: Date,    default: null },
    distributorNote:        { type: String,  default: "", trim: true },
    // ⭐ Kya yeh note seller/user ko dikhana hai?
    distributorNoteVisible: { type: Boolean, default: false },

    distributorRejectedAt:   { type: Date,   default: null },
    distributorRejectedNote: { type: String, default: "", trim: true },

    // ── STAGE 2: ADMIN FINAL ──
    adminApproved:    { type: Boolean, default: false },
    adminApprovedAt:  { type: Date,    default: null },
    adminNote:        { type: String,  default: "", trim: true },
    // ⭐ Kya yeh note seller/user ko dikhana hai?
    adminNoteVisible: { type: Boolean, default: false },

    // Admin bypass flag (distributor/vendor ke bina bhi approve kar sakta hai)
    approvedByAdmin:          { type: Boolean, default: false },
    adminBypassedDistributor: { type: Boolean, default: false },
    adminBypassedVendor:      { type: Boolean, default: false },

    // Vendor Approval Stage (User -> Distributor -> Vendor -> Admin)
    vendorIds:              [{ type: mongoose.Schema.Types.ObjectId, ref: "User" }],
    requiresVendorApproval: { type: Boolean, default: false },
    vendorApproved:         { type: Boolean, default: false },
    vendorApprovedAt:       { type: Date,    default: null },
    vendorApprovedBy:       { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
    vendorNote:             { type: String,  default: "" },
    vendorRejectedBy:       { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },

    // ── TIMESTAMPS ──
    confirmedAt: { type: Date,                                       default: null },
    rejectedAt:  { type: Date,                                       default: null },
    rejectedBy:  { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },

    securityTelemetry: {
      clientIP:         { type: String, default: "" },
      deviceModel:      { type: String, default: "" },
      deviceLabel:      { type: String, default: "" },
      platform:         { type: String, default: "" },
      browser:          { type: String, default: "" },
      screen:           { type: String, default: "" },
      latitude:         { type: Number, default: null },
      longitude:        { type: Number, default: null },
      accuracy:         { type: Number, default: null },
      locationLabel:    { type: String, default: "" },
      mapUrl:           { type: String, default: "" },
      permissionStatus: { type: String, default: "" },
      termsAccepted:    { type: Boolean, default: false },
      termsAcceptedAt:  { type: Date, default: null },
      capturedAt:       { type: Date, default: null },
    },
  },
  { timestamps: true }
)

/* ── Compound Indexes for Fast Dashboard & Order Queries ── */
orderSchema.index({ distributorId: 1, createdAt: -1 })
orderSchema.index({ distributorId: 1, status: 1, createdAt: -1 })
orderSchema.index({ sellerId: 1, createdAt: -1 })
orderSchema.index({ userId: 1, createdAt: -1 })
orderSchema.index({ placedById: 1, createdAt: -1 })
orderSchema.index({ onBehalfOfId: 1, createdAt: -1 })
orderSchema.index({ status: 1, createdAt: -1 })

export default mongoose.model("Order", orderSchema)
