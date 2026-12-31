/**
 * Zero-Leak DLP Redaction Engine (spec orchestrator-zero-leak §4.1–4.3,
 * §4.5). The module is deterministic and fail-closed: secrets are masked
 * one-way, reversible host/IP/id aliases are restored only in contexts
 * where the patch can be tied back to the trusted origin file.
 */
import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { lstat, open, realpath, unlink, type FileHandle } from "node:fs/promises";
import { isIPv4, isIPv6 } from "node:net";
import path from "node:path";
import { promisify } from "node:util";
import { isAlias, isScalar, parseAllDocuments, visit, type Scalar } from "yaml";
import { scanAddedLinesCore, secretValues } from "../hooks/leak-scan.js";
import {
  affectedPatchPaths,
  applyDiffToSnapshot,
  fileIsSymlinkPatch,
  parseUnifiedDiff,
  serializeUnifiedDiff,
  validRelativePatchPath,
} from "./zero-leak-diff.js";
import { isBareEgressUri, neutralizeEgressInStderr } from "./zero-leak-egress.js";
import { decodeHtmlEntitiesDeep, projectHtmlValue } from "./zero-leak-egress-canon.js";

export type DlpMaskKind = "host" | "ipv4" | "thread" | "task" | "secret";
export type DlpTrustLevel = "trusted-local" | "trusted-cloud" | "public";

export interface DlpMappingEntry {
  kind: DlpMaskKind;
  original: string;
  masked: string;
  sourceFiles: Set<string>;
}

export interface DlpMapSnapshotEntry {
  kind: DlpMaskKind;
  original: string;
  masked: string;
  sourceFiles: string[];
}

export interface DlpMapSnapshot {
  entries: DlpMapSnapshotEntry[];
}

export interface DlpRedactionOptions {
  serverUrl?: string;
  knownHosts?: readonly string[];
  knownSecrets?: readonly string[];
  knownThreadIds?: readonly string[];
  knownTaskKeys?: readonly string[];
  hostPaths?: readonly string[];
}

export type DlpViolation = {
  ok: false;
  code: "dlp-violation";
  message: string;
  line?: number;
  filePath?: string;
  token?: string;
  pattern?: string;
};

export type ReportUnmaskResult =
  | { ok: true; text: string }
  | Extract<DlpViolation, { code: "dlp-violation" }> & { tokens?: string[] };

export type DiffUnmaskResult =
  | { ok: true; diff: string }
  | DlpViolation;

const DLP_SECRET_TOKEN_RE = /__BB_REDACTED_SECRET_\d+__/g;
const REVERSIBLE_HOST_RE = /\bhost-(\d+)\.bb-mask\.internal\b/g;
const REVERSIBLE_IPV4_RE = /\b198\.51\.100\.(\d+)\b/g;
const REVERSIBLE_THREAD_RE = /\bthr_MASKED_(\d+)\b/g;
const REVERSIBLE_TASK_RE = /\bTASK_MASKED_(\d+)\b/g;

const PRIVATE_KEY_BLOCK_RE =
  /-----BEGIN [A-Z\d ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z\d ]*PRIVATE KEY-----|$)/g;
