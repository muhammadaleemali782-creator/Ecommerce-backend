import mongoose from "mongoose"

const commissionSchema = new mongoose.Schema(
  {
    fromUser: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true
    },
    
    toUser: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true
    },
    
    orderId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Order",
      required: true
    },
    
    // ⭐ NEW PPC Fields
    ppcCount: {
      type: Number,
      default: 0
    },
    
    ppcBaseRate: {
      type: Number,
      default: 40
    },
    
    commissionType: {
      type: String,
      enum: ["ppc", "drp", "vendor", "company_ppc"],
      default: "ppc",
      index: true
    },

    positionType: {
      type: String,
      enum: ["direct", "parent", "distributor", "ds_drp", "vendor_payout", "company_direct", "company_parent", "company_distributor"],
      default: "direct"
    },
    
    percentageShare: {
      type: Number,
      default: 50
    },
    
    rupeeValue: {
      type: Number,
      default: 0
    },

    // DRP breakdown before & after DS/Super DS discount
    drpGross: {
      type: Number,
      default: 0
    },

    discountGiven: {
      type: Number,
      default: 0
    },
    
    // Legacy fields
    amount: { type: Number, default: 0 },
    percent: { type: Number, default: 0 },
    level: { type: Number, default: 1 },
    
    status: {
      type: String,
      enum: ["pending", "approved", "confirmed"],
      default: "approved"
    },
    
    walletType: {
      type: String,
      default: "sellerWallet"
    },

    // ✅ User order flag — fromUser = user, actual seller is parent
    isUserOrder: {
      type: Boolean,
      default: false
    },

    // ✅ Chain info — seller/distributor names for frontend display
    chainInfo: {
      directSellerName:     { type: String, default: "" },
      directSellerFullName: { type: String, default: "" },
      parentSellerName:     { type: String, default: "" },
      parentSellerFullName: { type: String, default: "" },
      distributorName:      { type: String, default: "" },
      distributorFullName:  { type: String, default: "" },
      isUserOrder:          { type: Boolean, default: false },
    }
  },
  { timestamps: true }
)

commissionSchema.index({ toUser: 1, orderId: 1 })
commissionSchema.index({ orderId: 1 })
commissionSchema.index(
  { orderId: 1, toUser: 1, positionType: 1 },
  {
    unique: true,
    partialFilterExpression: {
      orderId: { $exists: true, $type: "objectId" },
      toUser: { $exists: true, $type: "objectId" }
    }
  }
)

export default mongoose.model("Commission", commissionSchema)