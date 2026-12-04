import crypto from "node:crypto";
import { getStore } from "@netlify/blobs";

export const env = (k, d = "") => (globalThis.Netlify?.env?.get(k) ?? process.env[k] ?? d);
export const GRAPH = () => `https://graph.facebook.com/${env("GRAPH_VERSION", "v27.0")}`;

export const json = (obj, status = 200, extra = {}) =>
  new Response(JSON.stringify(obj, null, 2), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...extra },
  });

export const store = (name) => getStore({ name, consistency: "strong" });

export const safeEqual = (a, b) => {
  const A = Buffer.from(String(a ?? ""));
  const B = Buffer.from(String(b ?? ""));
  return A.length === B.length && A.length > 0 && crypto.timingSafeEqual(A, B);
};

export const isAuthed = (req) => {
  const pw = env("DASHBOARD_PASSWORD");
  if (!pw) return false;
  return safeEqual(req.headers.get("x-dashboard-password"), pw);
};

export const newKey = () =>
  `${new Date().toISOString()}_${crypto.randomBytes(4).toString("hex")}`;

export async function graph(path, { method = "GET", token, body, query } = {}) {
  const url = new URL(`${GRAPH()}/${path.replace(/^\//, "")}`);
  if (query) for (const [k, v] of Object.entries(query)) url.searchParams.set(k, v);
  const res = await fetch(url, {
    method,
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(body ? { "content-type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  let data;
  try { data = await res.json(); } catch { data = { raw: await res.text() }; }
  return { ok: res.ok, status: res.status, data };
}

/** Generate a 6-digit two-step verification PIN for Cloud API registration. */
export const generatePin = () => String(crypto.randomInt(0, 1_000_000)).padStart(6, "0");

/**
 * Map Meta Graph errors (and our own) to short plain-English copy for the dashboard.
 * Never include tokens or PINs.
 */
export function plainError(err, fallback = "Something went wrong talking to WhatsApp. Try again in a minute.") {
  if (!err) return fallback;
  if (typeof err === "string") return err;
  const code = err.code ?? err.error_subcode;
  const msg = String(err.message || err.error_user_msg || "").toLowerCase();
  const raw = String(err.message || err.error_user_msg || "").trim();

  if (code === 136024 || msg.includes("already been verified") || msg.includes("already verified"))
    return "This number is already verified. Skip to Register.";
  if (code === 136025 || msg.includes("verify code"))
    return "That code did not work. Ask the customer for a fresh code, or send a new one.";
  if (code === 133005) return "The two-step PIN did not match. Contact support if this keeps happening.";
  if (code === 133015 || code === 133016) return "Too many tries on this number. Wait a few minutes, then try again.";
  if (code === 133006) return "Meta needs this number re-verified. Request a new code first.";
  if (code === 131031) return "This WhatsApp business account is locked. Check Meta Business Suite.";
  if (code === 200000 || msg.includes("cannot add phone"))
    return "Meta would not add this number to the WhatsApp account. Real customer numbers need a production WhatsApp account (not the Meta test account), and the number must not already be on WhatsApp.";
  if (msg.includes("test") && (msg.includes("phone") || msg.includes("waba") || msg.includes("account")))
    return "The current WhatsApp account looks like Meta's test account. Add a real business number in WhatsApp Manager first to create a production account, then try again.";
  if (msg.includes("permission") || code === 200)
    return "WhatsApp permission error. The system user token may be missing whatsapp_business_management, or the app needs Advanced access.";
  if (msg.includes("display name") || msg.includes("verified_name"))
    return "Display name was rejected. Use the customer's real business name (no emojis, URLs, slogans, or generic words like \"Shop\").";
  if (msg.includes("already") && msg.includes("whatsapp"))
    return "This number is still active on the WhatsApp or WhatsApp Business app. Delete it there first, wait a few minutes, then try again.";
  if (msg.includes("rate") || msg.includes("limit") || msg.includes("capped") || msg.includes("cap"))
    return "Number limit reached. Unverified businesses can register about 2 numbers; verification (or higher messaging limits) raises the cap to 20.";
  if (raw && raw.length < 180) return raw;
  return fallback;
}
