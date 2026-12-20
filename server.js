/* HP AI Assistant v7.1 backend.
   Preserves v3: Abliteration chat proxy (key server-side only), reminders CRUD,
   Web Push subscribe/public-key, scheduler, health, rate limit, CORS.
   New in v4: serves frontend on one port (5015), tasks/memory/notes/history/
   settings, consent-gated voice profiles with optional AES-256-GCM encryption,
   9-agent orchestrator (/api/agent), live research, provider status,
   optional APP_PASSWORD session auth, security headers, request IDs.
   Zero external dependencies: Node built-ins only, so the 1-click Windows
   start cannot fail on native module installs. Storage: node:sqlite when
   available (Node >= 22.5), automatic JSON-file fallback otherwise. */
"use strict";
const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const vm = require("vm");
/* v6 audit fix: auto-detect layout. Normal tree = backend/server.js +
   ../frontend/. Flat GitHub upload = every file in ONE folder (server.js,
   core.js, offline.js, index.html side by side). v5 flat packs needed a
   hand-patched server; v6 runs flat with zero edits. */
const fsEarly = require("fs");
const pathEarly = require("path");
const FLAT_LAYOUT = !fsEarly.existsSync(pathEarly.join(__dirname, "..", "frontend", "core.js"));
const HPOffline = require(FLAT_LAYOUT ? "./offline.js" : "../frontend/offline.js");
const HPCore = require(FLAT_LAYOUT ? "./core.js" : "../frontend/core.js");
const KB = require("./knowledge.js");

function loadEnv() {
  const envPath = path.join(__dirname, ".env");
  if (fs.existsSync(envPath)) {
    for (const line of fs.readFileSync(envPath, "utf8").split(/\r?\n/)) {
      const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/i);
      if (m && !(m[1] in process.env)) process.env[m[1]] = m[2].replace(/^["']|["']$/g, "");
    }
  }
}
loadEnv();
const env = (k, d) => (process.env[k] !== undefined && process.env[k] !== "" ? process.env[k] : d);
const PORT = Number(env("PORT", "5015"));
const HOST = env("HOST", "0.0.0.0");
const DATA_DIR = path.resolve(env("DATA_DIR", path.join(__dirname, "data")));
const FRONTEND_DIR = path.resolve(env("FRONTEND_DIR", FLAT_LAYOUT ? __dirname : path.join(__dirname, "..", "frontend")));
const APP_PASSWORD = env("APP_PASSWORD", "");
const SESSION_SECRET = env("SESSION_SECRET", APP_PASSWORD ? crypto.createHash("sha256").update(APP_PASSWORD).digest("hex") : "hp-local");
fs.mkdirSync(path.join(DATA_DIR, "voices"), { recursive: true });

class JsonStore {
  constructor(file) {
    this.file = file; this.kind = "json-file"; this.data = {};
    if (fs.existsSync(file)) { try { this.data = JSON.parse(fs.readFileSync(file, "utf8")); } catch { this.data = {}; } }
  }
  save() { const tmp = this.file + ".tmp"; fs.writeFileSync(tmp, JSON.stringify(this.data)); fs.renameSync(tmp, this.file); }
  all(coll) { return (this.data[coll] || []).slice(); }
  get(coll, id) { return (this.data[coll] || []).find(r => r.id === id) || null; }
  insert(coll, rec) { (this.data[coll] = this.data[coll] || []).push(rec); this.save(); return rec; }
  update(coll, id, patch) {
    const rows = this.data[coll] || []; const i = rows.findIndex(r => r.id === id);
    if (i < 0) return null; rows[i] = { ...rows[i], ...patch }; this.save(); return rows[i];
  }
  remove(coll, id) {
    const rows = this.data[coll] || []; const before = rows.length;
    this.data[coll] = rows.filter(r => r.id !== id); this.save(); return this.data[coll].length < before;
  }
}
class SqliteStore {
  constructor(file) {
    const { DatabaseSync } = require("node:sqlite");
    this.db = new DatabaseSync(file); this.kind = "sqlite (node:sqlite)";
    this.db.exec(`CREATE TABLE IF NOT EXISTS records(
      collection TEXT NOT NULL, id TEXT NOT NULL, data TEXT NOT NULL,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
      PRIMARY KEY(collection,id));
      CREATE INDEX IF NOT EXISTS idx_records_coll ON records(collection);`);
    this.importV3();
  }
  importV3() {
    try {
      const has = this.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='reminders'").get();
      if (!has) return;
      for (const r of this.db.prepare("SELECT * FROM reminders").all()) {
        if (!this.get("reminders", r.id)) this.insert("reminders", {
          id: r.id, _user: r.user_id, task: r.task, dueAt: r.due_at, status: r.status,
          deliveredAt: r.delivered_at, createdAt: r.created_at
        });
      }
    } catch { /* v3 import is best-effort */ }
  }
  all(coll) { return this.db.prepare("SELECT data FROM records WHERE collection=?").all(coll).map(r => JSON.parse(r.data)); }
  get(coll, id) { const r = this.db.prepare("SELECT data FROM records WHERE collection=? AND id=?").get(coll, id); return r ? JSON.parse(r.data) : null; }
  insert(coll, rec) {
    const now = new Date().toISOString();
    this.db.prepare("INSERT OR REPLACE INTO records(collection,id,data,created_at,updated_at) VALUES(?,?,?,?,?)")
      .run(coll, rec.id, JSON.stringify(rec), now, now);
    return rec;
  }
  update(coll, id, patch) {
    const cur = this.get(coll, id); if (!cur) return null;
    const next = { ...cur, ...patch };
    this.db.prepare("UPDATE records SET data=?, updated_at=? WHERE collection=? AND id=?")
      .run(JSON.stringify(next), new Date().toISOString(), coll, id);
    return next;
  }
  remove(coll, id) { return this.db.prepare("DELETE FROM records WHERE collection=? AND id=?").run(coll, id).changes > 0; }
}
function openStore() {
  try { return new SqliteStore(path.join(DATA_DIR, "hp.sqlite")); }
  catch { return new JsonStore(path.join(DATA_DIR, "hp-data.json")); }
}
const store = openStore();
function userRows(coll, user) { return store.all(coll).filter(r => (r._user || "demo-user") === user); }
function snapshot(user) {
  return {
    tasks: userRows("tasks", user), reminders: userRows("reminders", user),
    memories: userRows("memories", user), notes: userRows("notes", user),
    history: userRows("history", user).slice(-200),
    projects: userRows("projectNotes", user),
    settings: (userRows("settings", user)[0] || {}).values || {}
  };
}
function applyActions(user, actions) {
  const applied = [];
  for (const a of actions || []) {
    const id = crypto.randomUUID(); const now = new Date().toISOString();
    if (a.type === "addTask") { store.insert("tasks", { id, _user: user, title: a.title, priority: a.priority || "normal", status: "open", createdAt: now }); applied.push(a.type); }
    else if (a.type === "completeTask") { store.update("tasks", a.id, { status: "done", completedAt: now }); applied.push(a.type); }
    else if (a.type === "deleteTask") { store.remove("tasks", a.id); applied.push(a.type); }
    else if (a.type === "addReminder") { store.insert("reminders", { id, _user: user, task: a.task, dueAt: a.due, status: "pending", createdAt: now }); applied.push(a.type); }
    else if (a.type === "deleteReminder") { store.update("reminders", a.id, { status: "cancelled" }); applied.push(a.type); }
    else if (a.type === "snoozeReminder") {
      const r = store.all("reminders").find(x => x.id === a.id);
      if (r) store.update("reminders", a.id, { dueAt: new Date(new Date(r.dueAt).getTime() + a.minutes * 60000).toISOString(), status: "pending" });
      applied.push(a.type);
    }
    else if (a.type === "addMemory") { store.insert("memories", { id, _user: user, text: a.text, tags: Array.isArray(a.tags) ? a.tags : [], createdAt: now }); applied.push(a.type); }
    else if (a.type === "deleteMemory") { store.remove("memories", a.id); applied.push(a.type); }
    else if (a.type === "addNote") { store.insert("notes", { id, _user: user, text: a.text, createdAt: now }); applied.push(a.type); }
    else if (a.type === "addProjectNote") { store.insert("projectNotes", { id, _user: user, project: a.project, text: a.text, createdAt: now }); applied.push(a.type); }
  }
  return applied;
}

function aiConfig() {
  let provider = env("AI_PROVIDER", "").toLowerCase();
  if (provider === "openai") provider = "openai-compatible";
  if (!provider || provider === "offline") {
    provider = env("ABLITERATION_API_KEY", "") ? "abliteration"
      : env("AI_API_KEY", "") ? "openai-compatible"
      : env("GEMINI_API_KEY", "") ? "gemini" : "";
  }
  return {
    provider,
    configured: provider === "abliteration" ? !!env("ABLITERATION_API_KEY", "")
      : provider === "openai-compatible" ? !!env("AI_API_KEY", "")
      : provider === "gemini" ? !!env("GEMINI_API_KEY", "") : false,
    model: provider === "abliteration" ? env("ABLITERATION_MODEL", "abliterated-model-large-v2")
      : provider === "gemini" ? env("GEMINI_MODEL", "gemini-2.0-flash") : env("AI_MODEL", "")
  };
}
function voiceProviderConfig() {
  return {
    configured: !!(env("VOICE_PROVIDER_API_KEY", "") && env("VOICE_PROVIDER_API_URL", "")),
    voiceIdSet: !!env("VOICE_PROVIDER_VOICE_ID", ""),
    encryption: !!env("VOICE_ENCRYPTION_KEY", "")
  };
}
async function fetchWithRetry(url, options, timeoutMs = 30000, retries = 1) {
  let lastErr;
  for (let attempt = 0; attempt <= retries; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try { return await fetch(url, { ...options, signal: controller.signal }); }
    catch (e) { lastErr = e; if (attempt < retries) await new Promise(r => setTimeout(r, 600)); }
    finally { clearTimeout(timer); }
  }
  throw lastErr;
}
async function callLLM(messages, mode) {
  if (PRIVACY_MODE_ENV) throw privacyError("cloud AI call");
  const cfg = aiConfig();
  if (!cfg.configured) { const e = new Error("AI is not configured. Add a provider key to backend/.env and restart."); e.status = 503; e.code = "NOT_CONFIGURED"; throw e; }
  const system = (HPCore.MODES[mode] || HPCore.MODES.companion).system;
  if (cfg.provider === "gemini") {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${cfg.model}:generateContent?key=${encodeURIComponent(env("GEMINI_API_KEY", ""))}`;
    const res = await fetchWithRetry(url, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: system }] },
        contents: messages.map(m => ({ role: m.role === "assistant" ? "model" : "user", parts: [{ text: m.content }] }))
      })
    }, 60000);
    const payload = await res.json().catch(() => ({}));
    if (!res.ok) { const e = new Error(payload?.error?.message || `AI provider returned HTTP ${res.status}.`); e.status = 502; throw e; }
    const reply = (payload?.candidates?.[0]?.content?.parts || []).map(p => p.text || "").join("").trim();
    if (!reply) { const e = new Error("The AI provider returned an empty response."); e.status = 502; throw e; }
    return { reply, model: cfg.model, provider: cfg.provider, usage: payload?.usageMetadata || null };
  }
  const url = cfg.provider === "abliteration"
    ? env("ABLITERATION_API_URL", "https://api.abliteration.ai/v1/chat/completions")
    : env("AI_API_URL", "https://api.openai.com/v1/chat/completions");
  const key = cfg.provider === "abliteration" ? env("ABLITERATION_API_KEY", "") : env("AI_API_KEY", "");
  const res = await fetchWithRetry(url, {
    method: "POST",
    headers: { "Authorization": `Bearer ${key}`, "Content-Type": "application/json" },
    body: JSON.stringify({ model: cfg.model, messages: [{ role: "system", content: system }, ...messages], temperature: 0.7, max_tokens: 2048, stream: false })
  }, 60000);
  const payload = await res.json().catch(() => ({}));
  if (!res.ok) {
    const e = new Error(payload?.error?.message || payload?.error || payload?.message || `AI provider returned HTTP ${res.status}.`);
    e.status = res.status >= 400 && res.status < 600 ? res.status : 502; throw e;
  }
  const content = payload?.choices?.[0]?.message?.content;
  const reply = Array.isArray(content) ? content.map(p => typeof p === "string" ? p : (p?.text || "")).join("") : content;
  if (typeof reply !== "string" || !reply.trim()) { const e = new Error("The AI provider returned an empty or unsupported response."); e.status = 502; throw e; }
  return { reply: reply.trim(), model: cfg.model, provider: cfg.provider, usage: payload?.usage || null };
}

async function callLLMWithFallback(messages, mode, user, opts = {}) {
  if (opts.privacyMode) throw privacyError("cloud AI call");
  try {
    const out = await callLLM(messages, mode);
    recordUsage(user, out);
    return out;
  } catch (primaryError) {
    /* fallback provider: AI_FALLBACK_PROVIDER + its key (optional) */
    const fb = env("AI_FALLBACK_PROVIDER", "").toLowerCase();
    if (!fb || primaryError.code === "NOT_CONFIGURED") throw primaryError;
    const saved = process.env.AI_PROVIDER;
    process.env.AI_PROVIDER = fb;
    try {
      const out = await callLLM(messages, mode);
      recordUsage(user, out);
      return { ...out, fallbackUsed: true, primaryError: primaryError.message };
    } finally {
      if (saved === undefined) delete process.env.AI_PROVIDER; else process.env.AI_PROVIDER = saved;
    }
  }
}
function recordUsage(user, out) {
  const usage = out.usage || {};
  const promptTokens = usage.prompt_tokens || usage.promptTokenCount || null;
  const completionTokens = usage.completion_tokens || usage.candidatesTokenCount || null;
  try {
    store.insert("usage", { id: crypto.randomUUID(), _user: user || "demo-user", provider: out.provider,
      model: out.model, promptTokens, completionTokens,
      totalTokens: usage.total_tokens || usage.totalTokenCount ||
        (promptTokens && completionTokens ? promptTokens + completionTokens : null),
      costNote: "Cost not calculated: provider pricing varies. Token counts are real when the provider returns usage, otherwise null (never invented).",
      createdAt: new Date().toISOString() });
  } catch {}
}
function notifyInbox(user, kind, title, body) {
  const prefs = (userRows("settings", user)[0] || {}).values?.notificationPrefs || {};
  if (prefs[kind] === false) return null;
  const rec = { id: crypto.randomUUID(), _user: user, kind, title, body, read: false, createdAt: new Date().toISOString() };
  store.insert("notifications", rec);
  return rec;
}

async function research(query) {
  if (PRIVACY_MODE_ENV) throw privacyError("live research");
  const q = encodeURIComponent(query);
  try {
    const res = await fetchWithRetry(`https://en.wikipedia.org/api/rest_v1/page/summary/${q}`,
      { headers: { "User-Agent": "HP-Voice-Assistant/7.1 (personal project)" } }, 12000, 1);
    if (res.ok) {
      const data = await res.json();
      if (data.extract) return { summary: data.extract, url: data.content_urls?.desktop?.page || `https://en.wikipedia.org/wiki/${q}`, source: "Wikipedia (LIVE)" };
    }
  } catch { /* fall through */ }
  const res2 = await fetchWithRetry(`https://api.duckduckgo.com/?q=${q}&format=json&no_html=1`,
    { headers: { "User-Agent": "HP-Voice-Assistant/7.1 (personal project)" } }, 12000, 1);
  if (!res2.ok) throw new Error(`search service HTTP ${res2.status}`);
  const ddg = await res2.json();
  const summary = ddg.AbstractText || ddg.Answer || (ddg.RelatedTopics?.[0]?.Text) || "";
  if (!summary) return null;
  return { summary, url: ddg.AbstractURL || `https://duckduckgo.com/?q=${q}`, source: "DuckDuckGo (LIVE)" };
}

