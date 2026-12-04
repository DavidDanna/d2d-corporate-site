// D2D Business Connect demo API: public config, Embedded Signup capture/exchange,
// and password-protected dashboard actions (send message, templates, event log,
// and Add-customer-number under D2D's own WABA).
import { env, json, store, newKey, isAuthed, graph, generatePin, plainError } from "../lib/common.mjs";

const tenants = () => store("whatsapp-tenants");
const customers = () => store("whatsapp-customers");

async function listJSON(s, limit = 50) {
  const { blobs } = await s.list();
  const keys = blobs.map((b) => b.key).sort().reverse().slice(0, limit);
  const out = [];
  for (const key of keys) out.push({ key, ...(await s.get(key, { type: "json" })) });
  return out;
}

/** Public view of a customer record — never expose the two-step PIN. */
function publicCustomer(rec) {
  if (!rec) return null;
  const { pin, ...rest } = rec;
  return {
    ...rest,
    has_pin: Boolean(pin),
  };
}

async function getCustomer(key) {
  if (!key) return null;
  const rec = await customers().get(key, { type: "json" });
  return rec ? { key, ...rec } : null;
}

async function saveCustomer(key, rec) {
  await customers().setJSON(key, rec);
  return { key, ...rec };
}

// Resolve which token / phone number to act with:
// - "default" → D2D env token + env phone
// - "customer:<key>" → D2D env token + that customer's phone_number_id
// - otherwise a tenant (Embedded Signup client) key
async function resolveAccount(accountKey) {
  if (!accountKey || accountKey === "default") {
    return {
      kind: "default",
      token: env("WHATSAPP_TOKEN"),
      phone_number_id: env("WHATSAPP_PHONE_NUMBER_ID"),
      waba_id: env("WHATSAPP_WABA_ID"),
    };
  }
  if (String(accountKey).startsWith("customer:")) {
    const key = String(accountKey).slice("customer:".length);
    const c = await getCustomer(key);
    if (!c?.phone_number_id) return null;
    return {
      kind: "customer",
      key,
      token: env("WHATSAPP_TOKEN"),
      phone_number_id: c.phone_number_id,
      waba_id: c.waba_id || env("WHATSAPP_WABA_ID"),
      customer: c,
    };
  }
  const t = await tenants().get(accountKey, { type: "json" });
  if (!t) return null;
  return {
    kind: "tenant",
    token: t.business_token,
    phone_number_id: t.phone_number_id,
    waba_id: t.waba_id,
  };
}

function defaultCreds() {
  return {
    token: env("WHATSAPP_TOKEN"),
    waba_id: env("WHATSAPP_WABA_ID"),
  };
}

function digitsOnly(s) {
  return String(s || "").replace(/[^\d]/g, "");
}

function graphFail(r, fallback) {
  const err = r?.data?.error || {};
  return json(
    {
      error: plainError(err, fallback),
      meta_code: err.code ?? null,
      detail: err.message || null,
    },
    r?.ok ? 200 : 502,
  );
}

