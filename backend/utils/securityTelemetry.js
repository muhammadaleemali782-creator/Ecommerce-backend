// Shared backend helpers for device/location telemetry, T&C capture, and role order/seller guards

export const NON_ORDERING_ROLES = new Set(["digital_marketing", "vendor"])
export const NON_SELLING_ROLES = new Set(["digital_marketing", "vendor", "admin", "semi_admin"])

export const isNonOrderingRole = (role) => NON_ORDERING_ROLES.has(String(role || "").toLowerCase())
export const isNonSellingRole = (role) => NON_SELLING_ROLES.has(String(role || "").toLowerCase())

export const getClientIP = (req) => {
  const fwd = String(req?.headers?.["x-forwarded-for"] || "")
    .split(",")[0]
    .trim()
  const raw =
    fwd ||
    String(req?.headers?.["x-real-ip"] || "").trim() ||
    String(req?.ip || req?.socket?.remoteAddress || "").trim()
  return raw.replace(/^::ffff:/, "").slice(0, 80)
}

const isPublicIP = (ip) => {
  const s = String(ip || "").trim()
  if (!s || s === "::1" || s === "localhost" || s.startsWith("127.")) return false
  if (s.startsWith("10.") || s.startsWith("192.168.")) return false
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(s)) return false
  if (s.startsWith("fc") || s.startsWith("fd") || s.startsWith("fe80:")) return false
  return true
}

