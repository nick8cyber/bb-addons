// Add an account to the argon rotation pool (agy-parity: pool = dir of accounts),
// or validate pool settings without writing anything (`--check`, PLUG-600 §3.5.1).
// usage:
//   node scripts/pool-add.mjs --check
//   node scripts/pool-add.mjs <label> <cdp-port> [priority] [email] [tier]
//   <label>   = pool id AND chrome profile id (~/.config/google-chrome-<label>)
//   <tier>    = "pro" (default) or "ultra"
// Steps it does: validate pool.json, write $STATE_DIR/accounts/<label>/backend.json and
// atomically update pool.json (preserving accountOrder/busyWaitMs), spawn the account's
// chrome under xvfb on <cdp-port>. Then run scripts/glogin.mjs <email> <secrets.env>
// with GEMINI_CDP_PORT=<port> to sign in.
import fs from "node:fs";
import { dirname, join } from "node:path";
import { homedir } from "node:os";
import { createRequire } from "node:module";
import { loadPool, MODELS, readPoolFile, resolveDefaultStateDir } from "../acp-server.mjs";
import { resolveBusyWaitMs, resolveOrderRule } from "../src/account-order.mjs";

const STATE_DIR = process.env.WEB_GEMINI_STATE_DIR || process.env.ARGON_STATE_DIR || resolveDefaultStateDir();
const POOL_FILE = process.env.WEB_GEMINI_POOL_FILE || process.env.ARGON_POOL_FILE || join(STATE_DIR, "pool.json");

const argv = process.argv.slice(2);
const printOut = (line) => process.stdout.write(`${line}\n`);

if (argv.includes("--check")) {
  printOut(`pool: ${POOL_FILE}`);
  const loaded = loadPool(STATE_DIR, POOL_FILE);
  if (!loaded.poolExists) {
    printOut(`pool: файл не найден (${POOL_FILE})`);
    process.exit(1);
  }
  if (loaded.unreadable) {
    printOut(`pool: unreadable — ${loaded.readError}`);
    process.exit(1);
  }

  const allIds = loaded.backends.map((b) => b.id);
  for (const m of MODELS) {
    const orderEntry = resolveOrderRule(loaded.settings, m.value);
    const waitEntry = resolveBusyWaitMs(loaded.settings, m.value);

    const sourceLabel = orderEntry.source === "model"
      ? "свой ключ"
      : orderEntry.source === "default"
        ? "default"
        : "порядок не задан";

    let allowedStr;
    let closedStr;
    if (!orderEntry.rule) {
      allowedStr = allIds.length ? `{${allIds.join(", ")}}` : "нет";
      closedStr = "нет";
    } else {
      const explicitIds = new Set(orderEntry.rule.sequence.filter((s) => s.type === "id").map((s) => s.id));
      const wildcardIds = allIds.filter((id) => !explicitIds.has(id) && !orderEntry.rule.denied.has(id));
      const parts = [];
      for (const step of orderEntry.rule.sequence) {
        if (step.type === "id") {
          parts.push(step.id);
        } else if (wildcardIds.length > 0) {
          parts.push(`{${wildcardIds.join(", ")}}`);
        }
      }
      allowedStr = parts.length ? parts.join(" → ") : "нет";
      if (orderEntry.rule.strict) {
        const closed = allIds.filter((id) => !orderEntry.rule.allowed.has(id));
        closedStr = closed.length ? closed.join(", ") : "нет";
      } else {
        closedStr = "нет";
      }
    }

    const waitStr = waitEntry.source === "model"
      ? String(waitEntry.value)
      : waitEntry.source === "default"
        ? `${waitEntry.value} (default)`
        : "не задан, 130 с";

    printOut(`${m.value}: ${sourceLabel}; разрешены: ${allowedStr}; закрыты: ${closedStr}; busyWaitMs: ${waitStr}`);
  }

  for (const issue of loaded.settings.issues) {
    const prefix = issue.field
      ? (issue.key ? `${issue.field}.${issue.key}` : issue.field)
      : "pool";
    if (issue.item !== null && issue.item !== undefined) {
      printOut(`${prefix}: пропущен ${JSON.stringify(issue.item)} — ${issue.why}`);
    } else {
      printOut(`${prefix}: ${issue.why}`);
    }
  }

  process.exit(loaded.settings.issues.length > 0 ? 1 : 0);
}

