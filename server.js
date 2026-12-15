const dns = require("dns");
dns.setDefaultResultOrder("ipv4first");
const http = require("http");
const https = require("https");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { Readable } = require("stream");
const express = require("express");
const { WebSocketServer } = require("ws");
const { server: wisp } = require("@mercuryworkshop/wisp-js/server");

const app = express();
const PORT = process.env.PORT || 8080;

// CORS headers for cross-origin static frontends (Surge / Netlify / Cloudflare Pages)
app.use((req, res, next) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, PUT, DELETE, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization, X-Requested-With, X-StudyDesk-Token, X-Admin-Key");
  if (req.method === "OPTIONS") return res.sendStatus(204);
  next();
});

// ========== STUDYDESK ACCOUNTS & SYNC ==========
const DATA_FILE = path.join("/tmp", "studydesk-store.json");
const TOKEN_SECRET = process.env.AUTH_SECRET || process.env.NVIDIA_API_KEY || "studydesk-local-secret-v1";

let store = {
  users: {}, // usernameLower -> { username, salt, hash, color, role, createdAt, data: { customApps: [], prefs: {} } }
  channels: {
    general: [],
    gaming: [],
    minecraft: [],
    "geometry-dash": [],
    homework: [],
    "off-topic": [],
  },
  suggestions: [], // { id, title, description, category, author, votes, voters, status, buildNotes, createdAt, updatedAt, shippedAt }
  dnsLinks: [
    { domain: "wisp-server-production-904d33b2.up.railway.app", label: "Railway Direct (Non-Surge)", type: "railway", addedAt: Date.now() },
  ],
  adminCommands: [], // { id, prompt, status, reply, createdAt, updatedAt }
};

function loadStore() {
  try {
    if (fs.existsSync(DATA_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(DATA_FILE, "utf8"));
      if (parsed && parsed.users) store.users = parsed.users;
      if (parsed && parsed.channels) store.channels = { ...store.channels, ...parsed.channels };
      if (parsed && Array.isArray(parsed.suggestions)) store.suggestions = parsed.suggestions;
      if (parsed && Array.isArray(parsed.dnsLinks) && parsed.dnsLinks.length) store.dnsLinks = parsed.dnsLinks;
      if (parsed && Array.isArray(parsed.adminCommands)) store.adminCommands = parsed.adminCommands;
    }
  } catch (e) {
    console.error("Failed to load store:", e.message);
  }
}
loadStore();

function seedAdminUser() {
  const adminPass = String(process.env.ADMIN_PASSWORD || "").trim();
  if (!adminPass) return;
  const existing = store.users["admin"];
  if (!existing) {
    const salt = crypto.randomBytes(16).toString("hex");
    store.users["admin"] = {
      username: "admin",
      salt,
      hash: hashPassword(adminPass, salt),
      color: "#f43f5e",
      role: "admin",
      createdAt: Date.now(),
      data: { customApps: [], prefs: {} },
    };
    scheduleSave();
  } else {
    existing.role = "admin";
    const expectedHash = hashPassword(adminPass, existing.salt);
    if (!safeEqual(existing.hash, expectedHash)) {
      existing.hash = expectedHash;
      scheduleSave();
    }
  }
}
seedAdminUser();

let saveTimer = null;
function scheduleSave() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    try {
      fs.writeFileSync(DATA_FILE, JSON.stringify(store));
    } catch {}
  }, 500);
}

function hashPassword(password, salt) {
  return crypto.scryptSync(password, salt, 32).toString("hex");
}

function safeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const ba = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

function hasOwn(obj, key) {
  return Boolean(obj && Object.prototype.hasOwnProperty.call(obj, key));
}

function signToken(username) {
  const payload = Buffer.from(JSON.stringify({ u: username, iat: Date.now() })).toString("base64url");
  const sig = crypto.createHmac("sha256", TOKEN_SECRET).update(payload).digest("base64url");
  return `${payload}.${sig}`;
}

function verifyToken(token) {
  if (!token || typeof token !== "string") return null;
  const parts = token.split(".");
  if (parts.length !== 2) return null;
  const expected = crypto.createHmac("sha256", TOKEN_SECRET).update(parts[0]).digest("base64url");
  if (!safeEqual(parts[1], expected)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(parts[0], "base64url").toString("utf8"));
    return parsed?.u || null;
  } catch {
    return null;
  }
}