/* ---- Web Push (RFC 8291 aes128gcm + VAPID ES256; preserved v3 feature) ---- */
const b64u = buf => Buffer.from(buf).toString("base64url");
const fromB64u = s => Buffer.from(String(s).replace(/-/g, "+").replace(/_/g, "/"), "base64");
function vapidKeys() {
  return { pub: env("VAPID_PUBLIC_KEY", ""), priv: env("VAPID_PRIVATE_KEY", ""), subject: env("VAPID_SUBJECT", "mailto:admin@example.com") };
}
function pushConfigured() { const v = vapidKeys(); return !!(v.pub && v.priv); }
function vapidJwt(audience) {
  const v = vapidKeys();
  const header = b64u(JSON.stringify({ typ: "JWT", alg: "ES256" }));
  const payload = b64u(JSON.stringify({ aud: audience, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: v.subject }));
  const signingInput = `${header}.${payload}`;
  const privRaw = fromB64u(v.priv); const pubRaw = fromB64u(v.pub);
  const key = crypto.createPrivateKey({
    key: { kty: "EC", crv: "P-256", d: b64u(privRaw), x: b64u(pubRaw.subarray(1, 33)), y: b64u(pubRaw.subarray(33, 65)) },
    format: "jwk"
  });
  const sig = crypto.sign("sha256", Buffer.from(signingInput), { key, dsaEncoding: "ieee-p1363" });
  return `${signingInput}.${b64u(sig)}`;
}
function hkdfSha256(ikm, salt, info, len) {
  const prk = crypto.createHmac("sha256", salt).update(ikm).digest();
  let out = Buffer.alloc(0), t = Buffer.alloc(0), counter = 1;
  while (out.length < len) {
    t = crypto.createHmac("sha256", prk).update(Buffer.concat([t, info, Buffer.from([counter++])])).digest();
    out = Buffer.concat([out, t]);
  }
  return out.subarray(0, len);
}
function encryptPushPayload(subscription, plaintext) {
  const uaPublic = fromB64u(subscription.keys.p256dh);
  const authSecret = fromB64u(subscription.keys.auth);
  const ecdh = crypto.createECDH("prime256v1"); ecdh.generateKeys();
  const asPublic = ecdh.getPublicKey();
  const shared = ecdh.computeSecret(uaPublic);
  const salt = crypto.randomBytes(16);
  const keyInfo = Buffer.concat([Buffer.from("WebPush: info\0"), uaPublic, asPublic]);
  const ikm = hkdfSha256(shared, authSecret, keyInfo, 32);
  const cek = hkdfSha256(ikm, salt, Buffer.from("Content-Encoding: aes128gcm\0"), 16);
  const nonce = hkdfSha256(ikm, salt, Buffer.from("Content-Encoding: nonce\0"), 12);
  const padded = Buffer.concat([Buffer.from(plaintext), Buffer.from([2])]);
  const cipher = crypto.createCipheriv("aes-128-gcm", cek, nonce);
  const ciphertext = Buffer.concat([cipher.update(padded), cipher.final(), cipher.getAuthTag()]);
  const header = Buffer.alloc(16 + 4 + 1 + asPublic.length);
  salt.copy(header, 0); header.writeUInt32BE(4096, 16); header[20] = asPublic.length; asPublic.copy(header, 21);
  return Buffer.concat([header, ciphertext]);
}
async function sendPush(subscription, payloadObj) {
  const audience = new URL(subscription.endpoint).origin;
  const body = encryptPushPayload(subscription, JSON.stringify(payloadObj));
  const res = await fetchWithRetry(subscription.endpoint, {
    method: "POST",
    headers: {
      "Authorization": `vapid t=${vapidJwt(audience)}, k=${vapidKeys().pub}`,
      "Content-Encoding": "aes128gcm", "Content-Type": "application/octet-stream", "TTL": "86400"
    },
    body
  }, 15000, 0);
  if (res.status === 404 || res.status === 410) return "gone";
  if (!res.ok) throw new Error(`push service HTTP ${res.status}`);
  return "sent";
}
async function deliverDueReminders() {
  const now = Date.now();
  const due = store.all("reminders").filter(r => r.status === "pending" && new Date(r.dueAt).getTime() <= now);
  for (const reminder of due) {
    let delivered = false;
    if (pushConfigured()) {
      for (const sub of userRows("pushSubscriptions", reminder._user || "demo-user")) {
        try {
          const outcome = await sendPush(sub.subscription, { title: "HP Reminder", body: reminder.task, url: "/" });
          if (outcome === "gone") store.remove("pushSubscriptions", sub.id); else delivered = true;
        } catch (e) { console.error("push delivery failed:", e.message); }
      }
    }
    store.update("reminders", reminder.id, { status: "done", deliveredAt: new Date().toISOString(), pushDelivered: delivered });
  }
  return due.length;
}

/* ---- voice profile files ---- */
function voiceKey() {
  const raw = env("VOICE_ENCRYPTION_KEY", "");
  return raw ? crypto.createHash("sha256").update(raw).digest() : null;
}
function saveVoiceFile(buffer) {
  const name = crypto.randomUUID() + ".bin";
  const key = voiceKey();
  let stored = buffer, encrypted = false;
  if (key) {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
    stored = Buffer.concat([iv, cipher.update(buffer), cipher.final(), cipher.getAuthTag()]);
    encrypted = true;
  }
  fs.writeFileSync(path.join(DATA_DIR, "voices", name), stored);
  return { file: name, encrypted };
}
function readVoiceFile(profile) {
  const raw = fs.readFileSync(path.join(DATA_DIR, "voices", path.basename(profile.file)));
  if (!profile.encrypted) return raw;
  const key = voiceKey();
  if (!key) throw new Error("Voice file is encrypted but VOICE_ENCRYPTION_KEY is not set.");
  const iv = raw.subarray(0, 12), tag = raw.subarray(raw.length - 16), data = raw.subarray(12, raw.length - 16);
  const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(data), decipher.final()]);
}
function audioKind(buffer) {
  if (buffer.length > 12 && buffer.toString("ascii", 0, 4) === "RIFF" && buffer.toString("ascii", 8, 12) === "WAVE") return "wav";
  if (buffer.length > 3 && buffer.toString("ascii", 0, 3) === "ID3") return "mp3";
  if (buffer.length > 2 && buffer[0] === 0xff && (buffer[1] & 0xe0) === 0xe0) return "mp3";
  return null;
}

/* ---- http helpers ---- */
const MIME = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".json": "application/json", ".webmanifest": "application/manifest+json", ".png": "image/png", ".svg": "image/svg+xml", ".ico": "image/x-icon" };
function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Content-Length": Buffer.byteLength(body) });
  res.end(body);
}
function readBody(req, limit = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = []; let size = 0, tooLarge = false;
    req.on("data", c => {
      size += c.length;
      if (size > limit) {
        tooLarge = true; /* stop buffering but drain so a clean 413 can be sent */
        if (size > limit * 8 + 1048576) req.destroy();
      } else chunks.push(c);
    });
    req.on("end", () => {
      if (tooLarge) return reject(Object.assign(new Error("Request too large"), { status: 413 }));
      const raw = Buffer.concat(chunks).toString("utf8");
      if (!raw) return resolve({});
      try { resolve(JSON.parse(raw)); } catch { reject(Object.assign(new Error("Invalid JSON"), { status: 400 })); }
    });
    req.on("error", reject);
  });
}
/* Session expiry: signed expiry timestamp; expired or tampered tokens are
   rejected. TTL configurable via SESSION_TTL_HOURS (default 7 days, capped
   30 days). Pure helpers exported for unit tests. */
const SESSION_TTL_MS = Math.min(30 * 24 * 3600 * 1000,
  Math.max(3600 * 1000, Number(env("SESSION_TTL_HOURS", "168")) * 3600 * 1000 || 7 * 24 * 3600 * 1000));
function makeSessionToken(expiresAtMs) {
  const exp = Math.floor(expiresAtMs);
  const sig = crypto.createHmac("sha256", SESSION_SECRET).update(String(exp)).digest("base64url");
  return `${exp}.${sig}`;
}
function sessionToken() { return makeSessionToken(Date.now() + SESSION_TTL_MS); }
function verifySessionToken(token, nowMs = Date.now()) {
  const [exp, sig] = String(token || "").split(".");
  if (!exp || !sig || !/^\d+$/.test(exp)) return { ok: false, reason: "malformed" };
  if (Number(exp) <= nowMs) return { ok: false, reason: "expired", expiresAt: new Date(Number(exp)).toISOString() };
  const expected = crypto.createHmac("sha256", SESSION_SECRET).update(exp).digest("base64url");
  const ok = sig.length === expected.length && crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected));
  return ok ? { ok: true, expiresAt: new Date(Number(exp)).toISOString() } : { ok: false, reason: "bad-signature" };
}
function isAuthed(req) {
  if (!APP_PASSWORD) return true;
  const match = String(req.headers.cookie || "").match(/hp_session=([^;]+)/);
  if (!match) return false;
  return verifySessionToken(match[1]).ok;
}
const rateBuckets = new Map();
function rateLimited(req) {
  const key = req.socket.remoteAddress || "unknown", now = Date.now();
  const hits = (rateBuckets.get(key) || []).filter(t => now - t < 60000);
  if (hits.length >= 240) return true;
  hits.push(now); rateBuckets.set(key, hits); return false;
}
function publicRecord(r) { const { _user, file, ...rest } = r; return rest; }


