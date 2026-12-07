import mongoose from "mongoose"

const ppcSettingsSchema = new mongoose.Schema(
  {
    // ⭐ Base PPC Value (1 PPC = ₹40)
    basePPCValue: {
      type: Number,
      default: 40,
      min: 0
    },
    
    // ⭐ Equal 3-way split mode (1/3 Closest Super DS, 1/3 2nd Super DS, 1/3 Distributor; unclaimed → Company Account)
    equalThreeWaySplit: {
      type: Boolean,
      default: true
    },

    // ⭐ Distribution Percentages
    distributionRates: {
      direct: {
        type: Number,
        default: 33.34,
        min: 0,
        max: 100
      },
      parent: {
        type: Number,
        default: 33.33,
        min: 0,
        max: 100
      },
      distributor: {
        type: Number,
        default: 33.33,
        min: 0,
        max: 100
      }
    },

    /* ⭐ NEW: Jab "user" role wala khud sale kare (koi seller nahi) —
       tab sirf 2 parties hoti hain: uske upar wala Direct Seller + Distributor.
       Ye alag settings hain "distributionRates" (jo seller-order ke liye hai) se. */
    userOrderDistributionRates: {
      directSeller: {
        type: Number,
        default: 50,  // 50% goes to the immediate seller/distributor above the user
        min: 0,
        max: 100
      },
      distributor: {
        type: Number,
        default: 50,  // remaining 50% goes to the distributor
        min: 0,
        max: 100
      }
    },
    
    minimumWithdrawal: {
      type: Number,
      default: 1,
      min: 1
    },

    // 📊 Google Sheet Webhook URL for auto syncing withdrawal requests & QR
    googleSheetWebhookUrl: {
      type: String,
      trim: true,
      default: ""
    },

    // ⭐ Monthly Lifetime Salary Payout Date (Admin can decide any day from 1 to 28)
    salaryPayoutDay: {
      type: Number,
      default: 1,
      min: 1,
      max: 28
    },
    lastSalaryPayoutMonth: {
      type: String,
      default: ""
    },

    // ✅ Level Up Thresholds for Distributors (Dynamic)
    levelUpThresholds: {
      type: mongoose.Schema.Types.Mixed,
      default: {
        level1: 100,
        level2: 500,
        level3: 1000,
        level4: 5000
      }
    },

    // ✅ Level Up Rewards (Dynamic)
    levelRewards: {
      type: mongoose.Schema.Types.Mixed,
      default: {
        level1: "🎁 ₹500 bonus credit",
        level2: "🎁 ₹1500 bonus credit",
        level3: "🎁 ₹3000 + free kit",
        level4: "🎁 ₹10000 + trip"
      }
    },

    // ✅ Level names (Dynamic)
    levelNames: {
      type: mongoose.Schema.Types.Mixed,
      default: {
        level0: "Distributor",
        level1: "Senior Distributor",
        level2: "Gold Distributor",
        level3: "Platinum Distributor",
        level4: "Diamond Distributor"
      }
    },
    
    // ✅ Seller Level Up Thresholds (Dynamic)
    sellerLevelUpThresholds: {
      type: mongoose.Schema.Types.Mixed,
      default: {
        level1: 50,
        level2: 200,
        level3: 500,
        level4: 2000
      }
    },
    // ✅ Seller Level Rewards (Dynamic)
    sellerLevelRewards: {
      type: mongoose.Schema.Types.Mixed,
      default: {
        level1: "🎁 ₹250 bonus credit",
        level2: "🎁 ₹750 bonus credit",
        level3: "🎁 ₹1500 + free kit",
        level4: "🎁 ₹5000 + trip"
      }
    },
    // ✅ Seller Level Names (Dynamic)
    sellerLevelNames: {
      type: mongoose.Schema.Types.Mixed,
      default: {
        level0: "Seller",
        level1: "Silver Seller",
        level2: "Gold Seller",
        level3: "Platinum Seller",
        level4: "Diamond Seller"
      }
    },

    // ✅ User Wallet Level Settings (separate from Direct Seller Wallet)
    userWalletLevelUpThresholds: {
      type: mongoose.Schema.Types.Mixed,
      default: { level1: 50, level2: 200, level3: 500, level4: 2000 }
    },
    userWalletLevelNames: {
      type: mongoose.Schema.Types.Mixed,
      default: {
        level0: "User Earner",
        level1: "Silver Earner",
        level2: "Gold Earner",
        level3: "Platinum Earner",
        level4: "Diamond Earner"
      }
    },
    userWalletLevelRewards: {
      type: mongoose.Schema.Types.Mixed,
      default: {
        level1: "🎁 ₹250 bonus credit",
        level2: "🎁 ₹750 bonus credit",
        level3: "🎁 ₹1500 + free kit",
        level4: "🎁 ₹5000 + trip"
      }
    },

    // ✅ Distributor's Own Direct Seller Wallet Level Settings
    distSellerLevelUpThresholds: {
      type: mongoose.Schema.Types.Mixed,
      default: { level1: 50, level2: 200, level3: 500, level4: 2000 }
    },
    distSellerLevelNames: {
      type: mongoose.Schema.Types.Mixed,
      default: {
        level0: "Seller",
        level1: "Silver Seller",
        level2: "Gold Seller",
        level3: "Platinum Seller",
        level4: "Diamond Seller"
      }
    },
    distSellerLevelRewards: {
      type: mongoose.Schema.Types.Mixed,
      default: {
        level1: "🎁 ₹250 bonus credit",
        level2: "🎁 ₹750 bonus credit",
        level3: "🎁 ₹1500 + free kit",
        level4: "🎁 ₹5000 + trip"
      }
    },

    // ⭐ DIRECT SELLER (DS) DRP GLOBAL DEFAULTS (product-level overrides take precedence)
    drpDefaultType: {
      type: String,
      enum: ["percent", "fixed"],
      default: "percent"
    },
    drpDefaultValue: {
      type: Number,
      default: 10,
      min: 0
    },

    // ⭐ SINGLE-ID RANK UPGRADE, WEEKLY MAINTENANCE & RE-UPGRADE RULES
    rankRules: {
      dsUpgradeOrderPPC: { type: Number, default: 10, min: 0 },
      superDsUpgradeOrderPPC: { type: Number, default: 100, min: 0 },
      distributorUpgradeOrderPPC: { type: Number, default: 1000, min: 0 },
      weeklyMaintainEnabled: { type: Boolean, default: true },
      weeklyMaintainSuperDSPPC: { type: Number, default: 50, min: 0 },
      weeklyMaintainDistributorPPC: { type: Number, default: 500, min: 0 },
      reUpgradeSuperDSPPC: { type: Number, default: 150, min: 0 },
      reUpgradeDistributorPPC: { type: Number, default: 1500, min: 0 },
      rankCooldownDays: { type: Number, default: 7, min: 1 }
    },

    // ⭐ ADMIN PERMISSION OVERRIDES (Account Creation & Vendor System)
    creationControls: {
      allowAnyUserCreateUser: { type: Boolean, default: true },
      allowAnyUserCreateDS: { type: Boolean, default: true },
      vendorFeatureEnabled: { type: Boolean, default: true }
    },

    lastUpdatedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null
    },
    
    isActive: {
      type: Boolean,
      default: true
    }
  },
  { timestamps: true }
)

ppcSettingsSchema.statics.getSettings = async function () {
  let settings = await this.findOne({ isActive: true })
  
  if (!settings) {
    settings = await this.create({
      basePPCValue: 40,
      equalThreeWaySplit: true,
      distributionRates: { direct: 33.34, parent: 33.33, distributor: 33.33 },
      minimumWithdrawal: 1,
      levelUpThresholds: { level1: 100, level2: 500, level3: 1000, level4: 5000 },
      levelNames: {
        level0: "Distributor",
        level1: "Senior Distributor",
        level2: "Gold Distributor",
        level3: "Platinum Distributor",
        level4: "Diamond Distributor"
      },
      isActive: true
    })
    console.log("✅ Default PPC settings created")
  }
  
  return settings
}

export default mongoose.models.PPCSettings || mongoose.model("PPCSettings", ppcSettingsSchema)