function getUserByToken(token) {
  const username = verifyToken(token);
  if (!username) return null;
  const key = username.toLowerCase();
  return hasOwn(store.users, key) ? store.users[key] : null;
}

function getAuthUser(req) {
  const auth = req.headers.authorization || "";
  const token = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
  return getUserByToken(token);
}

const AVATAR_COLORS = ["#1a9fff", "#5865f2", "#22c55e", "#f59e0b", "#ec4899", "#a855f7", "#06b6d4", "#ef4444"];

app.post("/api/auth/signup", express.json({ limit: "64kb", type: ["application/json", "text/plain"] }), (req, res) => {
  const rawUser = String(req.body?.username || "").trim();
  const password = String(req.body?.password || "");
  if (!/^[a-zA-Z0-9_.-]{3,20}$/.test(rawUser)) {
    return res.status(400).json({ error: "Username must be 3-20 characters (letters, numbers, _ . -)." });
  }
  if (password.length < 4 || password.length > 100) {
    return res.status(400).json({ error: "Password must be at least 4 characters." });
  }
  const key = rawUser.toLowerCase();
  if (hasOwn(store.users, key)) {
    return res.status(409).json({ error: "Username is already taken." });
  }
  const salt = crypto.randomBytes(16).toString("hex");
  const hash = hashPassword(password, salt);
  const color = AVATAR_COLORS[Math.floor(Math.random() * AVATAR_COLORS.length)];
  const user = {
    username: rawUser,
    salt,
    hash,
    color,
    createdAt: Date.now(),
    data: { customApps: [], prefs: {} },
  };
  store.users[key] = user;
  scheduleSave();
  res.json({
    token: signToken(user.username),
    user: { username: user.username, color: user.color, role: user.role || "user", data: user.data },
  });
});

app.post("/api/auth/login", express.json({ limit: "64kb", type: ["application/json", "text/plain"] }), (req, res) => {
  const rawUser = String(req.body?.username || "").trim();
  const password = String(req.body?.password || "");
  const key = rawUser.toLowerCase();
  const user = hasOwn(store.users, key) ? store.users[key] : null;
  if (!user) {
    return res.status(401).json({ error: "Invalid username or password." });
  }
  const hash = hashPassword(password, user.salt);
  if (!safeEqual(hash, user.hash)) {
    return res.status(401).json({ error: "Invalid username or password." });
  }
  res.json({
    token: signToken(user.username),
    user: { username: user.username, color: user.color, role: user.role || "user", data: user.data || { customApps: [], prefs: {} } },
  });
});

app.get("/api/auth/me", (req, res) => {
  const user = getAuthUser(req);
  if (!user) return res.status(401).json({ error: "Not signed in." });
  res.json({
    user: { username: user.username, color: user.color, role: user.role || "user", data: user.data || { customApps: [], prefs: {} } },
  });
});

app.post("/api/auth/sync", express.json({ limit: "256kb", type: ["application/json", "text/plain"] }), (req, res) => {
  const user = getAuthUser(req);
  if (!user) return res.status(401).json({ error: "Not signed in." });
  if (req.body && typeof req.body === "object") {
    user.data = {
      customApps: Array.isArray(req.body.customApps) ? req.body.customApps.slice(0, 60) : user.data?.customApps || [],
      prefs: req.body.prefs && typeof req.body.prefs === "object" ? req.body.prefs : user.data?.prefs || {},
    };
    scheduleSave();
  }
  res.json({ ok: true, data: user.data });
});

let cachedMirrors = [];
try {
  cachedMirrors = JSON.parse(fs.readFileSync(path.join(__dirname, "mirrors.json"), "utf8"));
} catch {}

app.get("/api/mirrors", (req, res) => {
  const user = getAuthUser(req);
  if (!user) {
    return res.status(401).json({ error: "Sign up or log in to a StudyDesk account to view mirror links." });
  }
  res.json({ mirrors: cachedMirrors, dnsLinks: store.dnsLinks || [] });
});