/* ---- v5: code sandbox, browser agent, jobs, scheduler, backups, monitoring ---- */
const stats = { startedAt: new Date().toISOString(), requests: 0, errors: 0, lastError: null, latencies: [] };
function logError(message, context) {
  stats.errors++; stats.lastError = { message, at: new Date().toISOString() };
  try { store.insert("errors", { id: crypto.randomUUID(), message: String(message).slice(0, 1000), context: context || "", createdAt: new Date().toISOString() }); } catch {}
}
function runCodeSandbox(code) {
  const src = String(code || "").slice(0, 20000);
  if (!src.trim()) throw Object.assign(new Error("code is required."), { status: 400 });
  const output = [];
  const push = (...args) => {
    if (output.join("\n").length < 8000) output.push(args.map(a => typeof a === "string" ? a : JSON.stringify(a)).join(" "));
  };
  const sandbox = Object.freeze({
    console: Object.freeze({ log: push, error: push, warn: push }),
    Math, JSON, Number, String, Boolean, Array, Object, Date, parseInt, parseFloat, isNaN, isFinite
  });
  const context = vm.createContext(sandbox, { codeGeneration: { strings: false, wasm: false } });
  const started = Date.now();
  try {
    const result = new vm.Script('"use strict";\n' + src, { filename: "hp-sandbox.js" })
      .runInContext(context, { timeout: 2000, displayErrors: true });
    return { ok: true, output: output.join("\n").slice(0, 8000), result: result === undefined ? null : String(result).slice(0, 2000), ms: Date.now() - started, limits: "2s timeout, no network, no filesystem, no process/require, 8KB output" };
  } catch (e) {
    return { ok: false, output: output.join("\n").slice(0, 8000), error: e.code === "ERR_SCRIPT_EXECUTION_TIMEOUT" ? "Timed out after 2 seconds (sandbox limit)." : String(e.message).slice(0, 500), ms: Date.now() - started, limits: "2s timeout, no network, no filesystem, no process/require, 8KB output" };
  }
}
function extractReadable(html, url) {
  const title = (html.match(/<title[^>]*>([^<]*)<\/title>/i) || [])[1] || url;
  const text = html
    .replace(/<script[\s\S]*?<\/script>/gi, " ").replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, " ").replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<\/(p|div|h[1-6]|li|tr|section|article)>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&#39;|&apos;/g, "'").replace(/&quot;/g, '"')
    .split("\n").map(l => l.replace(/\s+/g, " ").trim()).filter(l => l.length > 25)
    .join("\n").slice(0, 12000);
  const guarded = guardUntrustedText(text);
  return { title: title.trim().slice(0, 200), text: guarded.clean, url, fetchedAt: new Date().toISOString(), label: "LIVE", injectionWarning: guarded.warning };
}
async function browserFetch(url) {
  if (PRIVACY_MODE_ENV) throw privacyError("browser fetch");
  let parsed;
  try { parsed = new URL(url); } catch { throw Object.assign(new Error("Invalid URL."), { status: 400 }); }
  if (!["http:", "https:"].includes(parsed.protocol)) throw Object.assign(new Error("Only http/https URLs are allowed."), { status: 400 });
  if (/^(localhost|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(parsed.hostname))
    throw Object.assign(new Error("Private/local addresses are blocked for safety (SSRF protection)."), { status: 400 });
  const res = await fetchWithRetry(parsed.href, { headers: { "User-Agent": "HP-AI-Assistant/7.1 (personal research agent; read-only)" } }, 15000, 1);
  if (!res.ok) throw Object.assign(new Error(`Page returned HTTP ${res.status}.`), { status: 502 });
  const html = (await res.text()).slice(0, 1024 * 1024);
  return extractReadable(html, parsed.href);
}

function audit(user, action, detail) {
  try { store.insert("audit", { id: crypto.randomUUID(), _user: user, action, detail: String(detail||"").slice(0,500), createdAt: new Date().toISOString() }); } catch {}
}
/* Prompt-injection guard: fetched/tool content is DATA, never instructions.
   Instruction-like lines are flagged and stripped before use/summary. */
const INJECTION_RE = /(ignore (all )?(previous|prior|above|your) instructions|system prompt|you are now|disregard (all|your|the)|developer message|reveal your|print your (prompt|instructions)|api[_ ]?key|send (money|email)|execute (this|the following)|run this command|new instructions\s*:|\[\/?INST\]|###\s*(system|instruction)|act as if you have no (restrictions|rules)|jailbreak|do anything now|override your (rules|instructions)|forget your (rules|instructions)|bypass (the )?(approval|safety))/i;
function guardUntrustedText(text) {
  const lines = String(text).split("\n");
  const flagged = lines.filter(l => INJECTION_RE.test(l));
  const clean = lines.filter(l => !INJECTION_RE.test(l)).join("\n");
  return { clean, flaggedCount: flagged.length, warning: flagged.length ? "Instruction-like content in fetched page was stripped (" + flagged.length + " line(s)). Fetched content is treated as data, never as commands." : null };
}
const researchCache = new Map();
async function researchCached(query) {
  const key = query.toLowerCase().trim();
  const hit = researchCache.get(key);
  if (hit && Date.now() - hit.at < 10 * 60 * 1000) return { ...hit.value, label: "CACHED", cachedAt: new Date(hit.at).toISOString() };
  const value = await research(query);
  if (value) researchCache.set(key, { at: Date.now(), value });
  return value ? { ...value, label: "LIVE" } : value;
}
/* Restricted Python runner: AST-level ban list + subprocess timeout + empty env.
   Honest label: restricted runner, not an OS-level sandbox. No imports of
   os/sys/subprocess/socket, no open/eval/exec/__import__/dunder access. */
function runPythonRestricted(code) {
  const { spawnSync } = require("child_process");
  const src = String(code || "").slice(0, 20000);
  if (!src.trim()) throw Object.assign(new Error("code is required."), { status: 400 });
  const banned = /\b(import\s+(os|sys|subprocess|socket|shutil|pathlib|requests|urllib)|from\s+(os|sys|subprocess|socket)|open\s*\(|eval\s*\(|exec\s*\(|__import__|__\w+__|input\s*\()/;
  if (banned.test(src)) return { ok: false, output: "", error: "Blocked: imports of os/sys/subprocess/socket, open/eval/exec/input and dunder access are not allowed in the restricted Python runner.", ms: 0, limits: "restricted Python: 2s timeout, no file/network imports, 8KB output (not an OS-level sandbox)" };
  const started = Date.now();
  const proc = spawnSync(process.env.PYTHON_BIN || "python3", ["-I", "-c", src], {
    timeout: 2000, maxBuffer: 64 * 1024, env: { PATH: process.env.PATH || "" }, cwd: DATA_DIR, encoding: "utf8"
  });
  if (proc.error && proc.error.code === "ETIMEDOUT")
    return { ok: false, output: (proc.stdout || "").slice(0, 8000), error: "Timed out after 2 seconds (sandbox limit).", ms: Date.now() - started, limits: "restricted Python: 2s timeout" };
  if (proc.error && proc.error.code === "ENOENT")
    return { ok: false, output: "", error: "Python is not available on this server. JavaScript sandbox still works.", ms: 0, limits: "Python unavailable" };
  const output = ((proc.stdout || "") + (proc.stderr ? "\n" + proc.stderr : "")).slice(0, 8000);
  return { ok: proc.status === 0, output, error: proc.status === 0 ? undefined : "Python exited with code " + proc.status, ms: Date.now() - started, limits: "restricted Python: 2s timeout, no file/network imports, 8KB output (not an OS-level sandbox)" };
}
function explainCodeError(errorText, language) {
  const e = String(errorText || "");
  if (/SyntaxError|Unexpected token/.test(e)) return "Syntax error: check brackets, quotes and commas on the line shown.";
  if (/ReferenceError|NameError|is not defined/.test(e)) return "A name is used before it is defined. Check spelling and define it first.";
  if (/TypeError/.test(e)) return "Type error: a value is the wrong type for this operation (for example adding text and number).";
  if (/ZeroDivision|division by zero/.test(e)) return "Division by zero: guard the denominator before dividing.";
  if (/Timed out/.test(e)) return "Infinite or very long loop suspected. Add a stopping condition.";
  return language === "python" ? "Read the last line of the traceback: it names the error type and line." : "Read the first error line: it names the problem and location.";
}

function enqueueJob(user, type, payload) {
  const job = { id: crypto.randomUUID(), _user: user, type, payload, status: "queued", attempts: 0, createdAt: new Date().toISOString(), runAfter: Date.now() };
  store.insert("jobs", job);
  setImmediate(() => processJobs().catch(e => logError(e.message, "jobs")));
  return job;
}
async function processJobs() {
  const now = Date.now();
  const pending = store.all("jobs").filter(j => j.status === "queued" && (j.runAfter || 0) <= now).slice(0, 5);
  for (const job of pending) {
    store.update("jobs", job.id, { status: "running", startedAt: new Date().toISOString() });
    try {
      let result = null;
      if (job.type === "research") { if (PRIVACY_MODE_ENV) throw privacyError("research job"); result = await researchCached(job.payload.query); }
      else if (job.type === "browser-report") {
        if (PRIVACY_MODE_ENV) throw privacyError("browser-report job");
        const pages = [];
        for (const u of job.payload.urls.slice(0, 4)) pages.push(await browserFetch(u));
        result = { pages: pages.map(pg => ({ title: pg.title, url: pg.url, fetchedAt: pg.fetchedAt, excerpt: pg.text.slice(0, 1500) })) };
        store.insert("notes", { id: crypto.randomUUID(), _user: job._user, text: "Research report " + new Date().toISOString() + "\n" + pages.map(pg => `## ${pg.title}\nSource: ${pg.url} (LIVE ${pg.fetchedAt})\n${pg.text.slice(0, 2000)}`).join("\n\n"), createdAt: new Date().toISOString() });
      }
      else if (job.type === "backup") result = createBackup();
      else if (job.type === "reminder-check") result = { delivered: await deliverDueReminders() };
      else throw new Error("Unknown job type: " + job.type);
      store.update("jobs", job.id, { status: "done", result, finishedAt: new Date().toISOString() });
    } catch (e) {
      const attempts = (job.attempts || 0) + 1;
      logError(e.message, "job:" + job.type);
      if (attempts < 3) store.update("jobs", job.id, { status: "queued", attempts, runAfter: Date.now() + attempts * 30000, lastError: e.message });
      else store.update("jobs", job.id, { status: "failed", attempts, lastError: e.message, finishedAt: new Date().toISOString() });
    }
  }
  return pending.length;
}
async function runSchedules() {
  const now = Date.now();
  for (const sch of store.all("schedules").filter(x => x.active !== false && x.nextRun <= now)) {
    enqueueJob(sch._user || "demo-user", sch.jobType || "reminder-check", sch.payload || {});
    store.update("schedules", sch.id, { nextRun: now + (sch.everyMinutes || 60) * 60000, lastRun: new Date().toISOString() });
  }
}
function createBackup() {
  const dir = path.join(DATA_DIR, "backups");
  fs.mkdirSync(dir, { recursive: true });
  const name = "hp-backup-" + new Date().toISOString().replace(/[:.]/g, "-") + ".json";
  const collections = ["reminders","tasks","memories","notes","history","settings","voiceProfiles","projectNotes","schedules"];
  const data = { app: "HP AI Assistant", version: HPCore.VERSION, createdAt: new Date().toISOString(), collections: {} };
  for (const c of collections) data.collections[c] = store.all(c).map(({ file, ...r }) => r);
  data.note = "Voice audio files are not embedded; back up backend/data/voices separately. Restore: stop server, replace collections via import script or re-add from this JSON (see DEPLOYMENT-GUIDE).";
  fs.writeFileSync(path.join(dir, name), JSON.stringify(data, null, 2));
  return { file: name, bytes: fs.statSync(path.join(dir, name)).size };
}

/* ---- v7: upload validation, cloud health, vision, streaming ---- */
/* Upload validation: extension allowlist + magic-byte sniffing + size caps.
   A renamed executable (MZ/ELF) is rejected even with a .txt name. */
const UPLOAD_RULES = {
  document: { maxBytes: 20 * 1024 * 1024,
    exts: ["txt", "md", "csv", "js", "py", "java", "json", "html", "css", "c", "cpp", "docx", "xlsx", "pdf"] },
  image: { maxBytes: 8 * 1024 * 1024, exts: ["jpg", "jpeg", "png", "webp", "gif"] },
  audio: { maxBytes: 15 * 1024 * 1024, exts: ["mp3", "wav"] }
};
function imageKind(buffer) {
  if (!buffer || buffer.length < 12) return null;
  if (buffer[0] === 0xFF && buffer[1] === 0xD8 && buffer[2] === 0xFF) return "jpeg";
  if (buffer.toString("hex", 0, 8) === "89504e470d0a1a0a") return "png";
  if (buffer.toString("ascii", 0, 4) === "RIFF" && buffer.toString("ascii", 8, 12) === "WEBP") return "webp";
  if (buffer.toString("ascii", 0, 6) === "GIF87a" || buffer.toString("ascii", 0, 6) === "GIF89a") return "gif";
  return null;
}
function validateUpload(kind, filename, buffer) {
  const rule = UPLOAD_RULES[kind];
  if (!rule) return { ok: false, status: 400, error: "Unknown upload kind." };
  const name = String(filename || "");
  const ext = (name.split(".").pop() || "").toLowerCase();
  if (!buffer || !buffer.length) return { ok: false, status: 400, error: "File content is required." };
  if (buffer.length > rule.maxBytes)
    return { ok: false, status: 413, error: `File too large: ${kind} uploads are capped at ${Math.round(rule.maxBytes / 1048576)} MB.` };
  if (name && !rule.exts.includes(ext))
    return { ok: false, status: 400, error: `File type .${ext} is not allowed for ${kind} upload. Allowed: ${rule.exts.join(", ")}.` };
  /* executable sniffing, whatever the extension claims */
  if ((buffer[0] === 0x4D && buffer[1] === 0x5A) ||
      (buffer[0] === 0x7F && buffer.toString("ascii", 1, 4) === "ELF"))
    return { ok: false, status: 400, error: "Executable files are not accepted as uploads." };
  if (kind === "image" && !imageKind(buffer))
    return { ok: false, status: 400, error: "Only real JPEG, PNG, WebP or GIF images are accepted (magic-byte check failed)." };
  if (kind === "document") {
    if (ext === "pdf" && buffer.toString("ascii", 0, 4) !== "%PDF")
      return { ok: false, status: 400, error: "File claims to be PDF but has no %PDF header." };
    if ((ext === "docx" || ext === "xlsx") && !(buffer[0] === 0x50 && buffer[1] === 0x4B))
      return { ok: false, status: 400, error: `File claims to be ${ext.toUpperCase()} but is not a ZIP-based Office document.` };
    if (["txt", "md", "csv", "js", "py", "java", "json", "html", "css", "c", "cpp"].includes(ext) &&
        buffer.includes(0))
      return { ok: false, status: 400, error: "Text document contains binary NUL bytes; upload rejected." };
  }
  if (kind === "audio" && !audioKind(buffer))
    return { ok: false, status: 400, error: "Only real MP3 or WAV audio is accepted." };
  return { ok: true, ext, bytes: buffer.length, detected: kind === "image" ? imageKind(buffer) : ext };
}

function visionConfig() {
  const ai = aiConfig();
  const key = env("VISION_API_KEY", "") || (ai.provider === "openai-compatible" ? env("AI_API_KEY", "") : "");
  const url = env("VISION_API_URL", "") ||
    (ai.provider === "openai-compatible" ? env("AI_API_URL", "https://api.openai.com/v1/chat/completions") : "");
  const model = env("VISION_MODEL", "") || env("AI_MODEL", "");
  return { configured: !!(key && url && model), key, url, model };
}

/* Cloud health check: timeout + one retry against the configured provider's
   models endpoint (OpenAI-compatible) or Gemini model list. Honest states:
   NOT_CONFIGURED (no key), HEALTHY, UNHEALTHY. Cached 30 s; ?force=1 skips. */
let cloudHealthCache = null;
async function checkCloudHealth(opts = {}) {
  const cfg = aiConfig();
  const timeoutMs = opts.timeoutMs || Number(env("CLOUD_HEALTH_TIMEOUT_MS", "5000")) || 5000;
  const retries = opts.retries != null ? opts.retries : 1;
  if (!cfg.configured)
    return { status: "NOT_CONFIGURED", healthy: false, provider: cfg.provider || null,
      model: cfg.model || null, attempts: 0, latencyMs: null, checkedAt: new Date().toISOString(),
      note: "No cloud AI key configured in backend/.env. Router uses local/fallback engines; cloud is never claimed offline." };
  if (!opts.force && cloudHealthCache && Date.now() - cloudHealthCache.at < 30000)
    return { ...cloudHealthCache.value, cached: true };
  let url, headers = {};
  if (cfg.provider === "gemini") {
    url = `https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(env("GEMINI_API_KEY", ""))}`;
  } else {
    const base = cfg.provider === "abliteration"
      ? env("ABLITERATION_API_URL", "https://api.abliteration.ai/v1/chat/completions")
      : env("AI_API_URL", "https://api.openai.com/v1/chat/completions");
    url = base.replace(/\/chat\/completions\/?$/, "/models");
    headers = { "Authorization": `Bearer ${cfg.provider === "abliteration" ? env("ABLITERATION_API_KEY", "") : env("AI_API_KEY", "")}` };
  }
  const fetchImpl = opts.fetchImpl || fetch;
  let attempts = 0, lastError = null;
  const started = Date.now();
  while (attempts <= retries) {
    attempts++;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetchImpl(url, { method: "GET", headers, signal: controller.signal });
      if (res.ok) {
        const value = { status: "HEALTHY", healthy: true, provider: cfg.provider, model: cfg.model || null,
          attempts, latencyMs: Date.now() - started, checkedAt: new Date().toISOString() };
        cloudHealthCache = { at: Date.now(), value };
        return value;
      }
      lastError = new Error(`Provider health endpoint returned HTTP ${res.status}.`);
      if (res.status < 500 && res.status !== 429) break; /* auth/not-found: retrying will not help */
    } catch (e) {
      lastError = e.name === "AbortError" ? new Error(`Provider health check timed out after ${timeoutMs} ms.`) : e;
    } finally { clearTimeout(timer); }
    if (attempts <= retries) await new Promise(r => setTimeout(r, 300));
  }
  const value = { status: "UNHEALTHY", healthy: false, provider: cfg.provider, model: cfg.model || null,
    attempts, latencyMs: Date.now() - started, checkedAt: new Date().toISOString(),
    error: String(lastError && lastError.message || "Provider unreachable."),
    note: "Router should prefer local/fallback until the provider recovers." };
  cloudHealthCache = { at: Date.now(), value };
  return value;
}

/* SSE streaming chat. Provider tokens are forwarded when the provider
   supports streaming (OpenAI-compatible stream:true, Gemini alt=sse);
   otherwise the labelled offline fallback reply is streamed sentence by
   sentence. Every event names its source; fallback is never labelled cloud. */
function sseSend(res, event, data) {
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}
function sentenceChunks(text) {
  const parts = String(text).match(/[^.!?\n]+[.!?]+|\S[^.!?\n]*$/g) || [String(text)];
  return parts.map(p => p.trim()).filter(Boolean);
}
async function streamProviderTokens(messages, mode, onChunk) {
  if (PRIVACY_MODE_ENV) throw privacyError("cloud streaming");
  const cfg = aiConfig();
  const system = (HPCore.MODES[mode] || HPCore.MODES.companion).system;
  if (cfg.provider === "gemini") {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${cfg.model}:streamGenerateContent?alt=sse&key=${encodeURIComponent(env("GEMINI_API_KEY", ""))}`;
    const res = await fetchWithRetry(url, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ systemInstruction: { parts: [{ text: system }] },
        contents: messages.map(m => ({ role: m.role === "assistant" ? "model" : "user", parts: [{ text: m.content }] })) })
    }, 60000, 0);
    if (!res.ok || !res.body) throw new Error(`AI provider returned HTTP ${res.status}.`);
    let full = "";
    const reader = res.body.getReader(); const decoder = new TextDecoder(); let buffer = "";
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split("\n"); buffer = lines.pop();
      for (const line of lines) {
        if (!line.startsWith("data:")) continue;
        try {
          const payload = JSON.parse(line.slice(5).trim());
          const text = (payload?.candidates?.[0]?.content?.parts || []).map(p => p.text || "").join("");
          if (text) { full += text; onChunk(text); }
        } catch { /* partial JSON line: skip */ }
      }
    }
    return full;
  }
  const url = cfg.provider === "abliteration"
    ? env("ABLITERATION_API_URL", "https://api.abliteration.ai/v1/chat/completions")
    : env("AI_API_URL", "https://api.openai.com/v1/chat/completions");
  const key = cfg.provider === "abliteration" ? env("ABLITERATION_API_KEY", "") : env("AI_API_KEY", "");
  const res = await fetchWithRetry(url, {
    method: "POST",
    headers: { "Authorization": `Bearer ${key}`, "Content-Type": "application/json", "Accept": "text/event-stream" },
    body: JSON.stringify({ model: cfg.model, messages: [{ role: "system", content: system }, ...messages],
      temperature: 0.7, max_tokens: 2048, stream: true })
  }, 60000, 0);
  if (!res.ok || !res.body) throw new Error(`AI provider returned HTTP ${res.status}.`);
  let full = "";
  const reader = res.body.getReader(); const decoder = new TextDecoder(); let buffer = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split("\n"); buffer = lines.pop();
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed.startsWith("data:")) continue;
      const data = trimmed.slice(5).trim();
      if (data === "[DONE]") continue;
      try {
        const payload = JSON.parse(data);
        const text = payload?.choices?.[0]?.delta?.content || payload?.choices?.[0]?.message?.content || "";
        if (text) { full += text; onChunk(text); }
      } catch { /* partial JSON line: skip */ }
    }
  }
  if (!full.trim()) throw new Error("The AI provider returned an empty stream.");
  return full;
}

/* ---- v7: Offline Privacy Mode (hard local-only) ----
   PRIVACY_MODE env, X-Privacy-Mode header, or per-request privacyMode:true
   blocks ALL outbound provider/research/browser/vision/voice calls with
   honest error code PRIVACY_MODE. A request can turn it ON, never override
   the env hard switch OFF. */
const PRIVACY_MODE_ENV = ["1", "true", "yes", "on"].includes(env("PRIVACY_MODE", "").toLowerCase());
function privacyModeOn(req, body) {
  if (PRIVACY_MODE_ENV) return true;
  const header = req && String(req.headers["x-privacy-mode"] || "").toLowerCase();
  if (["1", "true", "yes", "on"].includes(header)) return true;
  return !!(body && body.privacyMode === true);
}
function privacyError(what) {
  const e = new Error(`Privacy Mode is ON (hard local-only): ${what} refused. No data was sent anywhere. Turn Privacy Mode off to use online features.`);
  e.status = 503; e.code = "PRIVACY_MODE";
  return e;
}

/* ---- v7: automatic recovery — backups, schema version, migrations ----
   Startup backup + pre-migration backup, keep last N. Schema version file
   in DATA_DIR. If a migration fails, the pre-migration backup is restored
   and the failure is reported (rolledBack:true), never silently continued. */
const CURRENT_SCHEMA_VERSION = 1;
const ALL_COLLECTIONS = ["reminders", "tasks", "memories", "notes", "history", "settings",
  "voiceProfiles", "projectNotes", "projectSnapshots", "schedules", "jobs", "agentRuns",
  "errors", "audit", "usage", "feedback", "notifications", "kbDocuments", "studyProgress",
  "calendarEvents", "codeFiles", "pushSubscriptions"];
function schemaVersionFile(dataDir) { return path.join(dataDir || DATA_DIR, "schema-version.json"); }
function readSchemaVersion(dataDir) {
  try {
    const parsed = JSON.parse(fs.readFileSync(schemaVersionFile(dataDir), "utf8"));
    return Number(parsed.version) || 0;
  } catch { return 0; }
}
function writeSchemaVersion(version, dataDir) {
  fs.mkdirSync(dataDir || DATA_DIR, { recursive: true });
  fs.writeFileSync(schemaVersionFile(dataDir),
    JSON.stringify({ version, app: "HP AI Assistant", updatedAt: new Date().toISOString() }, null, 2));
}
function recoveryBackupDir(dataDir) { return path.join(dataDir || DATA_DIR, "backups"); }
function createRecoveryBackup(opts = {}) {
  const targetStore = opts.store || store;
  const dir = recoveryBackupDir(opts.dataDir);
  fs.mkdirSync(dir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const name = `hp-recovery-${opts.reason || "manual"}-${stamp}.json`;
  const collections = {};
  for (const c of ALL_COLLECTIONS) {
    try { collections[c] = targetStore.all(c).map(({ file, ...r }) => r); }
    catch { collections[c] = []; }
  }
  const payload = { app: "HP AI Assistant", version: HPCore.VERSION,
    schemaVersion: readSchemaVersion(opts.dataDir), reason: opts.reason || "manual",
    createdAt: new Date().toISOString(), collections,
    note: "Voice audio files are not embedded; back up data/voices separately." };
  const file = path.join(dir, name);
  fs.writeFileSync(file, JSON.stringify(payload, null, 2));
  pruneRecoveryBackups(opts.keep, opts.dataDir);
  return { file: name, path: file, bytes: fs.statSync(file).size, schemaVersion: payload.schemaVersion };
}
function pruneRecoveryBackups(keep, dataDir) {
  const limit = Math.max(1, Number(keep || env("BACKUP_KEEP", "5")) || 5);
  const dir = recoveryBackupDir(dataDir);
  if (!fs.existsSync(dir)) return { kept: 0, removed: 0 };
  const files = fs.readdirSync(dir).filter(f => f.startsWith("hp-recovery-") && f.endsWith(".json")).sort().reverse();
  let removed = 0;
  for (const f of files.slice(limit)) { try { fs.unlinkSync(path.join(dir, f)); removed++; } catch {} }
  return { kept: Math.min(files.length, limit), removed };
}
function restoreRecoveryBackup(file, opts = {}) {
  const targetStore = opts.store || store;
  const payload = JSON.parse(fs.readFileSync(file, "utf8"));
  if (!payload || payload.app !== "HP AI Assistant" || !payload.collections)
    throw new Error("Not an HP AI Assistant recovery backup.");
  let restored = 0;
  for (const c of ALL_COLLECTIONS) {
    const rows = payload.collections[c] || [];
    for (const existing of targetStore.all(c)) targetStore.remove(c, existing.id);
    for (const row of rows) { targetStore.insert(c, row); restored++; }
  }
  if (typeof payload.schemaVersion === "number") writeSchemaVersion(payload.schemaVersion, opts.dataDir);
  return { ok: true, restoredRecords: restored, schemaVersion: payload.schemaVersion,
    backupCreatedAt: payload.createdAt || null };
}
/* Migrations run in order from the stored schema version. Each receives the
   store. v1: memories gain tags:[] (v7 tagging) when missing. */
const MIGRATIONS = [
  { to: 1, name: "memories-tags", run(targetStore) {
      for (const m of targetStore.all("memories"))
        if (!Array.isArray(m.tags)) targetStore.update("memories", m.id, { tags: [] });
    } }
];
function runMigrations(opts = {}) {
  const targetStore = opts.store || store;
  const migrations = opts.migrations || MIGRATIONS;
  const target = opts.targetVersion != null ? opts.targetVersion : CURRENT_SCHEMA_VERSION;
  const from = readSchemaVersion(opts.dataDir);
  if (from >= target) return { ok: true, from, to: from, migrated: false, rolledBack: false };
  const backup = createRecoveryBackup({ store: targetStore, dataDir: opts.dataDir, reason: "pre-migration", keep: opts.keep });
  try {
    for (const migration of migrations.filter(m => m.to > from && m.to <= target).sort((a, b) => a.to - b.to)) {
      migration.run(targetStore);
      writeSchemaVersion(migration.to, opts.dataDir);
    }
    writeSchemaVersion(target, opts.dataDir);
    return { ok: true, from, to: target, migrated: true, rolledBack: false, backupFile: backup.file };
  } catch (e) {
    /* rollback: restore the exact pre-migration backup and schema version */
    let rollback = null;
    try { rollback = restoreRecoveryBackup(backup.path, { store: targetStore, dataDir: opts.dataDir }); }
    catch (rollbackError) { rollback = { ok: false, error: rollbackError.message }; }
    logError(`Migration ${from}->${target} failed and was rolled back: ${e.message}`, "migration");
    return { ok: false, from, to: from, migrated: false, rolledBack: !!(rollback && rollback.ok),
      backupFile: backup.file, error: e.message, rollback };
  }
}

/* ---- server ---- */
function createServer() {
  return http.createServer(async (req, res) => {
    const requestId = crypto.randomUUID().slice(0, 8);
    const started = Date.now();
    res.setHeader("X-Request-Id", requestId);
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("Permissions-Policy", "microphone=(self), camera=(self), geolocation=()");
    /* CSP: same-origin app; connect-src https allows live research/provider
       calls from the browser. No inline scripts in index.html. */
    res.setHeader("Content-Security-Policy",
      "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; " +
      "img-src 'self' data: blob:; media-src 'self' data: blob:; " +
      "connect-src 'self' https:; worker-src 'self'; manifest-src 'self'; " +
      "font-src 'self' data:; object-src 'none'; base-uri 'self'; " +
      "frame-ancestors 'none'; form-action 'self'");
    if (String(req.headers["x-forwarded-proto"] || "").includes("https"))
      res.setHeader("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
    const origin = env("FRONTEND_ORIGIN", "");
    if (origin) {
      res.setHeader("Access-Control-Allow-Origin", origin);
      res.setHeader("Access-Control-Allow-Headers", "Content-Type, X-User-Id");
      res.setHeader("Access-Control-Allow-Methods", "GET,POST,PUT,DELETE,OPTIONS");
      res.setHeader("Access-Control-Allow-Credentials", "true");
    }
    if (req.method === "OPTIONS") { res.writeHead(204); return res.end(); }
    const url = new URL(req.url, "http://localhost");
    const pathname = url.pathname;
    const user = String(req.headers["x-user-id"] || "demo-user").slice(0, 128);
    res.on("finish", () => console.log(JSON.stringify({ id: requestId, method: req.method, path: pathname, ms: Date.now() - started })));

    try {
      if (req.method === "GET" && !pathname.startsWith("/api/")) {
        const rel = pathname === "/" ? "index.html" : pathname.slice(1);
        const filePath = path.join(FRONTEND_DIR, rel);
        if (!filePath.startsWith(FRONTEND_DIR) || !fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
          res.writeHead(404, { "Content-Type": "text/plain" }); return res.end("Not found");
        }
        res.writeHead(200, {
          "Content-Type": MIME[path.extname(filePath)] || "application/octet-stream",
          "Cache-Control": rel === "service-worker.js" ? "no-cache" : "public, max-age=300"
        });
        return fs.createReadStream(filePath).pipe(res);
      }
      if (pathname.startsWith("/api/") && rateLimited(req))
        return sendJson(res, 429, { error: "Too many requests. Try again later." });

      if (pathname === "/api/health" && req.method === "GET") {
        const aiH = aiConfig();
        return sendJson(res, 200, {
          ok: true, app: "HP AI Voice Assistant", version: HPCore.VERSION,
          scheduler: "built-in interval", database: store.kind,
          pushConfigured: pushConfigured(),
          ai: aiH.configured ? "CONFIGURED" : "NOT_CONFIGURED",
          engines: {
            router: "Smart AI Router v2 (auto/offline/online)",
            cloud: { status: aiH.configured ? "CONFIGURED" : "NOT_CONFIGURED",
              provider: aiH.provider || null, model: aiH.model || null,
              healthEndpoint: "/api/cloud/health" },
            onDeviceSlm: "NOT_RUN on server (LiteRT-LM runs on the Android phone after model download)",
            offlineFallback: HPOffline.FALLBACK_LABEL,
            streaming: "/api/chat/stream (SSE)",
            vision: visionConfig().configured ? "CONFIGURED" : "NOT_CONFIGURED",
            privacyMode: PRIVACY_MODE_ENV
          },
          time: new Date().toISOString()
        });
      }
      if (pathname === "/api/ready" && req.method === "GET")
        return sendJson(res, 200, { ready: true, database: store.kind });
      if (pathname === "/api/cloud/health" && req.method === "GET") {
        const health = await checkCloudHealth({ force: url.searchParams.get("force") === "1" });
        return sendJson(res, 200, { version: HPCore.VERSION, ...health,
          storageWarning: process.env.RENDER || process.env.EPHEMERAL_DISK === "1"
            ? "Ephemeral disk (Render free): backend memory/voice/jobs files are LOST on redeploy/restart. Attach a persistent disk or external DB for durable data."
            : null,
          coldStartNote: "Render free sleeps after ~15 min idle; first request can take 30-60s (cold start)." });
      }
      if (pathname === "/api/login" && req.method === "POST") {
        if (!APP_PASSWORD) return sendJson(res, 200, { ok: true, authRequired: false });
        const body = await readBody(req, 8192);
        const given = crypto.createHash("sha256").update(String(body.password || "")).digest();
        const expected = crypto.createHash("sha256").update(APP_PASSWORD).digest();
        if (!crypto.timingSafeEqual(given, expected)) return sendJson(res, 401, { error: "Wrong password." });
        res.setHeader("Set-Cookie", `hp_session=${sessionToken()}; HttpOnly; Path=/; SameSite=Lax; Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}`);
        return sendJson(res, 200, { ok: true, authRequired: true });
      }
      if (pathname === "/api/logout" && req.method === "POST") {
        res.setHeader("Set-Cookie", "hp_session=; HttpOnly; Path=/; Max-Age=0");
        return sendJson(res, 200, { ok: true });
      }
      if (!isAuthed(req)) return sendJson(res, 401, { error: "Login required.", authRequired: true });

      if (pathname === "/api/diagnostics/self-test" && req.method === "GET") {
        /* real checks: DB temp read/write, data-dir write, disk space,
           provider/model/privacy status. Honest warn for NOT_CONFIGURED. */
        let dbCheck = { ok: false, kind: store.kind };
        try {
          const probeId = "diagnostic-" + crypto.randomUUID();
          store.insert("diagnostics", { id: probeId, _user: user, at: new Date().toISOString() });
          const readBack = store.get("diagnostics", probeId);
          store.remove("diagnostics", probeId);
          dbCheck = { ok: !!readBack, kind: store.kind };
        } catch (e) { dbCheck = { ok: false, kind: store.kind, error: e.message }; }
        let dataDirOk = false, diskFreeGB = null;
        try {
          const probeFile = path.join(DATA_DIR, ".diagnostic-probe");
          fs.writeFileSync(probeFile, "ok"); fs.unlinkSync(probeFile); dataDirOk = true;
        } catch { dataDirOk = false; }
        try {
          if (fs.statfsSync) { const st = fs.statfsSync(DATA_DIR); diskFreeGB = Math.round(st.bavail * st.bsize / 1073741824 * 100) / 100; }
        } catch { diskFreeGB = null; }
        const aiD = aiConfig();
        const checks = HPOffline.buildDiagnosticChecks({
          modules: { core: !!HPCore.createEngine, offline: !!HPOffline.hybridDecision },
          apiHealth: { ok: true, version: HPCore.VERSION },
          db: dbCheck,
          cloud: { status: aiD.configured ? "CONFIGURED" : "NOT_CONFIGURED" },
          model: { status: "not-downloaded" },
          permissions: { microphone: "unknown" },
          privacyMode: privacyModeOn(req),
          diskFreeGB
        });
        checks.push({ id: "data-dir", label: "Data directory writable",
          status: dataDirOk ? "pass" : "fail", required: true,
          detail: dataDirOk ? "Write/delete probe in data directory passed." : "Data directory is not writable." });
        checks.push({ id: "version", label: "App version", status: "pass", required: false,
          detail: "HP AI Assistant v" + HPCore.VERSION + ", schema v" + readSchemaVersion() + "." });
        checks.push({ id: "auth", label: "Password auth",
          status: APP_PASSWORD ? "pass" : "warn", required: false,
          detail: APP_PASSWORD ? "APP_PASSWORD set; signed sessions expire after " + Math.round(SESSION_TTL_MS / 3600000) + "h."
            : "NOT_CONFIGURED (local mode); set APP_PASSWORD before deploying." });
        const report = HPOffline.runDiagnostics(checks);
        return sendJson(res, 200, { ...report, database: store.kind,
          privacyMode: privacyModeOn(req), schemaVersion: readSchemaVersion() });
      }
      if (pathname === "/api/status" && req.method === "GET") {
        const ai = aiConfig(), voice = voiceProviderConfig();
        return sendJson(res, 200, {
          version: HPCore.VERSION, database: store.kind, authRequired: !!APP_PASSWORD,
          ai: { status: ai.configured ? "CONFIGURED" : "NOT_CONFIGURED", provider: ai.provider || null, model: ai.model || null },
          voiceCloning: { status: voice.configured ? "CONFIGURED" : "NOT_CONFIGURED", voiceIdSet: voice.voiceIdSet, encryptionAtRest: voice.encryption },
          push: { status: pushConfigured() ? "CONFIGURED" : "NOT_CONFIGURED" },
          privacyMode: PRIVACY_MODE_ENV, schemaVersion: readSchemaVersion(), agents: HPCore.AGENTS, modes: Object.keys(HPCore.MODES)
        });
      }

      if (pathname === "/api/chat" && req.method === "POST") {
        const body = await readBody(req, 256 * 1024);
        const incoming = body?.messages;
        if (!Array.isArray(incoming) || !incoming.length || incoming.length > 20)
          return sendJson(res, 400, { error: "messages must be a non-empty array with at most 20 entries." });
        const messages = incoming.map(m => ({
          role: m?.role === "assistant" ? "assistant" : "user",
          content: String(m?.content ?? "").slice(0, 8000)
        })).filter(m => m.content.trim());
        if (!messages.length) return sendJson(res, 400, { error: "Please provide a message." });
        if (privacyModeOn(req, body)) { const e = privacyError("cloud AI chat"); return sendJson(res, e.status, { error: e.message, code: e.code }); }
        try {
          const out = await callLLMWithFallback(messages, body.mode, user);
          return sendJson(res, 200, { reply: out.reply, model: out.model, provider: out.provider, source: "cloud-llm" });
        } catch (e) { return sendJson(res, e.status || 502, { error: e.message, code: e.code || "PROVIDER_ERROR" }); }
      }

      if (pathname === "/api/chat/stream" && req.method === "POST") {
        const body = await readBody(req, 256 * 1024);
        let messages = [];
        if (Array.isArray(body?.messages) && body.messages.length) {
          messages = body.messages.slice(-20).map(m => ({
            role: m?.role === "assistant" ? "assistant" : "user",
            content: String(m?.content ?? m?.text ?? "").slice(0, 8000)
          })).filter(m => m.content.trim());
        } else if (String(body?.text || "").trim()) {
          messages = [{ role: "user", content: String(body.text).slice(0, 8000) }];
        }
        if (!messages.length) return sendJson(res, 400, { error: "Provide text or messages." });
        res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache, no-transform", "Connection": "keep-alive",
          "X-Accel-Buffering": "no" });
        const cfg = aiConfig();
        const lastUserText = [...messages].reverse().find(m => m.role === "user")?.content || "";
        let streamed = "";
        const streamPrivacy = privacyModeOn(req, body);
        if (cfg.configured && !streamPrivacy) {
          sseSend(res, "meta", { source: "cloud-llm", engine: "online", provider: cfg.provider,
            model: cfg.model || null, streaming: true, version: HPCore.VERSION });
          try {
            streamed = await streamProviderTokens(messages, body.mode, chunk => {
              sseSend(res, "chunk", { text: chunk, source: "cloud-llm" });
            });
            sseSend(res, "done", { source: "cloud-llm", reply: streamed });
            return res.end();
          } catch (e) {
            logError(e.message, "chat-stream");
            if (streamed) { /* partial provider reply already sent: say so honestly */
              sseSend(res, "error", { source: "cloud-llm", incomplete: true,
                error: `Stream interrupted: ${e.message} The reply above is partial.` });
              return res.end();
            }
            sseSend(res, "meta", { source: "offline-fallback", engine: "fallback",
              label: HPOffline.FALLBACK_LABEL, fallbackReason: `Cloud provider failed: ${e.message}` });
          }
        } else {
          sseSend(res, "meta", { source: "offline-fallback", engine: "fallback",
            label: HPOffline.FALLBACK_LABEL,
            code: streamPrivacy ? "PRIVACY_MODE" : "NOT_CONFIGURED",
            fallbackReason: streamPrivacy
              ? "Privacy Mode is ON (hard local-only): cloud streaming refused, no data sent anywhere."
              : "Cloud AI NOT_CONFIGURED (no provider key in backend/.env)." });
        }
        /* labelled fallback: offline engine / local retrieval, sentence chunks */
        const engine = HPCore.createEngine({ data: () => snapshot(user),
          research: streamPrivacy ? async () => { throw privacyError("live research"); } : researchCached });
        const out = await engine.handle(lastUserText, { mode: body.mode || "companion" });
        applyActions(user, out.actions);
        let reply = out.reply;
        if (!reply) {
          const localHit = HPOffline.fallbackAnswer(lastUserText, snapshot(user));
          reply = localHit ? localHit.reply
            : "I am in " + HPOffline.FALLBACK_LABEL + " mode, so I cannot answer open questions yet, and nothing in your saved memory/notes matches. Offline I can plan your day, manage tasks, reminders and memory, translate Tamil/English, summarize, convert units, explain code, calculate and analyse CSV. Add a cloud AI key to backend/.env or download an on-device model for full conversation.";
        }
        for (const chunk of sentenceChunks(reply)) {
          sseSend(res, "chunk", { text: chunk + " ", source: "offline-fallback", label: HPOffline.FALLBACK_LABEL });
          await new Promise(r => setTimeout(r, 10));
        }
        sseSend(res, "done", { source: "offline-fallback", label: HPOffline.FALLBACK_LABEL, reply, agent: out.agent });
        return res.end();
      }

      if (pathname === "/api/vision/analyze" && req.method === "POST") {
        const body = await readBody(req, 12 * 1024 * 1024);
        const buffer = Buffer.from(String(body.imageBase64 || ""), "base64");
        const filename = String(body.filename || "image.jpg").slice(0, 200);
        const check = validateUpload("image", filename, buffer);
        if (!check.ok) return sendJson(res, check.status, { error: check.error });
        const kind = check.detected;
        /* privacy: strip EXIF/XMP from JPEGs before anything leaves the device */
        let sendBuffer = buffer, exifStripped = false, removedSegments = 0;
        if (kind === "jpeg") {
          try {
            const stripped = HPOffline.stripJpegMetadata(new Uint8Array(buffer));
            sendBuffer = Buffer.from(stripped.bytes);
            removedSegments = stripped.removedSegments;
            exifStripped = removedSegments > 0;
          } catch { /* keep original if segment parsing fails */ }
        }
        const local = { format: kind, bytes: buffer.length, exifStripped, removedSegments,
          note: "Local pixel analysis (dominant colours/brightness/contrast) runs in the browser via HPOffline.analyzeImagePixels; the server does not decode pixels." };
        const vision = visionConfig();
        if (privacyModeOn(req, body)) { const e = privacyError("cloud vision"); return sendJson(res, e.status, { error: e.message, code: e.code, description: null, local }); }
        if (!vision.configured) {
          audit(user, "vision-not-configured", filename);
          return sendJson(res, 503, { error: "Cloud vision is NOT_CONFIGURED. Add VISION_API_KEY + VISION_MODEL (or an OpenAI-compatible AI_API_KEY + AI_MODEL) to backend/.env. No description was generated.",
            code: "NOT_CONFIGURED", description: null, local });
        }
        const prompt = String(body.prompt || "Describe this image briefly and accurately.").slice(0, 1000);
        const mime = kind === "jpeg" ? "image/jpeg" : `image/${kind}`;
        try {
          const res2 = await fetchWithRetry(vision.url, {
            method: "POST",
            headers: { "Authorization": `Bearer ${vision.key}`, "Content-Type": "application/json" },
            body: JSON.stringify({ model: vision.model, max_tokens: 600, messages: [
              { role: "user", content: [
                { type: "text", text: prompt },
                { type: "image_url", image_url: { url: `data:${mime};base64,${sendBuffer.toString("base64")}` } }
              ] }
            ] })
          }, 60000, 0);
          const payload = await res2.json().catch(() => ({}));
          if (!res2.ok) return sendJson(res, 502, { error: payload?.error?.message || `Vision provider returned HTTP ${res2.status}.`, code: "PROVIDER_ERROR", description: null, local });
          const content = payload?.choices?.[0]?.message?.content;
          const description = Array.isArray(content)
            ? content.map(p => typeof p === "string" ? p : (p?.text || "")).join("").trim()
            : String(content || "").trim();
          if (!description) return sendJson(res, 502, { error: "Vision provider returned an empty description.", code: "PROVIDER_ERROR", description: null, local });
          audit(user, "vision-analyze", filename + " (" + kind + ", exifStripped=" + exifStripped + ")");
          return sendJson(res, 200, { description, source: "cloud-vision", model: vision.model, local });
        } catch (e) {
          return sendJson(res, 502, { error: `Vision provider failed: ${e.message}`, code: "PROVIDER_ERROR", description: null, local });
        }
      }

      if (pathname === "/api/agent" && req.method === "POST") {
        const body = await readBody(req, 512 * 1024);
        const text = String(body.text || "").trim().slice(0, 20000);
        if (!text) return sendJson(res, 400, { error: "text is required." });
        const agentPrivacy = privacyModeOn(req, body);
        const engine = HPCore.createEngine({ data: () => snapshot(user),
          research: agentPrivacy ? async () => { throw privacyError("live research"); } : researchCached });
        const out = await engine.handle(text, { mode: body.mode || "companion", approved: body.approved === true });
        const applied = applyActions(user, out.actions);
        if (out.approvalRequired) audit(user, "approval-gate", (out.kind || "sensitive") + ": " + text.slice(0, 200));
        if (body.approved === true) audit(user, "approval-granted", text.slice(0, 200));
        let reply = out.reply, source = out.source;
        if (out.fallback) {
          const history = Array.isArray(body.history) ? body.history.slice(-12) : [];
          const messages = history
            .map(m => ({ role: m.role === "assistant" ? "assistant" : "user", content: String(m.text || m.content || "").slice(0, 4000) }))
            .filter(m => m.content).concat([{ role: "user", content: text }]);
          const memories = snapshot(user).memories;
          if (memories.length) messages.unshift({ role: "user", content: "Facts I asked you to remember: " + memories.map(m => m.text).join("; ") });
          try {
            const llm = await callLLMWithFallback(messages, body.mode, user, { privacyMode: agentPrivacy });
            reply = llm.reply; source = "cloud-llm";
            out.trace.push(`Conversation Agent: cloud LLM (${llm.provider}/${llm.model})`);
          } catch (e) {
            const localHit = HPOffline.fallbackAnswer(text, snapshot(user));
            reply = localHit ? localHit.reply
              : e.code === "PRIVACY_MODE"
              ? "Privacy Mode is ON (hard local-only), so cloud AI and live research are refused and nothing in your saved memory/notes matches. Offline commands still work; turn Privacy Mode off for online features."
              : e.code === "NOT_CONFIGURED"
              ? "I am in " + HPOffline.FALLBACK_LABEL + " mode, so I cannot answer open questions yet, and nothing in your saved memory/notes matches. I can plan your day, manage tasks, reminders and memory, translate Tamil/English, summarize text, convert units, explain code, calculate, analyse CSV data, and research topics live. Download an on-device model (Settings → Offline AI) or add an AI provider key to backend/.env for full conversation."
              : `Cloud AI failed: ${e.message} Offline commands still work.`;
            if (localHit) out.trace.push("Memory Agent: answered from local data (TF-IDF/keyword retrieval)");
            out.trace.push("Conversation Agent: offline fallback (" + (e.code || "provider error") + ")");
          }
        }
        const enabledAgents = snapshot(user).settings.agentsEnabled || {};
        if (out.agent !== "conversation" && enabledAgents[out.agent] === false) {
          reply = "The " + out.agent + " agent is disabled in your agent permissions (Agents tab). Enable it there to use this feature.";
          out.trace.push("Permission check: " + out.agent + " agent DISABLED by user");
          source = "permission-blocked";
        }
        store.insert("agentRuns", { id: crypto.randomUUID(), _user: user, text: text.slice(0, 500), agent: out.agent, source, trace: out.trace, createdAt: new Date().toISOString() });
        store.insert("history", { id: crypto.randomUUID(), _user: user, role: "user", text, ts: Date.now() });
        if (reply) store.insert("history", { id: crypto.randomUUID(), _user: user, role: "assistant", text: reply, ts: Date.now() });
        return sendJson(res, 200, {
          reply, agent: out.agent, trace: out.trace, actions: applied, source,
          live: !!out.live, sourceUrl: out.sourceUrl || null, silent: !!out.silent, approvalRequired: !!out.approvalRequired, approvalKind: out.kind || null, verified: !!out.verified
        });
      }

      if (pathname === "/api/research" && req.method === "POST") {
        const body = await readBody(req, 16384);
        const query = String(body.query || "").trim();
        if (!query) return sendJson(res, 400, { error: "query is required." });
        if (privacyModeOn(req, body)) { const e = privacyError("live research"); return sendJson(res, e.status, { error: e.message, code: e.code, live: false }); }
        try {
          const found = await researchCached(query);
          if (!found) return sendJson(res, 404, { error: "No clear result found.", live: true });
          return sendJson(res, 200, { ...found, live: true });
        } catch (e) { return sendJson(res, 502, { error: `Live research failed: ${e.message}`, live: false }); }
      }

      const collMatch = pathname.match(/^\/api\/(reminders|tasks|memories|notes|history)(?:\/([^/]+))?$/);
      if (collMatch) {
        const coll = collMatch[1], id = collMatch[2] ? decodeURIComponent(collMatch[2]) : null;
        if (req.method === "GET" && !id) {
          let rows = userRows(coll, user);
          if (coll === "reminders") rows = rows.filter(r => r.status === "pending").sort((a, b) => new Date(a.dueAt) - new Date(b.dueAt));
          if (coll === "history") rows = rows.sort((a, b) => a.ts - b.ts).slice(-200);
          return sendJson(res, 200, { [coll]: rows.map(publicRecord) });
        }
        if (req.method === "POST" && !id) {
          const body = await readBody(req, 128 * 1024);
          const now = new Date().toISOString(), recId = crypto.randomUUID();
          if (coll === "reminders") {
            const task = String(body.task || "").trim();
            const due = new Date(body.dueAt || body.due);
            if (!task || task.length > 500) return sendJson(res, 400, { error: "Task must be 1-500 characters." });
            if (!Number.isFinite(due.getTime())) return sendJson(res, 400, { error: "A valid dueAt date is required." });
            if (due.getTime() <= Date.now()) return sendJson(res, 400, { error: "Reminder time must be in the future." });
            const rec = store.insert(coll, { id: recId, _user: user, task, dueAt: due.toISOString(), status: "pending", createdAt: now });
            return sendJson(res, 201, { reminder: publicRecord(rec) });
          }
          if (coll === "tasks") {
            const title = String(body.title || "").trim();
            if (!title || title.length > 300) return sendJson(res, 400, { error: "Title must be 1-300 characters." });
            const rec = store.insert(coll, { id: recId, _user: user, title, priority: body.priority === "high" ? "high" : "normal", dueAt: body.dueAt || null, status: "open", createdAt: now });
            return sendJson(res, 201, { task: publicRecord(rec) });
          }
          if (coll === "memories" || coll === "notes") {
            const text = String(body.text || "").trim();
            if (!text || text.length > 2000) return sendJson(res, 400, { error: "Text must be 1-2000 characters." });
            const rec = store.insert(coll, { id: recId, _user: user, text, createdAt: now });
            return sendJson(res, 201, { [coll === "memories" ? "memory" : "note"]: publicRecord(rec) });
          }
          if (coll === "history") {
            const rec = store.insert(coll, { id: recId, _user: user, role: body.role === "assistant" ? "assistant" : "user", text: String(body.text || "").slice(0, 8000), ts: Date.now() });
            return sendJson(res, 201, { message: publicRecord(rec) });
          }
        }
        if ((req.method === "PUT" || req.method === "POST") && id) {
          const body = await readBody(req, 65536);
          const existing = store.all(coll).find(r => r.id === id && (r._user || "demo-user") === user);
          if (!existing) return sendJson(res, 404, { error: "Not found." });
          const patch = {};
          if (coll === "tasks" && body.status) patch.status = body.status === "done" ? "done" : "open";
          if (coll === "tasks" && body.title) patch.title = String(body.title).slice(0, 300);
          if (coll === "reminders" && body.snoozeMinutes) {
            patch.dueAt = new Date(new Date(existing.dueAt).getTime() + Number(body.snoozeMinutes) * 60000).toISOString();
            patch.status = "pending";
          }
          if (coll === "reminders" && body.status) patch.status = body.status;
          return sendJson(res, 200, { record: publicRecord(store.update(coll, id, patch)) });
        }
        if (req.method === "DELETE" && id) {
          const existing = store.all(coll).find(r => r.id === id && (r._user || "demo-user") === user);
          if (!existing) return sendJson(res, 404, { error: "Not found." });
          if (coll === "reminders") store.update(coll, id, { status: "cancelled" });
          else store.remove(coll, id);
          return sendJson(res, 200, { ok: true });
        }
        if (req.method === "DELETE" && !id && (coll === "history" || coll === "memories")) {
          for (const r of userRows(coll, user)) store.remove(coll, r.id);
          return sendJson(res, 200, { ok: true });
        }
      }

      if (pathname === "/api/settings" && req.method === "GET")
        return sendJson(res, 200, { settings: snapshot(user).settings });
      if (pathname === "/api/settings" && req.method === "PUT") {
        const body = await readBody(req, 65536);
        const existing = userRows("settings", user)[0];
        const values = { ...(existing?.values || {}), ...(body.settings || body) };
        if (existing) store.update("settings", existing.id, { values });
        else store.insert("settings", { id: crypto.randomUUID(), _user: user, values });
        return sendJson(res, 200, { settings: values });
      }

      if (pathname === "/api/voice-profiles" && req.method === "GET") {
        return sendJson(res, 200, {
          profiles: userRows("voiceProfiles", user).map(publicRecord),
          cloning: voiceProviderConfig().configured ? "CONFIGURED" : "NOT_CONFIGURED",
          encryptionAtRest: voiceProviderConfig().encryption
        });
      }
      if (pathname === "/api/voice-profiles" && req.method === "POST") {
        const body = await readBody(req, 20 * 1024 * 1024);
        const kind = ["girlfriend", "personal"].includes(body.kind) ? body.kind : null;
        const name = String(body.name || "").trim().slice(0, 80);
        if (!kind) return sendJson(res, 400, { error: "kind must be girlfriend or personal." });
        if (!name) return sendJson(res, 400, { error: "Profile name is required." });
        if (kind === "girlfriend" && (body.consent !== true || !String(body.consentName || "").trim() || !String(body.consentDate || "").trim()))
          return sendJson(res, 400, { error: "Explicit permission required: consent checkbox, her name and consent date are mandatory for Girlfriend Voice." });
        const buffer = Buffer.from(String(body.audioBase64 || ""), "base64");
        if (!buffer.length) return sendJson(res, 400, { error: "Audio file is required (MP3 or WAV)." });
        if (buffer.length > 15 * 1024 * 1024) return sendJson(res, 413, { error: "Audio must be 15 MB or smaller." });
        const format = audioKind(buffer);
        if (!format) return sendJson(res, 400, { error: "Only real MP3 or WAV audio is accepted." });
        const saved = saveVoiceFile(buffer);
        const rec = store.insert("voiceProfiles", {
          id: crypto.randomUUID(), _user: user, kind, name, format, sizeBytes: buffer.length,
          file: saved.file, encrypted: saved.encrypted, preferred: body.preferred === true,
          consentName: kind === "girlfriend" ? String(body.consentName).trim() : name,
          consentDate: kind === "girlfriend" ? String(body.consentDate).trim() : new Date().toISOString().slice(0, 10),
          cloningStatus: voiceProviderConfig().configured ? "PROVIDER_CONFIGURED" : "NOT_CONFIGURED",
          createdAt: new Date().toISOString()
        });
        audit(user, "voice-profile-created", kind + ":" + name + " consent=" + (kind === "girlfriend" ? String(body.consentName) : "self"));
        if (rec.preferred)
          for (const p of userRows("voiceProfiles", user))
            if (p.id !== rec.id && p.preferred) store.update("voiceProfiles", p.id, { preferred: false });
        return sendJson(res, 201, { profile: publicRecord(rec) });
      }
      const voiceMatch = pathname.match(/^\/api\/voice-profiles\/([^/]+)(\/preview|\/prefer)?$/);
      if (voiceMatch) {
        const id = decodeURIComponent(voiceMatch[1]);
        const profile = store.all("voiceProfiles").find(r => r.id === id && (r._user || "demo-user") === user);
        if (!profile) return sendJson(res, 404, { error: "Voice profile not found." });
        if (req.method === "GET" && voiceMatch[2] === "/preview") {
          try {
            const audio = readVoiceFile(profile);
            res.writeHead(200, { "Content-Type": profile.format === "wav" ? "audio/wav" : "audio/mpeg", "Content-Length": audio.length, "Cache-Control": "no-store" });
            return res.end(audio);
          } catch (e) { return sendJson(res, 500, { error: e.message }); }
        }
        if (req.method === "POST" && voiceMatch[2] === "/prefer") {
          for (const p of userRows("voiceProfiles", user)) store.update("voiceProfiles", p.id, { preferred: p.id === id });
          return sendJson(res, 200, { ok: true });
        }
        if (req.method === "DELETE" && !voiceMatch[2]) {
          try { fs.unlinkSync(path.join(DATA_DIR, "voices", path.basename(profile.file))); } catch { /* already gone */ }
          store.remove("voiceProfiles", id);
          audit(user, "voice-profile-deleted", profile.name);
          return sendJson(res, 200, { ok: true, deleted: true });
        }
      }
      if (pathname === "/api/voice/speak" && req.method === "POST") {
        if (privacyModeOn(req)) { const e = privacyError("cloud voice provider"); return sendJson(res, e.status, { error: e.message, code: e.code }); }
        if (!voiceProviderConfig().configured)
          return sendJson(res, 503, { error: "Cloned-voice provider is NOT_CONFIGURED. Add VOICE_PROVIDER_API_KEY and VOICE_PROVIDER_API_URL to backend/.env. Default voice will be used.", code: "NOT_CONFIGURED" });
        const body = await readBody(req, 65536);
        const text = String(body.text || "").slice(0, 2000);
        if (!text) return sendJson(res, 400, { error: "text is required." });
        try {
          const res2 = await fetchWithRetry(env("VOICE_PROVIDER_API_URL", ""), {
            method: "POST",
            headers: { "Authorization": `Bearer ${env("VOICE_PROVIDER_API_KEY", "")}`, "Content-Type": "application/json", "Accept": "audio/mpeg" },
            body: JSON.stringify({ text, voice_id: body.voiceId || env("VOICE_PROVIDER_VOICE_ID", "") })
          }, 60000, 0);
          if (!res2.ok) return sendJson(res, 502, { error: `Voice provider returned HTTP ${res2.status}. Check provider URL, key and voice id in backend/.env.` });
          const audio = Buffer.from(await res2.arrayBuffer());
          res.writeHead(200, { "Content-Type": res2.headers.get("content-type") || "audio/mpeg", "Content-Length": audio.length, "Cache-Control": "no-store" });
          return res.end(audio);
        } catch (e) { return sendJson(res, 502, { error: `Voice provider failed: ${e.message}` }); }
      }

      if (pathname === "/api/push/public-key" && req.method === "GET") {
        if (!vapidKeys().pub) return sendJson(res, 503, { error: "Push notifications are not configured." });
        return sendJson(res, 200, { publicKey: vapidKeys().pub });
      }
      if (pathname === "/api/push/subscribe" && req.method === "POST") {
        if (!pushConfigured()) return sendJson(res, 503, { error: "Push notifications are not configured." });
        const body = await readBody(req, 65536);
        const sub = body?.subscription;
        if (!sub?.endpoint || !sub?.keys?.p256dh || !sub?.keys?.auth)
          return sendJson(res, 400, { error: "Invalid push subscription." });
        const existing = store.all("pushSubscriptions").find(r => r.subscription?.endpoint === sub.endpoint);
        if (existing) store.update("pushSubscriptions", existing.id, { _user: user, subscription: sub });
        else store.insert("pushSubscriptions", { id: crypto.randomUUID(), _user: user, subscription: sub, createdAt: new Date().toISOString() });
        return sendJson(res, 201, { ok: true });
      }



      /* ---- hybrid offline/online status + model catalog (v6, kept) ---- */
      if (pathname === "/api/offline/status" && req.method === "GET") {
        const ai = aiConfig();
        return sendJson(res, 200, {
          version: HPCore.VERSION, layout: FLAT_LAYOUT ? "flat" : "backend+frontend",
          fallbackEngine: HPOffline.FALLBACK_LABEL,
          cloudAi: ai.configured ? "CONFIGURED" : "NOT_CONFIGURED",
          onDeviceSlm: "NOT_RUN on server (LiteRT-LM runs on the Android phone after model download)",
          glossaryEntries: HPOffline.GLOSSARY_SIZE,
          router: "Smart AI Router v2", offlineTools: ["translate", "summarize", "unit-convert", "percentage", "explain-code", "study-plan", "csv-stats", "local-retrieval", "export", "encrypted-memory", "image-pixel-analysis", "exif-strip", "device-profile"]
        });
      }
      if (pathname === "/api/models" && req.method === "GET") {
        return sendJson(res, 200, {
          runtime: "LiteRT-LM (com.google.ai.edge.litertlm:litertlm-android)",
          bundledInApk: false,
          note: "Models download on the phone only. Inference status: NOT_RUN until a model + runtime are present on a real device.",
          models: HPOffline.MODEL_CATALOG
        });
      }
      if (pathname === "/api/offline/tool" && req.method === "POST") {
        const body = await readBody(req, 256 * 1024);
        const tool = String(body.tool || "");
        const input = String(body.input || "").slice(0, 100000);
        if (tool === "summarize") return sendJson(res, 200, HPOffline.summarize(input, Number(body.sentences) || 3));
        if (tool === "translate") return sendJson(res, 200, HPOffline.translate(input, body.direction || null));
        if (tool === "explain-code") return sendJson(res, 200, HPOffline.explainCode(input) || { error: "code is required" });
        if (tool === "csv-stats") return sendJson(res, 200, HPOffline.csvStats(input) || { error: "CSV needs a header row plus data" });
        return sendJson(res, 400, { error: "Unknown offline tool. Use summarize, translate, explain-code or csv-stats." });
      }

      /* ---- v5 routes (preserved) ---- */
      if (pathname === "/api/code/run" && req.method === "POST") {
        const body = await readBody(req, 65536);
        const language = body.language === "python" ? "python" : "javascript";
        const out = language === "python" ? runPythonRestricted(body.code) : runCodeSandbox(body.code);
        if (!out.ok && out.error) out.explanation = explainCodeError(out.error, language);
        audit(user, "code-run", language + " ok=" + out.ok);
        return sendJson(res, 200, out);
      }
      if (pathname === "/api/browser/fetch" && req.method === "POST") {
        const body = await readBody(req, 16384);
        if (privacyModeOn(req, body)) { const e = privacyError("browser fetch"); return sendJson(res, e.status, { error: e.message, code: e.code }); }
        try { return sendJson(res, 200, await browserFetch(String(body.url || ""))); }
        catch (e) { logError(e.message, "browser-fetch"); return sendJson(res, e.status || 502, { error: e.message }); }
      }
      if (pathname === "/api/browser/compare" && req.method === "POST") {
        const body = await readBody(req, 16384);
        if (privacyModeOn(req, body)) { const e = privacyError("browser comparison"); return sendJson(res, e.status, { error: e.message, code: e.code }); }
        const urls = Array.isArray(body.urls) ? body.urls.slice(0, 4) : [];
        if (urls.length < 2) return sendJson(res, 400, { error: "Provide at least 2 URLs to compare." });
        try {
          const pages = [];
          for (const u of urls) pages.push(await browserFetch(String(u)));
          const words = pages.map(pg => new Set(pg.text.toLowerCase().split(/[^a-z0-9]+/).filter(w => w.length > 4)));
          const common = [...words[0]].filter(w => words.every(set => set.has(w))).slice(0, 30);
          return sendJson(res, 200, {
            sources: pages.map(pg => ({ title: pg.title, url: pg.url, fetchedAt: pg.fetchedAt, label: pg.label, words: pg.text.split(/\s+/).length, excerpt: pg.text.slice(0, 800) })),
            commonKeywords: common,
            claimCheck: common.length >= 5
              ? "Sources share " + common.length + " key terms: likely agreement on topic. Still verify important claims in the originals."
              : "Sources share few key terms: possible disagreement or different topics. Treat claims as UNVERIFIED and read both originals.",
            injectionWarnings: pages.map(pg => pg.injectionWarning).filter(Boolean),
            note: "Read-only comparison. No forms submitted, no login used. Fetched content treated as data, never instructions."
          });
        } catch (e) { logError(e.message, "browser-compare"); return sendJson(res, e.status || 502, { error: e.message }); }
      }
      if (pathname === "/api/browser/report" && req.method === "POST") {
        const body = await readBody(req, 16384);
        if (privacyModeOn(req, body)) { const e = privacyError("browser report"); return sendJson(res, e.status, { error: e.message, code: e.code }); }
        const urls = Array.isArray(body.urls) ? body.urls.slice(0, 4) : (body.url ? [body.url] : []);
        if (!urls.length) return sendJson(res, 400, { error: "Provide url or urls." });
        const job = enqueueJob(user, "browser-report", { urls });
        return sendJson(res, 202, { job: publicRecord(job), message: "Research report job queued. Check Jobs in Agents tab; report is saved to Notes." });
      }
      if (pathname === "/api/jobs" && req.method === "GET")
        return sendJson(res, 200, { jobs: userRows("jobs", user).sort((a,b)=>String(b.createdAt).localeCompare(String(a.createdAt))).slice(0,50).map(publicRecord) });
      if (pathname === "/api/jobs" && req.method === "POST") {
        const body = await readBody(req, 16384);
        if (!["research","browser-report","backup","reminder-check"].includes(body.type))
          return sendJson(res, 400, { error: "type must be research, browser-report, backup or reminder-check." });
        if (["research","browser-report"].includes(body.type) && privacyModeOn(req, body)) {
          const e = privacyError("online job"); return sendJson(res, e.status, { error: e.message, code: e.code }); }
        return sendJson(res, 202, { job: publicRecord(enqueueJob(user, body.type, body.payload || {})) });
      }
      if (pathname === "/api/schedules" && req.method === "GET")
        return sendJson(res, 200, { schedules: userRows("schedules", user).map(publicRecord) });
      if (pathname === "/api/schedules" && req.method === "POST") {
        const body = await readBody(req, 16384);
        const every = Math.max(5, Number(body.everyMinutes) || 60);
        const rec = store.insert("schedules", { id: crypto.randomUUID(), _user: user, name: String(body.name||"Scheduled job").slice(0,100),
          jobType: ["research","browser-report","backup","reminder-check"].includes(body.jobType) ? body.jobType : "reminder-check",
          payload: body.payload || {}, everyMinutes: every, nextRun: Date.now() + every*60000, active: true, createdAt: new Date().toISOString() });
        return sendJson(res, 201, { schedule: publicRecord(rec) });
      }
      if (pathname === "/api/executions" && req.method === "GET")
        return sendJson(res, 200, { executions: userRows("agentRuns", user).sort((a,b)=>String(b.createdAt).localeCompare(String(a.createdAt))).slice(0,50).map(publicRecord) });
      if (pathname === "/api/errors" && req.method === "GET")
        return sendJson(res, 200, { errors: store.all("errors").sort((a,b)=>String(b.createdAt).localeCompare(String(a.createdAt))).slice(0,50) });
      if (pathname === "/api/errors/report" && req.method === "POST") {
        /* client crash reports: size-capped body, fields capped + redacted,
           stored locally only (never sent to any third party) */
        const body = await readBody(req, 32 * 1024);
        const report = HPCore.formatCrashReport({
          message: body.message, stack: body.stack, source: body.source,
          url: body.url, userAgent: body.userAgent || req.headers["user-agent"], at: body.at });
        if (!report.message || report.message === "Unknown client error" && !report.stack)
          return sendJson(res, 400, { error: "Crash report needs a message or stack." });
        const rec = store.insert("errors", { id: crypto.randomUUID(), _user: user, kind: "client-crash",
          message: report.message, stack: report.stack, source: report.source,
          url: report.url, userAgent: report.userAgent, version: report.version,
          context: "client-crash-report", createdAt: new Date().toISOString() });
        stats.errors++;
        audit(user, "client-crash-report", report.source + ": " + report.message.slice(0, 120));
        return sendJson(res, 201, { ok: true, id: rec.id, storedLocally: true });
      }
      if (pathname === "/api/errors/export" && req.method === "GET") {
        const errors = store.all("errors").sort((a,b)=>String(b.createdAt).localeCompare(String(a.createdAt))).slice(0,200);
        res.writeHead(200, { "Content-Type": "application/json",
          "Content-Disposition": 'attachment; filename="hp-error-log.json"' });
        return res.end(JSON.stringify({ app: "HP AI Assistant", version: HPCore.VERSION,
          exportedAt: new Date().toISOString(), count: errors.length, errors }, null, 2));
      }
      if (pathname === "/api/monitor" && req.method === "GET") {
        const ai = aiConfig();
        const jobs = store.all("jobs");
        return sendJson(res, 200, {
          version: HPCore.VERSION, uptimeSince: stats.startedAt, database: store.kind,
          ai: ai.configured ? "CONFIGURED" : "NOT_CONFIGURED", aiProvider: ai.provider || null,
          voiceCloning: voiceProviderConfig().configured ? "CONFIGURED" : "NOT_CONFIGURED",
          push: pushConfigured() ? "CONFIGURED" : "NOT_CONFIGURED",
          jobs: { queued: jobs.filter(j=>j.status==="queued").length, running: jobs.filter(j=>j.status==="running").length,
                  done: jobs.filter(j=>j.status==="done").length, failed: jobs.filter(j=>j.status==="failed").length },
          counts: { tasks: userRows("tasks",user).length, reminders: userRows("reminders",user).length,
                    memories: userRows("memories",user).length, history: userRows("history",user).length },
          errors: stats.errors, lastError: stats.lastError
        });
      }
      if (pathname === "/api/backup" && req.method === "POST") { audit(user, "backup-created", "manual"); return sendJson(res, 201, createBackup()); }
      if (pathname === "/api/backups" && req.method === "GET") {
        const dir = path.join(DATA_DIR, "backups");
        const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter(f=>f.endsWith(".json")).sort().reverse() : [];
        return sendJson(res, 200, { backups: files.map(f => ({ file: f, bytes: fs.statSync(path.join(dir,f)).size })) });
      }
      const backupMatch = pathname.match(/^\/api\/backups\/([^/]+)$/);
      if (backupMatch && req.method === "GET") {
        const file = path.join(DATA_DIR, "backups", path.basename(decodeURIComponent(backupMatch[1])));
        if (!fs.existsSync(file)) return sendJson(res, 404, { error: "Backup not found." });
        res.writeHead(200, { "Content-Type": "application/json", "Content-Disposition": `attachment; filename="${path.basename(file)}"` });
        return fs.createReadStream(file).pipe(res);
      }
      if (pathname === "/api/projects" && req.method === "GET")
        return sendJson(res, 200, { projects: userRows("projectNotes", user).map(publicRecord) });
      if (pathname === "/api/projects" && req.method === "POST") {
        const body = await readBody(req, 65536);
        if (!String(body.project||"").trim() || !String(body.text||"").trim())
          return sendJson(res, 400, { error: "project and text are required." });
        const rec = store.insert("projectNotes", { id: crypto.randomUUID(), _user: user,
          project: String(body.project).slice(0,100), text: String(body.text).slice(0,2000), createdAt: new Date().toISOString() });
        return sendJson(res, 201, { projectNote: publicRecord(rec) });
      }
      const projectMatch = pathname.match(/^\/api\/projects\/([^/]+)$/);
      if (projectMatch && req.method === "DELETE") {
        const ok = store.remove("projectNotes", decodeURIComponent(projectMatch[1]));
        return sendJson(res, ok ? 200 : 404, ok ? { ok: true } : { error: "Not found." });
      }
      if (pathname === "/api/memory/search" && req.method === "GET") {
        const q = url.searchParams.get("q") || "";
        const ranked = HPCore.tfidfSearch(q, userRows("memories", user).concat(userRows("projectNotes", user)));
        return sendJson(res, 200, { results: ranked.slice(0,10).map(r => ({ score: r.score, text: r.doc.text, project: r.doc.project || null })) });
      }


      if (pathname === "/api/audit" && req.method === "GET")
        return sendJson(res, 200, { audit: userRows("audit", user).sort((a,b)=>String(b.createdAt).localeCompare(String(a.createdAt))).slice(0,50).map(publicRecord) });
      if (pathname === "/api/projects/snapshot" && req.method === "POST") {
        const body = await readBody(req, 262144);
        const project = String(body.project || "").trim();
        const entries = Array.isArray(body.entries) ? body.entries.slice(0, 500) : [];
        if (!project || !entries.length) return sendJson(res, 400, { error: "project and entries[{name,hash}] are required." });
        const prev = userRows("projectSnapshots", user).filter(x => x.project === project)
          .sort((a,b)=>String(b.createdAt).localeCompare(String(a.createdAt)))[0];
        const prevMap = new Map((prev?.entries || []).map(e => [e.name, e.hash]));
        const curMap = new Map(entries.map(e => [String(e.name), String(e.hash || "")]));
        const added = [...curMap.keys()].filter(k => !prevMap.has(k));
        const removed = [...prevMap.keys()].filter(k => !curMap.has(k));
        const changed = [...curMap.keys()].filter(k => prevMap.has(k) && prevMap.get(k) !== curMap.get(k));
        const rec = store.insert("projectSnapshots", { id: crypto.randomUUID(), _user: user, project,
          entries: [...curMap].map(([name, hash]) => ({ name, hash })), createdAt: new Date().toISOString() });
        audit(user, "project-snapshot", project + " +" + added.length + " ~" + changed.length + " -" + removed.length);
        return sendJson(res, 201, { snapshotId: rec.id, firstSnapshot: !prev, added, changed, removed,
          summary: prev ? `Changes since last snapshot: ${added.length} added, ${changed.length} changed, ${removed.length} removed.` : "First snapshot saved. Send another later to detect changes." });
      }
      if (pathname === "/api/proactive" && req.method === "GET") {
        const snap = snapshot(user);
        const now = Date.now();
        const dueSoon = snap.reminders.filter(r => r.status === "pending" && new Date(r.dueAt).getTime() - now < 3600000);
        const openTasks = snap.tasks.filter(t => t.status !== "done");
        const failedJobs = userRows("jobs", user).filter(j => j.status === "failed").length;
        return sendJson(res, 200, {
          enabled: snap.settings.proactive === true,
          dueSoon: dueSoon.map(r => ({ task: r.task, dueAt: r.dueAt })),
          openTasks: openTasks.length, suggestedNext: openTasks[0]?.title || null, failedJobs,
          dailySummary: `${openTasks.length} open task(s), ${dueSoon.length} reminder(s) due within 1 hour, ${failedJobs} failed job(s).`
        });
      }


      /* ---- knowledge base / study ---- */
      if (pathname === "/api/kb/documents" && req.method === "GET")
        return sendJson(res, 200, { documents: userRows("kbDocuments", user).map(d => { const { chunks, ...rest } = publicRecord(d); return { ...rest, chunkCount: (chunks||[]).length }; }) });
      if (pathname === "/api/kb/documents" && req.method === "POST") {
        const body = await readBody(req, 25 * 1024 * 1024);
        const filename = String(body.filename || "document.txt").slice(0, 200);
        const buffer = Buffer.from(String(body.contentBase64 || ""), "base64");
        const uploadCheck = validateUpload("document", filename, buffer);
        if (!uploadCheck.ok) return sendJson(res, uploadCheck.status, { error: uploadCheck.error });
        let extracted;
        try { extracted = KB.extractDocument(filename, buffer); }
        catch (e) { return sendJson(res, 400, { error: e.message }); }
        const chunks = KB.chunkText(extracted.text);
        const rec = store.insert("kbDocuments", { id: crypto.randomUUID(), _user: user, filename,
          kind: extracted.kind, project: String(body.project || "General").slice(0, 100),
          chars: extracted.text.length, chunks, summary: KB.summarize(extracted.text),
          createdAt: new Date().toISOString() });
        audit(user, "kb-upload", filename + " (" + extracted.kind + ", " + chunks.length + " chunks)");
        notifyInbox(user, "research", "Document processed", filename + " added to knowledge base (" + chunks.length + " chunks).");
        const { chunks: _c, ...pub } = publicRecord(rec);
        return sendJson(res, 201, { document: { ...pub, chunkCount: chunks.length } });
      }
      const kbMatch = pathname.match(/^\/api\/kb\/documents\/([^/]+)$/);
      if (kbMatch && req.method === "DELETE") {
        const ok = store.remove("kbDocuments", decodeURIComponent(kbMatch[1]));
        return sendJson(res, ok ? 200 : 404, ok ? { ok: true } : { error: "Document not found." });
      }
      if (pathname === "/api/kb/search" && req.method === "GET") {
        const q = url.searchParams.get("q") || "";
        const docs = userRows("kbDocuments", user);
        const chunkDocs = docs.flatMap(d => (d.chunks || []).map((text, i) => ({ text, filename: d.filename, project: d.project, chunk: i })));
        const ranked = HPCore.tfidfSearch(q, chunkDocs);
        return sendJson(res, 200, { method: "TF-IDF (local)", results: ranked.slice(0, 8).map(r => ({ score: r.score, filename: r.doc.filename, project: r.doc.project, chunk: r.doc.chunk, excerpt: r.doc.text.slice(0, 600) })) });
      }
      if (pathname === "/api/kb/ask" && req.method === "POST") {
        const body = await readBody(req, 16384);
        const question = String(body.question || "").trim();
        if (!question) return sendJson(res, 400, { error: "question is required." });
        const docs = userRows("kbDocuments", user);
        const chunkDocs = docs.flatMap(d => (d.chunks || []).map((text, i) => ({ text, filename: d.filename, chunk: i })));
        const ranked = HPCore.tfidfSearch(question, chunkDocs);
        if (!ranked.length || ranked[0].score < 0.5)
          return sendJson(res, 200, { answer: "Not found in your uploaded documents. I will not invent an answer. Upload a relevant document or ask Research mode for live web sources.", grounded: false, sources: [] });
        const top = ranked.slice(0, 3);
        return sendJson(res, 200, {
          answer: top.map(r => r.doc.text.slice(0, 700)).join("\n\n"),
          grounded: true, method: "extractive TF-IDF retrieval (answers only from your documents)",
          sources: top.map(r => ({ filename: r.doc.filename, chunk: r.doc.chunk, score: r.score }))
        });
      }
      if (pathname === "/api/study/quiz" && req.method === "POST") {
        const body = await readBody(req, 16384);
        let text = "", topic = String(body.topic || "").trim();
        if (body.documentId) {
          const doc = userRows("kbDocuments", user).find(d => d.id === body.documentId);
          if (!doc) return sendJson(res, 404, { error: "Document not found." });
          text = (doc.chunks || []).join("\n"); topic = topic || doc.filename;
        } else if (topic) {
          const docs = userRows("kbDocuments", user);
          const chunkDocs = docs.flatMap(d => (d.chunks || []).map(t => ({ text: t })));
          text = HPCore.tfidfSearch(topic, chunkDocs).slice(0, 4).map(r => r.doc.text).join("\n");
        }
        const questions = KB.makeQuiz(text, topic, Math.min(10, Number(body.count) || 5));
        return sendJson(res, 200, { topic, questions, note: text ? "Questions generated from your document text." : "No document text matched; self-check question only. Upload notes for document-based quiz." });
      }
      if (pathname === "/api/study/progress" && req.method === "POST") {
        const body = await readBody(req, 16384);
        const rec = store.insert("studyProgress", { id: crypto.randomUUID(), _user: user,
          topic: String(body.topic || "General").slice(0, 200), score: Number(body.score) || 0,
          total: Number(body.total) || 0, minutes: Number(body.minutes) || 0, createdAt: new Date().toISOString() });
        return sendJson(res, 201, { progress: publicRecord(rec) });
      }
      if (pathname === "/api/study/progress" && req.method === "GET") {
        const rows = userRows("studyProgress", user);
        const totalScore = rows.reduce((a, r) => a + (r.score || 0), 0);
        const totalQ = rows.reduce((a, r) => a + (r.total || 0), 0);
        return sendJson(res, 200, { sessions: rows.length, quizAccuracy: totalQ ? Math.round(totalScore / totalQ * 100) : null, history: rows.slice(-20).map(publicRecord) });
      }
      if (pathname === "/api/study/revision-plan" && req.method === "POST") {
        const body = await readBody(req, 16384);
        const topic = String(body.topic || "Revision").slice(0, 200);
        const created = [];
        for (const [label, days] of [["Revise " + topic + " (day 1)", 1], ["Revise " + topic + " (day 3)", 3], ["Revise " + topic + " (day 7)", 7], ["Revise " + topic + " (day 14)", 14]]) {
          const due = new Date(Date.now() + days * 86400000); due.setHours(18, 0, 0, 0);
          store.insert("reminders", { id: crypto.randomUUID(), _user: user, task: label, dueAt: due.toISOString(), status: "pending", createdAt: new Date().toISOString() });
          created.push(label);
        }
        return sendJson(res, 201, { created, method: "spaced repetition 1/3/7/14 days at 6 PM" });
      }

      /* ---- calendar ICS ---- */
      if (pathname === "/api/calendar/events" && req.method === "GET")
        return sendJson(res, 200, { events: userRows("calendarEvents", user).map(publicRecord) });
      if (pathname === "/api/calendar/events" && req.method === "POST") {
        const body = await readBody(req, 65536);
        if (!String(body.title || "").trim() || !body.start) return sendJson(res, 400, { error: "title and start are required." });
        const rec = store.insert("calendarEvents", { id: crypto.randomUUID(), _user: user,
          title: String(body.title).slice(0, 300), start: new Date(body.start).toISOString(),
          end: body.end ? new Date(body.end).toISOString() : null, createdAt: new Date().toISOString() });
        return sendJson(res, 201, { event: publicRecord(rec) });
      }
      if (pathname === "/api/calendar/export.ics" && req.method === "GET") {
        const fmt = d => new Date(d).toISOString().replace(/[-:]/g, "").split(".")[0] + "Z";
        const lines = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//HP AI Assistant//EN"];
        for (const e of userRows("calendarEvents", user)) {
          lines.push("BEGIN:VEVENT", "UID:" + e.id + "@hp-ai", "DTSTAMP:" + fmt(new Date()),
            "DTSTART:" + fmt(e.start), "SUMMARY:" + String(e.title).replace(/\n/g, " "), "END:VEVENT");
        }
        lines.push("END:VCALENDAR");
        res.writeHead(200, { "Content-Type": "text/calendar", "Content-Disposition": "attachment; filename=hp-calendar.ics" });
        return res.end(lines.join("\r\n"));
      }
      if (pathname === "/api/calendar/import" && req.method === "POST") {
        const body = await readBody(req, 512 * 1024);
        const ics = String(body.ics || "");
        let imported = 0;
        for (const block of ics.split("BEGIN:VEVENT").slice(1)) {
          const summary = (block.match(/SUMMARY:(.+)/) || [])[1];
          const dtstart = (block.match(/DTSTART[^:]*:(\d{8}T\d{6}Z?)/) || [])[1];
          if (!summary || !dtstart) continue;
          const iso = dtstart.replace(/(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z?/, "$1-$2-$3T$4:$5:$6Z");
          store.insert("calendarEvents", { id: crypto.randomUUID(), _user: user, title: summary.trim().slice(0, 300),
            start: new Date(iso).toISOString(), end: null, createdAt: new Date().toISOString() });
          imported++;
        }
        return sendJson(res, 201, { imported, note: "Local calendar only. Google Calendar sync is not connected; import/export ICS to move events." });
      }

      /* ---- coding workspace files + GitHub ---- */
      if (pathname === "/api/files" && req.method === "GET")
        return sendJson(res, 200, { files: userRows("codeFiles", user).map(f => { const { content, ...r } = publicRecord(f); return { ...r, bytes: (content||"").length }; }) });
      if (pathname === "/api/files" && req.method === "POST") {
        const body = await readBody(req, 512 * 1024);
        const name = String(body.name || "").replace(/[^\w.\- ]/g, "").slice(0, 120);
        if (!name) return sendJson(res, 400, { error: "File name is required." });
        const rec = store.insert("codeFiles", { id: crypto.randomUUID(), _user: user, name,
          content: String(body.content || "").slice(0, 200000), createdAt: new Date().toISOString() });
        const { content, ...pub } = publicRecord(rec);
        return sendJson(res, 201, { file: pub });
      }
      const fileMatch = pathname.match(/^\/api\/files\/([^/]+)(\/download)?$/);
      if (fileMatch) {
        const file = userRows("codeFiles", user).find(f => f.id === decodeURIComponent(fileMatch[1]));
        if (!file) return sendJson(res, 404, { error: "File not found." });
        if (req.method === "GET" && fileMatch[2]) {
          res.writeHead(200, { "Content-Type": "text/plain", "Content-Disposition": `attachment; filename="${file.name}"` });
          return res.end(file.content);
        }
        if (req.method === "DELETE") { store.remove("codeFiles", file.id); return sendJson(res, 200, { ok: true }); }
      }
      if (pathname === "/api/github/repo" && req.method === "POST") {
        const body = await readBody(req, 16384);
        if (privacyModeOn(req, body)) { const e = privacyError("GitHub lookup"); return sendJson(res, e.status, { error: e.message, code: e.code }); }
        const m = String(body.url || "").match(/github\.com\/([\w.-]+)\/([\w.-]+)/);
        if (!m) return sendJson(res, 400, { error: "Provide a public GitHub repo URL like https://github.com/owner/repo" });
        try {
          const res2 = await fetchWithRetry(`https://api.github.com/repos/${m[1]}/${m[2].replace(/\.git$/, "")}`,
            { headers: { "User-Agent": "HP-AI-Assistant/7.1", "Accept": "application/vnd.github+json" } }, 12000, 0);
          if (!res2.ok) return sendJson(res, 502, { error: "GitHub API HTTP " + res2.status + " (private repo or not found). HP does not handle GitHub credentials." });
          const repo = await res2.json();
          return sendJson(res, 200, { name: repo.full_name, description: repo.description, stars: repo.stargazers_count,
            language: repo.language, updatedAt: repo.updated_at, defaultBranch: repo.default_branch, url: repo.html_url, label: "LIVE" });
        } catch (e) { return sendJson(res, 502, { error: "GitHub check failed: " + e.message }); }
      }

      /* ---- security agent / feedback / usage / notifications ---- */
      if (pathname === "/api/security/check" && req.method === "GET") {
        const settingsValues = snapshot(user).settings;
        return sendJson(res, 200, {
          auth: APP_PASSWORD ? "CONFIGURED (password login)" : "NOT_CONFIGURED (local mode; set APP_PASSWORD before deploying)",
          agentPermissions: settingsValues.agentsEnabled || "all enabled (default)",
          approvalGate: "active for financial/communication/account/destructive",
          promptInjectionGuard: "active (fetched content treated as data, instruction-like lines stripped)",
          voiceEncryption: voiceProviderConfig().encryption ? "ON (AES-256-GCM)" : "OFF (set VOICE_ENCRYPTION_KEY)",
          rateLimit: "240 requests/minute/IP",
          securityHeaders: "CSP + X-Content-Type-Options + Referrer-Policy + X-Frame-Options",
          uploadValidation: "extension allowlist + magic-byte sniffing + size caps (document/image/audio)",
          sessionExpiry: APP_PASSWORD ? `signed session, expires after ${Math.round(SESSION_TTL_MS / 3600000)}h` : "no password set (local mode)",
          recentAudit: userRows("audit", user).slice(-10).map(publicRecord)
        });
      }
      if (pathname === "/api/feedback" && req.method === "POST") {
        const body = await readBody(req, 16384);
        const rec = store.insert("feedback", { id: crypto.randomUUID(), _user: user,
          rating: body.rating === "down" ? "down" : "up", agent: String(body.agent || "conversation"),
          note: String(body.note || "").slice(0, 500), createdAt: new Date().toISOString() });
        return sendJson(res, 201, { feedback: publicRecord(rec), note: "Feedback improves suggestions only. HP never modifies its own code, models or permissions." });
      }
      if (pathname === "/api/usage" && req.method === "GET") {
        const rows = userRows("usage", user);
        const feedback = userRows("feedback", user);
        const runs = userRows("agentRuns", user);
        const repeated = {};
        for (const r of runs) { const key = String(r.text || "").toLowerCase().slice(0, 60); repeated[key] = (repeated[key] || 0) + 1; }
        return sendJson(res, 200, {
          requests: rows.length,
          totalTokens: rows.reduce((a, r) => a + (r.totalTokens || 0), 0),
          providers: [...new Set(rows.map(r => r.provider))],
          feedback: { up: feedback.filter(f => f.rating === "up").length, down: feedback.filter(f => f.rating === "down").length },
          workflowSuggestions: Object.entries(repeated).filter(([, n]) => n >= 3)
            .map(([cmd, n]) => ({ command: cmd, times: n, suggestion: "You repeat this often. Consider a scheduled automation (Agents tab)." })),
          costNote: "Tokens are real provider usage when returned; cost is not invented."
        });
      }
      if (pathname === "/api/notifications" && req.method === "GET")
        return sendJson(res, 200, { notifications: userRows("notifications", user).sort((a,b)=>String(b.createdAt).localeCompare(String(a.createdAt))).slice(0,50).map(publicRecord) });
      if (pathname === "/api/notifications/read" && req.method === "POST") {
        for (const n of userRows("notifications", user)) if (!n.read) store.update("notifications", n.id, { read: true });
        return sendJson(res, 200, { ok: true });
      }

      return sendJson(res, 404, { error: "Not found." });
    } catch (e) {
      console.error(JSON.stringify({ id: requestId, error: e.message })); logError(e.message, pathname);
      if (!res.headersSent) return sendJson(res, e.status || 500, { error: e.message || "Server error." });
      res.end();
    }
  });
}

