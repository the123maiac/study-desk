#!/usr/bin/env node
/**
 * StudyDesk Suggestion Autopilot — 100% Claude Code (Build -> Validate -> Self-Fix -> Push -> Publish -> Ship)
 *
 * Usage:
 *   node scripts/suggestion-pipeline.js list
 *   node scripts/suggestion-pipeline.js build [suggestion_id]
 *   node scripts/suggestion-pipeline.js ship <suggestion_id> [notes]
 *   node scripts/suggestion-pipeline.js decline <suggestion_id> <reason>
 *   node scripts/suggestion-pipeline.js watch [interval_sec]
 */

const fs = require("fs");
const path = require("path");
const { spawnSync, execSync } = require("child_process");

const ROOT = path.resolve(__dirname, "..");
const API_BASE = process.env.STUDYDESK_API || "https://wisp-server-production-904d33b2.up.railway.app";
const PRIMARY_SURGE_DOMAIN = process.env.STUDYDESK_SURGE_DOMAIN || "algebra-notes-2026.surge.sh";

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

async function fetchSuggestions(status = "") {
  const url = `${API_BASE}/api/suggestions${status ? `?status=${encodeURIComponent(status)}` : ""}`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`GET ${url} failed (${res.status})`);
  const data = await res.json();
  return data.suggestions || [];
}

async function setSuggestionStatus(id, status, buildNotes) {
  if (!ADMIN_KEY) throw new Error("Missing SUGGESTION_ADMIN_KEY in .env.local or environment.");
  const res = await fetch(`${API_BASE}/api/suggestions/${encodeURIComponent(id)}/status`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Admin-Key": ADMIN_KEY,
    },
    body: JSON.stringify({ status, buildNotes }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Status update failed (${res.status})`);
  return data.suggestion;
}

function validateRepo() {
  const issues = [];

  // 1. server.js syntax
  const srv = spawnSync(process.execPath, ["--check", path.join(ROOT, "server.js")], { encoding: "utf8" });
  if (srv.status !== 0) {
    issues.push(`server.js syntax error: ${(srv.stderr || srv.stdout || "").trim()}`);
  }

  // 2. public/index.html inline script syntax & duplicate IDs check
  const htmlPath = path.join(ROOT, "public", "index.html");
  if (fs.existsSync(htmlPath)) {
    const html = fs.readFileSync(htmlPath, "utf8");
    const ids = [...html.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]).filter((id) => !id.includes("${"));
    const counts = {};
    for (const id of ids) counts[id] = (counts[id] || 0) + 1;
    const dups = Object.entries(counts).filter(([, c]) => c > 1).map(([k]) => k);
    if (dups.length > 0) {
      issues.push(`public/index.html has duplicate DOM IDs: ${dups.join(", ")}`);
    }

    const lines = html.split(/\r?\n/);
    const sIdx = lines.findIndex((l) => l.trim() === "<script>" || l.trim() === '<script type="module">');
    const eIdx = lines.lastIndexOf("  </script>");
    if (sIdx >= 0 && eIdx > sIdx) {
      const tmp = path.join(ROOT, ".agent-bridge", "_validate_index.mjs");
      fs.mkdirSync(path.dirname(tmp), { recursive: true });
      fs.writeFileSync(tmp, lines.slice(sIdx + 1, eIdx).join("\n"));
      const chk = spawnSync(process.execPath, ["--check", tmp], { encoding: "utf8" });
      try { fs.unlinkSync(tmp); } catch {}
      if (chk.status !== 0) {
        issues.push(`public/index.html JS syntax error: ${(chk.stderr || chk.stdout || "").trim()}`);
      }
    }
  }

  return issues;
}

function invokeClaude(prompt) {
  const isWin = process.platform === "win32";
  const claudeCmd = isWin ? "claude.cmd" : "claude";
  return spawnSync(
    claudeCmd,
    ["-p", "--permission-mode", "acceptEdits"],
    { cwd: ROOT, input: prompt, encoding: "utf8", shell: isWin, maxBuffer: 10 * 1024 * 1024 }
  );
}

function publishChanges(item) {
  const status = execSync("git status --porcelain public server.js", { cwd: ROOT, encoding: "utf8" }).trim();
  if (!status) return { pushed: false, deployed: [] };

  const safeTitle = item.title.replace(/["`$\\]/g, "").slice(0, 60);
  execSync("git add public server.js", { cwd: ROOT, stdio: "inherit" });
  execSync(`git commit -m "Suggestion ${item.id}: ${safeTitle}"`, { cwd: ROOT, stdio: "inherit" });
  execSync("git push origin main", { cwd: ROOT, stdio: "inherit" });

  const deployed = [];
  const isWin = process.platform === "win32";
  for (const domain of [PRIMARY_SURGE_DOMAIN, "englishmathlearn.surge.sh"]) {
    const r = spawnSync(isWin ? "surge.cmd" : "surge", ["public", domain], {
      cwd: ROOT,
      encoding: "utf8",
      shell: isWin,
      timeout: 60000,
    });
    if (r.status === 0) deployed.push(`https://${domain}`);
  }
  return { pushed: true, deployed };
}

