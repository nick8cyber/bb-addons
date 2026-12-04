// State I/O copied from 78194d30. Tests always pass the ledger path explicitly.
import { existsSync, readFileSync, renameSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
const LEASE_TTL_MS = 10 * 60_000;
const LEDGER_FILE = undefined;

function isPidAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === "EPERM";
  }
}

export function loadState(ledgerPath = LEDGER_FILE) {
  let state = { accounts: Object.create(null), leases: Object.create(null) };
  try {
    if (existsSync(ledgerPath)) {
      const raw = JSON.parse(readFileSync(ledgerPath, "utf8"));
      state.accounts = Object.assign(Object.create(null), raw.accounts || {});
      for (const acc of Object.values(state.accounts)) {
        if (acc && Array.isArray(acc.lockedModels)) {
          acc.lockedModels = [...new Set(acc.lockedModels.map((m) => resolveModelId(m) || m))];
        }
      }
      state.leases = Object.assign(Object.create(null), raw.leases || {});
      if (raw.breaker) state.breaker = raw.breaker;
    }
  } catch (e) {
    if (e.code !== "ENOENT" && existsSync(ledgerPath)) {
      try { renameSync(ledgerPath, `${ledgerPath}.corrupt-${Date.now()}`); } catch {}
    }
  }

  // Prune expired or dead leases
  const now = Date.now();
  for (const [id, lease] of Object.entries(state.leases)) {
    if (!lease || now - (lease.acquiredMs || 0) >= LEASE_TTL_MS || !isPidAlive(lease.pid)) {
      delete state.leases[id];
      // The lease and account reservation are written together. A crashed
      // provider leaves both behind, including before the first convId exists.
      const account = state.accounts[id];
      if (lease && account?.owner?.startsWith(`${lease.pid}:`)) {
        account.inUseUntilMs = 0;
        account.owner = null;
      }
    }
  }

  return state;
}

function saveState(state, ledgerPath = LEDGER_FILE) {
  mkdirSync(dirname(ledgerPath), { recursive: true });
  const tmp = `${ledgerPath}.${process.pid}.${Date.now()}.tmp`;
  const data = {
    accounts: state.accounts || {},
    leases: state.leases || {},
  };
  if (state.breaker) data.breaker = state.breaker;
  writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n");
  renameSync(tmp, ledgerPath);
}

export const MODELS = [
  { value: "neon", name: "Gemini 4 Neon" },
  { value: "carbon", name: "Gemini 4 Carbon" },
  { value: "hydrogen", name: "Gemini 4 Hydrogen" },
  { value: "pro", name: "Gemini 3.1 Pro" },
  { value: "flash-lite", name: "Gemini 3.5 Flash-Lite" },
];

export function resolveModelId(val) {
  if (!val || typeof val !== "string") return null;
  const v = val.toLowerCase().trim();
  if (v === "fast" || v === "flash" || v === "lite" || v.includes("flash-lite") || v.includes("flash")) return "flash-lite";
  if (v.includes("carbon")) return "carbon";
  if (v.includes("argon") || v.includes("neon")) return "neon";
  if (v.includes("hydrogen")) return "hydrogen";
  if (v.includes("pro")) return "pro";
  const exact = MODELS.find((m) => m.value === v || m.name.toLowerCase() === v);
  if (exact) return exact.value;
  return null;
}

export { saveState };
