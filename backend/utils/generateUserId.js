/**
 * generateUserId.js — NEW NAMING CONVENTION
 *
 * DISTRIBUTOR: Global counter, no parent prefix
 *   Any role creates distributor → DB001, DB002, DB003... (system-wide unique)
 *
 * SELLER: Parent distributor prefix + global DS counter
 *   DB001 creates seller → DB001/DS001
 *   DB002 creates seller → DB002/DS001  (DS counter is global, finds next unique)
 *   DB001 creates another seller → DB001/DS002
 *   DS001 creates seller → DS001's parent distributor prefix + DS00X
 *
 * USER: Parent seller full prefix + global US counter
 *   DB001/DS001 creates user → DB001/DS001/US001
 *   DB001/DS001 creates another user → DB001/DS001/US002
 *   DB001/DS002 creates user → DB001/DS002/US001
 */

// ponytail: in-process mutex + short-lived reserved set prevents ID collisions under concurrent signups; replace with MongoDB Counter doc if scaling to multiple backend replicas
const scopeLocks = new Map()
const reservedIds = new Map() // id -> expiresAtMs

const withScopeLock = async (key, fn) => {
  const prev = scopeLocks.get(key) || Promise.resolve()
  let release
  const next = new Promise(r => { release = r })
  scopeLocks.set(key, prev.then(() => next, () => next))
  await prev
  try {
    return await fn()
  } finally {
    release()
    if (scopeLocks.get(key) === next) scopeLocks.delete(key)
  }
}

const reserveNext = (prefix, usedNums, formatFn) => {
  const now = Date.now()
  for (const [k, exp] of reservedIds.entries()) {
    if (exp <= now) reservedIds.delete(k)
  }
  let n = 1
  while (true) {
    const candidate = formatFn(n)
    if (!usedNums.has(n) && !reservedIds.has(candidate)) {
      reservedIds.set(candidate, now + 30000)
      return candidate
    }
    n++
  }
}