const cleanHint = (val) =>
  String(val || "")
    .replace(/^["']+|["']+$/g, "")
    .trim()

export const parseUserAgentDevice = (req) => {
  const ua = String(req?.headers?.["user-agent"] || "")
  const chModel = cleanHint(req?.headers?.["sec-ch-ua-model"])
  const chPlatform = cleanHint(req?.headers?.["sec-ch-ua-platform"])

  let platform = chPlatform || "Unknown OS"
  let model = chModel && chModel !== "K" ? chModel : ""

  if (!model) {
    if (/iPhone/i.test(ua)) {
      model = "Apple iPhone"
      platform = "iOS"
    } else if (/iPad/i.test(ua)) {
      model = "Apple iPad"
      platform = "iPadOS"
    } else {
      const androidMatch = ua.match(/Android\s*([\d.]+)?[^;)]*;\s*([^;)]+?)(?:\s+Build\/[^;)]*)?[;)]/i)
      if (androidMatch) {
        platform = androidMatch[1] ? `Android ${androidMatch[1]}` : "Android"
        const candidate = String(androidMatch[2] || "").trim()
        if (candidate && candidate !== "K" && !/^wv$/i.test(candidate)) {
          model = candidate
        }
      } else if (/Windows NT 10\.0/i.test(ua)) {
        platform = "Windows 10/11"
      } else if (/Macintosh|Mac OS X/i.test(ua)) {
        platform = "macOS"
        if (!model) model = "Mac"
      } else if (/Linux/i.test(ua)) {
        platform = "Linux"
      }
    }
  } else if (/Android/i.test(ua) && !/Android/i.test(platform)) {
    platform = "Android"
  }

  let browser = "Browser"
  if (/Edg\//i.test(ua)) browser = "Edge"
  else if (/OPR\/|Opera/i.test(ua)) browser = "Opera"
  else if (/Chrome\//i.test(ua)) browser = "Chrome"
  else if (/Firefox\//i.test(ua)) browser = "Firefox"
  else if (/Safari\//i.test(ua)) browser = "Safari"
  else if (/node|axios|undici|curl/i.test(ua)) browser = "API Client"

  const deviceLabel = model
    ? `${model} (${platform} - ${browser})`
    : `${platform} (${browser})`

  return { model, platform, browser, deviceLabel, userAgent: ua.slice(0, 300) }
}

const lookupIpGeo = async (ip) => {
  if (!isPublicIP(ip)) return null
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 1200)
  try {
    const res = await fetch(`https://ipwho.is/${encodeURIComponent(ip)}?fields=success,city,region,country,latitude,longitude`, {
      signal: controller.signal,
    })
    if (!res.ok) return null
    const data = await res.json()
    if (!data?.success) return null
    const parts = [data.city, data.region, data.country].filter(Boolean)
    const locationLabel = parts.length ? `${parts.join(", ")} (IP Approx)` : ""
    const lat = Number.isFinite(Number(data.latitude)) ? Number(data.latitude) : null
    const lng = Number.isFinite(Number(data.longitude)) ? Number(data.longitude) : null
    return { locationLabel, latitude: lat, longitude: lng }
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
}

export const extractSecurityTelemetry = async (
  req,
  { requireTerms = false, ipGeoFallback = true } = {}
) => {
  const raw = req?.body?.securityTelemetry && typeof req.body.securityTelemetry === "object"
    ? req.body.securityTelemetry
    : {}

  const termsAccepted =
    raw.termsAccepted === true ||
    req?.body?.termsAccepted === true ||
    raw.termsAccepted === "true" ||
    req?.body?.termsAccepted === "true"

  if (requireTerms && !termsAccepted) {
    return {
      error: "Terms & Conditions accept karna zaroori hai (security verification ke liye).",
      telemetry: null,
    }
  }

  const clientIP = getClientIP(req)
  const uaInfo = parseUserAgentDevice(req)

  const clientModel = cleanHint(raw.deviceModel || raw.phoneName)
  const deviceModel = (clientModel && clientModel !== "K" ? clientModel : "") || uaInfo.model
  const platform = cleanHint(raw.platform) || uaInfo.platform
  const browser = cleanHint(raw.browser) || uaInfo.browser
  const screen = cleanHint(raw.screen).slice(0, 40)

  const clientLabel = cleanHint(raw.deviceLabel)
  const deviceLabel =
    clientLabel ||
    (deviceModel ? `${deviceModel} (${platform} - ${browser})` : `${platform} (${browser})`)

  const rawLat = raw.latitude !== undefined && raw.latitude !== null && raw.latitude !== "" ? Number(raw.latitude) : null
  const rawLng = raw.longitude !== undefined && raw.longitude !== null && raw.longitude !== "" ? Number(raw.longitude) : null
  const hasValidGps =
    Number.isFinite(rawLat) &&
    Number.isFinite(rawLng) &&
    rawLat >= -90 && rawLat <= 90 &&
    rawLng >= -180 && rawLng <= 180

  let latitude = hasValidGps ? Number(rawLat.toFixed(6)) : null
  let longitude = hasValidGps ? Number(rawLng.toFixed(6)) : null
  const accuracy = Number.isFinite(Number(raw.accuracy)) ? Math.round(Number(raw.accuracy)) : null
  let locationLabel = cleanHint(raw.locationLabel).slice(0, 180)
  let permissionStatus = cleanHint(raw.permissionStatus).slice(0, 40) || (hasValidGps ? "granted" : "unavailable")
  let mapUrl = ""

  if (hasValidGps) {
    mapUrl = `https://maps.google.com/?q=${latitude},${longitude}`
    if (!locationLabel) {
      locationLabel = `GPS ${latitude.toFixed(5)}, ${longitude.toFixed(5)}`
    }
  } else if (ipGeoFallback && isPublicIP(clientIP)) {
    const geo = await lookupIpGeo(clientIP)
    if (geo) {
      if (!locationLabel && geo.locationLabel) locationLabel = geo.locationLabel
      if (geo.latitude !== null && geo.longitude !== null) {
        latitude = geo.latitude
        longitude = geo.longitude
        mapUrl = `https://maps.google.com/?q=${latitude},${longitude}`
      }
      if (permissionStatus === "unavailable" || permissionStatus === "prompt") {
        permissionStatus = "ip_fallback"
      }
    }
  }

  const parsedTermsAt = raw.termsAcceptedAt || req?.body?.termsAcceptedAt
  const termsAcceptedAt = termsAccepted
    ? (parsedTermsAt && !Number.isNaN(new Date(parsedTermsAt).getTime()) ? new Date(parsedTermsAt) : new Date())
    : null

  return {
    error: null,
    telemetry: {
      clientIP,
      deviceModel: deviceModel.slice(0, 120),
      deviceLabel: deviceLabel.slice(0, 160),
      platform: platform.slice(0, 60),
      browser: browser.slice(0, 60),
      screen,
      latitude,
      longitude,
      accuracy,
      locationLabel,
      mapUrl,
      permissionStatus,
      termsAccepted,
      termsAcceptedAt,
      userAgent: uaInfo.userAgent,
      capturedAt: new Date(),
    },
  }
}

export const buildUserTelemetrySet = (telemetry, { updateLoginDate = false } = {}) => {
  if (!telemetry) return {}
  const $set = {}
  if (telemetry.deviceLabel) $set.lastActiveDevice = telemetry.deviceLabel
  if (telemetry.clientIP) $set.lastLoginIP = telemetry.clientIP
  if (telemetry.locationLabel) $set.lastLocation = telemetry.locationLabel
  if (telemetry.mapUrl) $set.lastLocationMapUrl = telemetry.mapUrl
  if (telemetry.termsAccepted && telemetry.termsAcceptedAt) $set.termsAcceptedAt = telemetry.termsAcceptedAt
  if (updateLoginDate) $set.lastLoginDate = new Date()
  return $set
}

export const securityTelemetrySchemaFields = {
  clientIP: { type: String, default: "" },
  deviceModel: { type: String, default: "" },
  deviceLabel: { type: String, default: "" },
  platform: { type: String, default: "" },
  browser: { type: String, default: "" },
  screen: { type: String, default: "" },
  latitude: { type: Number, default: null },
  longitude: { type: Number, default: null },
  accuracy: { type: Number, default: null },
  locationLabel: { type: String, default: "" },
  mapUrl: { type: String, default: "" },
  permissionStatus: { type: String, default: "" },
  termsAccepted: { type: Boolean, default: false },
  termsAcceptedAt: { type: Date, default: null },
  capturedAt: { type: Date, default: null },
}
