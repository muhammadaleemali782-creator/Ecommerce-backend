/**
 * generateUserId.js — Unified EV ID Naming Convention
 *
 * - Admin: "Admin" (static)
 * - Semi-Admin: Global SA counter -> SA001, SA002, SA003...
 * - All other roles (Vendor, Digital Marketing, Distributor, Super DS, Seller/DS, User):
 *   Single permanent flat global EV counter -> EV001, EV002, EV003...
 *   IDs do NOT change on rank conversion or re-parenting.
 */

// ponytail: in-process mutex + short-lived reserved set prevents ID collisions under concurrent signups; replace with MongoDB Counter doc if scaling to multiple backend replicas
const scopeLocks = new Map()
const reservedIds = new Map() // id -> expiresAtMs

const EV_ROLES = new Set([
  "vendor",
  "digital_marketing",
  "distributor",
  "super_ds",
  "seller",
  "user",
])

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

const reserveNext = (usedNums, prefix) => {
  const now = Date.now()
  for (const [k, exp] of reservedIds.entries()) {
    if (exp <= now) reservedIds.delete(k)
  }
  let n = 1
  while (true) {
    const candidate = `${prefix}${String(n).padStart(3, "0")}`
    if (!usedNums.has(n) && !reservedIds.has(candidate)) {
      reservedIds.set(candidate, now + 30000)
      return candidate
    }
    n++
  }
}

const reservePrefixedId = async (prefix, UserModel) => {
  return withScopeLock(`${prefix}:global`, async () => {
    const pattern = new RegExp(`^${prefix}(\\d+)$`)
    const existing = await UserModel.find({ name: { $regex: new RegExp(`^${prefix}\\d+$`) } })
      .select("name")
      .lean()
    const usedNums = new Set()
    for (const u of existing) {
      const m = String(u.name || "").match(pattern)
      if (m) usedNums.add(parseInt(m[1], 10))
    }
    return reserveNext(usedNums, prefix)
  })
}

export const generateUserId = async (role, UserModel, _parentName = null) => {
  if (role === "semi_admin") return reservePrefixedId("SA", UserModel)
  if (!EV_ROLES.has(role)) throw new Error(`Unknown role: ${role}`)
  return reservePrefixedId("EV", UserModel)
}

export const hasMatchingRoleId = (name, role) => {
  const val = String(name || "").trim()
  if (!val) return false
  if (role === "admin") return true
  if (role === "semi_admin") return /^SA\d+$/.test(val)
  if (EV_ROLES.has(role)) return /^EV\d+$/.test(val)
  return false
}