export default async (req) => {
  const url = new URL(req.url);
  const route = url.pathname.replace(/^\/api\/app\/?/, "");
  const method = req.method;
  let body = {};
  if (method === "POST") {
    try {
      body = await req.json();
    } catch {
      body = {};
    }
  }

  // ---------- Public routes ----------
  if (route === "public-config" && method === "GET") {
    return json({
      app_id: env("META_APP_ID"),
      config_id: env("FB_CONFIG_ID"),
      graph_version: env("GRAPH_VERSION", "v27.0"),
      es_version: env("ES_VERSION", "v4"),
      configured: Boolean(env("META_APP_ID") && env("FB_CONFIG_ID")),
    });
  }

  // Embedded Signup session info (message event) from the signup page.
  if (route === "es-session" && method === "POST") {
    const d = body?.data ?? {};
    await store("whatsapp-es-sessions").setJSON(newKey(), {
      received_at: new Date().toISOString(),
      event: body?.event,
      type: body?.type,
      data: d,
    });
    return json({ ok: true });
  }

  // Exchange the Embedded Signup code server-side, then subscribe app to the customer's WABA.
  if (route === "exchange" && method === "POST") {
    const { code, waba_id, phone_number_id, business_id } = body || {};
    if (!code) return json({ error: "Missing code" }, 400);
    if (!env("META_APP_ID") || !env("APP_SECRET"))
      return json({ error: "Server not configured (META_APP_ID / APP_SECRET)" }, 503);
    const tok = await graph("oauth/access_token", {
      query: {
        client_id: env("META_APP_ID"),
        client_secret: env("APP_SECRET"),
        code,
      },
    });
    if (!tok.ok || !tok.data.access_token)
      return json({ error: "Token exchange failed", detail: tok.data?.error?.message }, 502);
    const business_token = tok.data.access_token;
    let subscribed = null;
    if (waba_id) {
      const sub = await graph(`${waba_id}/subscribed_apps`, {
        method: "POST",
        token: business_token,
      });
      subscribed = sub.ok ? sub.data : { error: sub.data?.error?.message };
    }
    const key = waba_id || newKey();
    await tenants().setJSON(key, {
      onboarded_at: new Date().toISOString(),
      waba_id,
      phone_number_id,
      business_id,
      business_token,
      subscribed,
      registered: false,
    });
    return json({
      ok: true,
      waba_id,
      phone_number_id,
      subscribed: Boolean(subscribed && !subscribed.error),
    });
  }

  // ---------- Dashboard (password) routes ----------
  if (!isAuthed(req)) return json({ error: "Unauthorized" }, 401);

  if (route === "ping")
    return json({
      ok: true,
      default_configured: Boolean(env("WHATSAPP_TOKEN") && env("WHATSAPP_PHONE_NUMBER_ID")),
    });

  if (route === "events" && method === "GET") {
    return json({
      events: await listJSON(store("whatsapp-webhooks"), Number(url.searchParams.get("limit") || 50)),
    });
  }

  if (route === "accounts" && method === "GET") {
    const list = (await listJSON(tenants(), 200)).map(({ business_token, ...rest }) => rest);
    const cust = (await listJSON(customers(), 200)).map(publicCustomer);
    return json({
      default: {
        phone_number_id: env("WHATSAPP_PHONE_NUMBER_ID") || null,
        waba_id: env("WHATSAPP_WABA_ID") || null,
        has_token: Boolean(env("WHATSAPP_TOKEN")),
      },
      tenants: list,
      customers: cust,
      sessions: await listJSON(store("whatsapp-es-sessions"), 20),
    });
  }

  if (route === "send" && method === "POST") {
    const acct = await resolveAccount(body.account);
    if (!acct?.token || !acct?.phone_number_id)
      return json({ error: "Account missing token or phone_number_id" }, 400);
    const to = digitsOnly(body.to);
    if (!to) return json({ error: "Missing recipient" }, 400);
    let msg;
    if (body.type === "template") {
      msg = {
        messaging_product: "whatsapp",
        to,
        type: "template",
        template: {
          name: body.template_name || "hello_world",
          language: { code: body.language || "en_US" },
        },
      };
    } else {
      if (!body.text) return json({ error: "Missing text" }, 400);
      msg = {
        messaging_product: "whatsapp",
        recipient_type: "individual",
        to,
        type: "text",
        text: { body: String(body.text).slice(0, 4096) },
      };
    }
    const r = await graph(`${acct.phone_number_id}/messages`, {
      method: "POST",
      token: acct.token,
      body: msg,
    });
    await store("whatsapp-outbound").setJSON(newKey(), {
      sent_at: new Date().toISOString(),
      request: msg,
      response: r.data,
      status: r.status,
      account: body.account || "default",
    });
    if (!r.ok) return graphFail(r, "Message failed to send.");
    return json(r.data, 200);
  }

  if (route === "templates" && method === "GET") {
    const acct = await resolveAccount(url.searchParams.get("account"));
    if (!acct?.token || !acct?.waba_id)
      return json({ error: "Account missing token or waba_id" }, 400);
    const r = await graph(`${acct.waba_id}/message_templates`, {
      token: acct.token,
      query: { fields: "name,status,category,language", limit: "50" },
    });
    if (!r.ok) return graphFail(r, "Could not list templates.");
    return json(r.data, 200);
  }

  if (route === "templates" && method === "POST") {
    const acct = await resolveAccount(body.account);
    if (!acct?.token || !acct?.waba_id)
      return json({ error: "Account missing token or waba_id" }, 400);
    const name = String(body.name || "")
      .toLowerCase()
      .replace(/[^a-z0-9_]/g, "_");
    if (!name || !body.body_text) return json({ error: "Missing name or body_text" }, 400);
    const tpl = {
      name,
      language: body.language || "en_US",
      category: body.category || "UTILITY",
      components: [{ type: "BODY", text: String(body.body_text) }],
    };
    const r = await graph(`${acct.waba_id}/message_templates`, {
      method: "POST",
      token: acct.token,
      body: tpl,
    });
    if (!r.ok) return graphFail(r, "Template submit failed.");
    return json(r.data, 200);
  }

  if (route === "register" && method === "POST") {
    const acct = await resolveAccount(body.account);
    if (!acct?.token || !acct?.phone_number_id)
      return json({ error: "Account missing token or phone_number_id" }, 400);
    if (!/^\d{6}$/.test(String(body.pin || ""))) return json({ error: "PIN must be 6 digits" }, 400);
    const r = await graph(`${acct.phone_number_id}/register`, {
      method: "POST",
      token: acct.token,
      body: { messaging_product: "whatsapp", pin: String(body.pin) },
    });
    if (r.ok && body.account && body.account !== "default" && !String(body.account).startsWith("customer:")) {
      const t = await tenants().get(body.account, { type: "json" });
      if (t) await tenants().setJSON(body.account, { ...t, registered: true });
    }
    if (!r.ok) return graphFail(r, "Register failed.");
    return json(r.data, 200);
  }

  // ---------- Customer numbers under D2D's WABA (code-only onboarding) ----------
  // GET customers — list (PIN stripped)
  if (route === "customers" && method === "GET") {
    const list = (await listJSON(customers(), 200)).map(publicCustomer);
    return json({
      customers: list,
      waba_id: env("WHATSAPP_WABA_ID") || null,
      note:
        "Numbers are registered under D2D's WhatsApp account. Customer only needs to read a 6-digit code. Current WABA may be Meta's test account — real numbers usually need a production WABA.",
    });
  }

  // POST customers — Step 1: create phone number on WABA
  // Body: { business_name, cc, phone_number }
  if (route === "customers" && method === "POST") {
    const { token, waba_id } = defaultCreds();
    if (!token || !waba_id)
      return json(
        {
          error:
            "WhatsApp is not configured yet (missing token or WhatsApp account ID). Finish the Meta setup first.",
        },
        503,
      );

    const business_name = String(body.business_name || body.verified_name || "").trim();
    const cc = digitsOnly(body.cc || "1");
    let phone_number = digitsOnly(body.phone_number);
    if (!business_name)
      return json(
        {
          error:
            "Enter the customer's business display name (what people will see on WhatsApp).",
        },
        400,
      );
    if (business_name.length < 3)
      return json({ error: "Display name must be at least 3 characters." }, 400);
    if (!cc || !phone_number)
      return json({ error: "Enter country code and phone number." }, 400);
    // If operator pasted full E.164 including country code, strip leading cc.
    if (phone_number.startsWith(cc) && phone_number.length > cc.length + 6) {
      phone_number = phone_number.slice(cc.length);
    }
    if (phone_number.length < 7)
      return json({ error: "That phone number looks too short." }, 400);

    const e164 = `${cc}${phone_number}`;
    const existing = (await listJSON(customers(), 200)).find(
      (c) => c.e164 === e164 || (c.cc === cc && c.phone_number === phone_number),
    );
    if (existing) {
      return json(
        {
          error: "That number is already in your customer list.",
          customer: publicCustomer(existing),
        },
        409,
      );
    }

    const r = await graph(`${waba_id}/phone_numbers`, {
      method: "POST",
      token,
      body: { cc, phone_number, verified_name: business_name },
    });
    if (!r.ok || !r.data?.id) {
      return graphFail(
        r,
        "Meta would not add this number. Check: it is not on the WhatsApp app, and you are using a production WhatsApp account (not the Meta test account).",
      );
    }

    const key = `c_${r.data.id}`;
    const now = new Date().toISOString();
    const rec = {
      business_name,
      cc,
      phone_number,
      e164,
      phone_number_id: String(r.data.id),
      waba_id,
      status: "added",
      created_at: now,
      updated_at: now,
      last_error: null,
    };
    await saveCustomer(key, rec);
    return json({ ok: true, customer: publicCustomer({ key, ...rec }) });
  }

  // POST customers/request-code — Step 2
  // Body: { key, code_method: "SMS"|"VOICE" }
  if (route === "customers/request-code" && method === "POST") {
    const { token } = defaultCreds();
    if (!token) return json({ error: "WhatsApp token not configured." }, 503);
    const c = await getCustomer(body.key);
    if (!c?.phone_number_id) return json({ error: "Customer not found." }, 404);
    const code_method = String(body.code_method || "SMS").toUpperCase();
    if (!["SMS", "VOICE", "IVR"].includes(code_method))
      return json({ error: "Choose SMS or VOICE for how Meta sends the code." }, 400);

    const r = await graph(`${c.phone_number_id}/request_code`, {
      method: "POST",
      token,
      query: { code_method, language: body.language || "en_US" },
    });
    const now = new Date().toISOString();
    if (!r.ok) {
      const errMsg = plainError(r.data?.error, "Could not send the verification code.");
      await saveCustomer(c.key, {
        ...stripKey(c),
        status: c.status === "verified" || c.status === "registered" ? c.status : "error",
        last_error: errMsg,
        updated_at: now,
      });
      return graphFail(r, errMsg);
    }
    const updated = {
      ...stripKey(c),
      status: "code_requested",
      code_method,
      code_requested_at: now,
      updated_at: now,
      last_error: null,
    };
    await saveCustomer(c.key, updated);
    return json({
      ok: true,
      customer: publicCustomer({ key: c.key, ...updated }),
      message:
        code_method === "VOICE"
          ? "Meta will call the customer with a code. Ask them to read the 6 digits to you."
          : "Meta sent a text with a 6-digit code. Ask the customer to read it to you.",
    });
  }

  // POST customers/verify-code — Step 3
  // Body: { key, code }
  if (route === "customers/verify-code" && method === "POST") {
    const { token } = defaultCreds();
    if (!token) return json({ error: "WhatsApp token not configured." }, 503);
    const c = await getCustomer(body.key);
    if (!c?.phone_number_id) return json({ error: "Customer not found." }, 404);
    const code = digitsOnly(body.code);
    if (!/^\d{4,8}$/.test(code))
      return json({ error: "Enter the code the customer read to you (usually 6 digits)." }, 400);

    const r = await graph(`${c.phone_number_id}/verify_code`, {
      method: "POST",
      token,
      query: { code },
    });
    const now = new Date().toISOString();
    if (!r.ok) {
      const errMsg = plainError(r.data?.error, "That code did not work.");
      await saveCustomer(c.key, { ...stripKey(c), last_error: errMsg, updated_at: now });
      return graphFail(r, errMsg);
    }
    const updated = {
      ...stripKey(c),
      status: "verified",
      verified_at: now,
      updated_at: now,
      last_error: null,
    };
    await saveCustomer(c.key, updated);
    return json({ ok: true, customer: publicCustomer({ key: c.key, ...updated }) });
  }

  // POST customers/register — Step 4: register for Cloud API; generate + store PIN server-side
  // Body: { key }
  if (route === "customers/register" && method === "POST") {
    const { token } = defaultCreds();
    if (!token) return json({ error: "WhatsApp token not configured." }, 503);
    const c = await getCustomer(body.key);
    if (!c?.phone_number_id) return json({ error: "Customer not found." }, 404);

    // Reuse existing PIN if re-registering; otherwise generate one. Never return full PIN.
    const pin = c.pin && /^\d{6}$/.test(c.pin) ? c.pin : generatePin();
    const r = await graph(`${c.phone_number_id}/register`, {
      method: "POST",
      token,
      body: { messaging_product: "whatsapp", pin },
    });
    const now = new Date().toISOString();
    if (!r.ok) {
      const errMsg = plainError(r.data?.error, "Could not finish registering this number.");
      await saveCustomer(c.key, {
        ...stripKey(c),
        pin, // keep generated pin for retry
        last_error: errMsg,
        updated_at: now,
      });
      return graphFail(r, errMsg);
    }
    const updated = {
      ...stripKey(c),
      pin,
      status: "registered",
      registered_at: now,
      updated_at: now,
      last_error: null,
    };
    await saveCustomer(c.key, updated);
    return json({
      ok: true,
      customer: publicCustomer({ key: c.key, ...updated }),
      message: "Number is registered. You can now send as this customer from the Account menu.",
    });
  }

  return json({ error: "Not found" }, 404);
};

function stripKey(rec) {
  const { key, ...rest } = rec || {};
  return rest;
}

export const config = { path: "/api/app/*" };