function hasAdminKey(req) {
  const adminKey = process.env.SUGGESTION_ADMIN_KEY;
  const provided = String(req.headers["x-admin-key"] || "").trim();
  return Boolean(adminKey && provided && safeEqual(provided, adminKey));
}

function isAdminRequest(req) {
  if (hasAdminKey(req)) return true;
  const user = getAuthUser(req);
  return Boolean(user && (user.role === "admin" || user.username.toLowerCase() === "admin"));
}

// ========== DNS & ALT LINKS (ADMIN MANAGEABLE) ==========
app.get("/api/dns-links", (req, res) => {
  const user = getAuthUser(req);
  if (!user && !hasAdminKey(req)) {
    return res.status(401).json({ error: "Sign in to view DNS links." });
  }
  res.json({ dnsLinks: store.dnsLinks || [] });
});

app.post("/api/admin/dns-links", express.json({ limit: "16kb", type: ["application/json", "text/plain"] }), (req, res) => {
  if (!isAdminRequest(req)) return res.status(403).json({ error: "Admin access required." });
  const rawDomain = String(req.body?.domain || "").trim().toLowerCase().replace(/^https?:\/\//, "").replace(/\/.*$/, "");
  const label = String(req.body?.label || "FreeDNS Mirror").trim().slice(0, 60);
  const type = String(req.body?.type || "freedns").trim().toLowerCase().slice(0, 24);
  if (!rawDomain || !/^[a-z0-9.-]+\.[a-z]{2,}$/.test(rawDomain)) {
    return res.status(400).json({ error: "Enter a valid domain (e.g. math-notes.mooo.com)." });
  }
  if (!Array.isArray(store.dnsLinks)) store.dnsLinks = [];
  if (!store.dnsLinks.some((d) => d.domain === rawDomain)) {
    store.dnsLinks.unshift({ domain: rawDomain, label, type, addedAt: Date.now() });
    scheduleSave();
  }
  res.json({ ok: true, dnsLinks: store.dnsLinks });
});

app.delete("/api/admin/dns-links/:domain", (req, res) => {
  if (!isAdminRequest(req)) return res.status(403).json({ error: "Admin access required." });
  const target = String(req.params.domain || "").trim().toLowerCase();
  store.dnsLinks = (store.dnsLinks || []).filter((d) => d.domain !== target);
  scheduleSave();
  res.json({ ok: true, dnsLinks: store.dnsLinks });
});

// ========== ADMIN DIRECT COMMAND CONSOLE (TALK DIRECTLY TO ANTIGRAVITY) ==========
app.get("/api/admin/commands", (req, res) => {
  if (!isAdminRequest(req)) return res.status(403).json({ error: "Admin access required." });
  res.json({ commands: (store.adminCommands || []).slice(0, 100) });
});

app.post("/api/admin/commands", express.json({ limit: "32kb", type: ["application/json", "text/plain"] }), (req, res) => {
  if (!isAdminRequest(req)) return res.status(403).json({ error: "Admin access required." });
  const prompt = String(req.body?.prompt || "").trim();
  if (!prompt || prompt.length > 2000) {
    return res.status(400).json({ error: "Command must be 1-2000 characters." });
  }
  const cmd = {
    id: "cmd_" + crypto.randomBytes(5).toString("hex"),
    prompt,
    status: "pending",
    reply: "",
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
  if (!Array.isArray(store.adminCommands)) store.adminCommands = [];
  store.adminCommands.unshift(cmd);
  if (store.adminCommands.length > 100) store.adminCommands = store.adminCommands.slice(0, 100);
  scheduleSave();
  res.status(201).json({ command: cmd });
});

app.post("/api/admin/commands/:id/reply", express.json({ limit: "64kb", type: ["application/json", "text/plain"] }), (req, res) => {
  if (!hasAdminKey(req)) return res.status(401).json({ error: "Unauthorized admin key." });
  const id = String(req.params.id || "").trim();
  const cmd = (store.adminCommands || []).find((c) => c.id === id);
  if (!cmd) return res.status(404).json({ error: "Command not found." });
  const status = String(req.body?.status || "").trim().toLowerCase();
  if (["pending", "running", "done", "error"].includes(status)) cmd.status = status;
  if (typeof req.body?.reply === "string") cmd.reply = req.body.reply.slice(0, 4000);
  cmd.updatedAt = Date.now();
  scheduleSave();
  res.json({ ok: true, command: cmd });
});

// ========== COMMUNITY SUGGESTIONS (CLAUDE -> ANTIGRAVITY PIPELINE) ==========
const SUGGESTION_CATEGORIES = new Set(["feature", "ui", "game", "proxy", "bug"]);
const SUGGESTION_STATUSES = new Set(["pending", "building", "reviewing", "shipped", "declined"]);
const suggestionSubmitLog = new Map(); // ip -> timestamps[]

function sanitizeSuggestionPublic(s, voterId) {
  return {
    id: s.id,
    title: s.title,
    description: s.description,
    category: s.category,
    author: s.author,
    votes: s.votes || 1,
    voted: Boolean(voterId && Array.isArray(s.voters) && s.voters.includes(voterId)),
    status: s.status || "pending",
    buildNotes: s.buildNotes || "",
    createdAt: s.createdAt,
    updatedAt: s.updatedAt || s.createdAt,
    shippedAt: s.shippedAt || null,
  };
}

app.get("/api/suggestions", (req, res) => {
  const voterId = String(req.query.voter || "").trim().slice(0, 64);
  const statusFilter = String(req.query.status || "").trim().toLowerCase();
  let list = Array.isArray(store.suggestions) ? store.suggestions : [];
  if (statusFilter && SUGGESTION_STATUSES.has(statusFilter)) {
    list = list.filter((s) => s.status === statusFilter);
  }
  const order = { building: 0, reviewing: 1, pending: 2, shipped: 3, declined: 4 };
  const sorted = [...list].sort((a, b) => {
    const oa = order[a.status] ?? 5;
    const ob = order[b.status] ?? 5;
    if (oa !== ob) return oa - ob;
    if ((b.votes || 0) !== (a.votes || 0)) return (b.votes || 0) - (a.votes || 0);
    return (b.createdAt || 0) - (a.createdAt || 0);
  });
  res.json({ suggestions: sorted.map((s) => sanitizeSuggestionPublic(s, voterId)) });
});

app.post("/api/suggestions", express.json({ limit: "32kb", type: ["application/json", "text/plain"] }), (req, res) => {
  const ip = String(req.headers["x-forwarded-for"] || req.socket.remoteAddress || "unknown").split(",")[0].trim();
  const now = Date.now();
  const recent = (suggestionSubmitLog.get(ip) || []).filter((t) => now - t < 5 * 60 * 1000);
  if (recent.length >= 6) {
    return res.status(429).json({ error: "Too many suggestions submitted. Please wait a few minutes." });
  }

  const title = String(req.body?.title || "").trim().replace(/\s+/g, " ");
  const description = String(req.body?.description || "").trim();
  const rawCategory = String(req.body?.category || "feature").trim().toLowerCase();
  const category = SUGGESTION_CATEGORIES.has(rawCategory) ? rawCategory : "feature";
  const voterId = String(req.body?.voterId || "").trim().slice(0, 64);

  if (title.length < 3 || title.length > 90) {
    return res.status(400).json({ error: "Title must be 3-90 characters." });
  }
  if (description.length < 5 || description.length > 800) {
    return res.status(400).json({ error: "Description must be 5-800 characters." });
  }

  const authUser = getAuthUser(req);
  const rawAuthor = String(req.body?.author || "").trim().slice(0, 24);
  const author = authUser ? authUser.username : (rawAuthor || "Guest");

  const item = {
    id: "sug_" + crypto.randomBytes(5).toString("hex"),
    title,
    description,
    category,
    author,
    votes: 1,
    voters: voterId ? [voterId] : [],
    status: "pending",
    buildNotes: "",
    createdAt: now,
    updatedAt: now,
    shippedAt: null,
  };

  if (!Array.isArray(store.suggestions)) store.suggestions = [];
  store.suggestions.unshift(item);
  if (store.suggestions.length > 300) store.suggestions = store.suggestions.slice(0, 300);
  recent.push(now);
  suggestionSubmitLog.set(ip, recent);
  scheduleSave();

  res.status(201).json({ suggestion: sanitizeSuggestionPublic(item, voterId) });
});

app.post("/api/suggestions/:id/vote", express.json({ limit: "8kb", type: ["application/json", "text/plain"] }), (req, res) => {
  const id = String(req.params.id || "").trim();
  const voterId = String(req.body?.voterId || "").trim().slice(0, 64) ||
    String(req.headers["x-forwarded-for"] || req.socket.remoteAddress || "anon").split(",")[0].trim();
  const item = (store.suggestions || []).find((s) => s.id === id);
  if (!item) return res.status(404).json({ error: "Suggestion not found." });
  if (!Array.isArray(item.voters)) item.voters = [];
  const idx = item.voters.indexOf(voterId);
  if (idx >= 0) {
    item.voters.splice(idx, 1);
    item.votes = Math.max(0, (item.votes || 1) - 1);
  } else {
    item.voters.push(voterId);
    if (item.voters.length > 500) item.voters = item.voters.slice(-500);
    item.votes = (item.votes || 0) + 1;
  }
  scheduleSave();
  res.json({ suggestion: sanitizeSuggestionPublic(item, voterId) });
});

app.post("/api/suggestions/:id/status", express.json({ limit: "16kb" }), (req, res) => {
  const adminKey = process.env.SUGGESTION_ADMIN_KEY;
  const provided = String(req.headers["x-admin-key"] || "").trim();
  if (!adminKey || !safeEqual(provided, adminKey)) {
    return res.status(401).json({ error: "Unauthorized admin key." });
  }
  const id = String(req.params.id || "").trim();
  const item = (store.suggestions || []).find((s) => s.id === id);
  if (!item) return res.status(404).json({ error: "Suggestion not found." });

  const status = String(req.body?.status || "").trim().toLowerCase();
  if (status && SUGGESTION_STATUSES.has(status)) {
    item.status = status;
    if (status === "shipped") item.shippedAt = Date.now();
  }
  if (typeof req.body?.buildNotes === "string") {
    item.buildNotes = req.body.buildNotes.trim().slice(0, 600);
  }
  item.updatedAt = Date.now();
  scheduleSave();
  res.json({ suggestion: sanitizeSuggestionPublic(item, "") });
});

// ========== NVIDIA NIM AI RELAY ==========
const AI_FREE_MODELS = [
  "poolside/laguna-xs-2.1",
  "nvidia/nemotron-3.5-lightning-30b-a3b",
];
const AI_PRO_MODELS = [
  "nvidia/nemotron-3-ultra-550b-a55b",
  "nvidia/nemotron-3.5-super-vl-120b-a12b",
];
const AI_FALLBACK_MODELS = [...AI_PRO_MODELS, ...AI_FREE_MODELS];

app.get("/api/ai/models", (req, res) => {
  const sdToken = String(req.headers["x-studydesk-token"] || "").trim();
  const signedIn = Boolean(getUserByToken(sdToken) || getAuthUser(req));
  res.json({
    signedIn,
    freeModels: AI_FREE_MODELS,
    proModels: AI_PRO_MODELS,
  });
});

app.use("/ai/v1", express.raw({ type: "*/*", limit: "10mb" }), async (req, res) => {
  try {
    const clientAuth = req.headers.authorization;
    const hasOwnKey = Boolean(clientAuth && clientAuth.trim() && clientAuth.trim() !== "Bearer");
    const serverKey = process.env.NVIDIA_API_KEY;
    const authHeader = hasOwnKey
      ? clientAuth
      : serverKey
        ? `Bearer ${serverKey}`
        : null;

    if (!authHeader) {
      return res.status(500).json({ error: { message: "NVIDIA_API_KEY is not configured on the server." } });
    }

    const sdToken = String(req.headers["x-studydesk-token"] || "").trim();
    const sdUser = getUserByToken(sdToken);

    const targetUrl = `https://integrate.api.nvidia.com/v1${req.url}`;
    const headers = {
      Authorization: authHeader,
      Accept: req.headers.accept || "application/json",
    };
    if (req.headers["content-type"]) {
      headers["Content-Type"] = req.headers["content-type"];
    }

    const isChatCompletions =
      req.method === "POST" && /^\/chat\/completions(\?|$)/.test(req.url);

    let parsedBody = null;
    if (isChatCompletions && req.body && req.body.length > 0) {
      try {
        parsedBody = JSON.parse(req.body.toString("utf8"));
      } catch {}
    }

    // Gate better/flagship AI models behind StudyDesk account sign-in (unless user supplies their own API key)
    const isGuestRelay = !hasOwnKey && !sdUser;
    if (isChatCompletions && isGuestRelay) {
      const requestedModel = parsedBody?.model || "";
      if (!AI_FREE_MODELS.includes(requestedModel)) {
        return res.status(401).json({
          error: {
            code: "AUTH_REQUIRED",
            message:
              "Sign in to a StudyDesk account to unlock flagship AI models (Nemotron 3 Ultra 550B & Nemotron 3.5 Super 120B). Guests can use Laguna XS 2.1 and Nemotron 3.5 Lightning 30B for free.",
          },
        });
      }
    }

    const fallbackPool = isGuestRelay ? AI_FREE_MODELS : AI_FALLBACK_MODELS;
    const tryModels = parsedBody?.model
      ? [parsedBody.model, ...fallbackPool.filter((m) => m !== parsedBody.model)]
      : [null];

    let upstream = null;
    let lastErrorText = null;

    for (let i = 0; i < tryModels.length; i++) {
      const m = tryModels[i];
      const fetchOpts = { method: req.method, headers };
      if (parsedBody && m) {
        fetchOpts.body = JSON.stringify({ ...parsedBody, model: m });
      } else if (req.method !== "GET" && req.method !== "HEAD" && req.body && req.body.length > 0) {
        fetchOpts.body = req.body;
      }

      upstream = await fetch(targetUrl, fetchOpts);
      if (upstream.ok || !parsedBody || i === tryModels.length - 1) {
        break;
      }

      if ([400, 404, 410, 500, 502, 503].includes(upstream.status)) {
        lastErrorText = await upstream.text().catch(() => "");
        if (
          upstream.status === 404 ||
          upstream.status === 410 ||
          upstream.status >= 500 ||
          /DEGRADED|not found|cannot be invoked/i.test(lastErrorText)
        ) {
          console.log(`[ai-relay] Model ${m} failed (${upstream.status}), falling back...`);
          continue;
        }
        res.status(upstream.status);
        const ct = upstream.headers.get("content-type");
        if (ct) res.setHeader("Content-Type", ct);
        return res.send(lastErrorText);
      }
      break;
    }

    res.status(upstream.status);
    const ct = upstream.headers.get("content-type");
    if (ct) res.setHeader("Content-Type", ct);

    if (upstream.body) {
      Readable.fromWeb(upstream.body).pipe(res);
    } else {
      res.end();
    }
  } catch (err) {
    console.error("AI proxy error:", err);
    if (!res.headersSent) {
      res.status(502).json({ error: { message: "AI relay error: " + err.message } });
    }
  }
});

// ========== GEOMETRY DASH IPv4 RELAY ==========
function httpRequestIPv4(targetUrl, method, headers, bodyBuf, redirectsLeft = 5) {
  return new Promise((resolve, reject) => {
    const u = new URL(targetUrl);
    const mod = u.protocol === "https:" ? https : http;
    const reqHeaders = { ...headers };
    if (bodyBuf && bodyBuf.length > 0) {
      reqHeaders["Content-Length"] = String(bodyBuf.length);
    }
    const r = mod.request(
      {
        protocol: u.protocol,
        hostname: u.hostname,
        port: u.port || (u.protocol === "https:" ? 443 : 80),
        path: u.pathname + u.search,
        method,
        headers: reqHeaders,
        family: 4,
        timeout: 15000,
      },
      (res) => {
        if (
          redirectsLeft > 0 &&
          [301, 302, 303, 307, 308].includes(res.statusCode) &&
          res.headers.location
        ) {
          res.resume();
          const nextUrl = new URL(res.headers.location, targetUrl).href;
          const nextMethod = res.statusCode === 303 ? "GET" : method;
          const nextBody = res.statusCode === 303 ? null : bodyBuf;
          httpRequestIPv4(nextUrl, nextMethod, headers, nextBody, redirectsLeft - 1).then(resolve, reject);
          return;
        }
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          resolve({
            status: res.statusCode || 502,
            headers: res.headers,
            body: Buffer.concat(chunks),
          });
        });
      }
    );
    r.on("timeout", () => r.destroy(new Error("Upstream timeout")));
    r.on("error", reject);
    if (bodyBuf && bodyBuf.length > 0) r.write(bodyBuf);
    r.end();
  });
}

