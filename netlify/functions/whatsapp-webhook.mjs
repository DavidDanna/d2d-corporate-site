// WhatsApp Cloud API webhook: GET verification handshake + POST event capture.
import crypto from "node:crypto";
import { env, json, store, newKey, safeEqual } from "../lib/common.mjs";

export default async (req) => {
  const url = new URL(req.url);

  if (req.method === "GET") {
    const mode = url.searchParams.get("hub.mode");
    const token = url.searchParams.get("hub.verify_token");
    const challenge = url.searchParams.get("hub.challenge") ?? "";
    const expected = env("VERIFY_TOKEN");
    if (mode === "subscribe" && expected && safeEqual(token, expected)) {
      return new Response(challenge, { status: 200, headers: { "content-type": "text/plain" } });
    }
    return new Response("Forbidden", { status: 403 });
  }

  if (req.method === "POST") {
    const raw = await req.text();
    const secret = env("APP_SECRET");
    let signatureValid = null;
    if (secret) {
      const sig = (req.headers.get("x-hub-signature-256") || "").replace(/^sha256=/, "");
      const mine = crypto.createHmac("sha256", secret).update(raw).digest("hex");
      signatureValid = safeEqual(sig, mine);
      if (!signatureValid) return new Response("Invalid signature", { status: 401 });
    }
    let payload;
    try { payload = JSON.parse(raw); } catch { return new Response("Bad JSON", { status: 400 }); }

    // Flatten into simple records for the dashboard.
    const records = [];
    for (const entry of payload.entry ?? []) {
      for (const change of entry.changes ?? []) {
        const v = change.value ?? {};
        for (const m of v.messages ?? []) {
          records.push({
            kind: "message", field: change.field, waba_id: entry.id,
            phone_number_id: v.metadata?.phone_number_id, from: m.from,
            name: v.contacts?.find((c) => c.wa_id === m.from)?.profile?.name,
            type: m.type, text: m.text?.body ?? m.button?.text ?? m.interactive?.button_reply?.title ?? null,
            id: m.id, timestamp: m.timestamp,
          });
        }
        for (const s of v.statuses ?? []) {
          records.push({
            kind: "status", field: change.field, waba_id: entry.id,
            phone_number_id: v.metadata?.phone_number_id, recipient: s.recipient_id,
            status: s.status, id: s.id, timestamp: s.timestamp, errors: s.errors ?? undefined,
          });
        }
        if (!(v.messages || v.statuses)) {
          records.push({ kind: "event", field: change.field, waba_id: entry.id, value: v });
        }
      }
    }
    const s = store("whatsapp-webhooks");
    await s.setJSON(newKey(), {
      received_at: new Date().toISOString(), signature_valid: signatureValid,
      object: payload.object, records, payload,
    });
    return new Response("EVENT_RECEIVED", { status: 200 });
  }

  return json({ error: "Method not allowed" }, 405);
};

export const config = { path: "/api/whatsapp/webhook" };
