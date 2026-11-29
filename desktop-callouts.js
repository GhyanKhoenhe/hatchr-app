// Fixed Pump.fun transport for the app's engine. Uses Electron's cookie session;
// never exports cookies to a renderer, accepts an arbitrary URL, or retries a POST.
const API = "https://frontend-api-v3.pump.fun";
const ENDPOINT = `${API}/callout/create`;
const IMAGE_ENDPOINT = `${API}/callout/image`;
const MINT = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TYPES = ["image/jpeg", "image/png", "image/webp"];
const MAX_BYTES = 15 * 1024 * 1024; // pump.fun's own limit per picture
const HEADERS = { accept: "application/json", "x-pump-platform": "web", "x-pump-source": "WEB" };

// A picture from the engine: { name, type, b64 } with a type and size pump.fun takes.
function picture(input) {
  const type = input?.type, b64 = input?.b64;
  if (!TYPES.includes(type) || typeof b64 !== "string" || !b64 || b64.length > Math.ceil(MAX_BYTES / 3) * 4 + 4 || !/^[A-Za-z0-9+/]+={0,2}$/.test(b64)) {
    throw new Error("Invalid picture");
  }
  const bytes = Buffer.from(b64, "base64");
  if (!bytes.length || bytes.length > MAX_BYTES) throw new Error("Invalid picture");
  const ext = { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp" }[type];
  const base = String(input.name || "picture").replace(/[^\w .-]/g, "").replace(/\.[a-z0-9]{1,5}$/i, "").trim().slice(0, 60) || "picture";
  return { name: `${base}.${ext}`, type, bytes };
}

// multipart/form-data written by hand: the same bytes whichever fetch Electron's session uses underneath.
function multipart(fields, file) {
  const boundary = `----hatchr${require("crypto").randomBytes(12).toString("hex")}`;
  const parts = [];
  for (const [name, value] of Object.entries(fields)) {
    parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`));
  }
  if (file) {
    parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="image"; filename="${file.name}"\r\nContent-Type: ${file.type}\r\n\r\n`));
    parts.push(file.bytes, Buffer.from("\r\n"));
  }
  parts.push(Buffer.from(`--${boundary}--\r\n`));
  return { body: Buffer.concat(parts), type: `multipart/form-data; boundary=${boundary}` };
}

async function request(session, url, init, ms) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  try {
    const response = await session.fetch(url, { credentials: "include", redirect: "error", ...init, signal: controller.signal });
    let body = null;
    try { body = await response.json(); } catch { /* The client reports an unconfirmed response. */ }
    return { status: response.status, body };
  } finally {
    clearTimeout(timer);
  }
}

// The callout itself: text only, with pictures uploaded first (mediaIds, up to 5), or with one picture as its image part.
async function postCallout(session, input) {
  const mint = input?.coinMint;
  const thesis = typeof input?.thesis === "string" ? input.thesis.trim() : "";
  if (typeof mint !== "string" || !MINT.test(mint) || !thesis || thesis.length > 2000) {
    throw new Error("Invalid callout");
  }
  const mediaIds = input.mediaIds === undefined ? null : input.mediaIds;
  if (mediaIds !== null && (!Array.isArray(mediaIds) || !mediaIds.length || mediaIds.length > 5 || !mediaIds.every(id => typeof id === "string" && UUID.test(id)) || new Set(mediaIds).size !== mediaIds.length)) {
    throw new Error("Invalid callout");
  }
  if (mediaIds && input.image) throw new Error("Invalid callout"); // pump.fun takes one kind of attachment
  const fields = { coinMint: mint, thesis, chainId: 1399811149, version: 2 };
  if (input.image) {
    const file = picture(input.image);
    const form = multipart({ ...fields, chainId: "1399811149", version: "2" }, file);
    return request(session, ENDPOINT, { method: "POST", headers: { ...HEADERS, "content-type": form.type }, body: form.body }, 60000);
  }
  return request(session, ENDPOINT, {
    method: "POST",
    headers: { ...HEADERS, "content-type": "application/json" },
    body: JSON.stringify(mediaIds ? { ...fields, mediaIds } : fields)
  }, 20000);
}

// How many pictures this coin takes (preflight.maxImages) and whether the signed-in account may call it.
async function calloutEligibility(session, mint) {
  if (typeof mint !== "string" || !MINT.test(mint)) throw new Error("Invalid coin");
  return request(session, `${API}/callout/eligibility/${mint}`, { method: "GET", headers: HEADERS }, 8000);
}

// One picture to pump.fun, which checks it at once: { mediaId, status: "clean" | "flagged" }.
async function uploadCalloutImage(session, input) {
  const form = multipart({}, picture(input));
  return request(session, IMAGE_ENDPOINT, { method: "POST", headers: { ...HEADERS, "content-type": form.type }, body: form.body }, 60000);
}

module.exports = { postCallout, calloutEligibility, uploadCalloutImage };