const [label, port, prio, email, tier] = argv;
if (!label || !port) {
  console.error("usage: node scripts/pool-add.mjs [--check | <label> <cdp-port> [priority] [email] [tier]]");
  process.exit(2);
}

// §3.5.1: check readability of existing pool.json BEFORE any side effects
// (no backend.json, no pool.json overwrite, no Chrome launch).
const poolRead = readPoolFile(POOL_FILE);
if (poolRead.exists && poolRead.unreadable) {
  console.error(`error: unreadable pool file ${POOL_FILE}: ${poolRead.error}`);
  process.exit(1);
}

const pool = poolRead.exists ? { ...poolRead.data } : { accounts: [] };
if (!Array.isArray(pool.accounts)) pool.accounts = [];

const dir = join(STATE_DIR, "accounts", label);
fs.mkdirSync(dir, { recursive: true });
const backend = { profile: label, cdp: String(port) };
if (prio !== undefined) backend.priority = parseInt(prio, 10);
if (email) backend.email = email;
if (tier) backend.tier = tier.toLowerCase() === "ultra" ? "ultra" : "pro";
fs.writeFileSync(join(dir, "backend.json"), JSON.stringify(backend, null, 2) + "\n");
printOut(`pool entry: ${dir}/backend.json -> ${JSON.stringify(backend)}`);

// Also update pool.json atomically for §3.1 / §3.5.1 compliance, preserving accountOrder & busyWaitMs.
const idx = pool.accounts.findIndex((a) => a.id === label);
const isUltra = tier && tier.toLowerCase() === "ultra";
const accountEntry = {
  id: label,
  email: email || `${label}@example.com`,
  profileDir: join(homedir(), ".config", `google-chrome-${label}`),
  cdpPort: Number(port),
  priority: backend.priority ?? (isUltra ? 1 : 10),
  tier: isUltra ? "ultra" : "pro",
};
if (idx >= 0) {
  pool.accounts[idx] = accountEntry;
} else {
  pool.accounts.push(accountEntry);
}

fs.mkdirSync(dirname(POOL_FILE), { recursive: true });
const tmpPoolFile = `${POOL_FILE}.${process.pid}.${Date.now()}.tmp`;
fs.writeFileSync(tmpPoolFile, JSON.stringify(pool, null, 2) + "\n");
fs.renameSync(tmpPoolFile, POOL_FILE);
printOut(`updated ${POOL_FILE}`);

// Spawn chrome so glogin can connect over CDP right away.
const require = createRequire(new URL("../package.json", import.meta.url));
const driver = require(new URL("../src/gemini-driver.js", import.meta.url).pathname);

const chromeCandidates = [
  process.env.GEMINI_CHROME_BIN,
  process.env.CHROME_BIN,
  "/usr/bin/google-chrome-stable",
  "/usr/bin/google-chrome",
  "/snap/bin/chromium",
  "/usr/bin/chromium-browser",
  "/usr/bin/chromium",
].filter(Boolean);
process.env.GEMINI_CHROME_BIN = chromeCandidates.find((c) => fs.existsSync(c)) || "google-chrome";
driver.setCdpPort(String(port));
await driver.ensureChrome({ headless: "xvfb", profile: label });
printOut(`chrome up on :${port} (profile ${label}). Next:`);
printOut(`  GEMINI_CDP_PORT=${port} GEMINI_PROFILE=${label} node scripts/glogin.mjs <email> <secrets.env>`);
