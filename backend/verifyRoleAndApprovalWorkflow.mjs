import http from "http"
import path from "path"
import { fileURLToPath, pathToFileURL } from "url"
import dotenv from "dotenv"
import express from "express"
import mongoose from "mongoose"
import jwt from "jsonwebtoken"

const __filename = fileURLToPath(import.meta.url)
const BACKEND_DIR = path.dirname(__filename)
dotenv.config({ path: path.join(BACKEND_DIR, ".env") })

const mod = (rel) => import(pathToFileURL(path.join(BACKEND_DIR, rel)).href)

const { default: User } = await mod("models/User.js")
const { default: Product } = await mod("models/Product.js")
const { default: Order } = await mod("models/Order.js")
const { default: Commission } = await mod("commission/commission.model.js")
const { default: PPCSettings } = await mod("models/PPCSettings.js")
const { default: Notification } = await mod("models/Notification.js")
const { default: AuditLog } = await mod("models/AuditLog.js")
const { RoyaltyPool } = await mod("models/RoyaltyPool.js")
const { default: WithdrawalRequest } = await mod("models/WithdrawalRequest.js")
const { buildFullAuditHistory } = await mod("services/historyService.js")
const { generateUserId, hasMatchingRoleId } = await mod("utils/generateUserId.js")

const { default: protect } = await mod("middleware/auth.js")
const { getMyPPCWallet } = await mod("commission/ppcCommission.controller.js")
const { default: vendorRoutes } = await mod("routes/vendor.routes.js")
const { default: orderRoutes } = await mod("routes/orders.js")
const { default: ppcSettingsRoutes } = await mod("routes/ppcSettings.routes.js")
const { default: rankRoutes } = await mod("routes/rank.routes.js")
const { default: royaltyRoutes } = await mod("routes/royalty.routes.js")
const { default: withdrawalRoutes } = await mod("routes/withdrawal.routes.js")
const { default: userRoutes } = await mod("routes/users.js")

const app = express()
app.use(express.json())
app.get("/api/ppc/wallet/me", protect, getMyPPCWallet)
app.use("/api/vendor", vendorRoutes)
app.use("/orders", orderRoutes)
app.use("/api/ppc-settings", ppcSettingsRoutes)
app.use("/api/rank", rankRoutes)
app.use("/api/royalty", royaltyRoutes)
app.use("/api/withdrawals", withdrawalRoutes)
app.use("/users", userRoutes)

const sign = (u) => jwt.sign({ id: String(u._id), role: u.role, name: u.name }, process.env.JWT_SECRET, { expiresIn: "1h" })

const reqJson = async (baseUrl, method, urlPath, token, body) => {
  const res = await fetch(`${baseUrl}${urlPath}`, {
    method,
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  })
  const data = await res.json().catch(() => ({}))
  return { status: res.status, data }
}

const assert = (cond, msg) => {
  if (!cond) throw new Error(`ASSERTION FAILED: ${msg}`)
}

