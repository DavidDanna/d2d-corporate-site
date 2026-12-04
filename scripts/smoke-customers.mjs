/**
 * Local smoke test for Add-customer-number route wiring.
 * Copies functions into a temp tree with a mocked @netlify/blobs; no Meta calls, no deploy.
 * Run from site root: node scripts/smoke-customers.mjs
 */
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, cpSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { createRequire } from "node:module";
import { spawnSync } from "node:child_process";

const siteRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const dir = mkdtempSync(path.join(tmpdir(), "d2d-smoke-"));

mkdirSync(path.join(dir, "netlify/functions"), { recursive: true });
mkdirSync(path.join(dir, "netlify/lib"), { recursive: true });
mkdirSync(path.join(dir, "node_modules/@netlify/blobs"), { recursive: true });

writeFileSync(
  path.join(dir, "node_modules/@netlify/blobs/package.json"),
  JSON.stringify({ name: "@netlify/blobs", type: "module", exports: "./index.mjs" }),
);
writeFileSync(
  path.join(dir, "node_modules/@netlify/blobs/index.mjs"),
  `
export function getStore({ name }) {
  if (!globalThis.__smokeStores) globalThis.__smokeStores = new Map();
  if (!globalThis.__smokeStores.has(name)) globalThis.__smokeStores.set(name, new Map());
  const m = globalThis.__smokeStores.get(name);
  return {
    async list() { return { blobs: [...m.keys()].map((key) => ({ key })) }; },
    async get(key, opts) {
      if (!m.has(key)) return null;
      const v = m.get(key);
      return opts?.type === "json" ? JSON.parse(v) : v;
    },
    async setJSON(key, val) { m.set(key, JSON.stringify(val)); },
  };
}
`,
);

writeFileSync(
  path.join(dir, "netlify/lib/common.mjs"),
  readFileSync(path.join(siteRoot, "netlify/lib/common.mjs")),
);
writeFileSync(
  path.join(dir, "netlify/functions/app-api.mjs"),
  readFileSync(path.join(siteRoot, "netlify/functions/app-api.mjs")),
);

writeFileSync(
  path.join(dir, "run.mjs"),
  `
import assert from "node:assert/strict";
import handlerMod from "./netlify/functions/app-api.mjs";
const handler = handlerMod;

process.env.DASHBOARD_PASSWORD = "smoke-test-pw";
process.env.WHATSAPP_TOKEN = "smoke-token";
process.env.WHATSAPP_WABA_ID = "1123397013908551";
process.env.WHATSAPP_PHONE_NUMBER_ID = "1367859326419865";
process.env.GRAPH_VERSION = "v27.0";

const calls = [];
globalThis.fetch = async (url, opts = {}) => {
  const u = String(url);
  const method = opts.method || "GET";
  let body = null;
  try { body = opts.body ? JSON.parse(opts.body) : null; } catch { body = opts.body; }
  calls.push({ u, method, body });
  if (u.includes("/phone_numbers") && method === "POST")
    return { ok: true, status: 200, async json() { return { id: "999888777666555" }; } };
  if (u.includes("/request_code"))
    return { ok: true, status: 200, async json() { return { success: true }; } };
  if (u.includes("/verify_code"))
    return { ok: true, status: 200, async json() { return { success: true }; } };
  if (u.includes("/register"))
    return { ok: true, status: 200, async json() { return { success: true }; } };
  return { ok: false, status: 404, async json() { return { error: { message: "unexpected " + u } }; } };
};

const pw = "smoke-test-pw";
const req = (p, { method = "GET", body, authed = true } = {}) =>
  handler(new Request("https://example.test/api/app/" + p, {
    method,
    headers: {
      "content-type": "application/json",
      ...(authed ? { "x-dashboard-password": pw } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  }));

let res = await req("customers", { authed: false });
assert.equal(res.status, 401);

res = await req("customers", {
  method: "POST",
  body: { business_name: "Fresh Produce Laurel", cc: "1", phone_number: "4435550199" },
});
assert.equal(res.status, 200, await res.clone().text());
let data = await res.json();
assert.equal(data.ok, true);
assert.equal(data.customer.phone_number_id, "999888777666555");
assert.equal(data.customer.status, "added");
assert.equal(data.customer.has_pin, false);
assert.ok(!("pin" in data.customer));
const key = data.customer.key;

res = await req("customers/request-code", { method: "POST", body: { key, code_method: "SMS" } });
assert.equal(res.status, 200, await res.clone().text());
data = await res.json();
assert.equal(data.customer.status, "code_requested");

res = await req("customers/verify-code", { method: "POST", body: { key, code: "123456" } });
assert.equal(res.status, 200, await res.clone().text());
data = await res.json();
assert.equal(data.customer.status, "verified");

res = await req("customers/register", { method: "POST", body: { key } });
assert.equal(res.status, 200, await res.clone().text());
data = await res.json();
assert.equal(data.customer.status, "registered");
assert.equal(data.customer.has_pin, true);
assert.ok(!("pin" in data.customer));

res = await req("customers");
data = await res.json();
assert.equal(data.customers.length, 1);
assert.ok(!("pin" in data.customers[0]));

res = await req("accounts");
data = await res.json();
assert.ok(data.customers.some((c) => c.key === key && c.status === "registered"));

assert.ok(calls.some((c) => c.u.includes("/1123397013908551/phone_numbers")));
assert.ok(calls.some((c) => c.u.includes("/999888777666555/request_code") && c.u.includes("SMS")));
assert.ok(calls.some((c) => c.u.includes("/999888777666555/verify_code") && c.u.includes("123456")));
const reg = calls.find((c) => c.u.includes("/999888777666555/register"));
assert.ok(reg && reg.body?.messaging_product === "whatsapp" && /^\\d{6}$/.test(reg.body.pin));

const stored = JSON.parse(globalThis.__smokeStores.get("whatsapp-customers").get(key));
assert.match(stored.pin, /^\\d{6}$/);

// plainError helper
import { plainError, generatePin } from "./netlify/lib/common.mjs";
assert.equal(generatePin().length, 6);
assert.match(plainError({ code: 136025 }), /code/i);

console.log("smoke-customers: OK");
console.log("  add → request_code → verify_code → register → list/accounts");
console.log("  PIN stored server-side only; never in API JSON");
`,
);

const r = spawnSync(process.execPath, ["run.mjs"], { cwd: dir, encoding: "utf8" });
process.stdout.write(r.stdout || "");
process.stderr.write(r.stderr || "");
rmSync(dir, { recursive: true, force: true });
rmSync(path.join(siteRoot, "scripts/smoke-loader.mjs"), { force: true });
process.exit(r.status ?? 1);