async function runBuild(targetId) {
  const pending = await fetchSuggestions("pending");
  const item = targetId
    ? (await fetchSuggestions()).find((s) => s.id === targetId)
    : pending[0];

  if (!item) {
    console.log("No pending suggestions in the queue.");
    return null;
  }

  console.log(`\n>>> [Claude Autopilot] Picking up ${item.id}: "${item.title}" (${item.category}, ${item.votes} votes)`);
  await setSuggestionStatus(item.id, "building", "Claude Code is building this suggestion...");

  const prompt = [
    `You are the autonomous builder for StudyDesk OS in ${ROOT}.`,
    `Read CLAUDE.md first and follow all project rules:`,
    `- Keep all existing DOM IDs, Scramjet proxy logic, StudyDesk Account auth/sync (keep text/plain preflight-free auth), account-gated Links, Discord-style Chat, Add-App modal, Suggestions app, Admin Console, and MC/GD lazy-unload hooks intact.`,
    `- Do NOT create duplicate DOM IDs.`,
    `- Never hardcode secrets or API keys.`,
    `- Do NOT put backdrop-filter on full-screen MC/GD iframe containers.`,
    ``,
    `User Suggestion (${item.id}):`,
    `- Category: ${item.category}`,
    `- Title: ${item.title}`,
    `- Author: ${item.author}`,
    `- Description: ${item.description}`,
    ``,
    `Implement this suggestion cleanly, minimally, and thoroughly. Do NOT run git push or surge deploy (this script will validate, commit, push, and publish automatically after you finish).`,
    `At the end, output a 1-2 sentence release note summarizing what you built.`,
  ].join("\n");

  console.log(">>> Launching Claude Code (headless)...");
  const result = invokeClaude(prompt);

  if (result.status !== 0) {
    console.error("Claude Code exited with code", result.status, (result.stderr || "").trim());
    await setSuggestionStatus(item.id, "pending", `Claude build interrupted (exit ${result.status}). Will retry.`);
    return null;
  }

  console.log("\n>>> Claude Code finished. Running automated validation...");
  let issues = validateRepo();

  // If validation fails, let Claude Code self-fix once
  if (issues.length > 0) {
    console.log(">>> Validation found issues; asking Claude Code to self-fix:", issues);
    await setSuggestionStatus(item.id, "reviewing", `Claude Code is fixing ${issues.length} validation issue(s)...`);
    const fixPrompt = [
      `Fix these validation issues introduced while implementing suggestion ${item.id} ("${item.title}"):`,
      ...issues.map((x) => `- ${x}`),
      `Keep all existing features and DOM IDs intact. Do not run git push or surge.`,
    ].join("\n");
    invokeClaude(fixPrompt);
    issues = validateRepo();
  }

  if (issues.length > 0) {
    console.error(">>> Validation still failed after Claude self-fix:", issues);
    await setSuggestionStatus(item.id, "reviewing", `Validation failed: ${issues.join("; ").slice(0, 400)}`);
    return null;
  }

  console.log(">>> Validation passed! Committing, pushing, and publishing...");
  await setSuggestionStatus(item.id, "reviewing", "Validation passed. Publishing live...");

  try {
    const pub = publishChanges(item);
    const claudeNote = (result.stdout || "").trim().split(/\r?\n/).filter(Boolean).slice(-2).join(" ").slice(0, 300);
    const note = [
      "Built & published by Claude Code.",
      claudeNote,
      pub.deployed.length ? `Live at ${pub.deployed.join(", ")}` : "Pushed to GitHub main.",
    ].filter(Boolean).join(" ");

    await setSuggestionStatus(item.id, "shipped", note);
    console.log(`\n>>> SHIPPED ${item.id}: ${note}`);
  } catch (err) {
    console.error("Publish error:", err.message);
    await setSuggestionStatus(item.id, "reviewing", `Built by Claude Code; publish error: ${err.message}`);
  }

  return item;
}

async function runShip(id, notes) {
  if (!id) throw new Error("Usage: node scripts/suggestion-pipeline.js ship <suggestion_id> [notes]");
  const issues = validateRepo();
  if (issues.length) {
    throw new Error("Refusing to ship with validation issues:\n- " + issues.join("\n- "));
  }
  const msg = notes || "Built, verified, and published live by Claude Code!";
  const updated = await setSuggestionStatus(id, "shipped", msg);
  console.log(`Marked ${updated.id} ("${updated.title}") as SHIPPED.`);
}

async function main() {
  const [, , cmd = "list", arg1, ...rest] = process.argv;

  if (cmd === "list") {
    const items = await fetchSuggestions();
    if (!items.length) {
      console.log("No suggestions yet.");
      return;
    }
    for (const s of items) {
      console.log(`[${s.status.toUpperCase().padEnd(9)}] ${s.id} (${s.votes} votes) [${s.category}] ${s.title} — by ${s.author}`);
      if (s.buildNotes) console.log(`             Notes: ${s.buildNotes}`);
    }
    return;
  }

  if (cmd === "build") {
    await runBuild(arg1);
    return;
  }

  if (cmd === "ship") {
    await runShip(arg1, rest.join(" "));
    return;
  }

  if (cmd === "decline") {
    if (!arg1) throw new Error("Usage: node scripts/suggestion-pipeline.js decline <id> <reason>");
    await setSuggestionStatus(arg1, "declined", rest.join(" ") || "Declined during review.");
    console.log(`Marked ${arg1} as DECLINED.`);
    return;
  }

  if (cmd === "watch") {
    const interval = Math.max(15, parseInt(arg1, 10) || 60) * 1000;
    console.log(`[Claude Autopilot] Watching ${API_BASE}/api/suggestions every ${interval / 1000}s...`);
    while (true) {
      try {
        await runBuild();
      } catch (e) {
        console.error("Poll error:", e.message);
      }
      await new Promise((r) => setTimeout(r, interval));
    }
  }

  console.error("Unknown command:", cmd);
  process.exit(1);
}

main().catch((err) => {
  console.error("Error:", err.message);
  process.exit(1);
});