export const generateUserId = async (role, UserModel, parentName = null) => {

  /* ── Role prefix ── */
  let prefix = ""
  if (role === "semi_admin") prefix = "SA"
  if (role === "vendor") prefix = "VN"
  if (role === "digital_marketing") prefix = "DM"
  if (role === "distributor") prefix = "DB"
  if (role === "seller") prefix = "DS"
  if (role === "super_ds") prefix = "SDS"
  if (role === "user")        prefix = "US"
  if (!prefix) throw new Error(`Unknown role: ${role}`)

  if (role === "semi_admin" || role === "vendor") {
    return withScopeLock(`${prefix}:global`, async () => {
      const nameRegex = new RegExp(`^${prefix}\\d+$`)
      const existing = await UserModel.find({
        name: { $regex: nameRegex }
      }).select("name").lean()

      const usedNums = new Set()
      existing.forEach(u => {
        const match = u.name.match(new RegExp(`^${prefix}(\\d+)$`))
        if (match) usedNums.add(parseInt(match[1], 10))
      })

      return reserveNext(prefix, usedNums, n => `${prefix}${String(n).padStart(3, "0")}`)
    })
  }

  /* =========================================
     DIGITAL MARKETING — global DM counter
     DM001, DM002, ...
  ========================================= */
  if (role === "digital_marketing") {
    return withScopeLock("DM:global", async () => {
      const existing = await UserModel.find({
        name: { $regex: /^DM\d+$/ }
      }).select("name").lean()

      const usedNums = new Set()
      existing.forEach(u => {
        const num = parseInt(u.name.replace("DM", ""), 10)
        if (!isNaN(num)) usedNums.add(num)
      })

      return reserveNext("DM", usedNums, n => `DM${String(n).padStart(3, "0")}`)
    })
  }

  /* =========================================
     DISTRIBUTOR — sirf global DB counter
     No parent prefix at all
  ========================================= */
  if (role === "distributor") {
    return withScopeLock("DB:global", async () => {
      const existing = await UserModel.find({
        name: { $regex: /^DB\d+$/ }
      }).select("name").lean()

      const usedNums = new Set()
      existing.forEach(u => {
        const num = parseInt(u.name.replace("DB", ""), 10)
        if (!isNaN(num)) usedNums.add(num)
      })

      return reserveNext("DB", usedNums, n => `DB${String(n).padStart(3, "0")}`)
    })
  }

  /* =========================================
     SELLER / SUPER DS — parent distributor prefix + DS counter
  ========================================= */
  if (role === "seller" || role === "super_ds") {
    const distPrefix = getDistributorPrefix(parentName)
    const lockKey = distPrefix ? `${prefix}:${distPrefix}` : `${prefix}:global`

    return withScopeLock(lockKey, async () => {
      const escDist = distPrefix ? distPrefix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") : ""
      const nameRegex = distPrefix
        ? new RegExp(`^${escDist}/${prefix}\\d+$`)
        : new RegExp(`^${prefix}\\d+$`)
      const extractRegex = new RegExp(`(?:^|/)${prefix}(\\d+)$`)

      const existing = await UserModel.find({
        name: { $regex: nameRegex }
      }).select("name").lean()

      const usedNums = new Set()
      existing.forEach(u => {
        const match = u.name.match(extractRegex)
        if (match) usedNums.add(parseInt(match[1], 10))
      })

      return reserveNext(prefix, usedNums, n =>
        distPrefix ? `${distPrefix}/${prefix}${String(n).padStart(3, "0")}` : `${prefix}${String(n).padStart(3, "0")}`
      )
    })
  }

  /* =========================================
     USER — parent seller full name + US counter
  ========================================= */
  if (role === "user") {
    const sellerPrefix = getSellerPrefix(parentName)
    const lockKey = sellerPrefix ? `US:${sellerPrefix}` : "US:global"

    return withScopeLock(lockKey, async () => {
      if (sellerPrefix) {
        const existing = await UserModel.find({
          name: { $regex: new RegExp(`^${sellerPrefix.replace(/\//g, "\\/")}\/US\\d+$`) }
        }).select("name").lean()

        const usedNums = new Set()
        existing.forEach(u => {
          const match = u.name.match(/US(\d+)$/)
          if (match) usedNums.add(parseInt(match[1], 10))
        })

        return reserveNext("US", usedNums, n => `${sellerPrefix}/US${String(n).padStart(3, "0")}`)
      } else {
        const existing = await UserModel.find({
          name: { $regex: /US\d+$/ }
        }).select("name").lean()

        const usedNums = new Set()
        existing.forEach(u => {
          const match = u.name.match(/US(\d+)$/)
          if (match) usedNums.add(parseInt(match[1], 10))
        })

        return reserveNext("US", usedNums, n => `US${String(n).padStart(3, "0")}`)
      }
    })
  }
}

/* =============================================
   HELPER: parentName se DB prefix nikalo
   "DB001"         → "DB001"
   "DB001/DS001"   → "DB001"
   "DB002/DS003"   → "DB002"
   null            → null
============================================= */
function getDistributorPrefix(parentName) {
  if (!parentName) return null
  const parts = parentName.split("/")
  // DB part always comes first
  const dbPart = parts.find(p => p.startsWith("DB"))
  return dbPart || null
}

/* =============================================
   HELPER: parentName se seller prefix nikalo
   "DB001/DS001"        → "DB001/DS001"
   "DB001/DS001/US001"  → "DB001/DS001"  (up to DS part)
   "DB001"              → "DB001"         (no seller, use dist)
   null                 → null
============================================= */
export const hasMatchingRoleId = (name, role) => {
  const val = String(name || "").trim()
  if (!val) return false
  if (role === "admin") return true
  if (role === "semi_admin") return /^SA\d+$/.test(val)
  if (role === "vendor") return /^VN\d+$/.test(val)
  if (role === "digital_marketing") return /^DM\d+$/.test(val)
  if (role === "distributor") return /^DB\d+$/.test(val)
  if (role === "super_ds") return /^(?:DB\d+\/)?SDS\d+$/.test(val)
  if (role === "seller") return /^(?:DB\d+\/)?DS\d+$/.test(val)
  if (role === "user") return /(?:^|\/)US\d+$/.test(val)
  return false
}

function getSellerPrefix(parentName) {
  if (!parentName) return null
  const parts = parentName.split("/")
  // Find up to and including DS / SDS part
  const dsIdx = parts.findIndex(p => p.startsWith("SDS") || p.startsWith("DS"))
  if (dsIdx !== -1) {
    return parts.slice(0, dsIdx + 1).join("/")
  }
  // No DS found — use full parentName
  return parentName
}