app.all("/gd-proxy", express.raw({ type: "*/*", limit: "25mb" }), async (req, res) => {
  const t0 = Date.now();
  try {
    const rawTarget = req.query.url;
    if (!rawTarget || typeof rawTarget !== "string" || !/^https?:\/\//i.test(rawTarget)) {
      return res.status(400).send("Missing or invalid url parameter");
    }

    const parsed = new URL(rawTarget);
    const isBoomlings = /(^|\.)boomlings\.com$/i.test(parsed.hostname);
    const headers = {};
    if (isBoomlings && req.method === "POST") {
      headers["Content-Type"] = "application/x-www-form-urlencoded";
    } else if (req.headers["content-type"]) {
      headers["Content-Type"] = req.headers["content-type"];
    }
    if (req.headers.range) headers["Range"] = req.headers.range;
    headers["User-Agent"] = isBoomlings
      ? ""
      : "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/126.0.0.0 Safari/537.36";

    let bodyBuf = null;
    if (req.method !== "GET" && req.method !== "HEAD" && req.body && req.body.length > 0) {
      bodyBuf = isBoomlings
        ? Buffer.from(req.body.toString("utf8").replace(/\0+$/g, ""), "utf8")
        : req.body;
    }

    const upstream = await httpRequestIPv4(rawTarget, req.method, headers, bodyBuf);
    const buf = upstream.body;
    res.status(upstream.status);
    if (upstream.headers["content-type"]) res.setHeader("Content-Type", upstream.headers["content-type"]);
    if (upstream.headers["content-range"]) res.setHeader("Content-Range", upstream.headers["content-range"]);
    if (upstream.headers["accept-ranges"]) res.setHeader("Accept-Ranges", upstream.headers["accept-ranges"]);
    res.setHeader("Content-Length", buf.length);
    res.send(buf);
  } catch (err) {
    console.error(`[gd-proxy] ERR (${Date.now() - t0}ms):`, err.message);
    if (!res.headersSent) res.status(502).send("GD proxy error: " + err.message);
  }
});

