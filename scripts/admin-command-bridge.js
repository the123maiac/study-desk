#!/usr/bin/env node
/**
 * Admin Direct Command Bridge for Antigravity
 *
 * Usage:
 *   node scripts/admin-command-bridge.js list
 *   node scripts/admin-command-bridge.js pending
 *   node scripts/admin-command-bridge.js reply <cmd_id> <status: running|done|error> <message>
 */

const fs = require("fs");
const path = require("path");

const ROOT = path.resolve(__dirname, "..");
const API_BASE = process.env.STUDYDESK_API || "https://wisp-server-production-904d33b2.up.railway.app";

function loadAdminKey() {
  if (process.env.SUGGESTION_ADMIN_KEY) return process.env.SUGGESTION_ADMIN_KEY.trim();
  const envFile = path.join(ROOT, ".env.local");
  if (fs.existsSync(envFile)) {
    const m = fs.readFileSync(envFile, "utf8").match(/^SUGGESTION_ADMIN_KEY=(.+)$/m);
    if (m) return m[1].trim();
  }
  return "";
}

const ADMIN_KEY = loadAdminKey();
if (!ADMIN_KEY) {
  console.error("Missing SUGGESTION_ADMIN_KEY in .env.local");
  process.exit(1);
}

async function main() {
  const [, , cmd = "list", id, status, ...rest] = process.argv;

  if (cmd === "list" || cmd === "pending") {
    const res = await fetch(`${API_BASE}/api/admin/commands`, {
      headers: { "X-Admin-Key": ADMIN_KEY },
    });
    const data = await res.json();
    let list = data.commands || [];
    if (cmd === "pending") list = list.filter((c) => c.status === "pending");
    if (!list.length) {
      console.log(cmd === "pending" ? "NO_PENDING_COMMANDS" : "No admin commands yet.");
      return;
    }
    for (const c of list) {
      console.log(`[${c.status.toUpperCase()}] ${c.id}: ${c.prompt}`);
      if (c.reply) console.log(`  Reply: ${c.reply}`);
    }
    return;
  }

  if (cmd === "reply") {
    if (!id || !status) {
      console.error("Usage: node scripts/admin-command-bridge.js reply <id> <running|done|error> <message>");
      process.exit(1);
    }
    const reply = rest.join(" ");
    const res = await fetch(`${API_BASE}/api/admin/commands/${encodeURIComponent(id)}/reply`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Admin-Key": ADMIN_KEY },
      body: JSON.stringify({ status, reply }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || `Reply failed (${res.status})`);
    console.log(`Updated ${id} -> ${status}`);
    return;
  }

  console.error("Unknown command:", cmd);
  process.exit(1);
}

main().catch((err) => {
  console.error("Error:", err.message);
  process.exit(1);
});