const VLESS_URI_RE = /\bvless:\/\/[^\s"'<>]+/gi;
const GITHUB_TOKEN_RE =
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{6,}|github_pat_[A-Za-z0-9_]{10,}\b/g;
const API_TOKEN_RE =
  /\bsk-[A-Za-z0-9_-]{12,}\b|\bxox[baprs]-[A-Za-z0-9-]{8,}\b|\bAKIA[0-9A-Z]{16}\b|\bAIza[0-9A-Za-z_-]{20,}\b|\bya29\.[0-9A-Za-z_-]{10,}\b/g;
const VPN_KEY_ASSIGN_RE = /\b(PrivateKey\s*=\s*)(\S+)/g;
const BEARER_RE = /\b(Authorization\s*:\s*Bearer\s+)([^\s,;"']+)/gi;
const URL_CREDENTIAL_RE =
  /\b([a-z][a-z0-9+.-]*:\/\/)([^\s/"'<>@:]*)(?::([^\s/"'<>@]*))?@/gi;

const IPV4_RE = /\b(?:\d{1,3}\.){3}\d{1,3}\b/g;
const INTERNAL_DOMAIN_RE =
  /\b(?:[a-z0-9-]{1,63}\.)+(?:internal|local|lan|corp|private|arpa)\b/gi;
const GETBB_HOST_RE = /\b[a-z0-9-]{1,63}\.getbb\.app\b/gi;

const escapeRe = (value: string) =>
  value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function normalizeSourceFilePath(file: string): string {
  let out = file.replace(/\\/g, "/");
  out = out.replace(/^\/workspace\//, "");
  out = out.replace(/^\.\//, "");
  out = out.replace(/^\/+/, "");
  return out.replace(/\/{2,}/g, "/");
}

function dlpViolation(
  message: string,
  extra: Omit<Partial<DlpViolation>, "ok" | "code" | "message"> = {},
): DlpViolation {
  return { ok: false, code: "dlp-violation", message, ...extra };
}

function eachMatch(text: string, re: RegExp, fn: (m: RegExpMatchArray) => void): void {
  for (const m of text.matchAll(new RegExp(re.source, re.flags))) fn(m);
}

/** Marker of the one-way `outbound` mode (keepalive §36.15 п.4). */
export const OUTBOUND_REDACTED = "[REDACTED]";

const OUTBOUND_MAX_ROUNDS = 8;
/** One value after a key: quoted, or up to the next space. A `Bearer`/`Basic`
 * scheme and nested `name:` labels belong to the value, so nothing after them
 * is left behind. */
const OUTBOUND_VALUE =
  "\"(?:[^\"\\\\\\n]|\\\\.)*\"|'(?:[^'\\\\\\n]|\\\\.)*'|`[^`\\n]*`|(?:(?:Bearer|Basic|[^\\s]{0,64}[:=])\\s{1,8}){0,4}\\S+";
const OUTBOUND_KEYWORD =
  "(?:password|passwd|passphrase|pwd|secret|token|(?:api|access|private)[ _-]?key)[A-Za-z0-9_]{0,24}" +
  "|(?:парол[а-яё]{0,4}|токен[а-яё]{0,4}|ключ(?:а|у|ом|е|и|ей|ам|ами|ах)?)(?![а-яё])";
const OUTBOUND_KEY_VALUE_RE = new RegExp(
  `((?:${OUTBOUND_KEYWORD})["'\`*)\\]]{0,4}(?:\\s{0,8}(?::=|=>|[:=\u2013\u2014])|\\s{1,8}-{1,2}(?=\\s))[*_]{0,2}\\s{0,8}(?:[-*\u2022]\\s{1,8})?)(${OUTBOUND_VALUE})`,
  "gi",
);
const OUTBOUND_FLAG_RE = new RegExp(
  `(--[A-Za-z-]{0,32}(?:password|passwd|pwd|token|secret|api[-_]?key)(?:\\s{1,8}|=))(${OUTBOUND_VALUE})`,
  "gi",
);
const OUTBOUND_COOKIE_RE =
  /((?:set-)?cookie["'`]?\s{0,8}[:=]\s{0,8}["'`]?)([^\s;]+(?:\s{0,8};\s{0,8}[^\s;]+)*)/gi;
const OUTBOUND_AUTH_HEADER_RE =
  /(authorization["'`]?\s{0,8}[:=]\s{0,8}["'`]?(?:(?:Bearer|Basic|Token|ApiKey|Digest|Negotiate|OAuth)\s{1,8})?)(\S+)/gi;
const OUTBOUND_AUTH_SCHEME_RE = /(?<![\p{L}\p{N}_])((?:Bearer|Basic)\s+)(\S+)/giu;

/** Rules that replace the whole match, applied in this order. */
const OUTBOUND_WHOLE_RES: readonly RegExp[] = [
  // Home paths, to the next space or quote.
  /(?:\/(?:home|Users)\/|\/root(?![\p{L}\p{N}_.-])|~\/|[A-Za-z]:[\\/]+Users[\\/]+)[^\s"'`<>]*/giu,
  // JWT and well-known token shapes.
  /eyJ[A-Za-z0-9_-]{5,512}(?:\.[A-Za-z0-9_-]*){1,4}/g,
  /(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{6,}|github_pat_[A-Za-z0-9_]{10,}/g,
  /(?<![A-Za-z0-9_])(?:sk-[A-Za-z0-9_-]{12,}|(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{10,}|xai-[A-Za-z0-9_-]{16,}|gsk_[A-Za-z0-9]{16,}|hf_[A-Za-z0-9]{16,}|glpat-[A-Za-z0-9_-]{10,}|AQ\.[A-Za-z0-9_-]{16,}|SG\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})/g,
  /xox[a-z]-[A-Za-z0-9-]{8,}|(?:AKIA|ASIA)[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{20,}|ya29\.[0-9A-Za-z_-]{10,}|npm_[A-Za-z0-9]{36}|pypi-[A-Za-z0-9_-]{20,}|\d{8,10}:[A-Za-z0-9_-]{30,}/g,
  // `name@domain`, `user@host`.
  /[\p{L}\p{N}._%+-]{1,64}@[\p{L}\p{N}](?:[\p{L}\p{N}.-]{0,253}[\p{L}\p{N}])?(?::\d{1,5}(?!\d))?/gu,
];
const OUTBOUND_IPV6_RE =
  /(?<![\p{L}\p{N}_])\[?([0-9a-f:][0-9a-f:.]{1,44})(?:%[\w.-]{1,32})?\]?(?::\d{1,5})?(?![\p{L}\p{N}_:])/giu;
const OUTBOUND_IPV4_RE = /(?<!\d)(?:\d{1,3}\.){3}\d{1,3}(?!\d)(?:\/\d{1,2}(?!\d))?(?::\d{1,5}(?!\d))?/g;
const OUTBOUND_BB_ID_RE = /(?<![A-Za-z0-9])(?:thr|proj|env|host)_[A-Za-z0-9]+/gi;
const OUTBOUND_DOMAIN_RE =
  /(?<![\p{L}\p{N}_-])(?:[\p{L}\p{N}_](?:[\p{L}\p{N}_-]{0,61}[\p{L}\p{N}_])?\.){1,10}(?:internal|local|lan|corp|private|arpa|com|net|org|io|app|dev|ai|cloud|me|co|ru|рф|xn--p1ai)(?![\p{L}\p{N}_-])(?::\d{1,5}(?!\d))?/giu;
const OUTBOUND_LONG_RE = /[A-Za-z0-9+/_=-]{32,}/g;
const OUTBOUND_PHONE_RE = /(?<!\d)\+?\d(?:[ \t().-]{0,3}\d){9,}/g;

/** One round of the outbound rules. Rules with a prefix keep it and leave a
 * value that already is the marker alone. */
function outboundRound(text: string, known: RegExp | null): string {
  const M = OUTBOUND_REDACTED;
  const keepPrefix = (m: string, prefix: string, value: string) =>
    value === M ? m : `${prefix}${M}`;
  let out = text.replace(DLP_SECRET_TOKEN_RE, M);
  if (known) out = out.replace(known, M);
  // PEM of any kind; without END — to the end of the text.
  out = out.replace(/-{4,}\s?BEGIN\b[\s\S]*?(?:-{4,}\s?END\b[^\n]*?-{4,}|$)/gi, M);
  // The pair goes as a whole: `secretValues` reports it with its left part.
  out = out.replace(/PrivateKey\s*=\s*\S+/gi, M);
  out = out.replace(
    /(?:postgres(?:ql)?|mysql|mariadb|mongodb|rediss?|amqps?|clickhouse|mssql|sqlserver|vless|vmess|trojan|hysteria2?)(?:\+[a-z0-9]{1,16})?:\/\/\S+/gi,
    M,
  );
  out = out.replace(
    /(?:server|data source|host)\s{0,4}=[^;\n]{0,512};[^\n]{0,2000}?(?:password|pwd)\s{0,4}=[^\n]*/gi,
    M,
  );
  out = out.replace(
    /(?:password|pwd)\s{0,4}=[^;\n]{0,512};[^\n]{0,2000}?(?:server|data source|host)\s{0,4}=[^\n]*/gi,
    M,
  );
  out = out.replace(OUTBOUND_COOKIE_RE, keepPrefix);
  out = out.replace(OUTBOUND_AUTH_HEADER_RE, keepPrefix);
  out = out.replace(OUTBOUND_KEY_VALUE_RE, keepPrefix);
  out = out.replace(OUTBOUND_FLAG_RE, keepPrefix);
  out = out.replace(OUTBOUND_AUTH_SCHEME_RE, keepPrefix);
  // The authority of any URL: credentials, host and port together.
  out = out.replace(/(:\/\/)([^\s/"'<>]+)/g, keepPrefix);
  for (const re of OUTBOUND_WHOLE_RES) out = out.replace(re, M);
  out = out.replace(OUTBOUND_IPV6_RE, (m, address: string) => {
    // A trailing dot or colon belongs to the sentence, not to the address.
    const bare = address.replace(/[.:]+$/, "");
    return isIPv6(address) || isIPv6(bare) || (address.includes("::") && isIPv6(`${bare}::`)) ? M : m;
  });
  out = out.replace(OUTBOUND_IPV4_RE, M);
  out = out.replace(OUTBOUND_BB_ID_RE, M);
  out = out.replace(OUTBOUND_DOMAIN_RE, M);
  out = out.replace(OUTBOUND_LONG_RE, (m) => (/[A-Za-z]/.test(m) && /\d/.test(m) ? M : m));
  out = out.replace(OUTBOUND_PHONE_RE, M);
  // Brackets around a replaced value would read as a nested marker.
  return out.replace(/\[*\[REDACTED\]\]*/g, M);
}

/** Secret-shaped values covered by the shared leak templates plus the
 * transport forms §4.1 names explicitly (URL userinfo and Bearer tokens). */
export function extractSecretCandidates(
  text: string,
  knownSecrets: readonly string[] = [],
): string[] {
  const out: string[] = [];
  const add = (value: string | undefined) => {
    if (value && !out.includes(value)) out.push(value);
  };
  for (const known of knownSecrets) {
    if (known && text.includes(known)) add(known);
  }
  eachMatch(text, PRIVATE_KEY_BLOCK_RE, (m) => add(m[0]));
  eachMatch(text, VLESS_URI_RE, (m) => add(m[0]));
  eachMatch(text, GITHUB_TOKEN_RE, (m) => add(m[0]));
  eachMatch(text, API_TOKEN_RE, (m) => add(m[0]));
  eachMatch(text, VPN_KEY_ASSIGN_RE, (m) => add(m[2]));
  eachMatch(text, BEARER_RE, (m) => add(m[2]));
  eachMatch(text, URL_CREDENTIAL_RE, (m) => add(m[3] ?? m[2]));
  for (const value of secretValues(text)) add(value);
  return out.filter(
    (value, index) =>
      !out.some(
        (other, otherIndex) =>
          otherIndex !== index && other.length > value.length && other.includes(value),
      ),
  );
}

export class DlpRedactionEngine {
  private options: DlpRedactionOptions;
  private entries = new Map<string, DlpMappingEntry>();
  private byMasked = new Map<string, DlpMappingEntry>();
  private counters: Record<DlpMaskKind, number> = {
    host: 0,
    ipv4: 0,
    thread: 0,
    task: 0,
    secret: 0,
  };

  constructor(options: DlpRedactionOptions = {}, snapshot?: DlpMapSnapshot) {
    this.options = { ...options };
    if (snapshot) this.restoreMap(snapshot);
  }

  private mapKey(kind: DlpMaskKind, original: string): string {
    const canonical = kind === "host" ? original.toLowerCase() : original;
    return `${kind}:${canonical}`;
  }

  private nextMask(kind: DlpMaskKind): string {
    if (kind === "ipv4" && this.counters.ipv4 >= 254) {
      throw new Error("dlp-ipv4-pool-exhausted");
    }
    this.counters[kind] += 1;
    const n = this.counters[kind];
    switch (kind) {
      case "host": return `host-${n}.bb-mask.internal`;
      case "ipv4": return `198.51.100.${n}`;
      case "thread": return `thr_MASKED_${String(n).padStart(3, "0")}`;
      case "task": return `TASK_MASKED_${String(n).padStart(3, "0")}`;
      case "secret": return `__BB_REDACTED_SECRET_${String(n).padStart(3, "0")}__`;
    }
  }

  private entryFor(
    kind: DlpMaskKind,
    original: string,
    sourceFile?: string,
  ): DlpMappingEntry {
    const key = this.mapKey(kind, original);
    let entry = this.entries.get(key);
    if (!entry) {
      entry = {
        kind,
        original,
        masked: this.nextMask(kind),
        sourceFiles: new Set<string>(),
      };
      this.entries.set(key, entry);
      this.byMasked.set(entry.masked, entry);
    }
    if (kind === "secret" && sourceFile) {
      entry.sourceFiles.add(normalizeSourceFilePath(sourceFile));
    }
    return entry;
  }

  exportMap(): DlpMapSnapshot {
    return {
      entries: [...this.entries.values()].map((entry) => ({
        kind: entry.kind,
        original: entry.original,
        masked: entry.masked,
        sourceFiles: [...entry.sourceFiles].sort(),
      })),
    };
  }

  restoreMap(snapshot: DlpMapSnapshot): void {
    this.entries.clear();
    this.byMasked.clear();
    this.counters = { host: 0, ipv4: 0, thread: 0, task: 0, secret: 0 };
    for (const raw of snapshot.entries) {
      const entry: DlpMappingEntry = {
        kind: raw.kind,
        original: raw.original,
        masked: raw.masked,
        sourceFiles: new Set(raw.sourceFiles.map(normalizeSourceFilePath)),
      };
      this.entries.set(this.mapKey(entry.kind, entry.original), entry);
      this.byMasked.set(entry.masked, entry);
      const numeric = /(\d+)(?:__)?$/.exec(
        entry.kind === "host"
          ? /^host-(\d+)\.bb-mask\.internal$/.exec(entry.masked)?.[1] ?? ""
          : entry.kind === "ipv4"
            ? /^198\.51\.100\.(\d+)$/.exec(entry.masked)?.[1] ?? ""
            : entry.masked,
      )?.[1];
      if (numeric) {
        this.counters[entry.kind] = Math.max(
          this.counters[entry.kind],
          Number(numeric),
        );
      }
    }
  }

  private maskSecret(value: string, sourceFile?: string): string {
    if (/^__BB_REDACTED_SECRET_\d+__$/.test(value)) return value;
    return this.entryFor("secret", value, sourceFile).masked;
  }

  /** §64.3 п.3: register an additional one-way secret/address/id mask in the
   * same `__BB_REDACTED_SECRET_<N>__` namespace so identical values share one
   * mask across packet, snapshot and every request of a guarded round. */
  maskOneWaySecret(value: string, sourceFile?: string): string {
    return this.maskSecret(value, sourceFile);
  }

  private maskReversible(
    kind: "host" | "ipv4" | "thread" | "task",
    value: string,
  ): string {
    return this.entryFor(kind, value).masked;
  }

  private redactSecretsText(text: string, sourceFile?: string): string {
    let out = text;
    const known = [...new Set([...(this.options.knownSecrets ?? []), ...this.secretOriginals()])]
      .filter((secret) => secret && text.includes(secret))
      .sort((a, b) => b.length - a.length);
    if (known.length) {
      // Protect existing masks and match whole registered values before the
      // pattern scrub can replace a substring inside one of those values.
      const candidates = new RegExp([DLP_SECRET_TOKEN_RE.source, ...known.map(escapeRe)].join("|"), "g");
      out = out.replace(candidates, (secret) => this.maskSecret(secret, sourceFile));
    }
    out = out.replace(new RegExp(PRIVATE_KEY_BLOCK_RE.source, "g"), (m) =>
      this.maskSecret(m, sourceFile),
    );
    out = out.replace(new RegExp(VLESS_URI_RE.source, "gi"), (m) =>
      this.maskSecret(m, sourceFile),
    );
    out = out.replace(
      new RegExp(URL_CREDENTIAL_RE.source, "gi"),
      (m, scheme: string, user: string, password: string | undefined) => {
        if (password !== undefined) {
          return `${scheme}${user}:${this.maskSecret(password, sourceFile)}@`;
        }
        return `${scheme}${this.maskSecret(user, sourceFile)}@`;
      },
    );
    out = out.replace(
      new RegExp(BEARER_RE.source, "gi"),
      (_m, prefix: string, token: string) =>
        `${prefix}${this.maskSecret(token, sourceFile)}`,
    );
    out = out.replace(
      new RegExp(VPN_KEY_ASSIGN_RE.source, "g"),
      (_m, prefix: string, token: string) =>
        `${prefix}${this.maskSecret(token, sourceFile)}`,
    );
    out = out.replace(new RegExp(GITHUB_TOKEN_RE.source, "g"), (m) =>
      this.maskSecret(m, sourceFile),
    );
    out = out.replace(new RegExp(API_TOKEN_RE.source, "g"), (m) =>
      this.maskSecret(m, sourceFile),
    );
    return out;
  }

  /** Basic scrubbing for trusted-cloud stderr: secrets are masked, while
   * topology and reversible host/IP aliases are left to the stricter public
   * pipeline. */
  redactSecretsOnly(
    text: string,
    sourceFile?: string,
    opts: { outbound?: boolean } = {},
  ): string {
    if (opts.outbound) return this.redactOutbound(text);
    return this.redactSecretsText(text, sourceFile);
  }

  /** Keepalive §36.15 п.4 (PLUG-630): one-way scrubbing of text that leaves
   * for a third party. Every finding becomes `[REDACTED]`; nothing is written
   * to the map. Rounds repeat until the text is stable, so a second call
   * returns its input unchanged. */
  private redactOutbound(text: string): string {
    const secrets = [...new Set([...(this.options.knownSecrets ?? []), ...this.secretOriginals()])]
      .filter((secret) => secret && !OUTBOUND_REDACTED.includes(secret))
      .sort((a, b) => b.length - a.length);
    // Existing markers are matched first: a known value never eats into one.
    const known = secrets.length
      ? new RegExp([escapeRe(OUTBOUND_REDACTED), ...secrets.map(escapeRe)].join("|"), "g")
      : null;
    let out = text;
    for (let round = 0; round < OUTBOUND_MAX_ROUNDS; round += 1) {
      const next = outboundRound(out, known);
      if (next === out) break;
      out = next;
    }
    return out;
  }

  private replaceKnownHost(out: string, hostInput: string): string {
    const host = hostPart(hostInput);
    if (!host || isPreservedHost(host) || host.endsWith(".bb-mask.internal")) return out;
    const re = new RegExp(
      `(^|[^A-Za-z0-9.-])${escapeRe(host)}(?![A-Za-z0-9.-])`,
      "gi",
    );
    return out.replace(re, (_m, prefix: string) =>
      `${prefix}${this.maskReversible(isIPv4(host) ? "ipv4" : "host", host)}`,
    );
  }

  redactText(text: string, opts: { sourceFile?: string; maskHostPaths?: boolean } = {}): string {
    const sourceFile = opts.sourceFile;
    let out = this.redactSecretsText(text, sourceFile);

    for (const hostPath of [...(opts.maskHostPaths === false ? [] : this.options.hostPaths ?? [])]
      .filter((p) => p.length > 0)
      .sort((a, b) => b.length - a.length)) {
      out = out.split(hostPath).join("[path]");
    }

    const configuredHosts = [
      ...(this.options.serverUrl ? [this.options.serverUrl] : []),
      ...(this.options.knownHosts ?? []),
    ];
    for (const host of configuredHosts) {
      out = this.replaceKnownHost(out, host);
    }

    out = out.replace(new RegExp(GETBB_HOST_RE.source, "gi"), (m) =>
      this.maskReversible("host", m),
    );
    out = out.replace(new RegExp(INTERNAL_DOMAIN_RE.source, "gi"), (m) => {
      const lower = m.toLowerCase();
      if (lower === "bb-mask.internal" || lower.endsWith(".bb-mask.internal")) return m;
      return this.maskReversible("host", m);
    });

    out = out.replace(new RegExp(IPV4_RE.source, "g"), (m) => {
      if (!isIPv4(m) || isPreservedHost(m)) return m;
      return this.maskReversible("ipv4", m);
    });

    for (const threadId of this.options.knownThreadIds ?? []) {
      if (!threadId) continue;
      const mask = this.maskReversible("thread", threadId);
      out = out.replace(new RegExp(`\\b${escapeRe(threadId)}\\b`, "g"), mask);
    }
    for (const taskKey of this.options.knownTaskKeys ?? []) {
      if (!taskKey) continue;
      const mask = this.maskReversible("task", taskKey);
      out = out.replace(new RegExp(`\\b${escapeRe(taskKey)}\\b`, "g"), mask);
    }
    return out;
  }

  redactPackageManagerConfig(filename: string, content: string): string {
    const sourceFile = normalizeSourceFilePath(filename);
    if (sourceFile.endsWith(".yarnrc.yml")) return this.redactYarnConfig(content, sourceFile);
    const keys = /^([ \t]*(?:\/\/\S+?:)?_(?:authToken|auth|password)[ \t]*=[ \t]*)/gim;
    const output: string[] = [];
    let cursor = 0;
    for (const key of content.matchAll(keys)) {
      if (key.index < cursor) continue;
      const start = key.index + key[0].length;
      const end = npmScalarEnd(content, start);
      const value = content.slice(start, end);
      const quote = value[0];
      const quoted = quote === '"' || quote === "'";
      const closingQuote = quoted ? npmQuoteEnd(value, 0) : -1;
      const masked = !value || value === '""' || value === "''" ? value
        : closingQuote === value.length - 1 && closingQuote > 0
          ? `${quote}${this.maskSecret(value.slice(1, -1), sourceFile)}${quote}`
          : this.maskSecret(value, sourceFile);
      output.push(content.slice(cursor, start), masked);
      cursor = end;
    }
    output.push(content.slice(cursor));
    return this.redactText(output.join(""), { sourceFile });
  }

  private redactYarnConfig(content: string, sourceFile: string): string {
    const documents = parseAllDocuments(content);
    if (documents.some((document) => document.errors.length)) {
      throw new Error("dlp-invalid-yarn-config");
    }

    const authScalars = new Set<Scalar>();
    const scalars: Scalar[] = [];
    for (const document of documents) {
      visit(document, {
        Pair(_key, pair) {
          if (!isScalar(pair.key) || !/^npmAuth(?:Token|Ident)$/i.test(String(pair.key.value))) return;
          const value = isAlias(pair.value) ? pair.value.resolve(document) : pair.value;
          if (isScalar(value)) authScalars.add(value);
        },
        Scalar(_key, scalar) {
          scalars.push(scalar);
        },
      });
    }

    const output: string[] = [];
    let cursor = 0;
    for (const scalar of scalars) {
      if (!scalar.range || scalar.value == null) continue;
      const logical = String(scalar.value);
      if (!logical) continue;
      const credentials = [...logical.matchAll(URL_CREDENTIAL_RE)];
      const auth = authScalars.has(scalar);
      if (!auth && !credentials.length) continue;
      const range = yamlScalarBody(content, scalar);
      const raw = content.slice(range.start, range.end);
      let replacement: string;
      if (!auth && raw === logical) {
        replacement = this.redactSecretsText(raw, sourceFile);
      } else {
        // Keep physical line boundaries so each mask restores its original
        // line in a context or deletion hunk. YAML folding and escape
        // decoding are tracked separately for diagnostics and reports.
        replacement = raw.split(/(\r?\n[ \t]*)/).map((part, index) =>
          index % 2 === 0 && part ? this.maskSecret(part, sourceFile) : part,
        ).join("");
        for (const match of credentials) {
          const credential = match[3] || match[2];
          if (credential) this.maskSecret(credential, sourceFile);
        }
      }
      this.maskSecret(logical, sourceFile);
      if (raw && raw !== logical) this.maskSecret(raw, sourceFile);
      output.push(content.slice(cursor, range.start), replacement);
      cursor = range.end;
    }
    output.push(content.slice(cursor));
    return this.redactText(output.join(""), { sourceFile });
  }

  private unmaskReversibleText(text: string): string {
    let out = text.replace(REVERSIBLE_HOST_RE, (m) =>
      this.byMasked.get(m)?.original ?? m,
    );
    out = out.replace(REVERSIBLE_IPV4_RE, (m) =>
      this.byMasked.get(m)?.original ?? m,
    );
    out = out.replace(REVERSIBLE_THREAD_RE, (m) =>
      this.byMasked.get(m)?.original ?? m,
    );
    out = out.replace(REVERSIBLE_TASK_RE, (m) =>
      this.byMasked.get(m)?.original ?? m,
    );
    return out;
  }

  private secretTokenEntry(token: string): DlpMappingEntry | undefined {
    const entry = this.byMasked.get(token);
    return entry?.kind === "secret" ? entry : undefined;
  }

  private secretOriginals(): string[] {
    return [...this.entries.values()]
      .filter((entry) => entry.kind === "secret")
      .map((entry) => entry.original);
  }

  private outputSecret(text: string): string | undefined {
    const decoded = decodeHtmlEntitiesDeep(text);
    const secrets = [...this.secretOriginals(), ...(this.options.knownSecrets ?? [])];
    return secrets.find((secret) => secret && (text.includes(secret) || decoded.includes(secret)));
  }

  containsOutputSecret(text: string): boolean {
    return this.outputSecret(text) !== undefined;
  }

  scrubFinalStderr(text: string, maxChars: number): string {
    const raw = this.redactSecretsOnly(text);
    const projected = projectHtmlValue(raw);
    const secrets = [...this.secretOriginals(), ...(this.options.knownSecrets ?? [])]
      .filter((secret) => secret && projected.text.includes(secret))
      .sort((a, b) => b.length - a.length);
    let sanitized = raw;
    if (secrets.length && projected.text !== raw) {
      const matches = projected.text.matchAll(new RegExp(secrets.map(escapeRe).join("|"), "g"));
      let cursor = 0;
      const output: string[] = [];
      for (const match of matches) {
        const { start, end } = projected.sourceRange(match.index, match.index + match[0].length);
        if (start < cursor) continue;
        output.push(raw.slice(cursor, start), this.maskSecret(match[0]));
        cursor = end;
      }
      output.push(raw.slice(cursor));
      sanitized = output.join("");
    }

    const out = truncateStderr(sanitized, maxChars);
    const secret = this.outputSecret(out);
    if (secret === undefined) return out;

    // A replacement or truncation can still create a registered value.
    const mask = truncateStderr(this.maskSecret(secret), maxChars);
    return this.containsOutputSecret(mask) ? "" : mask;
  }

  private secretCandidatesIn(text: string): string[] {
    return extractSecretCandidates(text, this.secretOriginals());
  }

  unmaskReportText(text: string): ReportUnmaskResult {
    const unmasked = this.unmaskReversibleText(text);
    const tokens = [...text.matchAll(DLP_SECRET_TOKEN_RE), ...unmasked.matchAll(DLP_SECRET_TOKEN_RE)]
      .map((match) => match[0]);
    if (tokens.length || this.secretOriginals().some((secret) => secret && unmasked.includes(secret))) {
      return {
        ok: false,
        code: "dlp-violation",
        message:
          "dlp-violation: token exfiltration detected in diff addition or report body",
        tokens: [...new Set(tokens)],
      };
    }
    return { ok: true, text: unmasked };
  }

  private pathSecretViolation(filePath: string, line?: number): DlpViolation | null {
    if (new RegExp(DLP_SECRET_TOKEN_RE.source).test(filePath)) {
      return dlpViolation(
        "dlp-violation: secret token in patch file path",
        { filePath, ...(line === undefined ? {} : { line }) },
      );
    }
    const candidates = this.secretCandidatesIn(filePath);
    if (candidates.length) {
      return dlpViolation("dlp-violation: secret material in patch file path", {
        filePath,
        ...(line === undefined ? {} : { line }),
        pattern: "secret-in-path",
      });
    }
    return null;
  }

  unmaskAndValidateDiff(
    diffText: string,
    opts: { readOriginalFile: (relPath: string) => string | null },
  ): DiffUnmaskResult {
    const parsed = parseUnifiedDiff(diffText);
    if (!parsed.ok) {
      return dlpViolation(`dlp-violation: ${parsed.message}`, {
        ...(parsed.line === undefined ? {} : { line: parsed.line }),
      });
    }
    const diff = parsed.diff;
    for (const file of diff.files) {
      if (file.renameLike) {
        return dlpViolation("dlp-violation: rename or copy patch is prohibited", {
          filePath: file.newFilePath,
          line: file.rawIndex + 1,
        });
      }
      const create = file.oldFilePath === "/dev/null";
      const remove = file.newFilePath === "/dev/null";
      if (create && remove) {
        return dlpViolation("dlp-violation: malformed /dev/null file pair", {
          line: file.rawIndex + 1,
        });
      }
      if (!create && !remove && file.oldFilePath !== file.newFilePath) {
        return dlpViolation("dlp-violation: headerless rename is prohibited", {
          filePath: file.newFilePath,
          line: file.rawIndex + 1,
        });
      }
      for (const p of [file.oldFilePath, file.newFilePath]) {
        if (p === "/dev/null") continue;
        const bad = this.pathSecretViolation(p, file.rawIndex + 1);
        if (bad) return bad;
      }

      let original = "";
      if (!create) {
        if (typeof opts?.readOriginalFile !== "function") {
          return dlpViolation("dlp-violation: readOriginalFile is required", {
            filePath: file.oldFilePath,
            line: file.rawIndex + 1,
          });
        }
        const preImage = readSnapshot(opts.readOriginalFile, file.oldFilePath);
        if (preImage === null) {
          return dlpViolation("dlp-violation: original file is unavailable", {
            filePath: file.oldFilePath,
            line: file.rawIndex + 1,
          });
        }
        original = preImage;
      }

      for (const hunk of file.hunks) {
        for (const line of hunk.lines) {
          const lineNo = line.rawIndex + 1;
          if (line.prefix === "+") {
            const token = [...line.text.matchAll(DLP_SECRET_TOKEN_RE)][0]?.[0];
            if (token) {
              return dlpViolation(
                "dlp-violation: token exfiltration detected in diff addition or report body",
                { line: lineNo, filePath: file.newFilePath, token },
              );
            }
            const unmasked = this.unmaskReversibleText(line.text);
            if (this.secretCandidatesIn(unmasked).length) {
              return dlpViolation("dlp-violation: secret material in diff addition", {
                line: lineNo,
                filePath: file.newFilePath,
                pattern: "secret-in-addition",
              });
            }
            line.text = unmasked;
            diff.lines[line.rawIndex] = `+${line.text}`;
            continue;
          }

          if (create) {
            return dlpViolation("dlp-violation: pre-image line in a created file", {
              line: lineNo,
              filePath: file.oldFilePath,
            });
          }
          let demasked = this.unmaskReversibleText(line.text);
          const tokens = [...line.text.matchAll(DLP_SECRET_TOKEN_RE)].map((m) => m[0]);
          for (const token of tokens) {
            const entry = this.secretTokenEntry(token);
            const normalizedPath = normalizeSourceFilePath(file.oldFilePath);
            if (!entry || !entry.sourceFiles.has(normalizedPath)) {
              return dlpViolation(
                "dlp-violation: secret token belongs to a different source file",
                { line: lineNo, filePath: file.oldFilePath, token },
              );
            }
            demasked = demasked.split(token).join(entry.original);
          }
          line.text = demasked;
          diff.lines[line.rawIndex] = `${line.prefix}${demasked}`;
        }
      }
      if (!applyDiffToSnapshot(original, file)) {
        return dlpViolation("dlp-violation: patch pre-image line does not match origin", {
          filePath: file.oldFilePath,
          line: file.rawIndex + 1,
        });
      }
    }
    return { ok: true, diff: serializeUnifiedDiff(diff) };
  }
}

function npmQuoteEnd(text: string, start: number): number {
  const quote = text[start];
  for (let i = start + 1; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === "\n" || ch === "\r") break;
    if (ch === "\\") i += 1;
    else if (ch === quote) return i;
  }
  return -1;
}

function npmScalarEnd(content: string, start: number): number {
  const firstLine = /^[^\r\n]*/.exec(content.slice(start))![0];
  const eol = start + firstLine.length;
  const quote = content[start];
  if (quote === '"' || quote === "'") {
    const close = npmQuoteEnd(content, start);
    if (close >= 0 && /^[ \t]*(?:[#;][^\r\n]*)?(?:\r?\n|$)/.test(content.slice(close + 1))) return close + 1;
    return eol;
  }
  const comment = /(?:^|[ \t]+)[#;]/.exec(firstLine);
  return comment ? start + comment.index : eol;
}

function yamlScalarBody(content: string, scalar: Scalar): { start: number; end: number } {
  const [start, end] = scalar.range!;
  if (scalar.type === "QUOTE_SINGLE" || scalar.type === "QUOTE_DOUBLE") {
    return { start: start + 1, end: end - 1 };
  }
  if (scalar.type === "BLOCK_LITERAL" || scalar.type === "BLOCK_FOLDED") {
    const headerLength = /^[^\r\n]*/.exec(content.slice(start, end))![0].length;
    return { start: start + headerLength, end };
  }
  return { start, end };
}

function isPreservedHost(host: string): boolean {
  const lower = host.toLowerCase().replace(/\.$/, "");
  return lower === "localhost" || lower === "::1" || lower === "[::1]" ||
    (isIPv4(lower) && (lower.startsWith("127.") || lower.startsWith("198.51.100.")));
}

function hostPart(input: string): string {
  const value = input.trim();
  if (!value) return "";
  if (isPreservedHost(value)) return value;
  try {
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) {
      return new URL(value).hostname;
    }
  } catch {
    return "";
  }
  const withoutPath = value.split("/")[0] ?? "";
  const withoutPort = withoutPath.startsWith("[")
    ? withoutPath.slice(1, withoutPath.indexOf("]"))
    : withoutPath.replace(/:\d+$/, "");
  return withoutPort;
}

export function createDlpEngine(
  options: DlpRedactionOptions = {},
  snapshot?: DlpMapSnapshot,
): DlpRedactionEngine {
  return new DlpRedactionEngine(options, snapshot);
}

function engineSecretEntries(engine: DlpRedactionEngine): DlpMapSnapshotEntry[] {
  return engine.exportMap().entries.filter((entry) => entry.kind === "secret");
}

function pathHasSecretFileFinding(filePath: string): boolean {
  return scanAddedLinesCore([{ file: filePath, line: 1, text: filePath }])
    .some((finding) => finding.category === 1);
}

function scanSecretText(
  text: string,
  engine: DlpRedactionEngine,
): string[] {
  return extractSecretCandidates(
    text,
    engineSecretEntries(engine).map((entry) => entry.original),
  );
}

function readSnapshot(
  readFile: (relPath: string) => string | null,
  filePath: string,
): string | null {
  try {
    const text = readFile(filePath);
    return typeof text === "string" ? text : null;
  } catch {
    return null;
  }
}

/** §4.2 second pass over the trusted result after patch application. The
 * scan is origin-aware but still fail-closed: a secret already present in a
 * confidential origin file may remain there, while copying it into a new or
 * foreign file, leaving a mask token, or introducing an unmapped secret all
 * block the commit. */
export function secondaryDlpScan(
  stagedOrResultDiff: string,
  engine: DlpRedactionEngine,
  opts: {
    readPostImageFile: (relPath: string) => string | null;
    readOriginalFile?: (relPath: string) => string | null;
  },
): { ok: true } | DlpViolation {
  const parsed = parseUnifiedDiff(stagedOrResultDiff);
  if (!parsed.ok) {
    return dlpViolation(`dlp-violation: ${parsed.message}`, {
      ...(parsed.line === undefined ? {} : { line: parsed.line }),
    });
  }
  for (const file of parsed.diff.files) {
    const create = file.oldFilePath === "/dev/null";
    const remove = file.newFilePath === "/dev/null";
    if (file.renameLike || (!create && !remove && file.oldFilePath !== file.newFilePath)) {
      return dlpViolation("dlp-violation: rename or copy patch is prohibited", {
        filePath: file.newFilePath,
        line: file.rawIndex + 1,
      });
    }
    for (const filePath of affectedPatchPaths(file)) {
      if (
        new RegExp(DLP_SECRET_TOKEN_RE.source).test(filePath) ||
        scanSecretText(filePath, engine).length > 0 ||
        pathHasSecretFileFinding(filePath)
      ) {
        return dlpViolation("dlp-violation: secret material in patch file path", {
          filePath,
          line: file.rawIndex + 1,
          pattern: "secret-in-path",
        });
      }
    }

    for (const hunk of file.hunks) {
      for (const line of hunk.lines) {
        if (line.prefix !== "+") continue;
        if (new RegExp(DLP_SECRET_TOKEN_RE.source).test(line.text)) {
          return dlpViolation("dlp-violation: residual secret token in result diff", {
            line: line.rawIndex + 1,
            filePath: file.newFilePath,
          });
        }
        const candidates = scanSecretText(line.text, engine);
        if (candidates.length) {
          return dlpViolation("dlp-violation: secret material in added result line", {
            line: line.rawIndex + 1,
            filePath: file.newFilePath,
            pattern: "secret-in-addition",
          });
        }
      }
    }

    if (remove) continue;
    if (typeof opts?.readPostImageFile !== "function") {
      return dlpViolation("dlp-violation: readPostImageFile is required", {
        filePath: file.newFilePath,
        line: file.rawIndex + 1,
      });
    }
    const postImage = readSnapshot(opts.readPostImageFile, file.newFilePath);
    if (postImage === null) {
      return dlpViolation("dlp-violation: post-image file is unavailable", {
        filePath: file.newFilePath,
        line: file.rawIndex + 1,
      });
    }
    if (new RegExp(DLP_SECRET_TOKEN_RE.source).test(postImage)) {
      return dlpViolation("dlp-violation: residual secret token in post-image file", {
        filePath: file.newFilePath,
      });
    }
    const original = create ? "" : opts.readOriginalFile && readSnapshot(opts.readOriginalFile, file.oldFilePath);
    const expected = typeof original === "string" ? applyDiffToSnapshot(original, file) : null;
    const normalizedPath = normalizeSourceFilePath(file.newFilePath);
    const entries = engineSecretEntries(engine);
    const candidates = new Set([
      ...scanSecretText(postImage, engine),
      ...entries.map((entry) => entry.original).filter((value) => value && postImage.includes(value)),
    ]);
    for (const candidate of candidates) {
      const entry = entries.find((item) => item.original === candidate);
      if (expected?.text === postImage && entry?.sourceFiles.includes(normalizedPath) &&
          occurrencesAreUnchanged(postImage, candidate, expected.unchanged)) continue;
      return dlpViolation("dlp-violation: secret material in post-image file", {
        filePath: file.newFilePath,
        pattern: "secret-in-post-image",
      });
    }
    if (expected?.text !== postImage) {
      return dlpViolation("dlp-violation: post-image does not match the trusted patch result", {
        filePath: file.newFilePath,
      });
    }
  }
  return { ok: true };
}

function occurrencesAreUnchanged(
  text: string,
  secret: string,
  unchanged: readonly { start: number; end: number }[],
): boolean {
  let rangeIndex = 0;
  for (let at = text.indexOf(secret); at !== -1; at = text.indexOf(secret, at + 1)) {
    while (unchanged[rangeIndex] && unchanged[rangeIndex]!.end <= at) rangeIndex += 1;
    const range = unchanged[rangeIndex];
    if (!range || at < range.start || at + secret.length > range.end) return false;
  }
  return true;
}

export type SandboxPlaceholdersResult =
  | { ok: true }
  | {
      ok: false;
      code: "sandbox-placeholder-traversal";
      message: string;
      path: string;
    };

function placeholderTraversal(pathPart: string, reason: string): SandboxPlaceholdersResult {
  return {
    ok: false,
    code: "sandbox-placeholder-traversal",
    message: `sandbox-placeholder-traversal: ${reason}`,
    path: pathPart,
  };
}

/** Component-wise lstat verification. The walk never follows a symlink as
 * a trusted component: each cumulative path is checked itself before any
 * deeper component is inspected, and no host-side removal is performed. */
export async function verifySandboxPlaceholders(
  workTreeDir: string,
  placeholderRelPaths: readonly string[],
): Promise<SandboxPlaceholdersResult> {
  for (const relPath of placeholderRelPaths) {
    if (
      !relPath ||
      path.isAbsolute(relPath) ||
      !validRelativePatchPath(relPath) || relPath.includes("\\")
    ) {
      return placeholderTraversal(relPath, "placeholder path is not a safe relative path");
    }
    const parts = relPath.split(/[\\/]+/);
    let current = path.resolve(workTreeDir);
    for (let index = 0; index < parts.length; index += 1) {
      current = path.join(current, parts[index]!);
      const relPart = parts.slice(0, index + 1).join("/");
      let st;
      try {
        st = await lstat(current);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") break;
        return placeholderTraversal(relPart, "placeholder path cannot be inspected");
      }
      if (st.isSymbolicLink()) {
        return placeholderTraversal(relPart, "placeholder path contains a symbolic link");
      }
    }
  }
  return { ok: true };
}

export interface SafeGitDiffArgs {
  baseArgs: string[];
  cleanArgs: string[];
  addArgs: string[];
  diffArgs: string[];
  excludeArgs: string[];
  env: NodeJS.ProcessEnv;
}

const SAFE_GIT_CONFIG_ARGS = [
  "-c", "core.fsmonitor=false",
  "-c", "core.hooksPath=/dev/null",
  "-c", "core.pager=cat",
  "-c", "core.quotePath=true",
  "-c", "diff.external=",
  "-c", "diff.renames=false",
] as const;

const CACHE_DIRECTORIES = ["node_modules", ".venv", "__pycache__"];
const DEFAULT_EXCLUDE_PATHS = [
  ".git", ".git/**", "*.pyc",
  ...[
    "package-lock.json", "yarn.lock", "pnpm-lock.yaml", "bun.lockb", "npm-shrinkwrap.json",
    "*.map", ...CACHE_DIRECTORIES,
  ].flatMap((name) => [name, `*/${name}`]),
];

export const MAX_PATCH_BYTES = 10 * 1024 * 1024;
const execFileAsync = promisify(execFile);

function safeGitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith("GIT_")) delete env[key];
  }
  env.GIT_CONFIG_NOSYSTEM = "1";
  env.GIT_CONFIG_GLOBAL = "/dev/null";
  return env;
}

export function extractSafeGitDiffArgs(opts: {
  hostGitDir: string;
  workTreeDir: string;
  excludeArgs?: readonly string[];
  placeholderRelPaths?: readonly string[];
}): SafeGitDiffArgs {
  const baseArgs = [
    `--git-dir=${opts.hostGitDir}`,
    `--work-tree=${opts.workTreeDir}`,
    ...SAFE_GIT_CONFIG_ARGS,
  ];
  const excludeArgs = [...new Set([
    ...DEFAULT_EXCLUDE_PATHS.map((p) => `:(exclude)${p}`),
    ...CACHE_DIRECTORIES.map((dir) => `:(glob,exclude)**/${dir}/**`),
    ...(opts.placeholderRelPaths ?? []).map((p) => `:(literal,exclude)${p}`),
    ...(opts.excludeArgs ?? []),
  ])];
  return {
    baseArgs,
    cleanArgs: [...baseArgs, "clean", "-fdX", "--", ".", ...excludeArgs],
    addArgs: [...baseArgs, "add", "-AN", "--", ".", ...excludeArgs],
    diffArgs: [
      ...baseArgs,
      "diff",
      "--no-renames",
      "--no-ext-diff",
      "--no-textconv",
      "--no-color",
      "--src-prefix=a/",
      "--dst-prefix=b/",
      "HEAD",
      "--",
      ".",
      ...excludeArgs,
    ],
    excludeArgs,
    env: safeGitEnv(),
  };
}

export type ExtractSafeGitPatchResult =
  | { ok: true; patch: string; outputPath?: string }
  | {
      ok: false;
      code: "sandbox-placeholder-traversal" | "sandbox-output-inside-worktree" | "git-extraction-failed" | "patch-too-large";
      message: string;
      path?: string;
      stage?: "clean" | "add" | "diff" | "write";
    };

async function runSafeGit(
  args: string[],
  env: NodeJS.ProcessEnv,
): Promise<{ ok: true; stdout: Buffer } | { ok: false; stdoutExceeded: boolean }> {
  try {
    const { stdout } = await execFileAsync("git", args, { env, encoding: "buffer", maxBuffer: MAX_PATCH_BYTES });
    return { ok: true, stdout };
  } catch (error) {
    const stdoutExceeded = (error as NodeJS.ErrnoException).code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" &&
      (error as Error).message.startsWith("stdout ");
    return { ok: false, stdoutExceeded };
  }
}

/** Walk from the filesystem root with directory descriptors. The final open
 * stays anchored to the verified host directory even if a pathname is swapped
 * between checks. Patch extraction belongs to the Linux sandbox pipeline. */
async function openOutputDirectory(filename: string, workTreeDir: string): Promise<FileHandle> {
  const absolute = path.resolve(filename);
  if (filename.split(path.sep).includes("..") || insideRepoRoot(workTreeDir, absolute)) {
    throw new Error("unsafe patch output path");
  }
  const root = path.parse(absolute).root;
  const names = path.relative(root, absolute).split(path.sep);
  const leaf = names.pop()!;
  if (!leaf) throw new Error("unsafe patch output path");

  const flags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
  let directory = await open(root, flags);
  try {
    for (const name of names) {
      const current = directory;
      directory = await open(`/proc/self/fd/${current.fd}/${name}`, flags);
      await current.close();
    }
    try {
      await lstat(`/proc/self/fd/${directory.fd}/${leaf}`);
      throw new Error("patch output already exists");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    return directory;
  } catch (error) {
    await directory.close();
    throw error;
  }
}

export async function extractSafeGitPatch(opts: {
  hostGitDir: string;
  workTreeDir: string;
  excludeArgs?: readonly string[];
  placeholderRelPaths?: readonly string[];
  outputPath?: string;
}): Promise<ExtractSafeGitPatchResult> {
  let workTreeDir: string;
  try {
    workTreeDir = await realpath(opts.workTreeDir);
  } catch {
    return {
      ok: false,
      code: "git-extraction-failed",
      message: "git-extraction-failed: work tree is unavailable",
    };
  }
  const placeholders = await verifySandboxPlaceholders(
    workTreeDir,
    opts.placeholderRelPaths ?? [],
  );
  if (!placeholders.ok) return placeholders;

  let hostGitDir: string;
  try {
    hostGitDir = await realpath(opts.hostGitDir);
    if (insideRepoRoot(workTreeDir, hostGitDir)) throw new Error("unsafe host git dir");
  } catch {
    return { ok: false, code: "git-extraction-failed", message: "git-extraction-failed: trusted git directory is unavailable" };
  }

  let directory: FileHandle | undefined;
  if (opts.outputPath !== undefined) {
    try {
      directory = await openOutputDirectory(opts.outputPath, workTreeDir);
    } catch {
      return {
        ok: false,
        code: "sandbox-output-inside-worktree",
        message: "sandbox-output-inside-worktree: output must be a new file in a host directory without symlinks",
        path: opts.outputPath,
      };
    }
  }
  try {
    const commands = extractSafeGitDiffArgs({ ...opts, workTreeDir, hostGitDir });
    for (const [stage, args] of [["clean", commands.cleanArgs], ["add", commands.addArgs]] as const) {
      if (!(await runSafeGit(args, commands.env)).ok) {
        return { ok: false, code: "git-extraction-failed", message: `git-extraction-failed: ${stage}`, stage };
      }
    }
    const diff = await runSafeGit(commands.diffArgs, commands.env);
    if ((!diff.ok && diff.stdoutExceeded) || (diff.ok && diff.stdout.length > MAX_PATCH_BYTES)) {
      return { ok: false, code: "patch-too-large", message: "patch-too-large: patch exceeds 10 MiB", stage: "diff" };
    }
    if (!diff.ok) {
      return { ok: false, code: "git-extraction-failed", message: "git-extraction-failed: diff", stage: "diff" };
    }
    let patch: string;
    try {
      patch = new TextDecoder("utf-8", { fatal: true }).decode(diff.stdout);
    } catch {
      return { ok: false, code: "git-extraction-failed", message: "git-extraction-failed: patch is not UTF-8", stage: "diff" };
    }
    if (directory && opts.outputPath !== undefined) {
      const output = `/proc/self/fd/${directory.fd}/${path.basename(opts.outputPath)}`;
      const file = await open(output,
        constants.O_NOFOLLOW | constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600);
      try {
        await file.writeFile(diff.stdout);
        await file.close();
      } catch (error) {
        await file.close().catch(() => undefined);
        await unlink(output).catch(() => undefined);
        throw error;
      }
    }
    return { ok: true, patch, ...(directory ? { outputPath: opts.outputPath } : {}) };
  } catch {
    return { ok: false, code: "git-extraction-failed", message: "git-extraction-failed: write", stage: "write" };
  } finally {
    await directory?.close();
  }
}

export type SymlinkValidationResult =
  | { ok: true }
  | {
      ok: false;
      code: "symlink-violation";
      message: string;
      target?: string;
      path?: string;
    };

function symlinkViolation(
  message: string,
  extra: { target?: string; path?: string } = {},
): SymlinkValidationResult {
  return { ok: false, code: "symlink-violation", message, ...extra };
}

async function hostPathHasSymlink(repoRoot: string, relPath: string): Promise<boolean | null> {
  let current = path.resolve(repoRoot);
  for (const part of relPath.split("/")) {
    current = path.join(current, part);
    try {
      if ((await lstat(current)).isSymbolicLink()) return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
      return null;
    }
  }
  return false;
}

function insideRepoRoot(repoRoot: string, resolved: string): boolean {
  const relative = path.relative(repoRoot, resolved);
  return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

/** §4.3 Symlink Traversal Protection. Host-side lstat checks are mandatory
 * for every touched path and every intermediate component; there is no
 * escape hatch or disabling flag. */
export async function validatePatchSymlinks(
  diffText: string,
  repoRoot: string,
): Promise<SymlinkValidationResult> {
  const parsed = parseUnifiedDiff(diffText);
  if (!parsed.ok) {
    return symlinkViolation(`symlink-violation: malformed patch: ${parsed.message}`);
  }
  const root = path.resolve(repoRoot);
  for (const file of parsed.diff.files) {
    for (const relPath of affectedPatchPaths(file)) {
      if (!validRelativePatchPath(relPath)) {
        return symlinkViolation("symlink-violation: unsafe patch path", { path: relPath });
      }
      const hostSymlink = await hostPathHasSymlink(root, relPath);
      if (hostSymlink !== false) {
        return symlinkViolation(
          "symlink-violation: cannot patch through existing symlink on host",
          { path: relPath },
        );
      }
    }
    if (!fileIsSymlinkPatch(file) || file.newFilePath === "/dev/null") continue;

    const additions = file.hunks.flatMap((hunk) =>
      hunk.lines.filter((line) => line.prefix === "+").map((line) => line.text),
    );
    if (additions.length !== 1) {
      return symlinkViolation("symlink-violation: symlink target is missing or malformed", {
        path: file.newFilePath,
      });
    }
    const target = additions[0]!;
    if (!target) {
      return symlinkViolation("symlink-violation: symlink target is missing or malformed", {
        path: file.newFilePath,
      });
    }
    if (target.startsWith("/")) {
      return symlinkViolation(
        `symlink-violation: absolute symlink target '${target}' is prohibited`,
        { target, path: file.newFilePath },
      );
    }
    const linkDir = path.posix.dirname(file.newFilePath);
    const resolved = path.resolve(root, linkDir, target);
    if (!insideRepoRoot(root, resolved)) {
      return symlinkViolation(
        `symlink-violation: symlink target '${target}' escapes repository root`,
        { target, path: file.newFilePath },
      );
    }
  }
  return { ok: true };
}

export const MAX_STDERR_CHARS = 2000;

export interface StderrSanitizeOptions extends DlpRedactionOptions {
  trust?: DlpTrustLevel;
  sandboxDir?: string;
  dlp?: DlpRedactionEngine;
  maxChars?: number;
  allowedDomains?: readonly string[];
}

export interface StderrSinks {
  writeEvent?: (text: string) => void;
  writeDebugLog?: (text: string) => void;
  writeDiagnostic?: (text: string) => void;
}

function stripInternalStackFrames(text: string): string {
  return text
    .split(/\r?\n/)
    .filter((line) => {
      if (!/^\s*at\s+/.test(line)) return true;
      return !(
        line.includes("node:internal") ||
        line.includes("/.bb/") ||
        line.includes("\\.bb\\") ||
        line.includes("node_modules") ||
        /\/(?:home|Users|root)\//.test(line)
      );
    })
    .join("\n");
}

function sanitizePathText(
  text: string,
  sandboxDir?: string,
  hostPaths: readonly string[] = [],
): string {
  const sandboxBase = sandboxDir?.replace(/[\\/]+$/, "");
  const normalize = (filename: string): string => {
    if (/^\/workspace(?:\/|:|$)/.test(filename)) return filename;
    if (sandboxBase && filename.startsWith(sandboxBase) &&
        /^(?:[\\/:]|$)/.test(filename.slice(sandboxBase.length))) {
      return `/workspace${filename.slice(sandboxBase.length).replaceAll("\\", "/")}`;
    }
    const sandbox = /^\/tmp\/bb-sandbox-[A-Za-z0-9._-]+(?=\/|:|$)/.exec(filename);
    return sandbox ? `/workspace${filename.slice(sandbox[0].length)}` : "[path]";
  };
  const known = [sandboxBase, ...hostPaths].filter((value): value is string => !!value)
    .sort((a, b) => b.length - a.length)
    .map((value) => `${escapeRe(value)}(?=[/\\\\\\s"'\\x60()\\[\\]<>:;,]|$)`);
  const absolute = "[a-z]:[/\\\\]|/(?=[^/\\s\"'\\x60()\\[\\]<>;,])";
  const url = "(?:[a-z][a-z0-9+.-]*:)?//[^\\s\"'\\x60<>()]+";
  const quoted = `(?<quote>["'])(?<quotedPath>(?:${absolute})[^\\r\\n]*?)\\k<quote>`;
  const prefix = "(?<prefix>(?:[a-z][a-z0-9+.-]+:)?)";
  const unquoted = `${prefix}(?<filename>(?:${[...known, absolute].join("|")})[^\\s"'\\x60()\\[\\]<>;,]*)`;
  const re = new RegExp(
    `(?<![\\p{L}\\p{N}._~/%\\\\+-])(?:${url}|${quoted}|${unquoted})`,
    "giu",
  );
  return text.replace(re, (match, quote, quotedPath, label, filename) => {
    if (quotedPath) return `${quote}${normalize(quotedPath)}${quote}`;
    if (!filename || (label && filename.startsWith("/") && isBareEgressUri(match))) return match;
    return `${label}${normalize(filename)}`;
  });
}

function truncateStderr(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  let out = text.slice(0, maxChars);
  const partialToken = /__BB_[A-Z0-9_]*$/.exec(out)?.[0];
  if (
    partialToken &&
    !/^__BB_(?:REDACTED_SECRET|EGRESS_BLOCKED_URL|EGRESS_BLOCKED_ACTIVE)_\d+__$/.test(partialToken)
  ) {
    out = out.slice(0, out.length - partialToken.length);
  }
  out = out.replace(/&(?:lt|g|am|quo|apo)?$/, "");
  return out;
}

/** §4.5 stderr sanitizer. Public routes receive the complete topology and
 * DLP pipeline; trusted-cloud receives the production-secret scrub plus the
 * same egress/HTML inerting. `trusted-local` is only size-bounded. */
export function sanitizeStderr(
  raw: string,
  opts: StderrSanitizeOptions = {},
): string {
  const trust = opts.trust ?? "public";
  const maxChars = Math.max(0, Math.min(opts.maxChars ?? MAX_STDERR_CHARS, MAX_STDERR_CHARS));
  if (trust === "trusted-local") return truncateStderr(raw, maxChars);

  let out = raw.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "");
  if (trust === "public") {
    out = stripInternalStackFrames(out);
    out = sanitizePathText(out, opts.sandboxDir, opts.hostPaths);
  }

  const engine = opts.dlp ?? createDlpEngine(opts);
  out = trust === "public"
    ? engine.redactText(out, { maskHostPaths: false })
    : engine.redactSecretsOnly(out);

  out = neutralizeEgressInStderr(out, { allowedDomains: opts.allowedDomains });
  out = out.replace(/</g, "&lt;").replace(/>/g, "&gt;");
  return engine.scrubFinalStderr(out, maxChars);
}

/** Gate before Log & Response: the sanitized string is computed once and is
 * the only value passed to every persistent or user-visible sink. */
export function emitSanitizedStderr(
  raw: string,
  sinks: StderrSinks,
  opts: StderrSanitizeOptions = {},
): string {
  const sanitized = sanitizeStderr(raw, opts);
  sinks.writeEvent?.(sanitized);
  sinks.writeDebugLog?.(sanitized);
  sinks.writeDiagnostic?.(sanitized);
  return sanitized;
}