app.use(express.static(path.join(__dirname, "public")));

app.get("/health", (req, res) => {
  res.json({
    ok: true,
    service: "study-desk-os-backend",
    aiConfigured: Boolean(process.env.NVIDIA_API_KEY),
    users: Object.keys(store.users).length,
  });
});

// ========== REAL-TIME DISCORD-STYLE CHAT WEBSOCKET (/chat-ws) ==========
const chatWss = new WebSocketServer({ noServer: true });
const chatClients = new Set();

function broadcastChat(payload) {
  const raw = JSON.stringify(payload);
  for (const ws of chatClients) {
    if (ws.readyState === 1) ws.send(raw);
  }
}

function getOnlineMembers() {
  const map = new Map();
  for (const ws of chatClients) {
    if (ws.readyState === 1 && ws.user) {
      map.set(ws.user.username.toLowerCase(), {
        username: ws.user.username,
        color: ws.user.color,
        channel: ws.channel || "general",
      });
    }
  }
  return Array.from(map.values());
}

chatWss.on("connection", (ws) => {
  ws.user = { username: "Guest-" + Math.floor(1000 + Math.random() * 9000), color: "#64748b", guest: true };
  ws.channel = "general";
  chatClients.add(ws);

  ws.send(JSON.stringify({
    type: "init",
    channels: Object.keys(store.channels),
    history: store.channels,
    members: getOnlineMembers(),
  }));
  broadcastChat({ type: "members", members: getOnlineMembers() });

  ws.on("message", (raw) => {
    let msg;
    try { msg = JSON.parse(raw.toString("utf8")); } catch { return; }
    if (!msg || typeof msg !== "object") return;

    if (msg.type === "auth") {
      const rec = getUserByToken(msg.token);
      if (rec) {
        ws.user = { username: rec.username, color: rec.color, guest: false };
      } else if (msg.guestName && typeof msg.guestName === "string") {
        const clean = msg.guestName.trim().slice(0, 20);
        if (clean) ws.user = { username: clean, color: "#94a3b8", guest: true };
      }
      broadcastChat({ type: "members", members: getOnlineMembers() });
      return;
    }

    if (msg.type === "join" && typeof msg.channel === "string") {
      const ch = msg.channel.toLowerCase().replace(/[^a-z0-9-]/g, "").slice(0, 24);
      if (ch && hasOwn(store.channels, ch)) {
        ws.channel = ch;
        broadcastChat({ type: "members", members: getOnlineMembers() });
      }
      return;
    }

    if (msg.type === "create_channel" && typeof msg.name === "string") {
      const ch = msg.name.toLowerCase().replace(/[^a-z0-9-]/g, "-").replace(/-+/g, "-").replace(/^-|-$/g, "").slice(0, 24);
      if (ch && !hasOwn(store.channels, ch) && Object.keys(store.channels).length < 20) {
        store.channels[ch] = [];
        scheduleSave();
        broadcastChat({ type: "channels", channels: Object.keys(store.channels) });
      }
      return;
    }

    if (msg.type === "typing") {
      const ch = hasOwn(store.channels, msg.channel) ? msg.channel : ws.channel;
      broadcastChat({ type: "typing", channel: ch, username: ws.user.username });
      return;
    }

    if (msg.type === "message") {
      const ch = hasOwn(store.channels, msg.channel) ? msg.channel : ws.channel;
      const text = String(msg.text || "").trim().slice(0, 1000);
      const imageUrl = typeof msg.imageUrl === "string" && /^https?:\/\//i.test(msg.imageUrl.trim())
        ? msg.imageUrl.trim().slice(0, 500)
        : null;
      if (!text && !imageUrl) return;

      const replyTo =
        msg.replyTo && typeof msg.replyTo === "object"
          ? {
              id: String(msg.replyTo.id || ""),
              username: String(msg.replyTo.username || "").slice(0, 24),
              text: String(msg.replyTo.text || "").slice(0, 100),
            }
          : null;

      const entry = {
        id: crypto.randomBytes(6).toString("hex"),
        channel: ch,
        username: ws.user.username,
        color: ws.user.color,
        verified: !ws.user.guest,
        text,
        imageUrl,
        replyTo,
        reactions: {},
        ts: Date.now(),
      };
      store.channels[ch].push(entry);
      if (store.channels[ch].length > 100) store.channels[ch].shift();
      scheduleSave();
      broadcastChat({ type: "message", message: entry });
      return;
    }

    if (msg.type === "react" && typeof msg.channel === "string" && typeof msg.id === "string" && typeof msg.emoji === "string") {
      if (!hasOwn(store.channels, msg.channel)) return;
      const list = store.channels[msg.channel];
      const target = list.find((m) => m.id === msg.id);
      if (!target) return;
      const emoji = msg.emoji.trim().slice(0, 8);
      if (!emoji || emoji === "__proto__" || emoji === "constructor" || emoji === "prototype") return;
      if (!target.reactions) target.reactions = {};
      if (!hasOwn(target.reactions, emoji) || !Array.isArray(target.reactions[emoji])) target.reactions[emoji] = [];
      const u = ws.user.username;
      const idx = target.reactions[emoji].indexOf(u);
      if (idx >= 0) target.reactions[emoji].splice(idx, 1);
      else target.reactions[emoji].push(u);
      if (target.reactions[emoji].length === 0) delete target.reactions[emoji];
      scheduleSave();
      broadcastChat({ type: "reaction", channel: msg.channel, id: target.id, reactions: target.reactions });
    }
  });

  ws.on("error", () => {
    chatClients.delete(ws);
  });

  ws.on("close", () => {
    chatClients.delete(ws);
    broadcastChat({ type: "members", members: getOnlineMembers() });
  });
});

const server = app.listen(PORT, "0.0.0.0", () => {
  console.log(`StudyDesk OS backend running at http://0.0.0.0:${PORT}`);
});

server.on("upgrade", (req, socket, head) => {
  if (req.url && req.url.startsWith("/chat-ws")) {
    chatWss.handleUpgrade(req, socket, head, (ws) => {
      chatWss.emit("connection", ws, req);
    });
  } else {
    wisp.routeRequest(req, socket, head);
  }
});