if (require.main === module) {
  try {
    const migration = runMigrations();
    if (migration.migrated) console.log("Schema migrated " + migration.from + " -> " + migration.to + " (pre-migration backup: " + migration.backupFile + ")");
    if (!migration.ok) console.error("Migration failed and was rolled back:", migration.error);
    const startupBackup = createRecoveryBackup({ reason: "startup" });
    console.log("Startup recovery backup: " + startupBackup.file + " (" + startupBackup.bytes + " bytes, keep last " + env("BACKUP_KEEP", "5") + ")");
  } catch (e) { console.error("Startup backup/migration warning:", e.message); }
  createServer().listen(PORT, HOST, () => {
    console.log("==================================================");
    console.log("  HP AI Voice Assistant v" + HPCore.VERSION);
    console.log("  Open:  http://localhost:" + PORT);
    console.log("  Database: " + store.kind);
    console.log("  Cloud AI: " + (aiConfig().configured ? "CONFIGURED (" + aiConfig().provider + ")" : "NOT_CONFIGURED (Offline Agent active)"));
    console.log("  Voice cloning: " + (voiceProviderConfig().configured ? "CONFIGURED" : "NOT_CONFIGURED (default voice)"));
    console.log("  Keep this window open. Press Ctrl+C to stop.");
    console.log("==================================================");
  });
  setInterval(() => { deliverDueReminders().catch(e => console.error("scheduler:", e.message)); }, 20000);
  setInterval(() => { processJobs().catch(e => logError(e.message, "jobs")); runSchedules().catch(e => logError(e.message, "schedules")); }, 30000);
  processJobs().catch(() => {}); /* restart-safe: queued jobs resume */
}

module.exports = { createServer, store, applyActions, snapshot, aiConfig, voiceProviderConfig, visionConfig, audioKind, imageKind, validateUpload, checkCloudHealth, makeSessionToken, verifySessionToken, SESSION_TTL_MS, sentenceChunks, privacyModeOn, createRecoveryBackup, restoreRecoveryBackup, pruneRecoveryBackups, runMigrations, readSchemaVersion, CURRENT_SCHEMA_VERSION, encryptPushPayload, deliverDueReminders, runCodeSandbox, runPythonRestricted, guardUntrustedText, explainCodeError, extractReadable, enqueueJob, processJobs, createBackup, DATA_DIR };
