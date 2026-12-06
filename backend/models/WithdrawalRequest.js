import mongoose from "mongoose"

/*
  =====================================================
  WITHDRAWAL REQUEST MODEL
  -----------------------------------------------------
  Tracks all PPC withdrawal requests
  ✔ User requests withdrawal
  ✔ Admin approves/rejects
  ✔ Complete history tracking
  =====================================================
*/

const withdrawalRequestSchema = new mongoose.Schema(
  {
    /* ================= USER INFO ================= */
    
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
      index: true
    },

    userRole: {
      type: String,
      enum: ["distributor", "super_ds", "seller", "user"],
      required: true
    },

    /* ================= WALLET INFO ================= */
    
    // Which wallet is being withdrawn from
    walletType: {
      type: String,
      enum: [
        "distributorWallet",
        "sellerWallet",
        "sellerWalletAsSeller",
        "userWallet",
        "userWalletAsSeller",
        "royaltyWallet",
        "drpWallet",
        "vendorWallet"
      ],
      required: true,
      index: true
    },

    // Amount requested
    amount: {
      type: Number,
      required: true,
      min: 0
    },

    // Balance at time of request
    balanceAtRequest: {
      type: Number,
      required: true
    },

    // ⭐ PPC Rate locked at time of request (1 PPC = ₹X)
    ppcRateAtRequest: {
      type: Number,
      default: 0
    },

    // ⭐ User's share percentage locked at time of request (25% or 50%)
    percentageAtRequest: {
      type: Number,
      default: 25
    },

    // ⭐ Final rupee value calculated at time of request
    rupeeValueAtRequest: {
      type: Number,
      default: 0
    },

    /* ================= STATUS ================= */
    
    status: {
      type: String,
      enum: ["pending", "approved", "rejected"],
      default: "pending",
      index: true
    },

    /* ================= ADMIN ACTION ================= */
    
    approvedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null
    },

    approvedAt: {
      type: Date,
      default: null
    },

    rejectedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null
    },

    rejectedAt: {
      type: Date,
      default: null
    },

    // Admin's note/reason
    adminNote: {
      type: String,
      trim: true,
      default: ""
    },

    /* ================= PAYMENT INFO ================= */
    
    // User's payment details (bank account, UPI, etc.)
    paymentMethod: {
      type: String,
      trim: true,
      default: ""
    },

    paymentDetails: {
      type: String,
      trim: true,
      default: ""
    },

    // Transaction ID / UTR (after payment)
    utrNumber: {
      type: String,
      trim: true,
      default: ""
    },

    transactionId: {
      type: String,
      trim: true,
      default: ""
    },

    // Payment screenshot / receipt URL or Google Drive link (Admin slip)
    paymentProof: {
      type: String,
      trim: true,
      default: ""
    },

    // User's uploaded UPI QR / payment photo link (saved on Google Drive)
    qrCodeUrl: {
      type: String,
      trim: true,
      default: ""
    }
  },
  {
    timestamps: true
  }
)

/* =====================================================
   INDEXES FOR PERFORMANCE
===================================================== */
withdrawalRequestSchema.index({ userId: 1, status: 1, createdAt: -1 })
withdrawalRequestSchema.index({ status: 1, createdAt: -1 })

/* =====================================================
   HELPER METHODS
===================================================== */

withdrawalRequestSchema.methods.approve = function (adminId, note = "", transactionId = "", paymentProof = "") {
  this.status = "approved"
  this.approvedBy = adminId
  this.approvedAt = new Date()
  this.adminNote = note
  this.transactionId = transactionId
  this.utrNumber = transactionId
  if (paymentProof) this.paymentProof = paymentProof
  return this
}

withdrawalRequestSchema.methods.reject = function (adminId, reason = "") {
  this.status = "rejected"
  this.rejectedBy = adminId
  this.rejectedAt = new Date()
  this.adminNote = reason
  return this
}

export default mongoose.model("WithdrawalRequest", withdrawalRequestSchema)