const run = async () => {
  await mongoose.connect(process.env.MONGO_URI)
  const server = http.createServer(app)
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve))
  const port = server.address().port
  const baseUrl = `http://127.0.0.1:${port}`

  const createdUserIds = []
  const createdProductIds = []
  const createdOrderIds = []
  const beforePool = await RoyaltyPool.getPool().then((p) => p.toObject())
  const beforeAdmin = await User.findOne({ role: "admin" }).sort({ createdAt: 1 }).select("_id companyWallet totalCompanyPPCEarned").lean()
  const beforeSettings = await PPCSettings.getSettings()
  const origDrpVal = beforeSettings.drpDefaultValue

  try {
    console.log("1. Testing ID generation for SA (semi_admin) & EV (all other roles)...")
    const [saId, vnId, dmGenId, dbGenId, dsGenId, usGenId] = await Promise.all([
      generateUserId("semi_admin", User),
      generateUserId("vendor", User),
      generateUserId("digital_marketing", User),
      generateUserId("distributor", User),
      generateUserId("seller", User),
      generateUserId("user", User),
    ])
    assert(hasMatchingRoleId(saId, "semi_admin") && /^SA\d+$/.test(saId), `Expected SAxxx, got ${saId}`)
    for (const [roleTag, genId] of [["vendor", vnId], ["digital_marketing", dmGenId], ["distributor", dbGenId], ["seller", dsGenId], ["user", usGenId]]) {
      assert(hasMatchingRoleId(genId, roleTag) && /^EV\d+$/.test(genId), `Expected EVxxx for ${roleTag}, got ${genId}`)
    }
    assert(new Set([vnId, dmGenId, dbGenId, dsGenId, usGenId]).size === 5, "Concurrent EV ID reservation collision detected")
    console.log("   OK:", saId, vnId, dmGenId, dbGenId, dsGenId, usGenId)

    const ts = Date.now()
    const [adminDoc, semiDoc, vendorDoc, distDoc] = await Promise.all([
      User.findById(beforeAdmin._id),
      User.create({ name: saId, fullName: "Test SemiAdmin", email: `test_sa_${ts}@test.local`, password: "x", role: "semi_admin" }),
      User.create({ name: vnId, fullName: "Test Vendor", email: `test_vn_${ts}@test.local`, password: "x", role: "vendor", isVendor: true }),
      User.create({ name: `EV999${ts % 100}`, fullName: "Test Dist", email: `test_db_${ts}@test.local`, password: "x", role: "distributor" }),
    ])
    createdUserIds.push(semiDoc._id, vendorDoc._id, distDoc._id)

    const dsReal = await User.create({
      name: `EV998${ts % 100}`, fullName: "Test DS", email: `test_ds_${ts}@test.local`, password: "x", role: "seller", parentId: distDoc._id
    })
    const custReal = await User.create({
      name: `EV997${ts % 100}`, fullName: "Test Customer", email: `test_us_${ts}@test.local`, password: "x", role: "user", parentId: dsReal._id
    })
    createdUserIds.push(dsReal._id, custReal._id)

    const tokAdmin = sign(adminDoc)
    const tokSemi = sign(semiDoc)
    const tokVendor = sign(vendorDoc)
    const tokDist = sign(distDoc)
    const tokCust = sign(custReal)

    console.log("2. Testing Vendor order placement restriction (must be 403)...")
    const vOrdAttempt = await reqJson(baseUrl, "POST", "/orders", tokVendor, { customerName: "Bad", phone: "9876543210", address: "Test", items: [] })
    assert(vOrdAttempt.status === 403, `Expected vendor POST /orders 403, got ${vOrdAttempt.status}`)
    console.log("   OK: Vendor blocked with 403")

    console.log("3. Testing Vendor profile & product submission...")
    const pfSave = await reqJson(baseUrl, "PUT", "/api/vendor/profile", tokVendor, {
      vendorBusinessDetails: { businessName: "Test Herbs Co", gstNumber: "22AAAAA0000A1Z5", panNumber: "ABCDE1234F" },
      vendorPaymentDetails: { accountHolder: "Test Vendor", bankName: "SBI", accountNumber: "1234567890", ifsc: "SBIN0000001", upiId: "test@upi" },
      acceptMou: true,
    })
    assert(pfSave.status === 200 && pfSave.data.profile?.vendorBusinessDetails?.mouAcceptedAt, "Vendor profile + MOU failed")

    const prodCreated = await Product.create({
      title: `TEST VENDOR HERB ${ts}`,
      vendorBasePrice: 400,
      price: 400,
      vendorId: vendorDoc._id,
      vendorStatus: "pending_review",
      isActive: false,
      ppcReward: 2,
    })
    createdProductIds.push(prodCreated._id)

    // Test multi-role isVendor member cannot order their own product (400)
    const dsOwnProd = await Product.create({
      title: `TEST DS OWN ${ts}`,
      vendorBasePrice: 200,
      price: 300,
      vendorId: dsReal._id,
      vendorStatus: "approved",
      isActive: true,
    })
    createdProductIds.push(dsOwnProd._id)
    const tokDs = sign(dsReal)
    const testTelemetry = {
      termsAccepted: true,
      deviceModel: "Test Device X1",
      platform: "Android 14",
      browser: "Chrome",
      locationLabel: "Prayagraj, Uttar Pradesh",
      latitude: 25.4358,
      longitude: 81.8463,
      permissionStatus: "granted",
    }
    const selfBuyRes = await reqJson(baseUrl, "POST", "/orders", tokDs, {
      customerName: "Self",
      phone: "9876543210",
      address: "Addr",
      termsAccepted: true,
      securityTelemetry: testTelemetry,
      items: [{ productId: dsOwnProd._id, qty: 1 }],
    })
    assert(selfBuyRes.status === 400, `Expected 400 on buying own vendor product, got ${selfBuyRes.status}`)

    console.log("4. Testing Semi-Admin vendor product approval + rate setting + Distribution Wallet...")
    const semiReview = await reqJson(baseUrl, "PUT", `/api/vendor/admin/review/${prodCreated._id}`, tokSemi, {
      action: "approve",
      price: 1000,
      mrp: 1200,
      ppcReward: 2,
      assignAllUsers: false,
    })
    assert(semiReview.status === 200 && semiReview.data.product?.vendorStatus === "approved" && semiReview.data.product?.price === 1000, "Semi-Admin vendor review failed")

    const dwRes = await reqJson(baseUrl, "GET", "/api/ppc-settings/distribution-wallet", tokSemi)
    assert(dwRes.status === 200 && dwRes.data.counters?.dpc && dwRes.data.counters?.dpm && dwRes.data.counters?.dpq, "Semi-Admin DPC/DPM/DPQ wallet failed")

    const rateUpdate = await reqJson(baseUrl, "POST", "/api/ppc-settings/update", tokSemi, { drpDefaultValue: origDrpVal })
    assert(rateUpdate.status === 200, `Semi-Admin settings update failed (${rateUpdate.status})`)

    const adminRankBlock = await reqJson(baseUrl, "PUT", `/api/rank/admin/set-role/${adminDoc._id}`, tokSemi, { targetRole: "user" })
    assert(adminRankBlock.status === 400, `Semi-Admin must not demote Admin (got ${adminRankBlock.status})`)

    // Test Semi-Admin role conversion US -> DS (EV ID stays permanent!)
    const prevCustName = custReal.name
    const convertRes = await reqJson(baseUrl, "PUT", `/api/rank/admin/set-role/${custReal._id}`, tokSemi, { targetRole: "seller" })
    assert(
      convertRes.status === 200 &&
      convertRes.data.user?.role === "seller" &&
      convertRes.data.user?.name === prevCustName,
      `Semi-Admin role conversion or EV ID retention failed: ${JSON.stringify(convertRes.data)}`
    )
    console.log("   OK: Semi-Admin workflows + DPC/DPM/DPQ passed")

    console.log("5. Testing 4-Stage Final Order Approval Flow (Placed -> Dist -> Vendor -> Admin)...")
    const placeRes = await reqJson(baseUrl, "POST", "/orders", tokCust, {
      customerName: "Test Buyer",
      phone: "9876543210",
      address: "Test Addr",
      termsAccepted: true,
      securityTelemetry: testTelemetry,
      items: [{ productId: prodCreated._id, qty: 2 }],
    })
    assert(placeRes.status === 200 && placeRes.data._id, `Order create failed: ${JSON.stringify(placeRes)}`)
    const orderId = placeRes.data._id
    createdOrderIds.push(orderId)
    assert(placeRes.data.status === "pending" && placeRes.data.requiresVendorApproval === true, "Order initial status/vendor flag mismatch")

    // Vendor must NOT skip Distributor when distributor exists
    const earlyVendor = await reqJson(baseUrl, "PUT", `/orders/vendor-approve/${orderId}`, tokVendor, { note: "early" })
    assert(earlyVendor.status === 400, `Expected 400 before dist approval, got ${earlyVendor.status}`)

    // Stage 2: Distributor approval
    const distApp = await reqJson(baseUrl, "PUT", `/orders/dist-approve/${orderId}`, tokDist, { note: "dist ok" })
    assert(distApp.status === 200 && distApp.data.order.status === "dist_approved", "Dist approval failed")
    let vCheck = await User.findById(vendorDoc._id).select("vendorWallet").lean()
    assert(vCheck.vendorWallet === 0, "Vendor wallet must remain 0 after dist_approved")

    // Stage 3: Vendor approval
    const vendApp = await reqJson(baseUrl, "PUT", `/orders/vendor-approve/${orderId}`, tokVendor, { note: "packed & ready" })
    assert(vendApp.status === 200 && vendApp.data.order.status === "vendor_approved", "Vendor approval failed")
    vCheck = await User.findById(vendorDoc._id).select("vendorWallet").lean()
    assert(vCheck.vendorWallet === 0, "Vendor wallet must remain 0 after vendor_approved until Admin Final Approval")

    // Vendor Orders list check
    const vOrdersRes = await reqJson(baseUrl, "GET", "/api/vendor/orders", tokVendor)
    assert(vOrdersRes.status === 200 && vOrdersRes.data.orders.some(o => String(o._id) === String(orderId)), "Vendor /orders missing order")

    // Stage 4: Admin Final Approval -> triggers vendorWallet payout (400 * 2 = 800)
    const adminApp = await reqJson(baseUrl, "PUT", `/orders/admin-approve/${orderId}`, tokAdmin, { note: "final" })
    assert(adminApp.status === 200 && adminApp.data.order.status === "confirmed", "Admin final approval failed")

    vCheck = await User.findById(vendorDoc._id).select("vendorWallet totalVendorEarned").lean()
    assert(vCheck.vendorWallet === 800 && vCheck.totalVendorEarned === 800, `Expected vendorWallet=800 after Admin Final Approval, got ${vCheck.vendorWallet}`)
    console.log("   OK: 4-Stage Order Approval & Vendor Wallet Payout (Rs.800) verified!")

    console.log("6. Testing Semi-Admin Ledger Access & Admin Audit History Sync...")
    const semiLedgerSelf = await reqJson(baseUrl, "GET", "/api/ppc-settings/ledger", tokSemi)
    assert(semiLedgerSelf.status === 200, `Semi-Admin own ledger failed (${semiLedgerSelf.status})`)
    const semiLedgerTarget = await reqJson(baseUrl, "GET", `/api/ppc-settings/ledger/${custReal._id}`, tokSemi)
    assert(semiLedgerTarget.status === 200, `Semi-Admin member ledger failed (${semiLedgerTarget.status})`)

    const hist = await buildFullAuditHistory({ limit: 200 })
    const semiHistEvents = hist.events.filter(
      e => e.actorType === "semi_admin" && String(e.actorName || "").includes(semiDoc.name)
    )
    const actionsSeen = new Set(semiHistEvents.map(e => e.action))
    assert(
      actionsSeen.has("vendor_product_approved") &&
      actionsSeen.has("ppc_settings_updated") &&
      actionsSeen.has("admin_set_role"),
      `Missing Semi-Admin actions in Admin Audit History! Saw: ${[...actionsSeen].join(", ")}`
    )
    assert(hist.summary?.semiAdminEvents >= 3, `Expected summary.semiAdminEvents >= 3, got ${hist.summary?.semiAdminEvents}`)
    console.log("   OK: Semi-Admin actions synced in Admin Audit History:", [...actionsSeen].join(", "))

    console.log("7. Testing Digital Marketing Order Block, T&C Telemetry Capture & 1-Line User Journey...")
    const noTermsOrder = await reqJson(baseUrl, "POST", "/orders", tokCust, {
      customerName: "No Terms",
      phone: "9876543210",
      address: "Addr",
      items: [],
    })
    assert(noTermsOrder.status === 400, `Expected 400 when T&C missing on order, got ${noTermsOrder.status}`)

    const dmDoc = await User.create({
      name: `DM99${ts % 1000}`,
      fullName: "Test DM",
      email: `test_dm_${ts}@test.local`,
      password: "x",
      role: "digital_marketing",
    })
    const dmChild = await User.create({
      name: `US99${ts % 1000}`,
      fullName: "Test DM Child",
      email: `test_dmchild_${ts}@test.local`,
      password: "x",
      role: "user",
      parentId: dmDoc._id,
      createdById: dmDoc._id,
      createdByName: dmDoc.name,
      createdByRole: "digital_marketing",
    })
    createdUserIds.push(dmDoc._id, dmChild._id)

    const dmSelfOrd = await reqJson(baseUrl, "POST", "/orders", sign(dmDoc), {
      customerName: "DM Self",
      phone: "9876543210",
      address: "Addr",
      termsAccepted: true,
      securityTelemetry: testTelemetry,
      items: [],
    })
    assert(dmSelfOrd.status === 403, `Expected 403 for DM POST /orders, got ${dmSelfOrd.status}`)

    const onBehalfDm = await reqJson(baseUrl, "POST", "/orders", tokDs, {
      customerName: "Bad Behalf",
      phone: "9876543210",
      address: "Addr",
      onBehalfOfId: dmDoc._id,
      termsAccepted: true,
      securityTelemetry: testTelemetry,
      items: [],
    })
    assert(onBehalfDm.status === 403, `Expected 403 for onBehalfOfId=DM, got ${onBehalfDm.status}`)

    const dmChildOrd = await reqJson(baseUrl, "POST", "/orders", sign(dmChild), {
      customerName: "DM Child Order",
      phone: "9876543210",
      address: "Prayagraj",
      termsAccepted: true,
      securityTelemetry: testTelemetry,
      items: [{ productId: prodCreated._id, qty: 1 }],
    })
    assert(dmChildOrd.status === 200 && dmChildOrd.data._id, `DM Child order failed: ${JSON.stringify(dmChildOrd)}`)
    createdOrderIds.push(dmChildOrd.data._id)
    assert(
      String(dmChildOrd.data.sellerId?._id || dmChildOrd.data.sellerId) !== String(dmDoc._id),
      "Order sellerId MUST NOT fall back to Digital Marketing parent"
    )
    assert(
      dmChildOrd.data.securityTelemetry?.deviceModel === "Test Device X1" &&
      String(dmChildOrd.data.securityTelemetry?.mapUrl || "").includes("25.4358"),
      "Order securityTelemetry (deviceModel + GPS mapUrl) was not persisted"
    )

    const updatedChildDoc = await User.findById(dmChild._id).select("lastActiveDevice lastLocation termsAcceptedAt").lean()
    assert(
      String(updatedChildDoc?.lastActiveDevice || "").includes("Test Device X1") &&
      updatedChildDoc?.lastLocation === "Prayagraj, Uttar Pradesh" &&
      Boolean(updatedChildDoc?.termsAcceptedAt),
      "User device/location/T&C fields did not sync on order placement"
    )

    const changeToDm = await reqJson(baseUrl, "PUT", `/orders/change-seller/${dmChildOrd.data._id}`, tokAdmin, {
      newSellerId: dmDoc._id,
    })
    assert(changeToDm.status === 400, `Expected 400 when assigning DM as order seller, got ${changeToDm.status}`)

    const { buildUserJourney } = await mod("services/userJourneyService.js")
    const journeyRes = await buildUserJourney(dmChild._id)
    assert(
      journeyRes &&
      journeyRes.createdBy?.name === dmDoc.name &&
      Array.isArray(journeyRes.journey) &&
      journeyRes.journey.length >= 2 &&
      journeyRes.journey.some(j => j.telemetry?.deviceModel === "Test Device X1"),
      "User 1-line journey missing creator or telemetry"
    )

    // Verify /users/tree isolates digital_marketing + unrouted DM leads and shows semi_admin under Admin
    await User.findByIdAndUpdate(semiDoc._id, { $set: { parentId: adminDoc._id } })
    const adminTreeRes = await reqJson(baseUrl, "GET", "/users/tree", tokAdmin)
    assert(adminTreeRes.status === 200 && Array.isArray(adminTreeRes.data.tree), "GET /users/tree failed")
    const treeIds = new Set()
    const treeRoles = new Set()
    const walkIds = (nodes) => {
      for (const n of nodes || []) {
        treeIds.add(String(n.id))
        treeRoles.add(n.role)
        walkIds(n.children)
      }
    }
    walkIds(adminTreeRes.data.tree)
    assert(!treeRoles.has("digital_marketing") && !treeRoles.has("vendor") && !treeIds.has(String(dmDoc._id)) && !treeIds.has(String(vendorDoc._id)), "DM and Vendor must NEVER appear in sales /users/tree")
    assert(!treeIds.has(String(dmChild._id)), "Unrouted DM user lead must stay out of sales /users/tree")
    const adminRootKids = adminTreeRes.data.tree[0]?.children || []
    assert(adminRootKids.some(k => String(k.id) === String(semiDoc._id) && k.role === "semi_admin"), "Semi-Admin must sit directly under Admin in /users/tree")
    assert(adminRootKids.every(k => k.role === "semi_admin"), "Admin root children must ONLY be Semi-Admin(s) when a Semi-Admin exists (existing/new sales nodes sit under Semi-Admin)")
    const hasDescendant = (nodes, targetId) => (nodes || []).some(n => String(n.id) === String(targetId) || hasDescendant(n.children, targetId))
    assert(adminRootKids.some(sa => hasDescendant(sa.children, distDoc._id)), "Top-level distributor without explicit parent must sit under Semi-Admin")

    // Verify DM & Vendor desks sit separately beside Admin/Semi-Admin (in dmTrees / vendorTrees) and DM empties after routing
    assert(
      Array.isArray(adminTreeRes.data.dmTrees) &&
      adminTreeRes.data.dmTrees.some(d => String(d.id) === String(dmDoc._id) && (d.children || []).some(c => String(c.id) === String(dmChild._id))) &&
      Array.isArray(adminTreeRes.data.vendorTrees) &&
      adminTreeRes.data.vendorTrees.some(v => String(v.id) === String(vendorDoc._id) && v.role === "vendor"),
      "Admin /users/tree must include separate dmTrees and vendorTrees"
    )
    const semiTreeBefore = await reqJson(baseUrl, "GET", "/users/tree", tokSemi)
    assert(
      semiTreeBefore.status === 200 &&
      Array.isArray(semiTreeBefore.data.dmTrees) &&
      semiTreeBefore.data.dmTrees.some(d => String(d.id) === String(dmDoc._id) && d.leadCount === 1) &&
      Array.isArray(semiTreeBefore.data.vendorTrees) &&
      semiTreeBefore.data.vendorTrees.some(v => String(v.id) === String(vendorDoc._id)),
      "Semi-Admin /users/tree must also show separate DM and Vendor desks beside tree"
    )

    // Verify nested semi_admin -> sub-semi_admin -> member hierarchy in /users/tree
    const sa2Id = await generateUserId("semi_admin", User)
    const sa2Doc = await User.create({ name: sa2Id, fullName: "Sub SemiAdmin", email: `test_sa2_${ts}@test.local`, password: "x", role: "semi_admin", parentId: semiDoc._id })
    const sa2Child = await User.create({ name: `DS98${ts % 100}`, fullName: "SA2 Member", email: `test_sa2_ds_${ts}@test.local`, password: "x", role: "seller", parentId: sa2Doc._id })
    createdUserIds.push(sa2Doc._id, sa2Child._id)

    // Simulate routing dmChild out from DM001 under dsReal
    await User.findByIdAndUpdate(dmChild._id, { $set: { parentId: dsReal._id } })
    const treeAfterRoute = await reqJson(baseUrl, "GET", "/users/tree", tokSemi)
    assert(treeAfterRoute.status === 200, "Semi-Admin post-route /users/tree failed")
    const dmDeskAfter = (treeAfterRoute.data.dmTrees || []).find(d => String(d.id) === String(dmDoc._id))
    assert(dmDeskAfter && dmDeskAfter.leadCount === 0 && dmDeskAfter.children.length === 0, "Routed DM desk should show empty (0 leads)")
    const postIds = new Set()
    walkIds(treeAfterRoute.data.tree.map(n => n))
    const collectAll = (nodes) => { for (const n of nodes || []) { postIds.add(String(n.id)); collectAll(n.children) } }
    collectAll(treeAfterRoute.data.tree)
    assert(postIds.has(String(dmChild._id)), "Routed DM user should now appear in sales /users/tree under sponsor")
    const semiNodeInTree = (treeAfterRoute.data.tree[0]?.children || []).find(k => String(k.id) === String(semiDoc._id))
    const sa2Node = (semiNodeInTree?.children || []).find(k => String(k.id) === String(sa2Doc._id))
    assert(sa2Node && (sa2Node.children || []).some(c => String(c.id) === String(sa2Child._id)), "Nested Semi-Admin subtree & its members must appear under Semi-Admin")

    const dmTreeRes = await reqJson(baseUrl, "GET", "/users/tree", sign(dmDoc))
    assert(dmTreeRes.status === 200 && dmTreeRes.data.isRoutingOnly === true && dmTreeRes.data.tree.length === 0, "DM /users/tree must return empty routing-only tree")

    const { shapeProductForRole, sanitizeOrderItemsForRole } = await mod("commission/ppcCommission.controller.js")
    const approvedProdDoc = await Product.findById(prodCreated._id).lean()
    const semiProd = shapeProductForRole(approvedProdDoc, "semi_admin", beforeSettings)
    assert(
      semiProd &&
      semiProd.ppcReward === 2 &&
      semiProd.vendorBasePrice === 400 &&
      typeof semiProd.effectiveDrpType === "string" &&
      typeof semiProd.effectiveDrpValue === "number" &&
      typeof semiProd.effectiveDrpRupees === "number",
      `shapeProductForRole(semi_admin) missing PPC/DRP/vendorBasePrice: ${JSON.stringify(semiProd)}`
    )
    const userProd = shapeProductForRole(approvedProdDoc, "user", beforeSettings)
    assert(
      userProd.ppcReward === undefined &&
      userProd.effectiveDrpRupees === undefined &&
      userProd.vendorBasePrice === undefined,
      "shapeProductForRole(user) must still hide PPC/DRP/vendorBasePrice"
    )
    const confirmedOrdDoc = await Order.findById(orderId).lean()
    const itemWithPpc = { ...(confirmedOrdDoc?.items?.[0] || {}), ppcReward: 2 }
    const semiOrdItems = sanitizeOrderItemsForRole([itemWithPpc], "semi_admin")
    const userOrdItems = sanitizeOrderItemsForRole([itemWithPpc], "user")
    assert(
      semiOrdItems?.[0]?.ppcReward === 2 &&
      typeof semiOrdItems?.[0]?.drpGross === "number" &&
      typeof semiOrdItems?.[0]?.drpNet === "number",
      "sanitizeOrderItemsForRole(semi_admin) missing PPC/DRP details"
    )
    assert(
      userOrdItems?.[0]?.ppcReward === undefined &&
      userOrdItems?.[0]?.drpNet === undefined,
      "sanitizeOrderItemsForRole(user) must still strip PPC/DRP details"
    )
    const semiOrdRes = await reqJson(baseUrl, "POST", "/orders", tokSemi, {
      customerName: "Semi Test Buyer",
      phone: "9876543210",
      address: "Prayagraj",
      termsAccepted: true,
      securityTelemetry: testTelemetry,
      items: [{ productId: prodCreated._id, qty: 1 }],
    })
    assert(semiOrdRes.status === 200 && semiOrdRes.data._id, `Semi-Admin POST /orders failed (${semiOrdRes.status})`)
    createdOrderIds.push(semiOrdRes.data._id)
    assert(
      typeof semiOrdRes.data.items?.[0]?.drpGross === "number" &&
      typeof semiOrdRes.data.items?.[0]?.drpNet === "number" &&
      typeof semiOrdRes.data.drpGrossTotal === "number" &&
      typeof semiOrdRes.data.drpNetTotal === "number",
      "Semi-Admin POST /orders response stripped DRP item/order totals"
    )

    const semiOrdersList = await reqJson(baseUrl, "GET", "/orders/admin", tokSemi)
    assert(
      semiOrdersList.status === 200 &&
      Array.isArray(semiOrdersList.data) &&
      semiOrdersList.data.some(o => String(o._id) === String(semiOrdRes.data._id)),
      `Semi-Admin GET /orders/admin failed (${semiOrdersList.status})`
    )
    const semiApproveOrd = await reqJson(baseUrl, "PUT", `/orders/admin-approve/${semiOrdRes.data._id}`, tokSemi, {
      note: "Semi-Admin confirmed",
      noteVisible: true,
    })
    assert(
      semiApproveOrd.status === 200 && semiApproveOrd.data?.order?.status === "confirmed",
      `Semi-Admin PUT /orders/admin-approve failed (${semiApproveOrd.status})`
    )
    const semiOrdAudit = await AuditLog.findOne({ refId: semiOrdRes.data._id, action: "order_confirmed" }).lean()
    assert(semiOrdAudit && semiOrdAudit.actorType === "semi_admin", "Semi-Admin order confirmation missing from AuditLog")

    const semiProfitStmt = await reqJson(baseUrl, "GET", "/api/ppc-settings/ledger", tokSemi)
    const stage5Row = (semiProfitStmt.data?.ledger || []).find(l => String(l.order?._id) === String(orderId))
    assert(
      semiProfitStmt.status === 200 &&
      semiProfitStmt.data?.isGlobalView === true &&
      semiProfitStmt.data?.user?.role === "admin" &&
      Array.isArray(semiProfitStmt.data?.ledger) &&
      semiProfitStmt.data.ledger.some(l => String(l.order?._id) === String(semiOrdRes.data._id) && Array.isArray(l.orderSplits) && l.orderSplits.length > 0) &&
      stage5Row &&
      stage5Row.isGlobalMerged === true &&
      stage5Row.vendorRupees > 0 &&
      stage5Row.memberRupees > 0 &&
      stage5Row.companyRupees > 0,
      `Semi-Admin Global Merged Profit Statement failed: ${JSON.stringify({ role: semiProfitStmt.data?.user?.role, stage5Row })}`
    )

    const companyOnlyStmt = await reqJson(baseUrl, "GET", "/api/ppc-settings/ledger?scope=company", tokSemi)
    assert(
      companyOnlyStmt.status === 200 &&
      companyOnlyStmt.data?.isGlobalView !== true &&
      (companyOnlyStmt.data?.ledger || []).every(l => l.commissionType === "company_ppc"),
      "Company-only scope ledger failed"
    )

    const semiChangeSeller = await reqJson(baseUrl, "PUT", `/orders/change-seller/${semiOrdRes.data._id}`, tokSemi, {
      newSellerId: dsReal._id,
    })
    assert(
      semiChangeSeller.status === 200 &&
      String(semiChangeSeller.data?.order?.sellerId?._id || semiChangeSeller.data?.order?.sellerId) === String(dsReal._id),
      `Semi-Admin PUT /orders/change-seller failed (${semiChangeSeller.status}): ${JSON.stringify(semiChangeSeller.data)}`
    )
    const changeSellerAudit = await AuditLog.findOne({ refId: semiOrdRes.data._id, action: "order_seller_changed" }).lean()
    assert(changeSellerAudit && changeSellerAudit.actorType === "semi_admin", "Semi-Admin change-seller missing from AuditLog")

    const [testPpcComms, royaltyStatusRes, distWalletRes] = await Promise.all([
      Commission.find({ orderId: { $in: createdOrderIds }, commissionType: { $in: ["ppc", "company_ppc"] }, status: { $ne: "rejected" } }).select("ppcCount").lean(),
      reqJson(baseUrl, "GET", "/api/royalty/status", tokSemi),
      reqJson(baseUrl, "GET", "/api/ppc-settings/distribution-wallet", tokSemi),
    ])
    const expectedTestPpc = Math.round(testPpcComms.reduce((s, c) => s + Number(c.ppcCount || 0), 0) * 100) / 100
    const royaltyTotalPpc = Number(royaltyStatusRes.data?.currentCycle?.totalCompanyPPC || 0)
    const royaltyPoolRs = Number(royaltyStatusRes.data?.currentCycle?.accumulatedPoolRupees || 0)
    const walletOpenPpc = Number(distWalletRes.data?.closing?.openCycleTotalPPC || 0)
    const walletOpenRs = Number(distWalletRes.data?.closing?.openCyclePoolRupees || 0)
    assert(
      royaltyStatusRes.status === 200 &&
      distWalletRes.status === 200 &&
      expectedTestPpc > 0 &&
      royaltyTotalPpc >= expectedTestPpc &&
      royaltyPoolRs > 0 &&
      walletOpenPpc === royaltyTotalPpc &&
      walletOpenRs === royaltyPoolRs,
      `Royalty/Distribution Wallet PPC sync mismatch: ${JSON.stringify({ expectedTestPpc, royaltyTotalPpc, royaltyPoolRs, walletOpenPpc, walletOpenRs })}`
    )

    console.log("   OK: Digital Marketing isolated in /users/tree, Semi-Admin order approval + change-seller, global profit statement, royalty/distribution-wallet PPC sync, product/invoice details & T&C telemetry verified!")

    console.log("9. Testing Unified 4-Wallet Lock/Unlock Matrix & Distributor Direct Ordering...")
    const wDist = await User.create({
      name: `EV881${ts % 100}`, fullName: "Unified Dist", email: `test_wdist_${ts}@test.local`, password: "x", role: "distributor"
    })
    const wSds = await User.create({
      name: `EV882${ts % 100}`, fullName: "Unified SuperDS", email: `test_wsds_${ts}@test.local`, password: "x", role: "super_ds", parentId: wDist._id,
      drpWallet: 100, userWalletAsSeller: 5, sellerWalletAsSeller: 5, sellerWallet: 5,
    })
    const wDs = await User.create({
      name: `EV883${ts % 100}`, fullName: "Unified DS", email: `test_wds_${ts}@test.local`, password: "x", role: "seller", parentId: wDist._id,
      drpWallet: 200, userWalletAsSeller: 5,
    })
    createdUserIds.push(wDist._id, wSds._id, wDs._id)
    const tokWDist = sign(wDist)
    const tokWSds = sign(wSds)
    const tokWDs = sign(wDs)

    // 9a. DS (seller): only DRP unlocked; DSP/DTP/DP locked
    const dsWalletRes = await reqJson(baseUrl, "GET", "/api/ppc/wallet/me", tokWDs)
    assert(
      dsWalletRes.status === 200 &&
      JSON.stringify(Object.keys(dsWalletRes.data?.wallets || {})) === JSON.stringify(["drp", "dsp", "dtp", "dp"]) &&
      dsWalletRes.data.wallets.drp.unlocked === true &&
      dsWalletRes.data.wallets.dsp.unlocked === false &&
      dsWalletRes.data.wallets.dtp.unlocked === false &&
      dsWalletRes.data.wallets.dp.unlocked === false,
      `DS 4-wallet lock matrix mismatch: ${JSON.stringify(dsWalletRes.data?.wallets)}`
    )
    const dsLockedWithdraw = await reqJson(baseUrl, "POST", "/api/withdrawals/request", tokWDs, {
      walletType: "userWalletAsSeller", amount: 2, paymentMethod: "upi", paymentDetails: "ds@upi"
    })
    assert(dsLockedWithdraw.status === 403, `Expected 403 on DS withdrawing locked DSP wallet, got ${dsLockedWithdraw.status}`)
    const dsDrpWithdraw = await reqJson(baseUrl, "POST", "/api/withdrawals/request", tokWDs, {
      walletType: "drpWallet", amount: 10, paymentMethod: "upi", paymentDetails: "ds@upi"
    })
    assert([200, 201].includes(dsDrpWithdraw.status), `Expected 200/201 on DS withdrawing unlocked DRP wallet, got ${dsDrpWithdraw.status}`)

    // 9b. Super DS with 0 downline: DRP + DSP unlocked; DTP + DP locked
    const sds0WalletRes = await reqJson(baseUrl, "GET", "/api/ppc/wallet/me", tokWSds)
    assert(
      sds0WalletRes.status === 200 &&
      sds0WalletRes.data.teamCount === 0 &&
      sds0WalletRes.data.wallets.drp.unlocked === true &&
      sds0WalletRes.data.wallets.dsp.unlocked === true &&
      sds0WalletRes.data.wallets.dtp.unlocked === false &&
      sds0WalletRes.data.wallets.dp.unlocked === false,
      `Super DS (0 team) 4-wallet matrix mismatch: ${JSON.stringify(sds0WalletRes.data?.wallets)}`
    )
    const sds0DtpWithdraw = await reqJson(baseUrl, "POST", "/api/withdrawals/request", tokWSds, {
      walletType: "sellerWalletAsSeller", amount: 2, paymentMethod: "upi", paymentDetails: "sds@upi"
    })
    assert(sds0DtpWithdraw.status === 403, `Expected 403 on Super DS (0 team) withdrawing locked DTP wallet, got ${sds0DtpWithdraw.status}`)

    // 9c. Add 1 downline member under Super DS -> DTP auto-unlocks, DP stays locked
    const wSdsChild = await User.create({
      name: `EV884${ts % 100}`, fullName: "SuperDS Team Child", email: `test_wsdschild_${ts}@test.local`, password: "x", role: "user", parentId: wSds._id
    })
    createdUserIds.push(wSdsChild._id)
    const sds1WalletRes = await reqJson(baseUrl, "GET", "/api/ppc/wallet/me", tokWSds)
    assert(
      sds1WalletRes.status === 200 &&
      sds1WalletRes.data.teamCount === 1 &&
      sds1WalletRes.data.wallets.drp.unlocked === true &&
      sds1WalletRes.data.wallets.dsp.unlocked === true &&
      sds1WalletRes.data.wallets.dtp.unlocked === true &&
      sds1WalletRes.data.wallets.dp.unlocked === false,
      `Super DS (1 team) auto-unlock DTP mismatch: ${JSON.stringify(sds1WalletRes.data?.wallets)}`
    )
    const sds1DpWithdraw = await reqJson(baseUrl, "POST", "/api/withdrawals/request", tokWSds, {
      walletType: "sellerWallet", amount: 2, paymentMethod: "upi", paymentDetails: "sds@upi"
    })
    assert(sds1DpWithdraw.status === 403, `Expected 403 on Super DS withdrawing locked DP wallet, got ${sds1DpWithdraw.status}`)
    const sds1DtpWithdraw = await reqJson(baseUrl, "POST", "/api/withdrawals/request", tokWSds, {
      walletType: "sellerWalletAsSeller", amount: 2, paymentMethod: "upi", paymentDetails: "sds@upi"
    })
    assert([200, 201].includes(sds1DtpWithdraw.status), `Expected 200/201 on Super DS (1 team) withdrawing unlocked DTP wallet, got ${sds1DtpWithdraw.status}`)

    // 9d. Distributor: all 4 wallets unlocked + no legacy keys in wallets + direct retail order earns DRP + DSP + DP
    const wDistWalletRes = await reqJson(baseUrl, "GET", "/api/ppc/wallet/me", tokWDist)
    assert(
      wDistWalletRes.status === 200 &&
      JSON.stringify(Object.keys(wDistWalletRes.data?.wallets || {})) === JSON.stringify(["drp", "dsp", "dtp", "dp"]) &&
      ["drp", "dsp", "dtp", "dp"].every(k => wDistWalletRes.data.wallets[k].unlocked === true && wDistWalletRes.data.wallets[k].withdrawable === true),
      `Distributor 4-wallet unlock matrix mismatch: ${JSON.stringify(wDistWalletRes.data?.wallets)}`
    )

    const wProd = await Product.create({
      title: `TEST UNIFIED 4W ${ts}`,
      price: 1000,
      mrp: 1200,
      ppcReward: 3,
      drpType: "percent",
      drpValue: 10,
      vendorStatus: "approved",
      isActive: true,
    })
    createdProductIds.push(wProd._id)

    const distSelfOrderRes = await reqJson(baseUrl, "POST", "/orders", tokWDist, {
      customerName: "Dist Direct Customer",
      phone: "9876543211",
      address: "Dist Direct Addr",
      termsAccepted: true,
      securityTelemetry: testTelemetry,
      items: [{ productId: wProd._id, qty: 1, sellerDiscount: 20 }],
    })
    assert(
      distSelfOrderRes.status === 200 &&
      distSelfOrderRes.data?._id &&
      distSelfOrderRes.data.drpGrossTotal === 100 &&
      distSelfOrderRes.data.drpNetTotal === 80,
      `Distributor direct self-order failed: status=${distSelfOrderRes.status} body=${JSON.stringify(distSelfOrderRes.data)}`
    )
    createdOrderIds.push(distSelfOrderRes.data._id)

    const distOrdConfirm = await reqJson(baseUrl, "PUT", `/orders/admin-approve/${distSelfOrderRes.data._id}`, tokAdmin, { note: "dist direct verify" })
    assert(distOrdConfirm.status === 200 && distOrdConfirm.data?.order?.status === "confirmed", "Admin confirm for distributor direct order failed")

    const wDistAfter = await User.findById(wDist._id).select("drpWallet userWalletAsSeller sellerWallet").lean()
    assert(
      wDistAfter.drpWallet === 80 &&
      wDistAfter.userWalletAsSeller === 3 &&
      wDistAfter.sellerWallet === 3,
      `Expected distributor direct order credits DRP=80, DSP=3, DP=3, got ${JSON.stringify(wDistAfter)}`
    )
    console.log("   OK: Unified 4-wallet lock/unlock matrix & Distributor direct ordering verified!")

    console.log("ALL INTEGRATION CHECKS PASSED!")
  } finally {
    if (createdUserIds.length) {
      await WithdrawalRequest.deleteMany({ userId: { $in: createdUserIds } })
    }
    if (createdOrderIds.length) {
      await Commission.deleteMany({ orderId: { $in: createdOrderIds } })
      await Notification.deleteMany({ orderId: { $in: createdOrderIds } })
      await AuditLog.deleteMany({ refId: { $in: createdOrderIds } })
      await Order.deleteMany({ _id: { $in: createdOrderIds } })
    }
    if (createdProductIds.length) {
      await AuditLog.deleteMany({ refId: { $in: createdProductIds } })
      await Product.deleteMany({ _id: { $in: createdProductIds } })
    }
    if (createdUserIds.length) {
      try {
        const { deleteMailboxUser } = await mod("services/mailServerClient.js")
        const createdUsers = await User.find({ _id: { $in: createdUserIds } }).select("name email").lean()
        for (const u of createdUsers) {
          if (u?.name) await deleteMailboxUser({ identifier: u.name }).catch(() => {})
          if (u?.email) await deleteMailboxUser({ identifier: u.email }).catch(() => {})
        }
      } catch {}
      await Notification.deleteMany({ userId: { $in: createdUserIds } })
      await AuditLog.deleteMany({ $or: [{ actorId: { $in: createdUserIds } }, { targetUserId: { $in: createdUserIds } }] })
      await User.deleteMany({ _id: { $in: createdUserIds } })
    }
    if (beforeAdmin?._id) {
      await User.findByIdAndUpdate(beforeAdmin._id, {
        $set: {
          companyWallet: beforeAdmin.companyWallet || 0,
          totalCompanyPPCEarned: beforeAdmin.totalCompanyPPCEarned || 0,
        }
      })
    }
    if (beforePool?._id) {
      await RoyaltyPool.findByIdAndUpdate(beforePool._id, {
        $set: {
          currentCycle: beforePool.currentCycle,
          lastDistributedAt: beforePool.lastDistributedAt ?? null,
        }
      })
    }
    server.close()
    await mongoose.disconnect()
  }
}

run().catch((err) => {
  console.error("TEST FAILED:", err)
  process.exit(1)
})
