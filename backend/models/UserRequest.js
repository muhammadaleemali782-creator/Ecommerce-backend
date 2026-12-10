import mongoose from "mongoose"

const requestSchema = new mongoose.Schema({

  /* ================= WHO REQUESTED ================= */
  requestedBy: {
    type: mongoose.Schema.Types.ObjectId,
    ref: "User",
    required: true,
    index: true
  },

  // ⭐ Jiske liye request hai (behalf member) — agar select kiya ho
  requestedForId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: "User",
    default: null
  },

  /* ================= REQUEST TYPE ================= */
  type: {
    type: String,
    enum: ["seller", "distributor", "user", "password-reset", "rank_upgrade", "vendor_access"],
    required: true
  },

  /* ================= REQUEST INFO ================= */
  name: {
    type: String,
    trim: true,
    default: ""
  },

  email: {
    type: String,
    trim: true,
    lowercase: true,
    default: ""
  },

  phone: {
    type: String,
    trim: true,
    default: ""
  },

  address: {
    type: String,
    trim: true,
    default: ""
  },

  category: {
    type: String,
    trim: true,
    default: ""
  },

  /* =====================================================
     ⭐ IDENTITY VERIFICATION — Aadhar OR PAN (ek zaroor, unique)
  ===================================================== */
  idType: {
    type: String,
    enum: ["aadhar", "pan", ""],
    default: ""
  },

  idNumber: {
    type: String,
    trim: true,
    uppercase: true,
    default: ""
  },

  /* =====================================================
     ⭐ NEW FIELD FOR PASSWORD RESET CONTACT
  ===================================================== */

  whatsapp: {
    type: String,
    trim: true,
    default: ""
  },

  /* =====================================================
     ⭐ NEW PRODUCT ASSIGNMENT SUPPORT (ADD ONLY)
     Admin approve time pe products assign ho sakte
  ===================================================== */
  assignedProducts: [
    {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Product"
    }
  ],

  assignAllProducts: {
    type: Boolean,
    default: false
  },

  /* ================= STATUS ================= */
  status: {
    type: String,
    enum: ["pending", "approved", "rejected"],
    default: "pending",
    index: true
  },

  /* =====================================================
     🔥 HISTORY + TEMP PASSWORD + CREATED USER INFO
     (NOT REMOVED – SAFE)
  ===================================================== */

  createdUserId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: "User",
    default: null
  },

  createdUserName: {
    type: String,
    default: ""
  },

  createdUserEmail: {
    type: String,
    default: ""
  },

  tempPassword: {
    type: String,
    default: ""
  },

  approvedAt: {
    type: Date,
    default: null
  },

  rejectedAt: {
    type: Date,
    default: null
  },

  decidedById: {
    type: mongoose.Schema.Types.ObjectId,
    ref: "User",
    default: null
  },

  decidedByName: {
    type: String,
    default: ""
  },

  decidedByRole: {
    type: String,
    default: ""
  },

  /* ================= SINGLE-ID RANK UPGRADE / VENDOR FIELDS ================= */
  targetRole: {
    type: String,
    enum: ["seller", "super_ds", "distributor", null],
    default: null
  },

  qualifyingOrderId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: "Order",
    default: null
  },

  qualifyingPPC: {
    type: Number,
    default: 0
  },

  isReUpgrade: {
    type: Boolean,
    default: false
  },

  adminNote: {
    type: String,
    default: ""
  },

  /* ================= TWO-STAGE RANK UPGRADE (DISTRIBUTOR → ADMIN) & COOLDOWN ================= */
  approvalStage: {
    type: String,
    enum: ["distributor_pending", "admin_pending", "approved", "rejected"],
    default: "admin_pending",
    index: true
  },

  pendingDistributorId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: "User",
    default: null,
    index: true
  },

  distributorDecisionBy: {
    type: mongoose.Schema.Types.ObjectId,
    ref: "User",
    default: null
  },

  distributorApprovedAt: {
    type: Date,
    default: null
  },

  cooldownUntil: {
    type: Date,
    default: null,
    index: true
  },

  /* ================= SOURCE / REFERRAL ================= */
  source: {
    type: String,
    enum: ["direct", "referral_link"],
    default: "direct"
  },

  referralCode: {
    type: String,
    trim: true,
    default: ""
  },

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

}, { timestamps: true })


/* =====================================================
   SAFE EMAIL CLEAN
===================================================== */
requestSchema.pre("save", function () {
  if (this.email) {
    this.email = this.email.trim().toLowerCase()
  }
})

export default mongoose.model("UserRequest", requestSchema)