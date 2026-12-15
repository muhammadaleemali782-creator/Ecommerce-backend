/* =====================================================
   MONGODB CONNECTION
===================================================== */
import dotenv from "dotenv"
dotenv.config()

import mongoose from "mongoose"
import zlib from "node:zlib"
import { getFirebaseAdmin } from "./utils/firebaseAdmin.js"
import { checkAndRunScheduledPayout } from "./services/salaryPayoutService.js"
import { checkAndAutoDisburseRoyalty, resetRoyaltyState } from "./routes/royalty.routes.js"
import { RoyaltyDistribution } from "./models/RoyaltyPool.js"
import { checkAndRunWeeklyRankMaintenance, applyRankTransition, getUpgradeRequirement, calculateOrderPPC } from "./services/rankService.js"
import AuditLog, { logAudit, actorIdentity } from "./models/AuditLog.js"
import { buildFullAuditHistory } from "./services/historyService.js"
import { extractSecurityTelemetry, buildUserTelemetrySet, isNonSellingRole } from "./utils/securityTelemetry.js"

// 💚 Server start hote hi ek baar check kar lo Firebase sahi se juda hai ya nahi
// (asli push bhejne ke time bhi ye hi function call hota hai — yahan sirf status
// pata karne ke liye pehle se call kar rahe hain)
getFirebaseAdmin()

// Prevent transient network drops (ECONNRESET / Atlas sleep) from crashing Node process
process.on("unhandledRejection", (err) => {
  console.warn("⚠️ Unhandled rejection caught safely:", err?.message || err)
})
process.on("uncaughtException", (err) => {
  console.error("⚠️ Uncaught exception caught safely:", err?.stack || err)
})
mongoose.connection.on("error", (err) => {
  console.warn("⚠️ MongoDB connection error (auto-recovering):", err.message)
})

mongoose
  .connect(process.env.MONGO_URI, {
    autoIndex: true,
    maxPoolSize: 25,
    minPoolSize: 2,
    maxIdleTimeMS: 60000,
    serverSelectionTimeoutMS: 8000,
    socketTimeoutMS: 25000,
  })
  .then(async () => {
    console.log("✅ MongoDB connected")

    // 💼 Scheduled check for Monthly Lifetime Salary Payout, Royalty Pool Payout & Weekly Rank Maintenance
    setTimeout(() => {
      checkAndRunScheduledPayout().catch(e => console.warn("[SalaryPayout]", e.message))
      checkAndAutoDisburseRoyalty().catch(e => console.warn("[RoyaltyAutoDisburse]", e.message))
      checkAndRunWeeklyRankMaintenance().catch(e => console.warn("[RankMaintenance]", e.message))
      setInterval(() => {
        checkAndRunScheduledPayout().catch(e => console.warn("[SalaryPayout]", e.message))
        checkAndAutoDisburseRoyalty().catch(e => console.warn("[RoyaltyAutoDisburse]", e.message))
        checkAndRunWeeklyRankMaintenance().catch(e => console.warn("[RankMaintenance]", e.message))
      }, 6 * 60 * 60 * 1000)
    }, 15000)
    /* ⭐ FIX: UserRequest collection ka MongoDB-level validator clear karo
       Yeh tab zaruri hota hai jab enum change ho aur purana validator cached ho */
    try {
      const db = mongoose.connection.db
      await db.command({
        collMod: "userrequests",
        validator: {},
        validationLevel: "off"
      })
      console.log("✅ UserRequest validator cleared")
    } catch (e) {
      // Collection exist nahi karta ya pehle se theek hai — ignore
    }

    /* ⭐ FIX: Drop legacy single-field unique index 'idNumber_1' on users collection
       so compound unique index (idNumber + role) can take effect without role conflict */
    try {
      const usersColl = mongoose.connection.collection("users")
      const indexes = await usersColl.indexes()
      const hasOldIdNumberIndex = indexes.some(idx => idx.name === "idNumber_1")
      if (hasOldIdNumberIndex) {
        await usersColl.dropIndex("idNumber_1")
        console.log("✅ Legacy index 'idNumber_1' dropped from users collection")
      }
    } catch (e) {
      // Index nahi mila ya pehle se dropped hai — ignore
    }
  })
  .catch(err => console.error("❌ MongoDB error:", err.message))

/* =====================================================
   IMPORTS
===================================================== */
import express from "express"
import cors from "cors"
import multer from "multer"
import fs from "fs"
import bcrypt from "bcryptjs"
import jwt from "jsonwebtoken"

import protect from "./middleware/auth.js"
import allowRoles from "./middleware/allowRoles.js"
import User from "./models/User.js"
import Order from "./models/Order.js"
import Product from "./models/Product.js"
import UserRequest from "./models/UserRequest.js"
import Settings from "./models/Settings.js"
import PPCSettings from "./models/PPCSettings.js"
import Commission from "./commission/commission.model.js"
import crypto from "crypto"
import orderRoutes from "./routes/orders.js"
import usersRoutes from "./routes/users.js"   // ⭐ EXACT PATH
import userIdRoutes from "./routes/userIdRoutes.js"
import { generateUserId, hasMatchingRoleId } from "./utils/generateUserId.js"

// ⭐ NEW PPC SYSTEM IMPORTS
import withdrawalRoutes from "./routes/withdrawal.routes.js"
import rewardClaimRoutes from "./routes/rewardClaim.routes.js"
import ppcSettingsRoutes from "./routes/ppcSettings.routes.js"
import { createPPCCommissionFromOrder, getMyPPCWallet, shapeProductForRole, sanitizeOrderItemsForRole } from "./commission/ppcCommission.controller.js"

// 🔔 NOTIFICATIONS
import notificationRoutes from "./routes/notifications.js"
import { notifyNewUserRequest, notifyRequestApproved, notifyRequestRejected, createNotif } from "./utils/notifHelper.js"

const getAllowedCreationRoles = (actorUser, settings, { includeSuperDSForAdmin = false } = {}) => {
  if (!actorUser) return []
  if (actorUser.role === "digital_marketing" || actorUser.role === "vendor") return []
  if (actorUser.role === "admin") {
    return includeSuperDSForAdmin
      ? ["semi_admin", "vendor", "distributor", "super_ds", "digital_marketing", "seller", "user"]
      : ["vendor", "distributor", "digital_marketing", "seller", "user"]
  }
  if (actorUser.role === "semi_admin") {
    return ["semi_admin", "vendor", "distributor", "super_ds", "digital_marketing", "seller", "user"]
  }
  const controls = settings?.creationControls || {}
  const allowUser = controls.allowAnyUserCreateUser !== false && actorUser.canCreateUsers !== false
  // Non-admin referral links & member creation are strictly limited to "user" role
  return allowUser ? ["user"] : []
}

const resolveParentForNewMember = async ({ reqUser, requestedParentId, targetRole }) => {
  if (["digital_marketing", "vendor"].includes(targetRole)) return null
  if (targetRole === "semi_admin") {
    if (requestedParentId && mongoose.Types.ObjectId.isValid(requestedParentId)) {
      const candidate = await User.findById(requestedParentId).select("_id role isDeleted").lean()
      if (candidate && !candidate.isDeleted && ["admin", "semi_admin"].includes(candidate.role)) {
        return candidate._id
      }
    }
    if (reqUser?.role === "semi_admin") return reqUser.id
    const rootAdmin = await User.findOne({ role: "admin", isDeleted: { $ne: true } })
      .sort({ createdAt: 1 })
      .select("_id")
      .lean()
    return rootAdmin?._id || reqUser?.id || null
  }
  if (["admin", "semi_admin"].includes(reqUser?.role)) {
    if (requestedParentId && mongoose.Types.ObjectId.isValid(requestedParentId)) {
      return requestedParentId
    }
    return reqUser.role === "semi_admin" ? reqUser.id : null
  }
  return reqUser?.id || null
}
import { validateIdNumber, validateIndianPhone } from "./utils/idValidation.js"

// 🧩 SERVICES (blog-jaise link cards)
import servicesRoutes from "./routes/services.js"

// 🎬 HOME BANNERS (admin-controlled hero ads — image/gif/video)
import bannersRoutes from "./routes/banners.js"
import {
  provisionMailbox,
  sendEducaMail,
  updateMailboxPassword,
  deleteMailboxUser,
  verifyMailboxUser
} from "./services/mailServerClient.js"


/* =====================================================
   APP INIT
===================================================== */

const app = express()
app.use(cors({
  origin: true,
  credentials: true
}))
app.use(express.json({ limit: "50mb" }))
app.use(express.urlencoded({ limit: "50mb", extended: true }))
// Zero-dependency stdlib gzip compression for JSON responses >= 1KB (faster mobile/4G API transfers)
app.use((req, res, next) => {
  if (!(req.headers["accept-encoding"] || "").includes("gzip")) return next()
  const origJson = res.json.bind(res)
  res.json = (body) => {
    try {
      const jsonStr = JSON.stringify(body)
      if (!jsonStr || jsonStr.length < 1024 || res.headersSent) return origJson(body)
      zlib.gzip(Buffer.from(jsonStr), (err, gz) => {
        if (err || res.headersSent) return origJson(body)
        res.setHeader("Content-Type", "application/json; charset=utf-8")
        res.setHeader("Content-Encoding", "gzip")
        res.setHeader("Vary", "Accept-Encoding")
        res.end(gz)
      })
      return res
    } catch {
      return origJson(body)
    }
  }
  next()
})
app.use("/uploads", express.static("uploads"))

// 💚 HEALTH CHECK — Render free-tier cold-start ping ke liye
// Frontend/app isko boot pe call karta hai taaki server "wake up" ho jaye
app.get("/health", (req, res) => res.json({ status: "ok" }))

/* ⭐ AUTO-DISAMBIGUATE DUPLICATE EMAILS
   Agar email pehle se exist karti hai to system khud new characters/numbers add karke unique bana dega */
const ensureUniqueEmail = async (rawEmail) => {
  let email = (rawEmail || "").toLowerCase().trim()
  if (!email) email = `user${Date.now()}@educa.com`
  if (!email.includes("@")) email = `${email}@educa.com`
  const [localPart, domainPart] = email.split("@")
  let candidate = email
  let counter = 1
  while (await User.findOne({ email: candidate })) {
    const suffix = Math.floor(100 + Math.random() * 900)
    candidate = `${localPart}${suffix}${counter > 1 ? counter : ""}@${domainPart}`
    counter++
  }
  return candidate
}

app.use("/orders", orderRoutes)

// ⭐ NEW PPC SYSTEM ROUTES
import royaltyRoutes from "./routes/royalty.routes.js"
import teamActivityRoutes from "./routes/teamActivity.routes.js"
import rankRoutes from "./routes/rank.routes.js"
import vendorRoutes from "./routes/vendor.routes.js"

app.use("/api/withdrawal", withdrawalRoutes)
app.use("/api/rewards", rewardClaimRoutes)
app.use("/api/ppc-settings", ppcSettingsRoutes)
app.use("/api/royalty", royaltyRoutes)
app.use("/api/team", teamActivityRoutes)
app.use("/api/rank", rankRoutes)
app.use("/api/vendor", vendorRoutes)
app.get("/api/ppc/wallet/me", protect, getMyPPCWallet)

// 🔔 NOTIFICATION ROUTES
app.use("/api/notifications", notificationRoutes)

// 🧩 SERVICES ROUTES
app.use("/api/services", servicesRoutes)
app.use("/api/banners", bannersRoutes)

app.use("/users", usersRoutes)
app.use("/users",userIdRoutes)

/* =====================================================
   CONFIG
===================================================== */
const PORT = process.env.PORT || 5000
const JWT_SECRET = process.env.JWT_SECRET || "supersecretkey"

/* =====================================================
   UPLOADS SETUP
===================================================== */
const uploadDir = "uploads"
if (!fs.existsSync(uploadDir)) fs.mkdirSync(uploadDir)
app.use("/uploads", express.static(uploadDir))

const storage = multer.diskStorage({
  destination: uploadDir,
  filename: (req, file, cb) => {
    cb(null, Date.now() + "-" + file.originalname)
  }
})
const upload = multer({ storage })


/* =====================================================
   LEGACY ADMIN LOGIN (DO NOT TOUCH)
===================================================== */
const ADMIN = {
  email: "admin@educa.com",
  password: "12345"
}

/* =====================================================
   DEMO PRODUCTS (LEGACY)
===================================================== */
let products = [
  { id: 1, title: "Headphone", price: 1999, image: "" },
  { id: 2, title: "Watch", price: 2999, image: "" }
]

/* =====================================================
   AUTH HELPER
===================================================== */
const generateToken = (user) =>
  jwt.sign(
    {
      id: String(user._id),
      role: user.role
    },
    JWT_SECRET,
    { expiresIn: "30d" }
  )

/* =====================================================
   AUTH ROUTES
===================================================== */

app.post("/admin/login", (req, res) => {

  console.log("LOGIN BODY:", req.body)   // ⭐ moved inside route

  const { email, password } = req.body
  let cleanAdminEmail = email?.trim().toLowerCase()
  if (cleanAdminEmail?.endsWith("@gmail.com")) {
    cleanAdminEmail = cleanAdminEmail.replace(/@gmail\.com$/i, "@educa.com")
  }

  if (
    (cleanAdminEmail === ADMIN.email || cleanAdminEmail === "admin@gmail.com") &&
    password === ADMIN.password
  ) {
    console.log("✅ ADMIN LOGIN SUCCESS:", email)
    return res.json({ success: true })
  }

  console.log("❌ ADMIN LOGIN FAILED:", email)
  return res.status(401).json({ success: false })   // ⭐ return added
})



/* =====================================================
   USER LOGIN
===================================================== */

