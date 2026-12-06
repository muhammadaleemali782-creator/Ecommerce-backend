import mongoose from "mongoose"

const productSchema = new mongoose.Schema(
  {
    // ⭐ Product Basic Info
    title: { 
      type: String, 
      required: true, 
      trim: true 
    },
    
    price: { 
      type: Number, 
      required: true, 
      min: 0 
    },
    
    description: { 
      type: String, 
      trim: true 
    },
    
    category: { 
      type: String, 
      trim: true 
    },
    
    image: { 
      type: String, 
      default: "" 
    },
    
    // ⭐ Controlled Price, Discount & Social Proof
    mrp: {
      type: Number,
      default: 0,
      min: 0
    },

    rating: {
      type: Number,
      default: 4.9,
      min: 1,
      max: 5
    },

    reviews: {
      type: Number,
      default: 85,
      min: 0
    },

    discountBadge: {
      type: String,
      default: "",
      trim: true
    },
    
    // ⭐ NEW PPC SYSTEM
    // Kitni PPC milegi is product pe (1, 2, 5, etc.)
    ppcReward: { 
      type: Number, 
      default: 1,
      min: 0
    },

    // ⭐ DIRECT SELLER DRP (₹ Cash Commission for DS Only)
    // null = fallback to global PPCSettings.drpDefaultType / drpDefaultValue
    drpType: {
      type: String,
      enum: ["percent", "fixed", null],
      default: null
    },

    drpValue: {
      type: Number,
      default: null,
      min: 0
    },

    // ⭐ MEESHO-STYLE VENDOR PRODUCT WORKFLOW
    vendorId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
      index: true
    },

    vendorBasePrice: {
      type: Number,
      default: null,
      min: 0
    },

    vendorStatus: {
      type: String,
      enum: ["none", "pending_review", "approved", "rejected"],
      default: "none",
      index: true
    },

    vendorNote: {
      type: String,
      default: ""
    },

    reviewedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null
    },

    reviewedAt: {
      type: Date,
      default: null
    },
    
    // ⭐ Role-based Product Assignment
    // null = Admin product (sab ko visible)
    // ObjectId = Specific distributor ka product
    distributorId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null
    },
    
    // ⭐ Soft Delete Support
    isActive: { 
      type: Boolean, 
      default: true 
    }
  },
  { 
    timestamps: true  // createdAt, updatedAt auto add
  }
)

// ⭐ Index for better performance
productSchema.index({ distributorId: 1, isActive: 1 })
productSchema.index({ title: "text" })  // Text search support

export default mongoose.model("Product", productSchema)