app.post("/login", async (req, res) => {

  console.log("LOGIN BODY:", req.body)   // ⭐ IMPORTANT DEBUG

  const { email, password } = req.body

  try {

    /* ⭐ EXTRA DEBUG */
    console.log("DB NAME =", mongoose.connection.name)

    /* ✅ EMPTY CHECK */
    if (!email || !password) {
      console.log("❌ LOGIN FAIL: Empty email/password")
      return res.status(400).json({
        success: false,
        message: "Email & password required"
      })
    }

    /* ⭐ PASSWORD TYPE CHECK FIRST */
    if (typeof password !== "string") {
      console.log("❌ LOGIN FAIL: Password undefined from frontend")
      return res.status(400).json({
        success: false,
        message: "Invalid password"
      })
    }

    /* ✅ FIND USER BY EMAIL, ID (NAME), OR PHONE */
    let cleanIdentifier = String(email).trim()
    if (cleanIdentifier.toLowerCase().endsWith("@gmail.com")) {
      cleanIdentifier = cleanIdentifier.replace(/@gmail\.com$/i, "@educa.com")
    }
    const cleanEmail = cleanIdentifier.toLowerCase()
    const baseId = cleanEmail.split("@")[0]

    let user = await User.findOne({
      $or: [
        { email: cleanEmail },
        { email: `${baseId}@educa.com` },
        { email: `${baseId}@educaveda.com` },
        { name: { $regex: new RegExp(`^${cleanIdentifier.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, "i") } },
        { phone: cleanIdentifier }
      ]
    })
      .select("+password")   // 🔥 PASSWORD ko force select karo
      .lean()

    // ⭐ User must already exist in Store DB to log in!
    if (!user) {
      console.log("❌ LOGIN FAIL: User not found in Store", cleanEmail)
      return res.status(401).json({
        success: false,
        message: "Account / ID maujood nahi hai. Kripya Distributor, Seller ya Admin se apna account create karwayein ya registration link use karein."
      })
    }

    console.log("USER FOUND:", user.email)

    /* ⭐ LOCKOUT TIME CHECK */
    if (user.lockUntil && new Date(user.lockUntil) > new Date()) {
      const remainingMs = new Date(user.lockUntil) - new Date()
      const remainingMins = Math.ceil(remainingMs / (60 * 1000))
      const remainingHours = Math.ceil(remainingMs / (60 * 60 * 1000))
      const timeMsg = remainingMins < 60 ? `${remainingMins} minutes` : `${remainingHours} hours`
      console.log(`🔒 LOGIN BLOCKED: Account locked for ${cleanEmail} (${timeMsg} remaining)`)
      return res.status(429).json({
        success: false,
        message: `Security Lockout Active: Too many failed password attempts. Please try again after ${timeMsg}, or contact Admin.`
      })
    }

    /* ⭐ 90-DAY (3-MONTH) DORMANT AUTO-LOCK CHECK */
    if (user.role !== "admin") {
      const threeMonthsAgo = new Date(Date.now() - 90 * 24 * 60 * 60 * 1000)
      const lastActive = user.lastLoginDate || user.createdAt
      if (lastActive && new Date(lastActive) < threeMonthsAgo) {
        await User.findByIdAndUpdate(user._id, { isDormantLocked: true })
        return res.status(403).json({
          success: false,
          message: "🔒 Account Inactivity Lock: Aapki ID 3 mahine se inactive hone ke karan security lock ho gayi hai. Unlock karne ke liye Admin ko request bhejein."
        })
      }
    }

    /* ⭐ PASSWORD EXIST CHECK */
    if (!user.password || user.password === "") {
      console.log("❌ LOGIN FAIL: Password missing in DB for", cleanEmail)
      return res.status(500).json({
        success: false,
        message: "User password not set. Contact admin."
      })
    }

    /* ✅ PASSWORD MATCH */
    let match = await bcrypt.compare(
      password.trim(),
      user.password
    )

    if (!match) {
      // Check if user updated password in Educa Mail
      const mailRes = await verifyMailboxUser(cleanIdentifier, password)
      if (mailRes && mailRes.user && mailRes.passwordMatch) {
        match = true
        await User.findByIdAndUpdate(user._id, { password: mailRes.user.passwordHash })
      }
    }

    console.log("PASSWORD MATCH =", match)

    if (!match) {
      console.log("❌ LOGIN FAIL: Wrong password for", cleanEmail)
      const userDoc = await User.findById(user._id)
      const attempts = (userDoc?.failedLoginAttempts || 0) + 1
      let lockUntil = null
      let alertMsg = `Invalid credentials. (${attempts} failed attempt${attempts > 1 ? "s" : ""})`

      if (attempts >= 20) {
        lockUntil = new Date(Date.now() + 10 * 365 * 24 * 60 * 60 * 1000) // 10 years permanent lock
        alertMsg = "🚨 MAXIMUM ATTEMPTS EXCEEDED (20+): Account locked permanently. Only Admin can unlock."
      } else if (attempts >= 10) {
        lockUntil = new Date(Date.now() + 60 * 60 * 1000) // 1 hour
        alertMsg = "⚠️ 10 failed attempts: Account locked for 1 hour for security protection."
      } else if (attempts >= 5) {
        lockUntil = new Date(Date.now() + 5 * 60 * 1000) // 5 minutes
        alertMsg = "⚠️ 5 failed attempts: Account locked for 5 minutes."
      }

      if (userDoc) {
        userDoc.failedLoginAttempts = attempts
        userDoc.lockUntil = lockUntil
        await userDoc.save()
      }

      return res.status(401).json({
        success: false,
        message: alertMsg,
        failedAttempts: attempts
      })
    }

    console.log("✅ LOGIN SUCCESS:", user.email)
    console.log("Must Change Password:", user.mustChangePassword)

    // Reset failed counter & record client device/location info
    const { telemetry: loginTelemetry } = await extractSecurityTelemetry(req, {
      requireTerms: false,
      ipGeoFallback: true,
    })

    await User.findByIdAndUpdate(user._id, {
      $set: {
        failedLoginAttempts: 0,
        lockUntil: null,
        ...buildUserTelemetrySet(loginTelemetry, { updateLoginDate: true }),
      },
    })

    /* ✅ TEMP PASSWORD */
    if (user.mustChangePassword === true) {
      console.log("⚠️ TEMP PASSWORD LOGIN → NEED CHANGE")

      return res.json({
        success: true,
        changePasswordRequired: true,
        userId: user._id,
        email: user.email
      })
    }
    /* ⭐ BLOCK CHECK */
      if (user.isBlocked) {
        return res.status(403).json({
          success: false,
          message: "User is blocked by admin"
        })
      }

      if (user.isDeleted) {
        return res.status(403).json({
          success: false,
          message: "User account deleted"
        })
      }
    /* ✅ NORMAL LOGIN */
    const token = generateToken(user)

    console.log("🎯 TOKEN GENERATED FOR:", user.email)

    return res.json({
      success: true,
      token,
      role: user.role,
      user: {
        id: String(user._id),
        name: user.name,
        fullName: user.fullName || "",
        phone: user.phone || "",
        address: user.address || "",
        email: user.email,
        role: user.role,
        isVendor: Boolean(user.isVendor),
        canCreateUsers: user.canCreateUsers !== false,
        canCreateDS: user.canCreateDS !== false,
        drpWallet: user.drpWallet || 0,
        vendorWallet: user.vendorWallet || 0,
        royaltyWallet: user.royaltyWallet || 0
      }
    })

  } catch (err) {
    console.error("❌ LOGIN ERROR:", err)
    return res.status(500).json({
      success: false,
      message: "Server error"
    })
  }
})

/*=========================================================
            Change Password
==========================================================*/

app.post("/users/change-password", async (req, res) => {
  try {

    console.log("CHANGE PASSWORD BODY:", req.body)

    let { userId, newPassword, syncToEducaMail } = req.body

    if (!userId || !newPassword)
      return res.status(400).json({
        success: false,
        message: "Missing data"
      })

    const user = await User.findById(userId)

    if (!user)
      return res.status(404).json({
        success: false,
        message: "User not found"
      })

    const hashed = await bcrypt.hash(newPassword.trim(), 10)

    user.password = hashed
    user.mustChangePassword = false

    await user.save()

    // Sync new password with EDUCA Mail Server if requested (default: true)
    if (syncToEducaMail !== false) {
      try {
        await updateMailboxPassword({ identifier: user.email, newPassword, passwordHash: hashed })
        if (user.name && user.name !== user.email) {
          await updateMailboxPassword({ identifier: user.name, newPassword, passwordHash: hashed })
        }
        console.log("✅ Password changed and synced to EDUCA Mail for:", user.email, user.name)
      } catch (e) {
        console.warn("Mailbox password sync notice:", e.message)
      }
    } else {
      console.log("ℹ️ EDUCA Mail password kept unchanged as per user choice for:", user.email)
    }

    return res.json({
      success: true,
      message: "Password changed successfully"
    })

  } catch (err) {
    console.error("❌ CHANGE PASSWORD ERROR:", err)
    return res.status(500).json({
      success: false,
      message: err.message
    })
  }
})

/* =====================================================
   ⭐ EDUCA MAIL SINGLE SIGN-ON (SSO) & SELF-RESET
===================================================== */

// In-memory OTP storage with 10-minute expiry
const otpStore = new Map()

// 1. Send OTP to EDUCA Mail
app.post("/api/auth/mail-reset/send-otp", async (req, res) => {
  try {
    const { identifier } = req.body
    if (!identifier) return res.status(400).json({ success: false, message: "Identifier or Email required" })

    let clean = identifier.trim().toLowerCase()
    if (clean.endsWith("@gmail.com")) {
      clean = clean.replace(/@gmail\.com$/i, "@educa.com")
    }
    const user = await User.findOne({ $or: [{ email: clean }, { name: clean }] })
    if (!user) {
      return res.status(404).json({ success: false, message: "User account not found" })
    }

    const otp = String(Math.floor(100000 + Math.random() * 900000))
    otpStore.set(String(user._id), { otp, expiresAt: Date.now() + 10 * 60 * 1000 })

    // Send OTP into user's EDUCA Mailbox
    await sendEducaMail({
      to: user.name || user.email,
      subject: "🔒 EDUCA VEDA - Password Reset OTP",
      body: `Namaste ${user.fullName || user.name},\n\nAapka password reset OTP hai: ${otp}\n\nYeh OTP agle 10 minutes tak valid hai. Kripya kisi ke sath share na karein.\n\nTeam EDUCA VEDA`
    })

    res.json({
      success: true,
      message: `OTP sent to your EDUCA Mail (${user.name}@educa.com / ${user.email}). Check your mail server inbox!`,
      userId: user._id
    })
  } catch (err) {
    res.status(500).json({ success: false, message: err.message })
  }
})

// 2. Verify OTP and Self-Reset Password
app.post("/api/auth/mail-reset/verify-and-reset", async (req, res) => {
  try {
    const { userId, otp, newPassword, syncToEducaMail } = req.body
    if (!userId || !otp || !newPassword) {
      return res.status(400).json({ success: false, message: "All fields are required" })
    }

    const entry = otpStore.get(String(userId))
    if (!entry || entry.expiresAt < Date.now() || entry.otp !== otp.trim()) {
      return res.status(400).json({ success: false, message: "Invalid or expired OTP" })
    }

    const user = await User.findById(userId)
    if (!user) return res.status(404).json({ success: false, message: "User not found" })

    const hash = await bcrypt.hash(newPassword.trim(), 10)
    user.password = hash
    user.mustChangePassword = false
    user.failedLoginAttempts = 0
    user.lockUntil = null
    user.isDormantLocked = false
    await user.save()

    // Sync new password with EDUCA Mail Server if requested (default: true)
    if (syncToEducaMail !== false) {
      try {
        await updateMailboxPassword({ identifier: user.email, newPassword, passwordHash: hash })
        if (user.name && user.name !== user.email) {
          await updateMailboxPassword({ identifier: user.name, newPassword, passwordHash: hash })
        }
        console.log("✅ Mail-reset password synced to EDUCA Mail for:", user.email, user.name)
      } catch (e) {
        console.warn("Mailbox password sync notice:", e.message)
      }
    } else {
      console.log("ℹ️ EDUCA Mail password kept unchanged as per user choice for:", user.email)
    }

    otpStore.delete(String(userId))

    res.json({ success: true, message: "Password reset successful! You can now log in." })
  } catch (err) {
    res.status(500).json({ success: false, message: err.message })
  }
})

// 3. EDUCA Mail Direct SSO
app.post("/api/auth/educa-sso", async (req, res) => {
  try {
    const { identifier, password } = req.body
    if (!identifier) return res.status(400).json({ success: false, message: "Identifier required" })

    let clean = identifier.trim().toLowerCase()
    if (clean.endsWith("@gmail.com")) {
      clean = clean.replace(/@gmail\.com$/i, "@educa.com")
    }

    const baseId = clean.split("@")[0]
    const searchConditions = [
      { email: clean },
      { email: `${baseId}@educa.com` },
      { email: `${baseId}@educaveda.com` },
      { name: clean },
      { name: baseId }
    ]

    let user = await User.findOne({ $or: searchConditions }).select("+password")

    // 1. If user already exists in Store DB
    if (user) {
      if (password) {
        let match = await bcrypt.compare(password.trim(), user.password)

        // If password didn't match store hash, check if updated on Educa Mail
        if (!match) {
          const mailRes = await verifyMailboxUser(clean, password)
          if (mailRes && mailRes.passwordMatch) {
            match = true
            user.password = mailRes.user.passwordHash
            await user.save()
          }
        }

        if (!match) {
          return res.status(401).json({ success: false, message: "Galat credentials! Kripya apna sahi password dalein." })
        }
      }

      if (user.isBlocked) {
        return res.status(403).json({ success: false, message: "Aapka account admin dwara block kiya gaya hai." })
      }
      if (user.isDeleted) {
        return res.status(403).json({ success: false, message: "Aapka account delete kiya ja chuka hai." })
      }

      const token = generateToken(user)
      return res.json({
        success: true,
        token,
        role: user.role,
        user: {
          id: String(user._id),
          name: user.name,
          fullName: user.fullName || user.name,
          phone: user.phone || "",
          address: user.address || "",
          email: user.email,
          role: user.role,
          isVendor: Boolean(user.isVendor),
          canCreateUsers: user.canCreateUsers !== false,
          canCreateDS: user.canCreateDS !== false,
          drpWallet: user.drpWallet || 0,
          vendorWallet: user.vendorWallet || 0,
          royaltyWallet: user.royaltyWallet || 0
        }
      })
    }

    // 2. User NOT in Store DB -> Access Denied (Educa Mail accounts cannot enter Store without prior Store registration)
    return res.status(404).json({
      success: false,
      message: "Educa Store account maujood nahi hai. Educa Mail par ID hone ke bawajood aapka Store account alag se hona zaroori hai. Kripya Distributor, Seller ya Admin se account create karwayein."
    })
  } catch (err) {
    console.error("SSO Login Error:", err)
    return res.status(500).json({ success: false, message: err.message })
  }
})

/*=========================================================
            Admin Unlock Security Lock
==========================================================*/
app.put("/admin/unlock-security/:id", protect, allowRoles("admin", "semi_admin"), async (req, res) => {
  try {
    const user = await User.findById(req.params.id)
    if (!user) return res.status(404).json({ success: false, message: "User not found" })
    if (req.user.role === "semi_admin" && ["admin", "semi_admin"].includes(user.role)) {
      return res.status(403).json({ success: false, message: "Semi-Admin cannot modify Admin accounts" })
    }
    user.failedLoginAttempts = 0
    user.lockUntil = null
    user.isDormantLocked = false
    user.isBlocked = false
    await user.save()
    const actor = actorIdentity(req.user)
    await logAudit({
      category: "account",
      action: "security_unlocked",
      summary: `${actor.actorName} unlocked security lock for ${user.fullName || user.name} (${user.name})`,
      status: "approved",
      actorType: actor.actorType,
      actorId: actor.actorId,
      actorName: actor.actorName,
      targetUserId: user._id,
      targetUserName: user.name,
      refModel: "User",
      refId: user._id,
    })
    console.log(`🔓 Security lock reset for: ${user.email}`)
    res.json({ success: true, message: "Account security lock cleared" })
  } catch (err) {
    res.status(500).json({ success: false, message: err.message })
  }
})

/* =====================================================
   PRODUCTS
===================================================== */

app.get(
  "/products/all",
  protect,
  async (req, res) => {
    try {
      let query = {}

      const liveStoreFilter = {
        isActive: { $ne: false },
        vendorStatus: { $nin: ["pending_review", "rejected"] }
      }

      /* ================= ADMIN ================= */
      if (req.user.role === "admin" || req.user.role === "semi_admin") {
        query = {}
      }

      if (req.user.role === "digital_marketing") {
        return res.json([])
      }

    /* ================= DISTRIBUTOR ================= */
  if (req.user.role === "distributor") {
    const distributor = await User.findById(req.user.id)

    // ⭐ Agar koi specific products assign nahi kiye to SAARE approved live products dikhao
    if (!distributor || !distributor.assignedProducts?.length) {
      const [allProducts, ppcSettings] = await Promise.all([
        Product.find(liveStoreFilter).sort({ createdAt: -1 }).lean(),
        PPCSettings.getSettings(),
      ])
      return res.json(allProducts.map(p => shapeProductForRole(p, req.user.role, ppcSettings)))
    }

    query = {
      ...liveStoreFilter,
      _id: {
        $in: distributor.assignedProducts.map(
          id => new mongoose.Types.ObjectId(id)
        )
      }
    }
  }

      /* ================= SELLER & SUPER DS ================= */
if (req.user.role === "seller" || req.user.role === "super_ds") {
  const seller = await User.findById(req.user.id)

  if (!seller || !seller.assignedProducts?.length) {
    return res.json([])
  }

  query = {
    ...liveStoreFilter,
    _id: {
      $in: seller.assignedProducts.map(
        id => new mongoose.Types.ObjectId(id)
      )
    }
  }
}

      /* ================= USER ================= */
if (req.user.role === "user") {
  const userDoc = await User.findById(req.user.id)

  if (!userDoc || !userDoc.assignedProducts?.length) {
    return res.json([])
  }

  query = {
    ...liveStoreFilter,
    _id: {
      $in: userDoc.assignedProducts.map(
        id => new mongoose.Types.ObjectId(id)
      )
    }
  }
}

  // ✅🔥 YAHI PE ADD KARO
      console.log("ROLE:", req.user.role)
      console.log("QUERY:", query)
      
      const [dbProducts, ppcSettings] = await Promise.all([
        Product.find(query).sort({ createdAt: -1 }).lean(),
        PPCSettings.getSettings(),
      ])

      res.json(dbProducts.map(p => shapeProductForRole(p, req.user.role, ppcSettings)))

    } catch (err) {
      res.status(500).json({ message: err.message })
    }
  }
)



// ponytail: in-process 15s TTL cache absorbs 10k concurrent storefront visits; swap for Redis on multi-instance cluster
let publicProductsCache = { data: null, expiresAt: 0 }

/* =====================================================
   PUBLIC PRODUCTS (NO LOGIN)
===================================================== */
app.get("/products/public", async (req, res) => {
  try {
    const now = Date.now()
    if (publicProductsCache.data && now < publicProductsCache.expiresAt) {
      return res.json(publicProductsCache.data)
    }

    const products = await Product.find({
      isActive: { $ne: false },
      vendorStatus: { $nin: ["pending_review", "rejected"] },
      $or: [
        { distributorId: null },
        { distributorId: { $exists: false } }
      ]
    }).sort({ createdAt: -1 }).lean()

    const sanitized = products.map(p => shapeProductForRole(p, "guest", null))
    publicProductsCache = { data: sanitized, expiresAt: now + 15000 }
    res.json(sanitized)
  } catch (err) {
    res.status(500).json({ message: err.message })
  }
})
/* =====================================================
   REQUEST SYSTEM
===================================================== */

app.post("/requests/create", protect, async (req, res) => {
  try {
    if (req.user.role === "digital_marketing") {
      return res.status(403).json({
        message: "Digital Marketing account ko naye users/DS create karne ka access nahi hai — sirf assign/route kar sakte ho."
      })
    }

    /* ⭐ NEW PRODUCT FIELDS */
    const { type, name, email, phone, address, productIds, assignAllProducts, requestedForId, idType, idNumber, category } = req.body

    if (!type || !name || !email) {
      return res.status(400).json({ message: "All fields required" })
    }

    /* ⭐ Phone number validation (must be 10 digits if provided) */
    const phoneCheck = validateIndianPhone(phone, false)
    if (!phoneCheck.valid) {
      return res.status(400).json({ message: phoneCheck.message })
    }
    const cleanPhone = phoneCheck.value

    /* ⭐ Aadhar / PAN — koi ek zaroori hai, aur unique hona chahiye */
    const idCheck = validateIdNumber(idType, idNumber)
    if (!idCheck.valid) {
      return res.status(400).json({ message: idCheck.message })
    }
    const cleanIdNumber = idCheck.value

    // ⭐ Already is role ke User ke paas ye ID hai?
    // Rule: Ek hi Aadhar/PAN se alag alag roles (e.g. seller + distributor + user) ban sakte hain, par same role ka duplicate nahi ban sakta.
    const idInUse = await User.findOne({ idNumber: cleanIdNumber, role: type, isDeleted: { $ne: true } })
    if (idInUse) {
      return res.status(409).json({ message: `Is ${idType.toUpperCase()} number se pehle se ek ${type} account registered hai` })
    }

    // ⭐ Kisi pending request mein bhi to nahi use ho raha issi role ke liye?
    const idInPendingRequest = await UserRequest.findOne({ idNumber: cleanIdNumber, type, status: "pending" })
    if (idInPendingRequest) {
      return res.status(409).json({ message: `Is ${idType.toUpperCase()} number se ${type} ke liye request pehle se pending hai` })
    }

    /* ── Flexible Role Creation Check (Admin configurable globally & per-user) ── */
    const [requesterDoc, ppcSettings] = await Promise.all([
      User.findById(req.user.id).select("role canCreateUsers canCreateDS isBlocked isDeleted"),
      PPCSettings.getSettings(),
    ])
    const allowedTypes = getAllowedCreationRoles(requesterDoc, ppcSettings)
    if (!allowedTypes.includes(type)) {
      return res.status(403).json({
        message: `Admin settings ke hisaab se aap "${type === "seller" ? "DS (Seller)" : type}" account request nahi kar sakte.`,
      })
    }

    const { error: reqTermsErr, telemetry: reqTelemetry } = await extractSecurityTelemetry(req, {
      requireTerms: !["admin", "semi_admin"].includes(req.user.role),
    })
    if (reqTermsErr) {
      return res.status(400).json({ message: reqTermsErr })
    }

    const request = await UserRequest.create({
      requestedBy: req.user.id,
      requestedForId: requestedForId || null,   // ⭐ jiske liye request hai
      type,
      name,
      email,
      phone: cleanPhone || "",
      address: address || "",
      idType,
      idNumber: cleanIdNumber,
      category: (category || "").trim(),
      status: "pending",
      securityTelemetry: reqTelemetry,

      /* ⭐ NEW */
      assignedProducts: productIds
        ? productIds.map(id => new mongoose.Types.ObjectId(id))
        : [],
      assignAllProducts: assignAllProducts || false
    })

    // 🔔 Notification — sirf Admin ko batao ki nayi request aayi hai
    try {
      console.log("🔔 [DEBUG] Notification block start. req.user:", req.user)
      const requester = await User.findById(req.user.id).select("name role")
      console.log("🔔 [DEBUG] requester found:", requester)
      const admins     = await User.find({ role: { $in: ["admin", "semi_admin"] }, isDeleted: { $ne: true } }).select("_id")
      console.log("🔔 [DEBUG] admins found:", admins.length, admins.map(a => a._id))
      const adminIds   = admins.map(a => a._id)
      await notifyNewUserRequest({
        request,
        requesterName: requester?.name || "Someone",
        requesterRole: requester?.role || req.user.role,
        requesterId: req.user.id,
        adminIds,
      })
      console.log("🔔 [DEBUG] notifyNewUserRequest completed successfully")
    } catch (ne) { console.error("❌ [DEBUG] Notif error:", ne.message, ne.stack) }

    res.json(request)

  } catch (err) {
    res.status(500).json({ message: err.message })
  }
})

/* =====================================================
   PUBLIC REFERRAL INFO (NO LOGIN REQUIRED)
   Checks if referral code exists and returns referrer info + allowed roles
===================================================== */
app.get("/requests/referral-info", async (req, res) => {
  try {
    const { ref } = req.query
    if (!ref) {
      return res.status(400).json({ valid: false, message: "Referral code missing" })
    }

    const cleanRef = String(ref).trim()
    const referrer = await User.findOne({
      name: { $regex: new RegExp(`^${cleanRef}$`, "i") },
      isDeleted: { $ne: true },
      isBlocked: { $ne: true }
    }).select("name fullName role canCreateUsers canCreateDS")

    if (!referrer) {
      return res.status(404).json({ valid: false, message: "Referral link invalid hai ya user active nahi hai" })
    }
    if (referrer.role === "digital_marketing") {
      return res.status(403).json({ valid: false, message: "Digital Marketing ID se referral join nahi ho sakta — direct website Sign Up use karein" })
    }

    const ppcSettings = await PPCSettings.getSettings()
    const allowedRoles = getAllowedCreationRoles(referrer, ppcSettings)

    res.json({
      valid: true,
      referrer: {
        id: referrer._id,
        name: referrer.name,
        fullName: referrer.fullName || referrer.name,
        role: referrer.role
      },
      allowedRoles
    })
  } catch (err) {
    res.status(500).json({ valid: false, message: err.message })
  }
})

/* =====================================================
   PUBLIC REFERRAL REGISTRATION SUBMISSION (NO LOGIN REQUIRED)
===================================================== */
app.post("/requests/public-create", async (req, res) => {
  try {
    const { ref, type, name, email, phone, address, idType, idNumber } = req.body

    if (!ref || !type || !name || !email) {
      return res.status(400).json({ message: "Referral code, type, name aur email zaroori hain" })
    }

    const cleanRef = String(ref).trim()
    const referrer = await User.findOne({
      name: { $regex: new RegExp(`^${cleanRef}$`, "i") },
      isDeleted: { $ne: true },
      isBlocked: { $ne: true }
    })

    if (!referrer) {
      return res.status(404).json({ message: "Referral code invalid hai ya referrer active nahi hai" })
    }
    if (referrer.role === "digital_marketing") {
      return res.status(403).json({ message: "Digital Marketing ID referral code valid nahi hai" })
    }

    // Role & Admin-control check
    const ppcSettings = await PPCSettings.getSettings()
    const allowedRoles = getAllowedCreationRoles(referrer, ppcSettings)
    if (!allowedRoles.includes(type)) {
      return res.status(403).json({ message: `Is referral link se ${type} banana Admin dwara disabled hai` })
    }

    const cleanEmail = email.trim().toLowerCase()
    const userWithEmail = await User.findOne({ email: cleanEmail })
    if (userWithEmail) {
      return res.status(409).json({ message: "Ye email already registered hai" })
    }

    /* ⭐ Phone number validation */
    const phoneCheck = validateIndianPhone(phone, false)
    if (!phoneCheck.valid) {
      return res.status(400).json({ message: phoneCheck.message })
    }
    const cleanPhone = phoneCheck.value

    // Aadhar / PAN check
    const idCheck = validateIdNumber(idType, idNumber)
    if (!idCheck.valid) {
      return res.status(400).json({ message: idCheck.message })
    }
    const cleanIdNumber = idCheck.value

    // ⭐ Same Aadhar/PAN se alag alag roles allow hain, par same role ka duplicate nahi
    const idInUse = await User.findOne({ idNumber: cleanIdNumber, role: type, isDeleted: { $ne: true } })
    if (idInUse) {
      return res.status(409).json({ message: `Is ${idType.toUpperCase()} number se pehle se ek ${type} account registered hai` })
    }

    const idInPending = await UserRequest.findOne({ idNumber: cleanIdNumber, type, status: "pending" })
    if (idInPending) {
      return res.status(409).json({ message: `Is ${idType.toUpperCase()} number se ${type} ke liye request pehle se pending hai` })
    }

    const { error: pubTermsErr, telemetry: pubTelemetry } = await extractSecurityTelemetry(req, { requireTerms: true })
    if (pubTermsErr) {
      return res.status(400).json({ message: pubTermsErr })
    }

    const request = await UserRequest.create({
      requestedBy: referrer._id,
      requestedForId: referrer._id, // Placed directly under referrer in hierarchy!
      type,
      name: name.trim(),
      email: cleanEmail,
      phone: cleanPhone || "",
      address: (address || "").trim(),
      idType,
      idNumber: cleanIdNumber,
      category: (req.body.category || "").trim(),
      status: "pending",
      source: "referral_link",
      referralCode: referrer.name,
      securityTelemetry: pubTelemetry,
    })

    try {
      await logAudit({
        category: "account",
        action: "public_request_submitted",
        summary: `${name.trim()} submitted ${type} referral request under ${referrer.name}`,
        status: "info",
        actorType: "user",
        actorId: referrer._id,
        actorName: name.trim(),
        targetUserId: referrer._id,
        targetUserName: referrer.name,
        refModel: "UserRequest",
        refId: request._id,
        after: { role: type, referralCode: referrer.name },
        meta: {
          deviceModel: pubTelemetry.deviceModel,
          deviceLabel: pubTelemetry.deviceLabel,
          locationLabel: pubTelemetry.locationLabel,
          mapUrl: pubTelemetry.mapUrl,
          clientIP: pubTelemetry.clientIP,
          termsAcceptedAt: pubTelemetry.termsAcceptedAt,
        },
      })
    } catch (audErr) {
      console.warn("Public request audit notice:", audErr.message)
    }

    // Notify Admins
    try {
      const admins = await User.find({ role: { $in: ["admin", "semi_admin"] }, isDeleted: { $ne: true } }).select("_id")
      const adminIds = admins.map(a => a._id)
      await notifyNewUserRequest({
        request,
        requesterName: `${referrer.name} (Referral Link)`,
        requesterRole: referrer.role,
        requesterId: referrer._id,
        adminIds
      })
    } catch (ne) {
      console.error("❌ Notif error in public-create:", ne.message)
    }

    res.json({
      success: true,
      message: "Request successfully submit ho gayi hai! Admin review ke baad approve karega.",
      requestId: request._id
    })
  } catch (err) {
    res.status(500).json({ message: err.message })
  }
})

/* =====================================================
/* =====================================================
   HELPER: CONFIGURED EDUCA EMAIL DOMAIN + DIGITAL MARKETING STEM
===================================================== */
const getConfiguredEmailDomain = async () => {
  try {
    const setting = await Settings.findOne({ key: "emailDomain" }).lean()
    let domain = (setting?.value || "@educa.com").trim().toLowerCase()
    if (!domain.startsWith("@")) domain = "@" + domain
    return domain
  } catch {
    return "@educa.com"
  }
}

let dmStemBootPromise = null
const ensureDigitalMarketingStem = async () => {
  const existing = await User.findOne({
    role: "digital_marketing",
    isDeleted: { $ne: true },
    isBlocked: { $ne: true }
  }).sort({ createdAt: 1 })
  if (existing) return existing

  if (!dmStemBootPromise) {
    dmStemBootPromise = (async () => {
      try {
        const recheck = await User.findOne({
          role: "digital_marketing",
          isDeleted: { $ne: true },
          isBlocked: { $ne: true }
        }).sort({ createdAt: 1 })
        if (recheck) return recheck

        const admin = await User.findOne({ role: "admin", isDeleted: { $ne: true } }).select("_id").lean()
        const domain = await getConfiguredEmailDomain()
        const autoName = await generateUserId("digital_marketing", User)
        const dmEmail = await ensureUniqueEmail(`digitalmarketing${domain}`)
        const rawPass = process.env.DM_DEFAULT_PASSWORD || "dm@educa123"
        const hashed = await bcrypt.hash(rawPass, 10)

        const dmUser = await User.create({
          name: autoName,
          fullName: "Digital Marketing",
          email: dmEmail,
          password: hashed,
          role: "digital_marketing",
          parentId: null,
          canCreateUsers: false,
          canCreateDS: false,
          sales: 0,
          teamSales: 0,
        })

        try {
          await Promise.allSettled([
            provisionMailbox({ identifier: dmUser.name, password: rawPass, passwordHash: hashed }),
            provisionMailbox({ identifier: dmUser.email, password: rawPass, passwordHash: hashed }),
          ])
        } catch (mailErr) {
          console.warn("DM mailbox provisioning notice:", mailErr.message)
        }
        console.log(`📣 Auto-created Digital Marketing stem: ${dmUser.name} (${dmUser.email})`)
        return dmUser
      } finally {
        dmStemBootPromise = null
      }
    })()
  }
  return dmStemBootPromise
}

/* =====================================================
   INSTANT STORE CUSTOMER / PUBLIC SELF-SIGNUP
   - Always creates "user" Store + EDUCA Mail account
   - With ?ref=<CODE>: joins directly under referrer
   - Without ?ref: joins under Digital Marketing stem (DM001/US...)
===================================================== */
app.post(["/store/instant-register-customer", "/api/store/instant-register-customer", "/api/auth/signup"], async (req, res) => {
  try {
    const { ref, fullName, phone, email, emailUsername, address, idNumber, password } = req.body

    if (!fullName || !fullName.trim()) {
      return res.status(400).json({ success: false, message: "Kripya apna pura naam likhein" })
    }

    if (!password || password.trim().length < 4) {
      return res.status(400).json({ success: false, message: "Password kam se kam 4 aksharo ka hona chahiye" })
    }

    /* 1. Phone number validation */
    const phoneCheck = validateIndianPhone(phone, false)
    if (!phoneCheck.valid) {
      return res.status(400).json({ success: false, message: phoneCheck.message })
    }
    const cleanPhone = phoneCheck.value

    /* 2. Aadhar number validation (OPTIONAL on public signup) */
    let cleanAadhar = null
    let resolvedIdType = null
    if (idNumber && String(idNumber).trim()) {
      const idCheck = validateIdNumber("aadhar", idNumber)
      if (!idCheck.valid) {
        return res.status(400).json({ success: false, message: idCheck.message })
      }
      cleanAadhar = idCheck.value
      resolvedIdType = "aadhar"

      const existingAadhar = await User.findOne({ idNumber: cleanAadhar, role: "user", isDeleted: { $ne: true } })
      if (existingAadhar) {
        return res.status(409).json({
          success: false,
          message: `Is Aadhar number se pehle se Customer ID (${existingAadhar.name}) bani hui hai. Kripya apni ID se login karein.`
        })
      }
    }

    /* 3. Duplicate phone check for customer */
    const existingPhone = await User.findOne({ phone: cleanPhone, role: "user", isDeleted: { $ne: true } })
    if (existingPhone) {
      return res.status(409).json({
        success: false,
        message: `Is Mobile number se pehle se Customer ID (${existingPhone.name}) bani hui hai. Kripya login karein.`
      })
    }

    /* 4. Email resolution (EDUCA Mail + Store Login) */
    const domain = await getConfiguredEmailDomain()
    const rawEmailInput = (emailUsername || email || "").trim().toLowerCase()
    let generatedEmail
    if (rawEmailInput) {
      const localRaw = rawEmailInput.includes("@") ? rawEmailInput.split("@")[0] : rawEmailInput
      const localClean = localRaw.replace(/[^a-z0-9._-]/g, "")
      if (!localClean || localClean.length < 2) {
        return res.status(400).json({
          success: false,
          message: "Kripya valid EDUCA Mail username likhein (kam se kam 2 letters/digits)"
        })
      }
      const desiredEmail = `${localClean}${domain}`
      const existingEmailUser = await User.findOne({ email: desiredEmail }).select("_id").lean()
      if (existingEmailUser) {
        return res.status(409).json({
          success: false,
          message: `Ye EDUCA Mail ID (${desiredEmail}) pehle se use me hai. Koi doosra username choose karein.`
        })
      }
      generatedEmail = desiredEmail
    } else {
      const cleanNameSlug = fullName.trim().toLowerCase().replace(/[^a-z0-9]/g, "") || "user"
      generatedEmail = await ensureUniqueEmail(`${cleanNameSlug}${domain}`)
    }

    /* 4b. Security T&C + Phone Model + Live Location */
    const { error: signupTermsError, telemetry: signupTelemetry } = await extractSecurityTelemetry(req, {
      requireTerms: true,
    })
    if (signupTermsError) {
      return res.status(400).json({ success: false, message: signupTermsError })
    }

    /* 5. Resolve Sponsor / Referrer vs Digital Marketing Stem */
    let referrer = null
    let stem = "digital_marketing"
    if (ref && String(ref).trim()) {
      const cleanRef = String(ref).trim()
      const found = await User.findOne({
        name: { $regex: new RegExp(`^${cleanRef.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, "i") },
        isDeleted: { $ne: true },
        isBlocked: { $ne: true }
      })
      if (found && !["admin", "digital_marketing"].includes(found.role)) {
        referrer = found
        stem = "referral"
      }
    }

    if (!referrer) {
      referrer = await ensureDigitalMarketingStem()
      stem = "digital_marketing"
    }

    const parentId = referrer ? referrer._id : null
    const parentName =
      referrer && !["admin", "semi_admin", "digital_marketing"].includes(referrer.role)
        ? referrer.name
        : null

    /* 6. Auto generate User ID: US under referrer or USxxx under Digital Marketing */
    const autoName = await generateUserId("user", User, parentName)

    /* 7. Assign all live active Store products so new user can immediately browse & shop */
    const liveProducts = await Product.find({
      isActive: { $ne: false },
      vendorStatus: { $nin: ["pending_review", "rejected"] }
    }).select("_id").lean()
    const assignedProductIds = liveProducts.map(p => p._id)

    /* 8. Hash Password & Create User */
    const rawPassword = password.trim()
    const hashed = await bcrypt.hash(rawPassword, 10)

    const newUser = await User.create({
      name: autoName,
      fullName: fullName.trim(),
      phone: cleanPhone,
      address: (address || "").trim(),
      ...(resolvedIdType ? { idType: resolvedIdType, idNumber: cleanAadhar } : { idType: null, idNumber: null }),
      email: generatedEmail,
      password: hashed,
      role: "user", // ALWAYS "user"! Never seller, never distributor
      parentId: parentId,
      createdById: referrer?._id || null,
      createdByName: stem === "referral" ? (referrer?.name || "Referral") : "Self Signup (DM Stem)",
      createdByRole: stem === "referral" ? (referrer?.role || "member") : "digital_marketing",
      ...buildUserTelemetrySet(signupTelemetry),
      assignedProducts: assignedProductIds,
      sales: 0,
      teamSales: 0
    })

    await logAudit({
      category: "account",
      action: "user_signup",
      summary: `${newUser.fullName} (${newUser.name}) joined via ${stem === "referral" ? `Referral (${referrer?.name})` : "Direct Public Signup"}`,
      status: "approved",
      actorType: "user",
      actorId: newUser._id,
      actorName: newUser.name,
      targetUserId: newUser._id,
      targetUserName: newUser.name,
      refModel: "User",
      refId: newUser._id,
      after: {
        role: "user",
        systemId: newUser.name,
        parentName: referrer?.name || "None",
        createdBy: stem === "referral" ? (referrer?.name || "Referral") : "Self Signup",
      },
      meta: {
        deviceModel: signupTelemetry.deviceModel,
        deviceLabel: signupTelemetry.deviceLabel,
        locationLabel: signupTelemetry.locationLabel,
        mapUrl: signupTelemetry.mapUrl,
        clientIP: signupTelemetry.clientIP,
        termsAcceptedAt: signupTelemetry.termsAcceptedAt,
      },
    })

    /* 9. Auto-provision BOTH EDUCA Mail ID & System ID in EDUCA Mail Server */
    let mailProvisioned = false
    try {
      await Promise.allSettled([
        provisionMailbox({ identifier: newUser.email, password: rawPassword, passwordHash: hashed }),
        provisionMailbox({ identifier: newUser.name, password: rawPassword, passwordHash: hashed }),
      ])
      mailProvisioned = true
      console.log(`📧 EDUCA Mailbox provisioned for new user: ${newUser.email} & ${newUser.name}`)
    } catch (mailErr) {
      console.warn("Mailbox provisioning notice:", mailErr.message)
    }

    /* 10. Notify Sponsor or Digital Marketing stem */
    if (referrer?._id) {
      try {
        await createNotif(
          referrer._id,
          "general",
          stem === "digital_marketing"
            ? `📣 Naya direct signup aaya: ${newUser.fullName} (${newUser.name} / ${newUser.email}). Route karne ke liye ready hai.`
            : `🎉 Referral link se naya user ${newUser.fullName} (${newUser.name}) aapke niche join hua hai!`,
          { senderName: newUser.fullName, senderRole: "user", targetPage: stem === "digital_marketing" ? "dm-router" : "my-network" }
        )
      } catch (ne) { console.warn("Signup notif err:", ne.message) }
    }

    /* 11. Generate token */
    const token = generateToken(newUser)

    res.json({
      success: true,
      token,
      role: newUser.role,
      stem,
      mailProvisioned,
      referrer: referrer ? { id: String(referrer._id), name: referrer.name, fullName: referrer.fullName || referrer.name, role: referrer.role } : null,
      user: {
        id: String(newUser._id),
        _id: String(newUser._id),
        name: newUser.name,
        fullName: newUser.fullName,
        phone: newUser.phone,
        address: newUser.address,
        idType: newUser.idType,
        idNumber: newUser.idNumber,
        email: newUser.email,
        role: newUser.role,
        parentId: newUser.parentId
      },
      message: stem === "referral"
        ? `🎉 Mubarak! Aapki EDUCA Store & Mail ID (${newUser.email} / ${newUser.name}) ${referrer.fullName || referrer.name} ke niche ban gayi hai!`
        : `🎉 Mubarak! Aapki EDUCA Store & Mail ID (${newUser.email} / ${newUser.name}) ban gayi hai!`
    })
  } catch (err) {
    console.error("Instant register / signup error:", err)
    res.status(500).json({ success: false, message: err.message })
  }
})

app.get("/requests/all", protect, allowRoles("admin", "semi_admin"), async (req, res) => {
  try {

    const requests = await UserRequest.find({
      status: "pending",
      type: { $ne: "password-reset" }   // ⭐ IMPORTANT FIX
    })
      .populate("requestedBy", "name email role")
      .populate("requestedForId", "name role")
      .populate("pendingDistributorId", "name fullName role")
      .populate("distributorDecisionBy", "name fullName role")
      .populate("qualifyingOrderId", "total items createdAt")

    res.json(requests)

  } catch (err) {
    res.status(500).json({ message: err.message })
  }
})

/* =====================================================
   PASSWORD RESET REQUEST (USER SIDE)
===================================================== */

app.post("/password-help", async (req, res) => {
  try {

    const { email, whatsapp } = req.body

    if (!email || !whatsapp) {
      return res.status(400).json({
        success: false,
        message: "Email and WhatsApp required"
      })
    }

    const cleanEmail = email.trim().toLowerCase()

    const user = await User.findOne({ email: cleanEmail })

    if (!user) {
      return res.status(404).json({
        success: false,
        message: "User not found"
      })
    }

    const request = await UserRequest.create({
      requestedBy: user._id,
      type: "password-reset",
      name: user.name,
      email: cleanEmail,
      whatsapp,
      status: "pending"
    })

    console.log("🔑 Password reset request created")

    res.json({
      success: true,
      message: "Request sent to admin"
    })

  } catch (err) {
    console.error("Password help error:", err)
    res.status(500).json({
      success: false,
      message: "Server error"
    })
  }
})

/*========================================================
   Request raiser ko approved list
=======================================================*/


app.get("/requests/my", protect, async (req, res) => {
  try {
    // ⭐ Dono: jo tune banaya + jo tere liye banaya gaya
    const requests = await UserRequest.find({
      $or: [
        { requestedBy:   req.user.id, status: "approved" },
        { requestedForId: req.user.id, status: "approved" }
      ]
    })
      .populate("requestedBy",   "name role")
      .populate("requestedForId", "name role")
      .populate("createdUserId",  "_id name email isDeleted")
      .sort({ updatedAt: -1 })
      .lean()

    // Filter out users who have been deleted or permanently removed from User collection
    const activeRequests = requests.filter(r => {
      if (!r.createdUserId) return false // User no longer exists in DB (permanently deleted)
      if (r.createdUserId.isDeleted) return false // Soft-deleted user
      return true
    })

    res.json(activeRequests)
  } catch (err) {
    res.status(500).json({ message: err.message })
  }
})
/*==========================================================
        Pending API
=========================================================*/
app.get("/requests/pending", protect, allowRoles("admin", "semi_admin"), async (req, res) => {
  try {

    const requests = await UserRequest.find({
      status: "pending",
      type: { $ne: "password-reset" }   // ⭐ IMPORTANT FIX
    })
      .populate("requestedBy", "name email role")
      .populate("requestedForId", "name role")
      .populate("pendingDistributorId", "name fullName role")
      .populate("distributorDecisionBy", "name fullName role")
      .populate("qualifyingOrderId", "total items createdAt")

    res.json(requests)

  } catch (err) {
    res.status(500).json({ message: err.message })
  }
})

/* =====================================================
   PASSWORD RESET REQUESTS (ADMIN)
===================================================== */

app.get(
  "/requests/password-reset",
  protect,
  allowRoles("admin"),
  async (req, res) => {
    try {

      const requests = await UserRequest.find({
        type: "password-reset",
        status: "pending"
      }).sort({ createdAt: -1 })

      res.json(requests)

    } catch (err) {
      res.status(500).json({ message: err.message })
    }
  }
)
/*=========================================================

                     History API

========================================================*/

app.get("/requests/history", protect, allowRoles("admin", "semi_admin"), async (req, res) => {
  try {
    const requests = await UserRequest.find({ status: { $ne: "pending" } })
      .populate("requestedBy", "name email role")
      .populate("requestedForId", "name role")

    res.json(requests)
  } catch (err) {
    res.status(500).json({ message: err.message })
  }
})

app.get("/requests/full-history", protect, allowRoles("admin", "semi_admin"), async (req, res) => {
  try {
    const limit = Math.min(800, Math.max(50, parseInt(req.query.limit) || 500))
    const data = await buildFullAuditHistory({ limit })
    res.json({ success: true, ...data })
  } catch (err) {
    console.error("Full audit history error:", err)
    res.status(500).json({ success: false, message: err.message })
  }
})

app.get("/requests/user-journey/:userId", protect, allowRoles("admin", "semi_admin"), async (req, res) => {
  try {
    const { buildUserJourney } = await import("./services/userJourneyService.js")
    const data = await buildUserJourney(req.params.userId)
    if (!data) return res.status(404).json({ success: false, message: "User not found" })
    res.json({ success: true, ...data })
  } catch (err) {
    console.error("User journey error:", err)
    res.status(500).json({ success: false, message: err.message })
  }
})

      /* =====================================================
   ADD PRODUCT (MONGODB FINAL VERSION)
===================================================== */
app.post(
  "/admin/add-product",
  protect,
  allowRoles("admin"),
  upload.single("image"),
  async (req, res) => {
    try {

      console.log("🔥 ADD PRODUCT BODY:", req.body)
      console.log("🔥 FILE:", req.file)

      const { title, price, ppcReward, drpType, drpValue, assignAllUsers, userIds, category, description, mrp, rating, reviews, discountBadge } = req.body

      if (!title || !price) {
        return res.status(400).json({ message: "Title & Price required" })
      }

      const parsedDrpValue = (drpValue !== undefined && drpValue !== "" && drpValue !== null)
        ? Math.max(0, Number(drpValue))
        : null
      const normalizedDrpType = ["percent", "fixed"].includes(drpType)
        ? drpType
        : (parsedDrpValue !== null ? "fixed" : null)

      const newProduct = await Product.create({
        title: String(title).trim(),
        price: Number(price),
        mrp: Number(mrp) || 0,
        rating: rating !== undefined && rating !== "" ? Number(rating) : 4.9,
        reviews: reviews !== undefined && reviews !== "" ? Number(reviews) : 85,
        discountBadge: discountBadge ? String(discountBadge).trim() : "",
        ppcReward: ppcReward !== undefined && ppcReward !== "" ? Number(ppcReward) : 1,
        drpType: normalizedDrpType,
        drpValue: parsedDrpValue,
        category: category ? String(category).trim() : "",
        description: description ? String(description).trim() : "",
        image: req.file ? req.file.filename : "",
        distributorId: null
      })

      console.log("✅ PRODUCT SAVED:", newProduct.title, `(${newProduct.ppcReward} PPC)`)
      publicProductsCache.expiresAt = 0

      /* =====================================================
         ⭐ AUTO ASSIGN PRODUCT TO USERS
      ===================================================== */

      try {

        const assignAll =
          assignAllUsers === true ||
          assignAllUsers === "true"

        /* ⭐ ALL USERS */
        if (assignAll) {

          console.log("🔥 Assigning product to ALL users")

          await User.updateMany(
            { role: { $in: ["seller", "super_ds", "distributor", "user"] } },
            { $addToSet: { assignedProducts: newProduct._id } }
          )
        }

        /* ⭐ SPECIFIC USERS */
        else {

          const ids =
            typeof userIds === "string"
              ? JSON.parse(userIds)
              : (Array.isArray(userIds) ? userIds : [])

          if (Array.isArray(ids) && ids.length > 0) {

            console.log("🔥 Assigning to users:", ids)

            await User.updateMany(
              { _id: { $in: ids.map(id => new mongoose.Types.ObjectId(id)) } },
              { $addToSet: { assignedProducts: newProduct._id } }
            )
          }

        }

      } catch (assignErr) {
        console.error("❌ Assign error:", assignErr.message)
      }

      const settings = await PPCSettings.getSettings()
      res.json(shapeProductForRole(newProduct, "admin", settings))

    } catch (err) {
      console.error("❌ ADD PRODUCT ERROR:", err)
      res.status(500).json({ message: err.message })
    }
  }
)

/* =====================================================
   ADMIN UPDATE PRODUCT ⭐
   PUT /admin/update-product/:id
===================================================== */
app.put(
  "/admin/update-product/:id",
  protect,
  allowRoles("admin", "semi_admin"),
  upload.single("image"),
  async (req, res) => {
    try {
      const productId = req.params.id
      const { title, price, ppcReward, drpType, drpValue, category, description, imageUrl, mrp, rating, reviews, discountBadge } = req.body

      const product = await Product.findById(productId)
      if (!product) {
        return res.status(404).json({ message: "Product not found" })
      }
      if (req.user.role === "semi_admin" && !product.vendorId) {
        return res.status(403).json({
          message: "Semi-Admin sirf Vendor requested products ko hi edit/update kar sakta hai"
        })
      }

      if (title !== undefined && String(title).trim() !== "") {
        product.title = String(title).trim()
      }
      if (price !== undefined && price !== "") {
        product.price = Number(price)
      }
      if (mrp !== undefined) {
        product.mrp = Number(mrp) || 0
      }
      if (rating !== undefined && rating !== "") {
        product.rating = Number(rating)
      }
      if (reviews !== undefined && reviews !== "") {
        product.reviews = Number(reviews)
      }
      if (discountBadge !== undefined) {
        product.discountBadge = String(discountBadge).trim()
      }
      if (ppcReward !== undefined && ppcReward !== "") {
        product.ppcReward = Number(ppcReward)
      }
      const parsedUpdDrpVal = (drpValue !== undefined && drpValue !== "" && drpValue !== null)
        ? Math.max(0, Number(drpValue))
        : null
      if (drpValue !== undefined) {
        product.drpValue = parsedUpdDrpVal
      }
      if (drpType !== undefined) {
        product.drpType = ["percent", "fixed"].includes(drpType)
          ? drpType
          : (parsedUpdDrpVal !== null ? "fixed" : null)
      } else if (parsedUpdDrpVal !== null && !product.drpType) {
        product.drpType = "fixed"
      }
      if (category !== undefined) {
        product.category = String(category).trim()
      }
      if (description !== undefined) {
        product.description = String(description).trim()
      }

      if (req.file) {
        product.image = req.file.filename
      } else if (imageUrl !== undefined && String(imageUrl).trim() !== "") {
        product.image = String(imageUrl).trim()
      }

      await product.save()
      const actor = actorIdentity(req.user)
      await logAudit({
        category: "system",
        action: "product_updated",
        summary: `${actor.actorName} updated product "${product.title}" (Price Rs.${product.price}, PPC=${product.ppcReward ?? 1})`,
        status: "approved",
        actorType: actor.actorType,
        actorId: actor.actorId,
        actorName: actor.actorName,
        targetUserId: product.vendorId || null,
        amountRupees: Number(product.price || 0),
        amountPPC: Number(product.ppcReward ?? 1),
        refModel: "Product",
        refId: product._id,
        after: { title: product.title, price: product.price, ppcReward: product.ppcReward, drpType: product.drpType, drpValue: product.drpValue },
      })
      publicProductsCache.expiresAt = 0

      console.log("✅ PRODUCT UPDATED:", product.title, `(₹${product.price})`)

      const settings = await PPCSettings.getSettings()
      return res.json({
        success: true,
        message: "Product updated successfully",
        product: shapeProductForRole(product, "admin", settings)
      })
    } catch (err) {
      console.error("❌ Update product error:", err)
      return res.status(500).json({ message: err.message || "Failed to update product" })
    }
  }
)

/* =====================================================
   ADMIN DELETE PRODUCT EVERYWHERE
===================================================== */
app.delete(
  "/admin/delete-product/:id",
  protect,
  allowRoles("admin", "semi_admin"),
  async (req, res) => {

    const productId = req.params.id
    const prod = await Product.findById(productId).select("vendorId title price").lean()
    if (!prod) return res.status(404).json({ message: "Product not found" })
    if (req.user.role === "semi_admin" && !prod.vendorId) {
      return res.status(403).json({ message: "Semi-Admin sirf Vendor requested products hi delete kar sakta hai" })
    }

    await Product.findByIdAndDelete(productId)
    publicProductsCache.expiresAt = 0

    await User.updateMany(
      {},
      { $pull: { assignedProducts: productId } }
    )

    const actor = actorIdentity(req.user)
    await logAudit({
      category: "system",
      action: "product_deleted",
      summary: `${actor.actorName} deleted product "${prod.title}" (Price Rs.${prod.price || 0})`,
      status: "info",
      actorType: actor.actorType,
      actorId: actor.actorId,
      actorName: actor.actorName,
      targetUserId: prod.vendorId || null,
      refModel: "Product",
      refId: prod._id,
    })

    res.json({ success: true })
  }
)

/* =====================================================
   REMOVE PRODUCT FROM SPECIFIC USERS
===================================================== */
app.put(
  "/admin/remove-product-users/:id",
  protect,
  allowRoles("admin", "semi_admin"),
  async (req, res) => {

    const { userIds } = req.body
    const prod = await Product.findById(req.params.id).select("vendorId title").lean()
    if (!prod) return res.status(404).json({ message: "Product not found" })
    if (req.user.role === "semi_admin" && !prod.vendorId) {
      return res.status(403).json({ message: "Semi-Admin sirf Vendor requested products assign/revoke kar sakta hai" })
    }

    await User.updateMany(
      { _id: { $in: userIds } },
      { $pull: { assignedProducts: req.params.id } }
    )

    const actor = actorIdentity(req.user)
    await logAudit({
      category: "system",
      action: "product_users_removed",
      summary: `${actor.actorName} removed product "${prod.title}" from ${Array.isArray(userIds) ? userIds.length : 0} user(s)`,
      status: "info",
      actorType: actor.actorType,
      actorId: actor.actorId,
      actorName: actor.actorName,
      refModel: "Product",
      refId: prod._id,
    })

    res.json({ success: true })
  }
)
/* =====================================================
   ADMIN → ADD PRODUCT TO SPECIFIC USERS  ⭐ NEW
   PUT /admin/add-product-users/:id
===================================================== */
app.put(
  "/admin/add-product-users/:id",
  protect,
  allowRoles("admin", "semi_admin"),
  async (req, res) => {
    try {
      const productId = req.params.id
      const { userIds } = req.body

      if (!Array.isArray(userIds) || userIds.length === 0) {
        return res.status(400).json({ message: "userIds array required" })
      }

      const prod = await Product.findById(productId).select("vendorId title").lean()
      if (!prod) return res.status(404).json({ message: "Product not found" })
      if (req.user.role === "semi_admin" && !prod.vendorId) {
        return res.status(403).json({ message: "Semi-Admin sirf Vendor requested products hi users ko assign kar sakta hai" })
      }

      await User.updateMany(
        { _id: { $in: userIds } },
        { $addToSet: { assignedProducts: new mongoose.Types.ObjectId(productId) } }
      )

      const actor = actorIdentity(req.user)
      await logAudit({
        category: "system",
        action: "product_users_added",
        summary: `${actor.actorName} assigned product "${prod.title}" to ${userIds.length} user(s)`,
        status: "approved",
        actorType: actor.actorType,
        actorId: actor.actorId,
        actorName: actor.actorName,
        refModel: "Product",
        refId: prod._id,
      })

      return res.json({
        success: true,
        message: `Product added to ${userIds.length} user(s)`
      })

    } catch (err) {
      console.error("Add product to users error:", err)
      return res.status(500).json({ message: err.message })
    }
  }
)

/* =====================================================
   USER CREATION
===================================================== */
app.post(
  "/users/create",
  protect,
  allowRoles("admin", "semi_admin", "distributor", "super_ds", "seller", "user"),
  async (req, res) => {
    try {
      const { parentId, email, password, role, assignedProducts, fullName, name: inputName, phone, address, category } = req.body

      /* ── Flexible Role & Admin Permission Check ── */
      const [actorUser, ppcSettings] = await Promise.all([
        User.findById(req.user.id).select("role canCreateUsers canCreateDS"),
        PPCSettings.getSettings(),
      ])
      const allowedRoles = getAllowedCreationRoles(actorUser, ppcSettings, { includeSuperDSForAdmin: true })
      if (!allowedRoles.includes(role)) {
        return res.status(403).json({
          message: `Aap "${role}" account create karne ke liye authorized nahi hain (Admin permission check karein)`
        })
      }

      // ⭐ Auto disambiguate duplicate email if email exists
      const finalEmail = await ensureUniqueEmail(email)

      // ⭐ Actual parentId decide karo
      // Actual parentId resolve helper: semi_admin only under admin/semi_admin; semi_admin's members default under creating semi_admin
      let actualParentId = await resolveParentForNewMember({
        reqUser: req.user,
        requestedParentId: parentId,
        targetRole: role
      })

      // ⭐ Parent ka name lo
      // ⭐ FIX: Agar parent admin hai to prefix mat lagao
      let parentName = null
      if (actualParentId) {
        const parentUser = await User.findById(actualParentId).select("name role").lean()
        if (parentUser && !["admin", "semi_admin"].includes(parentUser.role)) {
          parentName = parentUser.name
        }
      }

      // ⭐ Auto name generate: e.g. "DB004/DS001" ya "DS001/US001"
      const autoName = await generateUserId(role, User, parentName)

      const hashed = await bcrypt.hash(password, 10)

      const phoneCheck = validateIndianPhone(phone, false)
      if (!phoneCheck.valid) {
        return res.status(400).json({ message: phoneCheck.message })
      }
      const resolvedFullName = (fullName || inputName || "").trim()
      const resolvedPhone = phoneCheck.value
      const resolvedAddress = (address || "").trim()
      const resolvedCategory = (category || "").trim()
      const isPrivCreator = ["admin", "semi_admin"].includes(req.user.role)
      const { error: cuTermsErr, telemetry: cuTel } = await extractSecurityTelemetry(req, {
        requireTerms: !isPrivCreator,
      })
      if (cuTermsErr) {
        return res.status(400).json({ message: cuTermsErr })
      }
      const cuActor = actorIdentity(req.user)

      const newUser = await User.create({
        name: autoName,
        fullName: resolvedFullName,
        phone: resolvedPhone,
        address: resolvedAddress,
        category: resolvedCategory,
        email: finalEmail,
        password: hashed,
        role,
        isVendor: role === "vendor",
        parentId: actualParentId,
        createdById: cuActor.actorId,
        createdByName: cuActor.actorName,
        createdByRole: cuActor.actorType,
        ...(cuTel ? buildUserTelemetrySet(cuTel) : {}),

        // 🔥 FIX: convert string → ObjectId (UNTOUCHED)
        assignedProducts: assignedProducts
          ? assignedProducts.map(
              id => new mongoose.Types.ObjectId(id)
            )
          : []
      })

      // ⭐ Auto-provision mailbox in EDUCA Mail Server for both System ID & chosen email
      try {
        await Promise.allSettled([
          provisionMailbox({ identifier: newUser.name, password, passwordHash: hashed }),
          newUser.email ? provisionMailbox({ identifier: newUser.email, password, passwordHash: hashed }) : Promise.resolve()
        ])
        console.log(`📧 EDUCA Mailbox provisioned for: ${newUser.name} (${newUser.email})`)
      } catch (mailErr) {
        console.warn("Mailbox provisioning notice:", mailErr.message)
      }

      const actor = actorIdentity(req.user)
      await logAudit({
        category: "account",
        action: ["admin", "semi_admin"].includes(req.user.role) ? "user_created_by_admin" : "member_created",
        summary: `${actor.actorName} created ${newUser.role} account: ${newUser.fullName || newUser.name} (${newUser.name})`,
        status: "approved",
        actorType: actor.actorType,
        actorId: actor.actorId,
        actorName: actor.actorName,
        targetUserId: newUser._id,
        targetUserName: newUser.name,
        refModel: "User",
        refId: newUser._id,
        after: { role: newUser.role, systemId: newUser.name },
      })

      res.json({
        success: true,
        user: {
          id: String(newUser._id),
          name: newUser.name,
          fullName: newUser.fullName,
          phone: newUser.phone,
          address: newUser.address,
          email: newUser.email,
          role: newUser.role
        }
      })

    } catch (err) {
      res.status(500).json({ message: err.message })
    }
  }
)



app.get(
  "/users/all-for-product",
  protect,
  allowRoles("admin", "semi_admin"),
  async (req, res) => {
    try {
      const allowedRoleFilter = req.user.role === "admin"
        ? ["semi_admin", "vendor", "seller", "super_ds", "distributor", "digital_marketing", "user"]
        : ["semi_admin", "vendor", "seller", "super_ds", "distributor", "digital_marketing", "user"]

      const users = await User.find({
        role: { $in: allowedRoleFilter }
      })
        .select(
          "name fullName email role phone address parentId isBlocked isDeleted blockedAt deletedAt createdAt " +
          "isVendor canCreateUsers canCreateDS rankLocked drpWallet vendorWallet royaltyWallet rankUpdatedAt downgradedAt " +
          "lastActiveDevice lastLoginIP lastLocation lastLocationMapUrl lastLoginDate termsAcceptedAt " +
          "createdById createdByName createdByRole"
        )
        .sort({ createdAt: -1 })
        .lean()

      return res.json(users)

    } catch (err) {
      console.error("Get users error:", err)
      return res.status(500).json({ message: "Failed to fetch users" })
    }
  }
)

/* =====================================================
   ADMIN → UPDATE USER PERMISSIONS (Vendor / Create User / Create DS)
===================================================== */
app.put(
  "/admin/user-permissions/:id",
  protect,
  allowRoles("admin", "semi_admin"),
  async (req, res) => {
    try {
      const target = await User.findById(req.params.id)
      if (!target || target.isDeleted) {
        return res.status(404).json({ message: "User not found" })
      }
      if (["admin", "semi_admin"].includes(target.role)) {
        return res.status(400).json({ message: "Admin / Semi-Admin permissions cannot be modified here" })
      }

      const { isVendor, canCreateUsers, canCreateDS, rankLocked } = req.body
      if (isVendor !== undefined) target.isVendor = Boolean(isVendor)
      if (canCreateUsers !== undefined) target.canCreateUsers = Boolean(canCreateUsers)
      if (canCreateDS !== undefined) target.canCreateDS = Boolean(canCreateDS)
      if (rankLocked !== undefined) target.rankLocked = Boolean(rankLocked)

      await target.save()

      const actor = actorIdentity(req.user)
      await logAudit({
        category: "account",
        action: "user_permissions_updated",
        summary: `${actor.actorName} updated permissions for ${target.fullName || target.name} (${target.name})`,
        status: "approved",
        actorType: actor.actorType,
        actorId: actor.actorId,
        actorName: actor.actorName,
        targetUserId: target._id,
        targetUserName: target.name,
        refModel: "User",
        refId: target._id,
        after: {
          isVendor: target.isVendor,
          canCreateUsers: target.canCreateUsers,
          canCreateDS: target.canCreateDS,
          rankLocked: target.rankLocked,
        },
      })

      return res.json({
        success: true,
        user: {
          _id: target._id,
          name: target.name,
          isVendor: target.isVendor,
          canCreateUsers: target.canCreateUsers,
          canCreateDS: target.canCreateDS,
          rankLocked: target.rankLocked,
        },
        message: "Permissions updated successfully",
      })
    } catch (err) {
      console.error("Update user permissions error:", err)
      return res.status(500).json({ message: err.message })
    }
  }
)

/* =====================================================
   ADMIN → BLOCK USER
   ✔ Prevent double block
   ✔ Prevent block deleted user
   ✔ Prevent self block
===================================================== */

app.put(
  "/admin/block-user/:id",
  protect,
  allowRoles("admin", "semi_admin"),
  async (req, res) => {
    try {

      const { id } = req.params

      if (!mongoose.Types.ObjectId.isValid(id))
        return res.status(400).json({ message: "Invalid user id" })

      if (String(req.user.id) === String(id))
        return res.status(400).json({ message: "Cannot block self" })

      const user = await User.findById(id)

      if (!user)
        return res.status(404).json({ message: "User not found" })

      if (["admin", "semi_admin"].includes(user.role))
        return res.status(403).json({ message: "Admin / Semi-Admin accounts cannot be blocked" })

      if (user.isDeleted)
        return res.status(400).json({ message: "Cannot block deleted user" })

      if (user.isBlocked)
        return res.status(400).json({ message: "User already blocked" })

      const actor = actorIdentity(req.user)
      user.isBlocked = true
      user.blockedReason = req.body?.reason || `Blocked by ${actor.roleLabel}`
      user.blockedAt = new Date()

      await user.save()
      await logAudit({
        category: "account",
        action: "user_blocked",
        summary: `${actor.actorName} blocked user ${user.fullName || user.name} (${user.name})`,
        status: "rejected",
        actorType: actor.actorType,
        actorId: actor.actorId,
        actorName: actor.actorName,
        targetUserId: user._id,
        targetUserName: user.name,
        refModel: "User",
        refId: user._id,
        after: { isBlocked: true, reason: user.blockedReason },
      })

      // 📧 Also delete user from EDUCA Mailbox so they cannot log in there
      try {
        await deleteMailboxUser({ identifier: user.email })
        if (user.name && user.name !== user.email) {
          await deleteMailboxUser({ identifier: user.name })
        }
        console.log(`📧 EDUCA Mailbox removed for blocked user: ${user.email} / ${user.name}`)
      } catch (mailErr) {
        console.warn("Mailbox deletion notice upon block:", mailErr.message)
      }

      return res.json({
        success: true,
        message: "User blocked",
        userId: user._id,
        isBlocked: true
      })

    } catch (err) {
      console.error("Block error:", err)
      return res.status(500).json({ message: "Failed to block user" })
    }
  }
)
/* =====================================================
   ADMIN → RESET USER PASSWORD (TEMP PASSWORD)
===================================================== */

app.put(
  "/admin/reset-password/:id",
  protect,
  allowRoles("admin", "semi_admin"),
  async (req, res) => {
    try {

      const { id } = req.params

      if (!mongoose.Types.ObjectId.isValid(id)) {
        return res.status(400).json({
          message: "Invalid user id"
        })
      }

      const user = await User.findById(id).select("+password")

      if (!user) {
        return res.status(404).json({
          message: "User not found"
        })
      }

      if (req.user.role === "semi_admin" && ["admin", "semi_admin"].includes(user.role)) {
        return res.status(403).json({
          message: "Semi-Admin cannot reset password for Admin accounts"
        })
      }

      /* 🔥 TEMP PASSWORD GENERATE */
      const tempPassword = crypto.randomBytes(4).toString("hex")

      const hashed = await bcrypt.hash(tempPassword, 10)

      user.password = hashed
      user.mustChangePassword = true

      await user.save()
      const actor = actorIdentity(req.user)
      await logAudit({
        category: "account",
        action: "password_reset_by_admin",
        summary: `${actor.actorName} reset password for ${user.fullName || user.name} (${user.name})`,
        status: "info",
        actorType: actor.actorType,
        actorId: actor.actorId,
        actorName: actor.actorName,
        targetUserId: user._id,
        targetUserName: user.name,
        refModel: "User",
        refId: user._id,
      })

      // 📧 Sync new temp password to EDUCA Mail
      try {
        await updateMailboxPassword({ identifier: user.email, newPassword: tempPassword, passwordHash: hashed })
        if (user.name && user.name !== user.email) {
          await updateMailboxPassword({ identifier: user.name, newPassword: tempPassword, passwordHash: hashed })
        }
        console.log("📧 Temp password synced to EDUCA Mail for:", user.email, user.name)
      } catch (mErr) {
        console.warn("Mailbox temp password sync notice:", mErr.message)
      }

      console.log("🔑 TEMP PASSWORD GENERATED:", tempPassword)

      return res.json({
        success: true,
        tempPassword
      })

    } catch (err) {
      console.error("Reset password error:", err)
      return res.status(500).json({
        message: "Failed to reset password"
      })
    }
  }
)
/* =====================================================
   ADMIN → APPROVE PASSWORD RESET REQUEST
   (Approve dabate hi request complete ho jayegi)
===================================================== */

app.post(
  "/requests/approve-reset/:id",
  protect,
  allowRoles("admin", "semi_admin"),
  async (req, res) => {
    try {

      const request = await UserRequest.findById(req.params.id)

      if (!request) {
        return res.status(404).json({
          message: "Request not found"
        })
      }

      const actor = actorIdentity(req.user)
      request.status = "approved"
      request.approvedAt = new Date()
      request.decidedById = actor.actorId
      request.decidedByName = actor.actorName
      request.decidedByRole = actor.actorType

      await request.save()
      await logAudit({
        category: "account",
        action: "password_reset_approved",
        summary: `${actor.actorName} approved password reset request for ${request.name || request.email}`,
        status: "approved",
        actorType: actor.actorType,
        actorId: actor.actorId,
        actorName: actor.actorName,
        refModel: "UserRequest",
        refId: request._id,
      })

      console.log("✅ Password reset request approved")

      res.json({
        success: true
      })

    } catch (err) {
      console.error("Approve reset error:", err)

      res.status(500).json({
        message: "Failed to approve request"
      })
    }
  }
)

/* =====================================================
   ADMIN → UNBLOCK USER
   ✔ Prevent double unblock
===================================================== */

app.put(
  "/admin/unblock-user/:id",
  protect,
  allowRoles("admin", "semi_admin"),
  async (req, res) => {
    try {

      const { id } = req.params

      if (!mongoose.Types.ObjectId.isValid(id))
        return res.status(400).json({ message: "Invalid user id" })

      const user = await User.findById(id)

      if (!user)
        return res.status(404).json({ message: "User not found" })

      if (["admin", "semi_admin"].includes(user.role))
        return res.status(403).json({ message: "Cannot modify Admin / Semi-Admin status" })

      if (!user.isBlocked)
        return res.status(400).json({ message: "User already active" })

      user.isBlocked = false
      user.blockedReason = null
      user.blockedAt = null

      await user.save()
      const actor = actorIdentity(req.user)
      await logAudit({
        category: "account",
        action: "user_unblocked",
        summary: `${actor.actorName} unblocked user ${user.fullName || user.name} (${user.name})`,
        status: "approved",
        actorType: actor.actorType,
        actorId: actor.actorId,
        actorName: actor.actorName,
        targetUserId: user._id,
        targetUserName: user.name,
        refModel: "User",
        refId: user._id,
        after: { isBlocked: false },
      })

      return res.json({
        success: true,
        message: "User unblocked",
        userId: user._id,
        isBlocked: false
      })

    } catch (err) {
      console.error("Unblock error:", err)
      return res.status(500).json({ message: "Failed to unblock user" })
    }
  }
)



/* =====================================================
   ADMIN → DELETE USER (SOFT DELETE)
   ✔ Prevent double delete
   ✔ Auto block
   ✔ Prevent self delete
===================================================== */

app.delete(
  "/admin/delete-user/:id",
  protect,
  allowRoles("admin", "semi_admin"),
  async (req, res) => {
    try {

      const { id } = req.params

      if (!mongoose.Types.ObjectId.isValid(id))
        return res.status(400).json({ message: "Invalid user id" })

      if (String(req.user.id) === String(id))
        return res.status(400).json({ message: "Cannot delete self" })

      const user = await User.findById(id)

      if (!user)
        return res.status(404).json({ message: "User not found" })

      if (["admin", "semi_admin"].includes(user.role))
        return res.status(403).json({ message: "Admin / Semi-Admin accounts cannot be deleted here" })

      if (user.isDeleted)
  return res.status(400).json({ message: "User already deleted" })

        // ⭐ CASCADE REASSIGN — children ko grandparent se connect karo
        const grandParentId = user.parentId || null
        const children = await User.find({ parentId: user._id })

        if (children.length > 0) {
          await User.updateMany(
            { parentId: user._id },
            { $set: { parentId: grandParentId } }
          )
          if (grandParentId) {
            const childIds = children.map(c => c._id)
            const Order = mongoose.model("Order")
            await Order.updateMany(
              { sellerId: { $in: childIds }, status: "pending" },
              { $set: { distributorId: grandParentId } }
            )
          }
        }

        user.isDeleted = true
        user.deletedAt = new Date()

        /* 🔥 Auto block when deleted */
        user.isBlocked = true
        user.blockedAt = new Date()

        await user.save()

        // 🧹 Also remove creation requests from "MY TEAM" / UserRequests
        try {
          await UserRequest.deleteMany({
            $or: [
              { createdUserId: user._id },
              { createdUserName: user.name },
              { createdUserEmail: user.email },
              { email: user.email }
            ]
          })
          console.log(`🧹 Cleaned up UserRequest history from MY TEAM for soft-deleted user: ${user.email} / ${user.name}`)
        } catch (reqErr) {
          console.warn("UserRequest cleanup notice on soft delete:", reqErr.message)
        }

        // 📧 Also delete user from EDUCA Mailbox
        try {
          await deleteMailboxUser({ identifier: user.email })
          if (user.name && user.name !== user.email) {
            await deleteMailboxUser({ identifier: user.name })
          }
          console.log(`📧 EDUCA Mailbox removed for soft-deleted user: ${user.email} / ${user.name}`)
        } catch (mailErr) {
          console.warn("Mailbox deletion notice upon soft-delete:", mailErr.message)
        }

        const actor = actorIdentity(req.user)
        await logAudit({
          category: "account",
          action: "user_soft_deleted",
          summary: `${actor.actorName} soft-deleted user ${user.fullName || user.name} (${user.name})`,
          status: "info",
          actorType: actor.actorType,
          actorId: actor.actorId,
          actorName: actor.actorName,
          targetUserId: user._id,
          targetUserName: user.name,
          refModel: "User",
          refId: user._id,
          after: { isDeleted: true, childrenReassigned: children.length },
        })

        return res.json({
          success: true,
          message: "User soft deleted",
          userId: user._id,
          isDeleted: true,
          childrenReassigned: children.length,
          newParentId: grandParentId
        })

    } catch (err) {
      console.error("Delete error:", err)
      return res.status(500).json({ message: "Failed to delete user" })
    }
  }
)



/* =====================================================
   ADMIN → RESTORE USER
   ✔ Prevent restore active user
===================================================== */

app.put(
  "/admin/restore-user/:id",
  protect,
  allowRoles("admin", "semi_admin"),
  async (req, res) => {
    try {

      const { id } = req.params

      if (!mongoose.Types.ObjectId.isValid(id))
        return res.status(400).json({ message: "Invalid user id" })

      const user = await User.findById(id)

      if (!user)
        return res.status(404).json({ message: "User not found" })

      if (req.user.role === "semi_admin" && ["admin", "semi_admin"].includes(user.role))
        return res.status(403).json({ message: "Semi-Admin cannot restore Admin accounts" })

      if (!user.isDeleted)
        return res.status(400).json({ message: "User is not deleted" })

      user.isDeleted = false
      user.deletedAt = null
      user.isBlocked = false
      user.blockedAt = null

      await user.save()
      const actor = actorIdentity(req.user)
      await logAudit({
        category: "account",
        action: "user_restored",
        summary: `${actor.actorName} restored deleted user ${user.fullName || user.name} (${user.name})`,
        status: "approved",
        actorType: actor.actorType,
        actorId: actor.actorId,
        actorName: actor.actorName,
        targetUserId: user._id,
        targetUserName: user.name,
        refModel: "User",
        refId: user._id,
        after: { isDeleted: false, isBlocked: false },
      })

      return res.json({
        success: true,
        message: "User restored",
        userId: user._id
      })

    } catch (err) {
      console.error("Restore error:", err)
      return res.status(500).json({ message: "Failed to restore user" })
    }
  }
)

/* =====================================================
/* =====================================================
   SHARED HELPER: RE-PARENT USER + REGENERATE ID + SYNC MAIL/ORDERS
   Used by Admin (/admin/change-parent/:id) and Digital Marketing (/api/digital-marketing/*)
===================================================== */
const reassignUserParent = async ({ user, newParentId, actorRole = "admin", actorId = null }) => {
  const ALLOWED_DM_TARGET_ROLES = ["distributor", "super_ds", "seller", "user"]

  if (String(user._id) === String(newParentId)) {
    const err = new Error("User cannot be own parent")
    err.status = 400
    throw err
  }
  if (actorRole === "digital_marketing") {
    if (!newParentId) {
      const err = new Error("Digital Marketing ko target sponsor (DS / Super DS / Distributor / User) select karna zaroori hai")
      err.status = 400
      throw err
    }
    if (String(user.parentId) !== String(actorId)) {
      const err = new Error("Aap sirf apne Digital Marketing stem ke niche aaye users ko hi assign kar sakte ho")
      err.status = 403
      throw err
    }
    if (["admin", "digital_marketing"].includes(user.role)) {
      const err = new Error("Is account role ko re-assign nahi kiya ja sakta")
      err.status = 403
      throw err
    }
  }

  let newParentUser = null
  if (newParentId) {
    newParentUser = await User.findById(newParentId).select("name fullName role parentId assignedProducts isDeleted isBlocked")
    if (!newParentUser || newParentUser.isDeleted) {
      const err = new Error("Selected sponsor/parent not found")
      err.status = 404
      throw err
    }
    if (newParentUser.role === "digital_marketing") {
      const err = new Error("Digital Marketing routing desk ke niche sales member assign nahi kiya ja sakta.")
      err.status = 400
      throw err
    }
    if (user.role === "semi_admin" && !["admin", "semi_admin"].includes(newParentUser.role)) {
      const err = new Error("Semi-Admin hamesha Admin ya Semi-Admin ke niche hi rahega.")
      err.status = 400
      throw err
    }
    if (actorRole === "digital_marketing") {
      if (newParentUser.isBlocked) {
        const err = new Error("Blocked user ke niche assign nahi kar sakte")
        err.status = 400
        throw err
      }
      if (!ALLOWED_DM_TARGET_ROLES.includes(newParentUser.role)) {
        const err = new Error(`Digital Marketing sirf ${ALLOWED_DM_TARGET_ROLES.join(", ")} ke niche hi route kar sakta hai`)
        err.status = 403
        throw err
      }
    }

    // Prevent circular tree cycles (walk ancestors of newParentUser)
    let cursor = newParentUser
    const visited = new Set([String(newParentUser._id)])
    while (cursor?.parentId) {
      const pid = String(cursor.parentId)
      if (pid === String(user._id)) {
        const err = new Error("Cycle detected: target sponsor is under this user's own downline")
        err.status = 400
        throw err
      }
      if (visited.has(pid)) break
      visited.add(pid)
      cursor = await User.findById(pid).select("parentId").lean()
    }
  }

  const oldName = user.name
  user.parentId = newParentId || null

  // Preserve/assign active Store products for routed customer if empty
  if (user.role === "user" && (!user.assignedProducts || user.assignedProducts.length === 0)) {
    if (newParentUser?.assignedProducts?.length) {
      user.assignedProducts = newParentUser.assignedProducts
    } else {
      const liveProds = await Product.find({
        isActive: { $ne: false },
        vendorStatus: { $nin: ["pending_review", "rejected"] }
      }).select("_id").lean()
      user.assignedProducts = liveProds.map(p => p._id)
    }
  }

  // Keep permanent EV / SA System ID across re-parenting; only generate if missing or non-matching legacy ID
  let newName = oldName
  if (!hasMatchingRoleId(oldName, user.role)) {
    const parentName = newParentUser && !["admin", "semi_admin"].includes(newParentUser.role) ? newParentUser.name : null
    user.name = "__temp_rename__"
    await user.save()

    newName = await generateUserId(user.role, User, parentName)
    user.name = newName
  }
  await user.save()

  if (newName !== oldName) {
    console.log("Name changed:", oldName, "->", newName)
    try {
      await provisionMailbox({ identifier: newName, passwordHash: user.password })
    } catch (mailErr) {
      console.warn("Mailbox rename sync notice:", mailErr.message)
    }
  }

  // Update pending orders' distributorId (and sellerId if user had orders placed while under DM)
  try {
    const walkUpRole = async (startId, targetRoles, stopRoles = ["admin"]) => {
      let curId = startId
      const seen = new Set()
      while (curId && !seen.has(String(curId))) {
        seen.add(String(curId))
        const doc = await User.findById(curId).select("_id role parentId isDeleted").lean()
        if (!doc || doc.isDeleted) return null
        if (targetRoles.includes(doc.role)) return doc
        if (stopRoles.includes(doc.role)) return null
        curId = doc.parentId
      }
      return null
    }

    const newDistDoc = await walkUpRole(user._id, ["distributor"], ["admin", "semi_admin"])
    const newDistId = newDistDoc?._id || null
    const newSellerDoc = user.role === "user"
      ? await walkUpRole(user.parentId, ["seller", "super_ds"], ["admin", "semi_admin", "distributor", "digital_marketing"])
      : null

    await Order.updateMany(
      { sellerId: user._id, status: "pending" },
      { $set: { distributorId: newDistId } }
    )
    if (user.role === "user") {
      await Order.updateMany(
        { userId: user._id, status: "pending" },
        {
          $set: {
            distributorId: newDistId,
            sellerId:
              newSellerDoc?._id ||
              (!isNonSellingRole(newParentUser?.role) ? newParentUser?._id : null) ||
              user._id,
          },
        }
      )
    }
  } catch (orderErr) {
    console.error("Order update error:", orderErr.message)
  }

  // Notify new sponsor & assigned user when routed by Digital Marketing
  if (actorRole === "digital_marketing" && newParentUser) {
    try {
      await Promise.allSettled([
        createNotif(
          newParentUser._id,
          "general",
          `📣 Digital Marketing ne naye user ${user.fullName || oldName} (${newName}) ko aapke niche assign kiya hai!`,
          { senderName: "Digital Marketing", senderRole: "digital_marketing", targetPage: "my-network" }
        ),
        createNotif(
          user._id,
          "general",
          `✅ Aapko ${newParentUser.fullName || newParentUser.name} (${newParentUser.name}) ke niche assign kar diya gaya hai. Nayi ID: ${newName}`,
          { senderName: "Digital Marketing", senderRole: "digital_marketing", targetPage: "store" }
        ),
      ])
    } catch (ne) { console.warn("DM route notif err:", ne.message) }
  }

  return {
    oldName,
    newName,
    user: {
      id: String(user._id),
      _id: String(user._id),
      name: user.name,
      fullName: user.fullName,
      email: user.email,
      phone: user.phone,
      role: user.role,
      parentId: user.parentId,
    },
    newParent: newParentUser
      ? { id: String(newParentUser._id), name: newParentUser.name, fullName: newParentUser.fullName || newParentUser.name, role: newParentUser.role }
      : null
  }
}

/* =====================================================
   ADMIN → CHANGE USER PARENT (RECONNECT)
   PUT /admin/change-parent/:id
===================================================== */
app.put(
  "/admin/change-parent/:id",
  protect,
  allowRoles("admin", "semi_admin"),
  async (req, res) => {
    try {
      const { id } = req.params
      const { newParentId } = req.body

      if (!mongoose.Types.ObjectId.isValid(id))
        return res.status(400).json({ message: "Invalid user id" })

      if (newParentId && !mongoose.Types.ObjectId.isValid(newParentId))
        return res.status(400).json({ message: "Invalid newParentId" })

      const user = await User.findById(id)
      if (!user) return res.status(404).json({ message: "User not found" })
      if (req.user.role === "semi_admin" && ["admin", "semi_admin"].includes(user.role)) {
        return res.status(403).json({ message: "Semi-Admin cannot re-parent Admin accounts" })
      }

      const prevParentId = user.parentId ? String(user.parentId) : null
      const result = await reassignUserParent({
        user,
        newParentId,
        actorRole: req.user.role,
        actorId: req.user.id,
      })

      const actor = actorIdentity(req.user)
      await logAudit({
        category: "account",
        action: "parent_reassigned",
        summary: `${actor.actorName} moved ${user.fullName || result.oldName} (${result.oldName} -> ${result.newName}) under ${result.newParent ? `${result.newParent.fullName} (${result.newParent.name})` : "Root"}`,
        status: "approved",
        actorType: actor.actorType,
        actorId: actor.actorId,
        actorName: actor.actorName,
        targetUserId: user._id,
        targetUserName: result.newName,
        refModel: "User",
        refId: user._id,
        before: { parentId: prevParentId, systemId: result.oldName },
        after: { parentId: result.user?.parentId || null, systemId: result.newName },
      })

      return res.json({
        success: true,
        message: "Parent updated",
        ...result
      })
    } catch (err) {
      console.error("Change parent error:", err)
      return res.status(err.status || 500).json({ message: err.message })
    }
  }
)

/* =====================================================
   DIGITAL MARKETING STEM → QUEUE, TARGETS & QUICK ROUTE APIs
   Only digital_marketing (or admin) can access; DM can ONLY route its stem users
===================================================== */
app.get(
  "/api/digital-marketing/queue",
  protect,
  allowRoles("digital_marketing", "admin"),
  async (req, res) => {
    try {
      let stemIds = [req.user.id]
      if (req.user.role === "admin") {
        const dmUsers = await User.find({ role: "digital_marketing", isDeleted: { $ne: true } })
          .select("_id name fullName email")
          .lean()
        stemIds = dmUsers.map(u => u._id)
        if (!stemIds.length) {
          const dmStem = await ensureDigitalMarketingStem()
          stemIds = dmStem ? [dmStem._id] : []
        }
      }

      const queue = await User.find({
        parentId: { $in: stemIds },
        isDeleted: { $ne: true },
        role: { $nin: ["admin", "digital_marketing"] }
      })
        .select("name fullName email phone address role parentId createdAt isBlocked")
        .populate("parentId", "name fullName role")
        .sort({ createdAt: -1 })
        .lean()

      return res.json({ success: true, queue, count: queue.length })
    } catch (err) {
      return res.status(500).json({ success: false, message: err.message })
    }
  }
)

app.get(
  "/api/digital-marketing/targets",
  protect,
  allowRoles("digital_marketing", "admin"),
  async (req, res) => {
    try {
      const dmStems = await User.find({ role: "digital_marketing", isDeleted: { $ne: true } })
        .select("_id").lean()
      const dmStemSet = new Set(dmStems.map(s => String(s._id)))

      const allTargets = await User.find({
        role: { $in: ["distributor", "super_ds", "seller", "user"] },
        isDeleted: { $ne: true },
        isBlocked: { $ne: true }
      })
        .select("_id name fullName email phone role parentId")
        .sort({ role: 1, name: 1 })
        .lean()

      const targets = allTargets.filter(u => !dmStemSet.has(String(u.parentId)))
      return res.json({ success: true, targets })
    } catch (err) {
      return res.status(500).json({ success: false, message: err.message })
    }
  }
)

app.put(
  "/api/digital-marketing/route-user/:id",
  protect,
  allowRoles("digital_marketing", "admin"),
  async (req, res) => {
    try {
      const { id } = req.params
      const { newParentId } = req.body

      if (!mongoose.Types.ObjectId.isValid(id))
        return res.status(400).json({ success: false, message: "Invalid user id" })
      if (!newParentId || !mongoose.Types.ObjectId.isValid(newParentId))
        return res.status(400).json({ success: false, message: "Valid target sponsor ID (newParentId) required" })

      const user = await User.findById(id)
      if (!user || user.isDeleted) return res.status(404).json({ success: false, message: "User not found" })

      const result = await reassignUserParent({
        user,
        newParentId,
        actorRole: req.user.role,
        actorId: req.user.id,
      })

      return res.json({
        success: true,
        message: `✅ ${result.oldName} → ${result.newName} (${result.newParent?.name}) ke niche assign ho gaya!`,
        ...result
      })
    } catch (err) {
      console.error("DM route-user error:", err)
      return res.status(err.status || 500).json({ success: false, message: err.message })
    }
  }
)

app.post(
  "/api/digital-marketing/route-bulk",
  protect,
  allowRoles("digital_marketing", "admin"),
  async (req, res) => {
    try {
      const { userIds, newParentId } = req.body
      if (!Array.isArray(userIds) || userIds.length === 0) {
        return res.status(400).json({ success: false, message: "Kam se kam ek user select karein" })
      }
      if (!newParentId || !mongoose.Types.ObjectId.isValid(newParentId)) {
        return res.status(400).json({ success: false, message: "Valid target sponsor select karein" })
      }

      const results = []
      const errors = []
      for (const uid of userIds) {
        if (!mongoose.Types.ObjectId.isValid(uid)) {
          errors.push({ id: uid, message: "Invalid user id" })
          continue
        }
        try {
          const user = await User.findById(uid)
          if (!user || user.isDeleted) {
            errors.push({ id: uid, message: "User not found" })
            continue
          }
          const r = await reassignUserParent({
            user,
            newParentId,
            actorRole: req.user.role,
            actorId: req.user.id,
          })
          results.push(r)
        } catch (e) {
          errors.push({ id: uid, message: e.message })
        }
      }

      return res.json({
        success: results.length > 0,
        routedCount: results.length,
        failedCount: errors.length,
        results,
        errors,
        message: `✅ ${results.length} user(s) assign ho gaye${errors.length ? ` (${errors.length} failed)` : ""}`
      })
    } catch (err) {
      console.error("DM bulk route error:", err)
      return res.status(500).json({ success: false, message: err.message })
    }
  }
)
/* =====================================================
   ADMIN → PERMANENT DELETE USER
   ⚠️ Must be soft deleted first
   ✔ Prevent accidental delete
===================================================== */

app.delete(
  "/admin/permanent-delete-user/:id",
  protect,
  allowRoles("admin"),
  async (req, res) => {
    try {

      const { id } = req.params

      if (!mongoose.Types.ObjectId.isValid(id))
        return res.status(400).json({ message: "Invalid user id" })

      const user = await User.findById(id)

      if (!user)
        return res.status(404).json({ message: "User not found" })

      if (!user.isDeleted)
  return res.status(400).json({
    message: "User must be soft deleted first"
  })

      // ⭐ CASCADE REASSIGN on permanent delete (safety ke liye dobara)
      const grandParentId2 = user.parentId || null
      const children2 = await User.find({ parentId: user._id })

      if (children2.length > 0) {
        await User.updateMany(
          { parentId: user._id },
          { $set: { parentId: grandParentId2 } }
        )
        if (grandParentId2) {
          const childIds2 = children2.map(c => c._id)
          const Order = mongoose.model("Order")
          await Order.updateMany(
            { sellerId: { $in: childIds2 }, status: "pending" },
            { $set: { distributorId: grandParentId2 } }
          )
        }
      }

      await User.findByIdAndDelete(id)

      // 🧹 Remove corresponding creation requests from "MY TEAM" / UserRequests
      try {
        await UserRequest.deleteMany({
          $or: [
            { createdUserId: id },
            { createdUserName: user.name },
            { createdUserEmail: user.email },
            { email: user.email }
          ]
        })
        console.log(`🧹 Cleaned up UserRequest history from MY TEAM for deleted user: ${user.email} / ${user.name}`)
      } catch (reqErr) {
        console.warn("UserRequest cleanup notice on permanent delete:", reqErr.message)
      }

      // 📧 Also delete user from EDUCA Mailbox
      try {
        await deleteMailboxUser({ identifier: user.email })
        if (user.name && user.name !== user.email) {
          await deleteMailboxUser({ identifier: user.name })
        }
        console.log(`📧 EDUCA Mailbox removed for permanently deleted user: ${user.email} / ${user.name}`)
      } catch (mailErr) {
        console.warn("Mailbox deletion notice upon permanent delete:", mailErr.message)
      }

      return res.json({
        success: true,
        message: "User permanently deleted",
        childrenReassigned: children2.length,
        newParentId: grandParentId2
      })

          } catch (err) {
            console.error("Permanent delete error:", err)
            return res.status(500).json({
              message: "Failed to permanently delete user"
            })
          }
        }
      )
/* =====================================================
   ⭐ GET MY WALLET
===================================================== */
app.get("/users/wallet/me", protect, async (req, res) => {
  try {

    console.log("🪙 Wallet request by:", req.user?.id)

    if (!req.user?.id) {
      return res.status(401).json({ message: "Unauthorized" })
    }

    const user = await User.findById(req.user.id)

    if (!user) {
      return res.status(404).json({ message: "User not found" })
    }

    const history = await Commission.find({
      toUser: user._id
    })
      .populate("fromUser", "name email role")
      .populate("orderId")
      .sort({ createdAt: -1 })
      .limit(50)

    res.json({
      coinBalance: user.coinBalance || 0,
      walletBalance: user.walletBalance || 0,
      totalCommissionEarned: user.totalCommissionEarned || 0,
      totalCoinEarned: user.totalCoinEarned || 0,
      history
    })

  } catch (err) {
    console.error("Wallet error:", err.message)
    res.status(500).json({ message: err.message })
  }
})

/*=====================================================
   Admin Approve → Auto Create User + Temp Password
=====================================================*/

// Single-flight lock so double-clicked Approve / Reject cannot race or create duplicate accounts
const inFlightRequestOps = new Set()

app.post("/requests/approve/:id", protect, allowRoles("admin", "semi_admin"), async (req, res) => {
  const reqId = String(req.params.id)
  if (inFlightRequestOps.has(reqId)) {
    return res.status(409).json({ success: false, message: "Request approval already in progress" })
  }
  inFlightRequestOps.add(reqId)
  try {

    console.log("🔥 APPROVE REQUEST ID =", req.params.id)
    console.log("🔥 USER =", req.user?.id, req.user?.role)

    const { productIds, assignAllProducts, overrideRole, lockRank } = req.body
    const ALLOWED_ROLES = ["user", "seller", "super_ds", "distributor"]
    const chosenOverrideRole = ALLOWED_ROLES.includes(overrideRole) ? overrideRole : null
    const actor = actorIdentity(req.user)

    const request = await UserRequest.findById(req.params.id)
    if (!request) return res.status(404).json({ message: "Request not found" })

    if (request.status === "approved")
      return res.status(400).json({ message: "Already approved" })

    if (request.status === "rejected")
      return res.status(400).json({ message: "Already rejected" })

    /* ── 1. SINGLE-ID RANK UPGRADE APPROVAL (same System ID & teams preserved!) ── */
    if (request.type === "rank_upgrade") {
      const targetUser = await User.findById(request.requestedBy || request.requestedForId)
      if (!targetUser || targetUser.isDeleted) {
        return res.status(404).json({ message: "Target user not found" })
      }
      const effectiveRole = chosenOverrideRole || request.targetRole
      if (!ALLOWED_ROLES.includes(effectiveRole)) {
        return res.status(400).json({ message: "Invalid targetRank in request" })
      }

      // Guardrail: DS / Super DS / Distributor rank upgrade without explicit Admin override requires valid user request + qualifying confirmed order
      if (!chosenOverrideRole) {
        if (!request.requestedBy || String(request.requestedBy) !== String(targetUser._id)) {
          return res.status(403).json({ message: "Rank upgrade sirf usi user ki bheji hui request se approve ho sakti hai (ya Admin override chunein)." })
        }
        const ppcSettings = await PPCSettings.getSettings()
        const reqRule = getUpgradeRequirement(targetUser, ppcSettings)
        if (!reqRule.nextRole || request.targetRole !== reqRule.nextRole) {
          return res.status(400).json({
            message: `Invalid rank jump (${targetUser.role} -> ${request.targetRole}). Step-by-step request bhejein (${reqRule.nextRole || "none"}) ya Admin khud rank select karein.`
          })
        }
        if (reqRule.requiredOrderPPC > 0) {
          const qualOrd = request.qualifyingOrderId
            ? await Order.findById(request.qualifyingOrderId).select("status userId sellerId onBehalfOfId placedById items").lean()
            : null
          const uidStr = String(targetUser._id)
          const belongsToUser = qualOrd && (
            String(qualOrd.userId) === uidStr ||
            String(qualOrd.sellerId) === uidStr ||
            String(qualOrd.onBehalfOfId) === uidStr ||
            String(qualOrd.placedById) === uidStr
          )
          const dbProds = qualOrd
            ? await Product.find({}).select("_id ppcReward").lean()
            : []
          const prodPPCMap = new Map(dbProds.map(p => [String(p._id), Number(p.ppcReward ?? 1)]))
          const verifiedPPC = qualOrd ? calculateOrderPPC(qualOrd, prodPPCMap) : 0
          if (!qualOrd || qualOrd.status !== "confirmed" || !belongsToUser || verifiedPPC < reqRule.requiredOrderPPC) {
            return res.status(400).json({
              message: `${reqRule.nextRole} ke liye confirmed order me kam se kam ${reqRule.requiredOrderPPC} PPC zaroori hai (verified: ${verifiedPPC} PPC; ya Admin khud role override chunein).`
            })
          }
        }
      }

      const prevRole = targetUser.role
      const prevId = targetUser.name
      if (lockRank !== undefined) targetUser.rankLocked = Boolean(lockRank)
      await applyRankTransition(targetUser, effectiveRole, { isDowngrade: false })

      request.status = "approved"
      request.approvalStage = "approved"
      request.approvedAt = new Date()
      request.decidedById = actor.actorId
      request.decidedByName = actor.actorName
      request.decidedByRole = actor.actorType
      request.createdUserId = targetUser._id
      request.createdUserName = targetUser.name
      request.createdUserEmail = targetUser.email
      await request.save()

      await logAudit({
        category: "rank",
        action: "rank_upgrade_approved",
        summary: `${targetUser.fullName || prevId} (${prevId} -> ${targetUser.name}) upgraded ${prevRole} -> ${effectiveRole}${chosenOverrideRole ? ` [${actor.roleLabel} Override]` : ` [User Request ${request.qualifyingPPC || 0} PPC]`}`,
        status: "approved",
        actorType: actor.actorType,
        actorId: actor.actorId,
        actorName: `${actor.actorName}${chosenOverrideRole ? " (Override)" : (request.distributorDecisionBy ? " (via Distributor)" : "")}`,
        targetUserId: targetUser._id,
        targetUserName: targetUser.name,
        amountRupees: 0,
        amountPPC: Number(request.qualifyingPPC || 0),
        refModel: "UserRequest",
        refId: request._id,
        before: { role: prevRole, systemId: prevId },
        after: { role: effectiveRole, systemId: targetUser.name, adminOverride: Boolean(chosenOverrideRole) },
      })

      await UserRequest.updateMany(
        { requestedBy: targetUser._id, type: "rank_upgrade", status: "rejected", cooldownUntil: { $gt: new Date() } },
        { $set: { cooldownUntil: null } }
      )

      const rankDisplay = effectiveRole === "user" ? "User (Customer)" : effectiveRole === "seller" ? "Direct Seller (DS)" : effectiveRole === "super_ds" ? "Super DS" : "Distributor"
      try {
        await createNotif(
          targetUser._id,
          "general",
          `🎉 Badhai ho! Admin ne aapki ID (${targetUser.name}) ko ${rankDisplay} par upgrade kar diya hai!`,
          { senderName: actor.actorName, senderRole: actor.actorType, targetPage: "ppc-wallet" }
        )
      } catch (ne) { console.warn("Upgrade notif err:", ne.message) }

      return res.json({
        success: true,
        upgraded: true,
        user: { id: targetUser._id, name: targetUser.name, email: targetUser.email, role: targetUser.role }
      })
    }

    /* ── 2. VENDOR ACCESS APPROVAL ── */
    if (request.type === "vendor_access") {
      const targetUser = await User.findById(request.requestedBy || request.requestedForId)
      if (!targetUser || targetUser.isDeleted) {
        return res.status(404).json({ message: "Target user not found" })
      }
      targetUser.isVendor = true
      await targetUser.save()

      request.status = "approved"
      request.approvalStage = "approved"
      request.approvedAt = new Date()
      request.decidedById = actor.actorId
      request.decidedByName = actor.actorName
      request.decidedByRole = actor.actorType
      request.createdUserId = targetUser._id
      request.createdUserName = targetUser.name
      request.createdUserEmail = targetUser.email
      await request.save()

      await logAudit({
        category: "account",
        action: "vendor_approved",
        summary: `${actor.actorName} activated Vendor Panel for ${targetUser.fullName || targetUser.name} (${targetUser.name})`,
        status: "approved",
        actorType: actor.actorType,
        actorId: actor.actorId,
        actorName: actor.actorName,
        targetUserId: targetUser._id,
        targetUserName: targetUser.name,
        refModel: "UserRequest",
        refId: request._id,
        after: { isVendor: true, systemId: targetUser.name },
      })

      try {
        await createNotif(
          targetUser._id,
          "general",
          `🛍️ Mubarak ho! Admin ne aapka Vendor Panel activate kar diya hai. Ab aap products add kar sakte hain!`,
          { senderName: actor.actorName, senderRole: actor.actorType, targetPage: "vendor-panel" }
        )
      } catch (ne) { console.warn("Vendor notif err:", ne.message) }

      return res.json({
        success: true,
        vendorApproved: true,
        user: { id: targetUser._id, name: targetUser.name, email: targetUser.email, isVendor: true }
      })
    }

    const cleanEmail = request.email.trim().toLowerCase()
    const finalEmail = await ensureUniqueEmail(cleanEmail)

    // ⭐ Safety re-check — approval ke waqt bhi check karo ki iss role ke liye duplicate to nahi bana
    if (request.idNumber) {
      const idTaken = await User.findOne({ idNumber: request.idNumber, role: request.type, isDeleted: { $ne: true } })
      if (idTaken) {
        return res.status(409).json({ message: `Is ${request.idType?.toUpperCase() || "ID"} se ${request.type} account pehle hi activate ho chuka hai` })
      }
    }

    // ⭐ parentId decide karo:
    // requestedForId → jiske liye request thi (selected member)
    // fallback → requestedBy (jo request kiya)
    let actualParentId = request.requestedForId || request.requestedBy || null
    const effectiveRole = chosenOverrideRole || request.type
    if (effectiveRole === "semi_admin") {
      actualParentId = await resolveParentForNewMember({
        reqUser: req.user,
        requestedParentId: actualParentId,
        targetRole: "semi_admin"
      })
    }

    let parentName = null
    if (actualParentId) {
      const parentUser = await User.findById(actualParentId).select("name role").lean()
      if (parentUser && !["admin", "semi_admin"].includes(parentUser.role)) {
        parentName = parentUser.name
      }
    }

    if (!chosenOverrideRole && ["seller", "super_ds"].includes(effectiveRole)) {
      const reqActor = request.requestedBy
        ? await User.findById(request.requestedBy).select("role").lean()
        : null
      if (!["admin", "semi_admin"].includes(reqActor?.role)) {
        return res.status(403).json({
          message: "DS / Super DS direct account request se nahi ban sakta — pehle User account approve karein aur user khud order karke rank upgrade request bheje (ya Admin override chunein)."
        })
      }
    }

    // ⭐ Auto name generate based on actual parent & Admin-decided role
    const autoName = await generateUserId(effectiveRole, User, parentName)

    const tempPass = crypto.randomBytes(4).toString("hex")
    const hashed = await bcrypt.hash(tempPass, 10)

    // ⭐ PRODUCTS LOGIC (UNTOUCHED)
    let assignedProducts = []

if (assignAllProducts) {
  assignedProducts = await Product.find().distinct("_id")
}
else if (productIds?.length) {
  assignedProducts = productIds.map(id => new mongoose.Types.ObjectId(id))
}
else if (request.assignAllProducts) {
  assignedProducts = await Product.find().distinct("_id")
}
// ⭐ FIX: Last fallback hataya — admin ne select nahi kiya to koi product nahi milega
// else if (request.assignedProducts?.length) { ... }  ← REMOVED

    const newUser = await User.create({
      name: autoName,
      email: finalEmail,
      password: hashed,
      role: effectiveRole,
      rankLocked: Boolean(lockRank),
      parentId: actualParentId,   // ⭐ selected member ke niche create hoga
      mustChangePassword: true,
      assignedProducts,
      fullName: request.name || "",
      phone: request.phone || "",
      address: request.address || "",
      idType: request.idType || "",
      idNumber: request.idNumber || null,
      category: request.category || "",
      createdById: request.requestedBy || actor.actorId,
      createdByName: request.referralCode ? `${request.referralCode} (Approved by ${actor.actorName})` : actor.actorName,
      createdByRole: request.referralCode ? "referral_link" : actor.actorType,
      ...(request.securityTelemetry ? buildUserTelemetrySet(request.securityTelemetry) : {}),
    })

    request.status           = "approved"
    request.approvedAt       = new Date()
    request.decidedById      = actor.actorId
    request.decidedByName    = actor.actorName
    request.decidedByRole    = actor.actorType
    request.createdUserId    = newUser._id
    request.createdUserName  = newUser.name
    request.createdUserEmail = newUser.email
    request.tempPassword     = tempPass
    await request.save()

    await logAudit({
      category: "account",
      action: "user_created_from_request",
      summary: `${actor.actorName} approved ${effectiveRole} request: ${newUser.fullName || newUser.name} (${newUser.name})`,
      status: "approved",
      actorType: actor.actorType,
      actorId: actor.actorId,
      actorName: actor.actorName,
      targetUserId: newUser._id,
      targetUserName: newUser.name,
      refModel: "UserRequest",
      refId: request._id,
      after: { role: effectiveRole, systemId: newUser.name, requestId: String(request._id) },
    })

    // 🔔 Notification — requester + requestedFor (jiske liye tha) ko batao
    try {
      await notifyRequestApproved({
        request,
        requesterId: request.requestedBy,
        requestedForId: request.requestedForId,
        newUserName: newUser.name,
        tempPassword: tempPass,
        newUserFullName: newUser.fullName,
        adminId: req.user.id,
      })
    } catch (ne) { console.error("Notif error:", ne.message) }

    // 📧 Auto-provision user into EDUCA Mailbox
    try {
      await provisionMailbox({ identifier: newUser.email, password: tempPass, passwordHash: hashed })
      if (newUser.name && newUser.name !== newUser.email) {
        await provisionMailbox({ identifier: newUser.name, password: tempPass, passwordHash: hashed })
      }
      console.log(`📧 EDUCA Mail provisioned successfully for approved user: ${newUser.email} / ${newUser.name}`)
    } catch (mailErr) {
      console.warn("Mailbox provisioning notice upon approval:", mailErr.message)
    }

    res.json({
      success: true,
      tempPassword: tempPass,
      user: { id: newUser._id, name: newUser.name, email: newUser.email }
    })

  } catch (err) {
    console.error(err)
    res.status(500).json({ message: err.message })
  } finally {
    inFlightRequestOps.delete(reqId)
  }
})

/* =====================================================
   ADMIN → REJECT REQUEST
===================================================== */

app.post("/requests/reject/:id", protect, allowRoles("admin", "semi_admin"), async (req, res) => {
  const reqId = String(req.params.id)
  if (inFlightRequestOps.has(reqId)) {
    return res.status(409).json({ success: false, message: "Request action already in progress" })
  }
  inFlightRequestOps.add(reqId)
  try {

    console.log("🔥 REJECT REQUEST ID =", req.params.id)   // ⭐ DEBUG

    const actor = actorIdentity(req.user)
    const request = await UserRequest.findOneAndUpdate(
      { _id: req.params.id, status: "pending" },
      {
        $set: {
          status: "rejected",
          approvalStage: "rejected",
          rejectedAt: new Date(),
          decidedById: actor.actorId,
          decidedByName: actor.actorName,
          decidedByRole: actor.actorType,
        },
      },
      { new: true }
    )

    if (!request) {
      const existing = await UserRequest.findById(req.params.id).select("status").lean()
      if (!existing) return res.status(404).json({ message: "Request not found" })
      return res.status(400).json({ message: `Already ${existing.status}` })
    }

    if (request.type === "rank_upgrade") {
      const settings = await PPCSettings.getSettings()
      const cooldownDays = Math.max(1, Number(settings?.rankRules?.rankCooldownDays ?? 7))
      const cooldownUntil = new Date(Date.now() + cooldownDays * 24 * 60 * 60 * 1000)
      request.cooldownUntil = cooldownUntil
      if (req.body?.reason) request.adminNote = String(req.body.reason).trim()
      await request.save()

      await logAudit({
        category: "rank",
        action: "rank_upgrade_rejected",
        summary: `${actor.actorName} rejected rank upgrade request (${request.name} -> ${request.targetRole})`,
        status: "rejected",
        actorType: actor.actorType,
        actorId: actor.actorId,
        actorName: actor.actorName,
        targetUserId: request.requestedBy || null,
        targetUserName: request.name || "",
        refModel: "UserRequest",
        refId: request._id,
        meta: { adminNote: request.adminNote || "", cooldownDays },
      })

      try {
        await createNotif(
          request.requestedBy,
          "rejected",
          `❌ Admin ne aapki rank upgrade request reject kar di hai. Ab aap ${cooldownDays} din baad (${cooldownUntil.toLocaleDateString("en-IN")}) dobara request bhej sakte hain.`,
          { senderName: actor.actorName, senderRole: actor.actorType, targetPage: "ppc-wallet" }
        )
      } catch (ne) { console.error("Notif error:", ne.message) }
      return res.json({ success: true, cooldownDays, cooldownUntil })
    }

    // 🔔 Notification — requester + requestedFor ko batao
    await logAudit({
      category: "account",
      action: "request_rejected",
      summary: `${actor.actorName} rejected ${request.type} request for ${request.name || request.email || "member"}`,
      status: "rejected",
      actorType: actor.actorType,
      actorId: actor.actorId,
      actorName: actor.actorName,
      targetUserId: request.requestedBy || null,
      targetUserName: request.name || "",
      refModel: "UserRequest",
      refId: request._id,
    })

    try {
      await notifyRequestRejected({
        request,
        requesterId: request.requestedBy,
        requestedForId: request.requestedForId,
        adminId: req.user.id,
      })
    } catch (ne) { console.error("Notif error:", ne.message) }

    console.log("🔥 REQUEST REJECTED")

    return res.json({ success: true })

  } catch (err) {
    return res.status(500).json({ message: err.message })
  } finally {
    inFlightRequestOps.delete(reqId)
  }
})

/* =====================================================
   SELLER → MY ASSIGNED PRODUCTS
===================================================== */
app.get(
  "/products/mine",
  protect,
  allowRoles("seller"),
  async (req, res) => {
    try {
      const seller = await User.findById(req.user.id)

      if (!seller) {
        return res.status(404).json({ message: "Seller not found" })
      }

      // If no assignment → show empty
      if (!seller.assignedProducts || seller.assignedProducts.length === 0) {
        return res.json([])
      }

      const assignedProducts = await Product.find({
        _id: { $in: seller.assignedProducts }
      })

      res.json(assignedProducts)

    } catch (err) {
      res.status(500).json({ message: err.message })
    }
  }
)
/* =====================================================
   NETWORK TREE (FINAL FIXED)
===================================================== */
app.get(
  "/users/tree",
  protect,
  allowRoles("admin","semi_admin","distributor","super_ds","seller","user"),
  async (req, res) => {

    try {

      const users = await User.find().lean()

      /* =====================================================
         BUILD TREE FUNCTION
      ===================================================== */

      const buildTree = (parentId) => {

        const children = users.filter(
          u => String(u.parentId) === String(parentId)
        )

        return children.map(user => {

          const childNodes = buildTree(String(user._id))

          return {
            id: String(user._id),
            name: user.name,
            role: user.role,
            children: childNodes
          }

        })

      }

      /* =====================================================
         ADMIN → FULL TREE
      ===================================================== */

      if (["admin", "semi_admin"].includes(req.user.role)) {
  const adminUser = users.find(u => u.role === "admin")
  const adminId = adminUser ? String(adminUser._id) : null

  const nonAdminUsers = users.filter(u => !["admin", "semi_admin"].includes(u.role))

  // Saare non-admin user IDs
  const nonAdminIds = new Set(nonAdminUsers.map(u => String(u._id)))

  // Recursive tree builder
  const buildAdminTree = (parentId) => {
    return nonAdminUsers
      .filter(u => String(u.parentId) === String(parentId))
      .map(u => ({
        id: String(u._id),
        name: u.name,
        role: u.role,
        children: buildAdminTree(String(u._id))
      }))
  }

  // Top-level children of admin:
  // 1. parentId matches adminId
  // 2. parentId is null/undefined/empty
  // 3. parentId points to admin user
  // 4. parentId points to non-existent user (orphan)
  const topLevel = nonAdminUsers.filter(u => {
    const pid = u.parentId ? String(u.parentId) : null
    if (!pid || pid === "null" || pid === "") return true      // no parent
    if (adminId && pid === adminId) return true                // direct admin child
    if (!nonAdminIds.has(pid)) return true                     // orphan
    return false
  })

  console.log(`🌳 Admin tree: total=${nonAdminUsers.length}, topLevel=${topLevel.length}, adminId=${adminId}`)
  nonAdminUsers.forEach(u => console.log(`  user: ${u.name} parentId=${u.parentId} _id=${u._id}`))

  const adminChildren = topLevel.map(u => ({
    id: String(u._id),
    name: u.name,
    role: u.role,
    children: buildAdminTree(String(u._id))
  }))

  const tree = [{
    id: adminId || "admin",
    name: adminUser?.name || "Admin",
    role: "admin",
    children: adminChildren
  }]

  return res.json(tree)
}

      /* =====================================================
         DISTRIBUTOR / SELLER → ONLY THEIR TREE
      ===================================================== */

      const me = users.find(
        u => String(u._id) === String(req.user.id)
      )

      if (!me) return res.json([])

      const myTree = [{
        id: String(me._id),
        name: me.name,
        role: me.role,
        children: buildTree(String(me._id))
      }]

      return res.json(myTree)

    } catch (err) {

      console.error("Tree error:", err)

      res.status(500).json({
        message: err.message
      })

    }

  }
)
/* =====================================================
   DISTRIBUTOR → OWN SELLERS
===================================================== */
app.get(
  "/users/my-sellers",
  protect,
  allowRoles("distributor"),
  async (req, res) => {
    const sellers = await User.find({
      role: "seller",
      parentId: String(req.user.id)
    })

    res.json(sellers)
  }
)

/* =====================================================
   SELLER → OWN SELLERS + USERS (direct children)
===================================================== */
app.get(
  "/users/my-children",
  protect,
  allowRoles("seller"),
  async (req, res) => {
    try {
      const children = await User.find({
        role: { $in: ["seller", "user"] },
        parentId: req.user.id
      }).select("name email role isBlocked isDeleted createdAt assignedProducts")

      res.json(children)
    } catch (err) {
      res.status(500).json({ message: err.message })
    }
  }
)

/* =====================================================
   ORDER SYSTEM (APPROVAL FLOW)
===================================================== 

app.post(
  "/orders",
  protect,
  allowRoles("seller"),
  async (req, res) => {
    try {
      const seller = await User.findById(req.user.id)
      if (!seller) {
        return res.status(404).json({ message: "Seller not found" })
      }

      const order = await Order.create({
        sellerId: seller._id,
        distributorId: seller.parentId || null,
        items: req.body.items || [],
        total: req.body.total,
        customerName: req.body.customerName,
        phone: req.body.phone,
        address: req.body.address,
        status: "pending"
      })

      res.json(order)

    } catch (err) {
      res.status(500).json({ message: err.message })
    }
  }
)

app.get(
  "/orders/pending",
  protect,
  allowRoles("distributor"),
  async (req, res) => {
    try {
      const orders = await Order.find({
        distributorId: req.user.id,
        status: "pending"
      })
        .populate("sellerId", "name")
        .sort({ createdAt: -1 })

      res.json(orders)

    } catch (err) {
      res.status(500).json({ message: err.message })
    }
  }
)

app.put(
  "/orders/confirm/:id",
  protect,
  allowRoles("distributor"),
  async (req, res) => {
    try {
      const order = await Order.findById(req.params.id)
      if (!order) {
        return res.status(404).json({ message: "Order not found" })
      }

      if (order.status !== "pending") {
        return res.status(400).json({ message: "Already processed" })
      }

      order.status = "confirmed"
      order.confirmedAt = new Date()
      await order.save()

      

      const seller = await User.findById(order.sellerId)
      if (seller) {
        seller.sales = (seller.sales || 0) + order.total
        await seller.save()

        if (seller.sales >= 50000 && seller.role === "seller") {
          seller.role = "distributor"
          await seller.save()
        }
      }

      res.json(order)

    } catch (err) {
      res.status(500).json({ message: err.message })
    }
  }
)
*/
/* =====================================================
   DISTRIBUTOR → ALL MY ORDERS (HISTORY)
===================================================== */
app.get(
  "/orders/distributor",
  protect,
  allowRoles("distributor"),
  async (req, res) => {
    try {
      const orders = await Order.find({
        distributorId: req.user.id
      })
        .populate("sellerId", "name")
        .sort({ createdAt: -1 })

      res.json(orders)

    } catch (err) {
      res.status(500).json({ message: err.message })
    }
  }
)
/* =====================================================
   SELLER → MY ORDERS
===================================================== */
app.get(
  "/orders/mine",
  protect,
  allowRoles("seller", "user"),
  async (req, res) => {
    try {
      const orders = await Order.find({
        sellerId: new mongoose.Types.ObjectId(req.user.id)
      }).sort({ createdAt: -1 })

      res.json(orders)

    } catch (err) {
      res.status(500).json({ message: err.message })
    }
  }
)

/* =====================================================
   🔥 ENTERPRISE ANALYTICS API
===================================================== */
app.get(
  "/analytics/user/:id",
  protect,
  async (req, res) => {
    try {
      const { range = "lifetime" } = req.query
      const userId = String(req.params.id)

      let startDate = null
      const now = new Date()

      if (range === "today")
        startDate = new Date(now.setHours(0, 0, 0, 0))
      if (range === "week")
        startDate = new Date(Date.now() - 7 * 86400000)
      if (range === "month")
        startDate = new Date(now.getFullYear(), now.getMonth(), 1)
      if (range === "year")
        startDate = new Date(now.getFullYear(), 0, 1)

      const orderQuery = { sellerId: userId, status: "confirmed" }
if (startDate) orderQuery.createdAt = { $gte: startDate }
const orders = await Order.find(orderQuery)

const totalSales = orders.reduce((s, o) => s + o.total, 0)

const timelineMap = {}
orders.forEach(o => {
  const label = new Date(o.createdAt).toLocaleDateString()
  if (!timelineMap[label]) timelineMap[label] = 0
  timelineMap[label] += o.total
})
const timeline = Object.keys(timelineMap).map(key => ({
  label: key, total: timelineMap[key]
}))

// Sub-users count (recursive)
const countSubUsers = async (parentId) => {
  const direct = await User.find({ parentId: new mongoose.Types.ObjectId(parentId), isDeleted: { $ne: true } }).select("_id")
  let total = direct.length
  for (const child of direct) {
    total += await countSubUsers(child._id)
  }
  return total
}
const subUsersCount = await countSubUsers(userId)

// Direct children
const directChildren = await User.find({
  parentId: new mongoose.Types.ObjectId(userId),
  isDeleted: { $ne: true }
}).select("name role email isBlocked")

// ⭐ ALL sub users (recursive flat list)
const getAllSubUsers = async (parentId) => {
  const direct = await User.find({
    parentId: new mongoose.Types.ObjectId(String(parentId)),
    isDeleted: { $ne: true }
  }).select("name role isBlocked")
  let all = [...direct]
  for (const child of direct) {
    const nested = await getAllSubUsers(child._id)
    all = [...all, ...nested]
  }
  return all
}
const allSubUsers = await getAllSubUsers(userId)

// Assigned products
const targetUser = await User.findById(userId).select("assignedProducts role name")
let assignedProducts = []
if (targetUser?.assignedProducts?.length) {
  assignedProducts = await Product.find({
    _id: { $in: targetUser.assignedProducts }
  }).select("title price")
}

// Top selling product
const productSalesMap = {}
orders.forEach(o => {
  (o.items || []).forEach(item => {
    const pid = String(item.productId || item._id || "unknown")
    const name = item.title || item.name || null   // ⭐ ID ko fallback mat banao
    if (!productSalesMap[pid]) productSalesMap[pid] = { name, total: 0, count: 0 }
    else if (!productSalesMap[pid].name && name) productSalesMap[pid].name = name
    productSalesMap[pid].total += (item.price || 0) * (item.qty || item.quantity || 1)
    productSalesMap[pid].count += (item.qty || item.quantity || 1)
  })
})

// ⭐ Jinke items mein naam save nahi tha (purane orders), unke liye
// Product collection se seedha title nikaal lo — taaki kabhi ID na dikhe
const idsNeedingLookup = Object.keys(productSalesMap)
  .filter(pid => !productSalesMap[pid].name && mongoose.Types.ObjectId.isValid(pid))
if (idsNeedingLookup.length) {
  const lookedUp = await Product.find({ _id: { $in: idsNeedingLookup } }).select("title")
  lookedUp.forEach(p => {
    if (productSalesMap[String(p._id)]) productSalesMap[String(p._id)].name = p.title
  })
}
// Ab bhi kuch bache (product delete ho chuka ho) to hi ek generic label do
Object.values(productSalesMap).forEach(p => { if (!p.name) p.name = "Deleted Product" })

const topProduct = Object.values(productSalesMap).sort((a, b) => b.total - a.total)[0] || null

res.json({
  ordersCount: orders.length,
  totalSales,
  timeline,
  subUsersCount,
  directChildren,
  assignedProducts,
  topProduct,
  allSubUsers,
  userName: targetUser?.name,
  userRole: targetUser?.role
})

    } catch (err) {
      res.status(500).json({ message: err.message })
    }
  }
)
/* =====================================================
   DISTRIBUTOR → ASSIGN PRODUCTS TO SELLER
===================================================== */

app.put(
  "/users/assign-products/:sellerId",
  protect,
  allowRoles("distributor"),
  async (req, res) => {
    try {
      const { sellerId } = req.params
      const { productIds } = req.body

      const seller = await User.findById(sellerId)

      if (!seller) {
        return res.status(404).json({ message: "Seller not found" })
      }

      if (String(seller.parentId) !== String(req.user.id)) {
        return res.status(403).json({
          message: "You can assign only your own sellers"
        })
      }

      // 🔥🔥🔥 IMPORTANT FIX HERE
      seller.assignedProducts = productIds
        ? productIds.map(
            id => new mongoose.Types.ObjectId(id)
          )
        : []

      await seller.save()

      res.json({
        success: true,
        assignedProducts: seller.assignedProducts
      })

    } catch (err) {
      res.status(500).json({ message: err.message })
    }
  }
)
/* =====================================================
   CHECK EMAIL EXISTS
===================================================== */
app.get("/check-email", async (req, res) => {
  try {
    const email = req.query.email?.trim().toLowerCase()
    if (!email) return res.json({ exists: false })

    const user = await User.findOne({ email })
    res.json({ exists: !!user })

  } catch (err) {
    res.status(500).json({ exists: false })
  }
})

/* =====================================================
   SETTINGS — Email Domain Suffix
   GET  /settings/email-domain  → domain fetch karo
   POST /settings/email-domain  → admin domain set kare
===================================================== */

// GET — public: koi bhi (including referral form) domain fetch kar sakta hai (15s cached)
let emailDomainCache = { value: null, expiresAt: 0 }
app.get("/settings/email-domain", async (req, res) => {
  try {
    const now = Date.now()
    if (emailDomainCache.value && emailDomainCache.expiresAt > now) {
      return res.json({ domain: emailDomainCache.value })
    }
    const setting = await Settings.findOne({ key: "emailDomain" }).lean()
    const domain = setting?.value || "@educa.com"
    emailDomainCache = { value: domain, expiresAt: now + 15000 }
    res.json({ domain })
  } catch (err) {
    res.json({ domain: "@educa.com" })
  }
})

// POST — sirf admin set kar sakta hai
app.post(
  "/settings/email-domain",
  protect,
  allowRoles("admin"),
  async (req, res) => {
    try {
      let { domain } = req.body
      if (!domain) return res.status(400).json({ message: "Domain required" })

      // Clean: ensure starts with @
      domain = domain.trim()
      if (!domain.startsWith("@")) domain = "@" + domain

      await Settings.findOneAndUpdate(
        { key: "emailDomain" },
        { key: "emailDomain", value: domain },
        { upsert: true, new: true }
      )
      emailDomainCache = { value: domain, expiresAt: Date.now() + 15000 }

      res.json({ success: true, domain })
    } catch (err) {
      res.status(500).json({ message: err.message })
    }
  }
)

/* =====================================================
   ☢️ ADMIN DATA PURGE (NUKE) ROUTES
   GET  /admin/nuke/preview  — kitna data delete hoga
   POST /admin/nuke          — sab permanently delete
===================================================== */

app.get("/admin/nuke/preview", protect, allowRoles("admin"), async (req, res) => {
  try {
    const [
      userCount,
      orderCount,
      productCount,
      commissionCount,
      withdrawalCount,
      requestCount,
      royaltyCount,
    ] = await Promise.all([
      User.countDocuments({ role: { $ne: "admin" } }),
      Order.countDocuments({}),
      Product.countDocuments({}),
      Commission.countDocuments({}),
      mongoose.connection.db.collection("withdrawalrequests").countDocuments({}),
      UserRequest.countDocuments({}),
      RoyaltyDistribution.countDocuments({}),
    ])
    res.json({
      users:       { count: userCount,       label: "Users (non-admin)" },
      orders:      { count: orderCount,      label: "Orders" },
      products:    { count: productCount,    label: "Products" },
      commissions: { count: commissionCount, label: "Commissions" },
      withdrawals: { count: withdrawalCount, label: "Withdrawal Requests" },
      requests:    { count: requestCount,    label: "User Requests" },
      royalty:     { count: royaltyCount,    label: "Royalty Cycles" },
    })
  } catch (err) {
    res.status(500).json({ message: err.message })
  }
})

app.post("/admin/nuke", protect, allowRoles("admin"), async (req, res) => {
  try {
    const { confirmText, targets } = req.body

    if (confirmText !== "DELETE EVERYTHING") {
      return res.status(400).json({ message: "Confirmation text galat hai" })
    }
    if (!Array.isArray(targets) || targets.length === 0) {
      return res.status(400).json({ message: "Koi target select nahi kiya" })
    }

    const results = {}

    if (targets.includes("users")) {
      const r = await User.deleteMany({ role: { $ne: "admin" } })
      results.users = r.deletedCount
    }
    if (targets.includes("orders")) {
      const r = await Order.deleteMany({})
      results.orders = r.deletedCount
    }
    if (targets.includes("products")) {
      const r = await Product.deleteMany({})
      results.products = r.deletedCount
    }
    if (targets.includes("commissions")) {
      const r = await Commission.deleteMany({})
      results.commissions = r.deletedCount

      // ✅ FIX: User ke wallet fields bhi reset karo — Commission delete se
      // yeh fields User document mein stored hain, Commission collection mein nahi
      await User.updateMany(
        { role: { $in: ["user", "seller", "super_ds", "distributor"] } },
        {
          $set: {
            totalPPCEarned:        0,
            totalCoinEarned:       0,
            totalWithdrawn:        0,
            coinBalance:           0,
            walletBalance:         0,
            distributorWallet:     0,
            sellerWallet:          0,
            sellerWalletAsSeller:  0,
            userWalletAsSeller:    0,
            drpWallet:             0,
            totalDRPEarned:        0,
            totalDRPWithdrawn:     0,
            vendorWallet:          0,
            totalVendorEarned:     0,
            totalVendorWithdrawn:  0,
            royaltyWallet:         0,
            totalRoyaltyEarned:    0,
            totalRoyaltyWithdrawn: 0,
          }
        }
      )
      results.walletReset = "✅ Sab users ke wallet fields reset ho gaye"
    }
    if (targets.includes("withdrawals")) {
      const r = await mongoose.connection.db.collection("withdrawalrequests").deleteMany({})
      results.withdrawals = r.deletedCount
    }
    if (targets.includes("requests")) {
      const r = await UserRequest.deleteMany({})
      results.requests = r.deletedCount
    }
    if (targets.includes("royalty") || targets.includes("commissions")) {
      const rr = await resetRoyaltyState({ clearHistory: true, resetWallets: true })
      results.royalty = rr.deletedHistoryCount
    }

    // ✅ Notifications bhi clear karo (hamesha — stale data na rahe)
    try {
      const Notification = (await import("./models/Notification.js")).default
      await Notification.deleteMany({})
      results.notifications = "cleared"
    } catch (e) { /* ignore if model not yet created */ }

    console.log("☢️ ADMIN NUKE by:", req.user?.email, "| Deleted:", results)
    await logAudit({
      category: "system",
      action: "nuke_data",
      summary: `Admin Data Purge (${targets.join(", ")}) executed`,
      status: "info",
      actorType: "admin",
      actorId: req.user.id,
      actorName: req.user.name || "Admin",
      meta: { targets, results },
    })

    res.json({ success: true, deleted: results, message: "Sab kuch delete ho gaya" })

  } catch (err) {
    console.error("NUKE ERROR:", err)
    res.status(500).json({ message: err.message })
  }
})

/* =====================================================
   🧾 INVOICE SETTINGS API
   GET  /api/invoice-settings  — sabko milega (for printing)
   POST /api/invoice-settings  — sirf admin set kar sakta hai
   GET  /api/invoice/:orderId  — order ka full data for invoice
===================================================== */

app.get("/api/invoice-settings", protect, async (req, res) => {
  try {
    const keys = ["invoiceCompanyName","invoiceTagline","invoiceAddress","invoicePhone",
                  "invoiceEmail","invoiceGST","invoiceFooter","invoiceLogo",
                  "invoiceThemeColor","invoiceShowLogo","invoiceTerms",
                  "invoiceShowBehalfInfo","invoiceCustomFields",
                  "invoiceShowSellerDetails","invoiceShowSellerName","invoiceShowSellerId","invoiceShowDistributorId"]
    const docs = await Settings.find({ key: { $in: keys } })
    const result = {}
    docs.forEach(d => { result[d.key] = d.value })

    // Parse customFields JSON
    let customFields = []
    try { customFields = JSON.parse(result.invoiceCustomFields || "[]") } catch {}

    res.json({
      companyName:    result.invoiceCompanyName  || "Your Company",
      tagline:        result.invoiceTagline      || "",
      address:        result.invoiceAddress      || "",
      phone:          result.invoicePhone        || "",
      email:          result.invoiceEmail        || "",
      gst:            result.invoiceGST          || "",
      footer:         result.invoiceFooter       || "Thank you for your business!",
      logo:           result.invoiceLogo         || "",
      themeColor:     result.invoiceThemeColor   || "#1e293b",
      showLogo:       result.invoiceShowLogo     === "true",
      terms:          result.invoiceTerms        || "",
      showBehalfInfo:    result.invoiceShowBehalfInfo !== "false", // default true
      showSellerDetails: result.invoiceShowSellerDetails !== "false", // default true
      showSellerName:    result.invoiceShowSellerName !== "false",    // default true (can be toggled off to only show User ID)
      showSellerId:      result.invoiceShowSellerId !== "false",   // default true
      showDistributorId: result.invoiceShowDistributorId !== "false", // default true
      customFields,   // [{label, value, position}]
    })
  } catch (err) {
    res.status(500).json({ message: err.message })
  }
})

const handleSaveInvoiceSettings = async (req, res) => {
  try {
    const map = {
      companyName:       "invoiceCompanyName",
      tagline:           "invoiceTagline",
      address:           "invoiceAddress",
      phone:             "invoicePhone",
      email:             "invoiceEmail",
      gst:               "invoiceGST",
      footer:            "invoiceFooter",
      logo:              "invoiceLogo",
      themeColor:        "invoiceThemeColor",
      showLogo:          "invoiceShowLogo",
      terms:             "invoiceTerms",
      showBehalfInfo:    "invoiceShowBehalfInfo",
      showSellerDetails: "invoiceShowSellerDetails",
      showSellerName:    "invoiceShowSellerName",
      showSellerId:      "invoiceShowSellerId",
      showDistributorId: "invoiceShowDistributorId",
    }
    const ops = Object.entries(map).map(([k, dbKey]) => {
      if (req.body[k] === undefined) return null
      return Settings.findOneAndUpdate(
        { key: dbKey },
        { key: dbKey, value: String(req.body[k]) },
        { upsert: true, new: true }
      )
    }).filter(Boolean)

    // Custom fields — JSON array save karo
    if (req.body.customFields !== undefined) {
      ops.push(Settings.findOneAndUpdate(
        { key: "invoiceCustomFields" },
        { key: "invoiceCustomFields", value: JSON.stringify(req.body.customFields) },
        { upsert: true, new: true }
      ))
    }

    await Promise.all(ops)
    res.json({ success: true })
  } catch (err) {
    res.status(500).json({ message: err.message })
  }
}

app.post("/api/invoice-settings", protect, allowRoles("admin"), handleSaveInvoiceSettings)
app.put("/api/invoice-settings", protect, allowRoles("admin"), handleSaveInvoiceSettings)

app.get("/api/invoice/:orderId", protect, async (req, res) => {
  try {
    const order = await Order.findById(req.params.orderId)
      .populate("sellerId",      "name fullName email role phone")
      .populate("userId",        "name fullName email role phone")
      .populate("distributorId", "name fullName email phone")
      .lean()
    if (!order) return res.status(404).json({ message: "Order not found" })
    order.items = sanitizeOrderItemsForRole(order.items, req.user.role)
    if (!["admin", "semi_admin", "seller", "super_ds"].includes(req.user.role)) {
      delete order.drpGrossTotal
      delete order.drpNetTotal
    }
    res.json(order)
  } catch (err) {
    res.status(500).json({ message: err.message })
  }
})

/* =====================================================
   HEALTH CHECK
===================================================== */
app.get("/health", (req, res) => {
  res.json({ status: "OK", time: new Date() })
})

/* =====================================================
   SERVER START
===================================================== */
const httpServer = app.listen(PORT, "0.0.0.0", 4096, () => {
  console.log(`✅ Backend running on http://0.0.0.0:${PORT}`)
})
httpServer.on("error", (err) => console.warn("⚠️ HTTP server socket warning:", err.message))
httpServer.keepAliveTimeout = 65000
httpServer.headersTimeout = 66000
httpServer.requestTimeout = 30000

 

