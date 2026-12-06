import { readFileSync as nodeReadFileSync, realpathSync as nodeRealpathSync, statSync as nodeStatSync } from "node:fs";
import { homedir as nodeHomedir } from "node:os";
import { join as nodeJoin } from "node:path";
import { resolveDevinBin } from "./resolve-devin-bin.mjs";

const GET_USER_STATUS_PATH = "/exa.seat_management_pb.SeatManagementService/GetUserStatus";
const DEFAULT_EXTENSION_VERSION = "3000.12.43";
const DEFAULT_METADATA_IDE_NAME = "chisel";
const DEFAULT_METADATA_EXTENSION_NAME = "chisel";
const DEFAULT_METADATA_LOCALE = "en";
const DEFAULT_FETCH_TIMEOUT_MS = 10_000;
const UINT64_MAX_STR = "18446744073709551615";
const UINT64_MAX_BIGINT = 18446744073709551615n;
const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);

const KNOWN_PLAN_LABELS = new Map([
  ["free", "Free"],
  ["pro", "Pro"],
  ["max", "Max"],
  ["teams", "Teams"],
  ["enterprise", "Enterprise"],
]);

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/u;

function isNonEmptyRegularFile(filePath, statFn) {
  if (typeof filePath !== "string" || filePath.trim().length === 0) {
    return false;
  }
  try {
    const st = statFn(filePath);
    return Boolean(st && typeof st.isFile === "function" && st.isFile() && st.size > 0);
  } catch {
    return false;
  }
}

/**
 * Resolves the first existing non-empty regular credentials.toml path.
 * If BB_DEVIN_CREDENTIALS_PATH is set (non-empty), checks ONLY that path
 * with no fallback to home directories (strict test isolation).
 */
export function resolveDevinCredentialsPath(options = {}) {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const home = options.homeDir ?? nodeHomedir();
  const statFn = options.statSync ?? nodeStatSync;

  const override = env.BB_DEVIN_CREDENTIALS_PATH;
  if (typeof override === "string" && override.trim().length > 0) {
    const trimmed = override.trim();
    return isNonEmptyRegularFile(trimmed, statFn) ? trimmed : null;
  }

  const candidates = [];

  if (typeof env.XDG_DATA_HOME === "string" && env.XDG_DATA_HOME.trim().length > 0) {
    candidates.push(nodeJoin(env.XDG_DATA_HOME.trim(), "devin", "credentials.toml"));
  } else if (typeof home === "string" && home.length > 0) {
    candidates.push(nodeJoin(home, ".local", "share", "devin", "credentials.toml"));
  }

  if (platform === "darwin" && typeof home === "string" && home.length > 0) {
    candidates.push(nodeJoin(home, "Library", "Application Support", "devin", "credentials.toml"));
  }

  if (platform === "win32") {
    if (typeof env.LOCALAPPDATA === "string" && env.LOCALAPPDATA.trim().length > 0) {
      candidates.push(nodeJoin(env.LOCALAPPDATA.trim(), "devin", "credentials.toml"));
    }
    if (typeof env.APPDATA === "string" && env.APPDATA.trim().length > 0) {
      candidates.push(nodeJoin(env.APPDATA.trim(), "devin", "credentials.toml"));
    }
  }

  for (const candidate of candidates) {
    if (isNonEmptyRegularFile(candidate, statFn)) {
      return candidate;
    }
  }
  return null;
}

function parseTomlStringValue(rawValue) {
  const trimmed = rawValue.trim();
  if (trimmed.length === 0) {
    return "";
  }
  if (trimmed.startsWith('"')) {
    let out = "";
    let i = 1;
    while (i < trimmed.length) {
      const ch = trimmed[i];
      if (ch === "\\" && i + 1 < trimmed.length) {
        const next = trimmed[i + 1];
        if (next === "n") out += "\n";
        else if (next === "r") out += "\r";
        else if (next === "t") out += "\t";
        else if (next === '"' || next === "\\") out += next;
        else out += next;
        i += 2;
        continue;
      }
      if (ch === '"') {
        return out;
      }
      out += ch;
      i += 1;
    }
    return out;
  }
  if (trimmed.startsWith("'")) {
    const end = trimmed.indexOf("'", 1);
    return end === -1 ? trimmed.slice(1) : trimmed.slice(1, end);
  }
  const commentIdx = trimmed.indexOf("#");
  return (commentIdx === -1 ? trimmed : trimmed.slice(0, commentIdx)).trim();
}

/**
 * Parses Devin CLI credentials.toml extracting the static secret
 * (api_key ?? windsurf_api_key, normalized to api_key), api_server_url,
 * and optional devin_api_url, devin_webapp_host, org_id.
 */
export function parseDevinCredentialsToml(text) {
  const result = {
    api_key: null,
    api_server_url: null,
    devin_api_url: null,
    devin_webapp_host: null,
    org_id: null,
  };
  if (typeof text !== "string" || text.length === 0) {
    return result;
  }
  const cleaned = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const lines = cleaned.split(/\r?\n/u);
  let inSection = false;
  let rawApiKey = null;
  let rawWindsurfApiKey = null;
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (line.length === 0 || line.startsWith("#")) {
      continue;
    }
    if (line.startsWith("[")) {
      inSection = true;
      continue;
    }
    if (inSection) {
      continue;
    }
    const eqIdx = line.indexOf("=");
    if (eqIdx === -1) {
      continue;
    }
    const key = line.slice(0, eqIdx).trim();
    if (key === "api_key") {
      const val = parseTomlStringValue(line.slice(eqIdx + 1)).trim();
      rawApiKey = val.length > 0 ? val : null;
      continue;
    }
    if (key === "windsurf_api_key") {
      const val = parseTomlStringValue(line.slice(eqIdx + 1)).trim();
      rawWindsurfApiKey = val.length > 0 ? val : null;
      continue;
    }
    if (!(key in result)) {
      continue;
    }
    const val = parseTomlStringValue(line.slice(eqIdx + 1)).trim();
    result[key] = val.length > 0 ? val : null;
  }
  result.api_key = rawApiKey ?? rawWindsurfApiKey;
  return result;
}

function resolveDevinApiKey(credentials) {
  if (!credentials || typeof credentials !== "object") {
    return "";
  }
  const primary = typeof credentials.api_key === "string" ? credentials.api_key.trim() : "";
  if (primary.length > 0) {
    return primary;
  }
  return typeof credentials.windsurf_api_key === "string" ? credentials.windsurf_api_key.trim() : "";
}

function parseValidApiServerUrl(rawUrl) {
  if (typeof rawUrl !== "string") {
    return null;
  }
  const trimmed = rawUrl.trim();
  if (trimmed.length === 0) {
    return null;
  }
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.username !== "" || parsed.password !== "" || parsed.hostname.length === 0) {
    return null;
  }
  if (parsed.protocol === "https:") {
    return trimmed.replace(/\/+$/u, "");
  }
  if (parsed.protocol === "http:" && (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost")) {
    return trimmed.replace(/\/+$/u, "");
  }
  return null;
}

function readDevinCredentials(options = {}) {
  const credPath = resolveDevinCredentialsPath(options);
  if (credPath === null) {
    return null;
  }
  const readFn = options.readFileSync ?? nodeReadFileSync;
  let text;
  try {
    text = readFn(credPath, "utf8");
  } catch {
    return null;
  }
  const parsed = parseDevinCredentialsToml(text);
  const apiKey = resolveDevinApiKey(parsed);
  const apiServerUrl = parseValidApiServerUrl(parsed.api_server_url);
  if (apiKey.length === 0 || apiServerUrl === null) {
    return null;
  }
  return {
    ...parsed,
    api_key: apiKey,
    api_server_url: apiServerUrl,
  };
}

/**
 * Strips "Medium" from "SWE-2.1 Medium" per ADR-0047 / §12.3.
 */
export function cleanDevinModelLabel(name) {
  if (typeof name !== "string") {
    return "";
  }
  return name.replace(/\bSWE-2\.1\s+Medium\b/giu, "SWE-2.1").replace(/\s+/gu, " ").trim();
}

// -------------------------------------------------------------
// Minimal Protobuf wire encoder / decoder for SeatManagementService/GetUserStatus
// -------------------------------------------------------------

const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder();

function encodeVarint(value) {
  let n = typeof value === "bigint" ? value : BigInt(value);
  if (n < 0n) {
    n = BigInt.asUintN(64, n);
  }
  const bytes = [];
  while (n >= 0x80n) {
    bytes.push(Number((n & 0x7fn) | 0x80n));
    n >>= 7n;
  }
  bytes.push(Number(n));
  return bytes;
}

function encodeLengthDelimitedField(fieldNumber, payloadBytes) {
  const tag = encodeVarint((fieldNumber << 3) | 2);
  const len = encodeVarint(payloadBytes.length);
  const out = new Uint8Array(tag.length + len.length + payloadBytes.length);
  out.set(tag, 0);
  out.set(len, tag.length);
  out.set(payloadBytes, tag.length + len.length);
  return out;
}

function encodeStringField(fieldNumber, str) {
  if (typeof str !== "string" || str.length === 0) {
    return new Uint8Array(0);
  }
  return encodeLengthDelimitedField(fieldNumber, utf8Encoder.encode(str));
}

function concatBytes(chunks) {
  let total = 0;
  for (const chunk of chunks) {
    total += chunk.length;
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

function resolveDevinMetadataOs(platform) {
  if (platform === "darwin") return "macos";
  if (platform === "win32") return "windows";
  return "linux";
}

/**
 * Encodes GetUserStatusRequest { metadata: exa.codeium_common_pb.Metadata } with all 7 string fields:
 * 1 ide_name, 2 extension_version, 3 api_key, 4 locale, 5 os, 7 ide_version, 12 extension_name.
 */
export function encodeGetUserStatusRequestProto(input = {}) {
  const meta = input?.metadata && typeof input.metadata === "object" ? input.metadata : input;
  const ideName = meta?.ideName ?? meta?.ide_name ?? DEFAULT_METADATA_IDE_NAME;
  const extensionVersion = meta?.extensionVersion ?? meta?.extension_version ?? DEFAULT_EXTENSION_VERSION;
  const apiKey = meta?.apiKey ?? meta?.api_key ?? "";
  const locale = meta?.locale ?? DEFAULT_METADATA_LOCALE;
  const os = meta?.os ?? "linux";
  const ideVersion = meta?.ideVersion ?? meta?.ide_version ?? extensionVersion;
  const extensionName = meta?.extensionName ?? meta?.extension_name ?? DEFAULT_METADATA_EXTENSION_NAME;

  const metaBytes = concatBytes([
    encodeStringField(1, String(ideName)),
    encodeStringField(2, String(extensionVersion)),
    encodeStringField(3, String(apiKey)),
    encodeStringField(4, String(locale)),
    encodeStringField(5, String(os)),
    encodeStringField(7, String(ideVersion)),
    encodeStringField(12, String(extensionName)),
  ]);
  if (metaBytes.length === 0) {
    return new Uint8Array(0);
  }
  return encodeLengthDelimitedField(1, metaBytes);
}

function readVarint(bytes, offset, end) {
  let result = 0n;
  let shift = 0n;
  let pos = offset;
  while (pos < end && shift <= 63n) {
    const byte = bytes[pos++];
    result |= BigInt(byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) {
      return { value: result, nextOffset: pos };
    }
    shift += 7n;
  }
  return null;
}

function skipProtoField(bytes, offset, end, wireType) {
  if (wireType === 0) {
    const v = readVarint(bytes, offset, end);
    return v ? v.nextOffset : end;
  }
  if (wireType === 1) {
    return Math.min(end, offset + 8);
  }
  if (wireType === 2) {
    const len = readVarint(bytes, offset, end);
    if (!len) return end;
    const n = Number(len.value);
    if (!Number.isFinite(n) || n < 0) return end;
    return Math.min(end, len.nextOffset + n);
  }
  if (wireType === 3) {
    let pos = offset;
    while (pos < end) {
      const tag = readVarint(bytes, pos, end);
      if (!tag) return end;
      const innerWire = Number(tag.value & 7n);
      pos = tag.nextOffset;
      if (innerWire === 4) {
        return pos;
      }
      pos = skipProtoField(bytes, pos, end, innerWire);
    }
    return end;
  }
  if (wireType === 5) {
    return Math.min(end, offset + 4);
  }
  return end;
}

function iterateProtoFields(bytes, start, end, onField) {
  let pos = start;
  while (pos < end) {
    const tag = readVarint(bytes, pos, end);
    if (!tag) break;
    const fieldNumber = Number(tag.value >> 3n);
    const wireType = Number(tag.value & 7n);
    pos = tag.nextOffset;
    if (fieldNumber <= 0) break;

    if (wireType === 0) {
      const v = readVarint(bytes, pos, end);
      if (!v) break;
      onField(fieldNumber, wireType, v.value);
      pos = v.nextOffset;
    } else if (wireType === 1) {
      if (pos + 8 > end) break;
      const view = new DataView(bytes.buffer, bytes.byteOffset + pos, 8);
      onField(fieldNumber, wireType, view.getFloat64(0, true));
      pos += 8;
    } else if (wireType === 2) {
      const len = readVarint(bytes, pos, end);
      if (!len) break;
      const n = Number(len.value);
      if (!Number.isFinite(n) || n < 0 || len.nextOffset + n > end) break;
      onField(fieldNumber, wireType, { start: len.nextOffset, end: len.nextOffset + n });
      pos = len.nextOffset + n;
    } else if (wireType === 5) {
      if (pos + 4 > end) break;
      const view = new DataView(bytes.buffer, bytes.byteOffset + pos, 4);
      onField(fieldNumber, wireType, view.getFloat32(0, true));
      pos += 4;
    } else {
      pos = skipProtoField(bytes, pos, end, wireType);
    }
  }
}

function decodeProtoString(bytes, slice) {
  return utf8Decoder.decode(bytes.subarray(slice.start, slice.end));
}

function decodeProtoSafeNumberOrString(bigVal) {
  if (bigVal === UINT64_MAX_BIGINT || bigVal >= MAX_SAFE_BIGINT) {
    return bigVal.toString();
  }
  return Number(bigVal);
}

function decodeProtoTimestamp(bytes, start, end) {
  const ts = {};
  iterateProtoFields(bytes, start, end, (field, wireType, val) => {
    if (field === 1 && wireType === 0) {
      ts.seconds = decodeProtoSafeNumberOrString(val);
    } else if (field === 2 && wireType === 0) {
      ts.nanos = Number(BigInt.asIntN(32, val));
    }
  });
  return ts;
}

function decodeDevinInfo(bytes, start, end) {
  const info = {};
  iterateProtoFields(bytes, start, end, (field, wireType, val) => {
    if (field === 4 && wireType === 2) {
      info.orgId = decodeProtoString(bytes, val);
    }
  });
  return info;
}

function decodePlanInfo(bytes, start, end) {
  const info = {};
  iterateProtoFields(bytes, start, end, (field, wireType, val) => {
    if (field === 2 && wireType === 2) {
      info.planName = decodeProtoString(bytes, val);
    } else if (field === 9 && wireType === 0) {
      info.monthlyPromptCredits = decodeProtoSafeNumberOrString(val);
    } else if (field === 10 && wireType === 0) {
      info.monthlyFlowCredits = decodeProtoSafeNumberOrString(val);
    } else if (field === 33 && wireType === 2) {
      info.devinInfo = decodeDevinInfo(bytes, val.start, val.end);
    } else if (field === 35 && wireType === 0) {
      info.billingStrategy = Number(BigInt.asIntN(32, val));
    } else if (field === 36 && wireType === 0) {
      info.hideDailyQuota = val !== 0n;
    } else if (field === 37 && wireType === 0) {
      info.hideWeeklyQuota = val !== 0n;
    }
  });
  return info;
}

function decodePlanStatus(bytes, start, end) {
  const status = {};
  iterateProtoFields(bytes, start, end, (field, wireType, val) => {
    if (field === 1 && wireType === 2) {
      status.planInfo = decodePlanInfo(bytes, val.start, val.end);
    } else if (field === 2 && wireType === 2) {
      status.planStart = decodeProtoTimestamp(bytes, val.start, val.end);
    } else if (field === 3 && wireType === 2) {
      status.planEnd = decodeProtoTimestamp(bytes, val.start, val.end);
    } else if (field === 14) {
      if (wireType === 0) status.dailyQuotaRemainingPercent = Number(BigInt.asIntN(32, val));
      else if (wireType === 1 || wireType === 5) status.dailyQuotaRemainingPercent = val;
    } else if (field === 15) {
      if (wireType === 0) status.weeklyQuotaRemainingPercent = Number(BigInt.asIntN(32, val));
      else if (wireType === 1 || wireType === 5) status.weeklyQuotaRemainingPercent = val;
    } else if (field === 17 && wireType === 0) {
      status.dailyQuotaResetAtUnix = decodeProtoSafeNumberOrString(val);
    } else if (field === 18 && wireType === 0) {
      status.weeklyQuotaResetAtUnix = decodeProtoSafeNumberOrString(val);
    }
  });
  return status;
}

function decodeUserStatus(bytes, start, end) {
  const userStatus = {};
  iterateProtoFields(bytes, start, end, (field, wireType, val) => {
    if (field === 5 && wireType === 2) {
      userStatus.teamId = decodeProtoString(bytes, val);
    } else if (field === 7 && wireType === 2) {
      userStatus.email = decodeProtoString(bytes, val);
    } else if (field === 13 && wireType === 2) {
      userStatus.planStatus = decodePlanStatus(bytes, val.start, val.end);
    } else if (field === 36 && wireType === 2) {
      userStatus.userId = decodeProtoString(bytes, val);
    }
  });
  return userStatus;
}

/**
 * Decodes binary GetUserStatusResponse protobuf into the ProtoJSON-equivalent object shape.
 */
export function decodeGetUserStatusResponseProto(buffer) {
  const bytes = buffer instanceof Uint8Array
    ? buffer
    : buffer instanceof ArrayBuffer
      ? new Uint8Array(buffer)
      : ArrayBuffer.isView(buffer)
        ? new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength)
        : new Uint8Array(0);
  const response = {};
  iterateProtoFields(bytes, 0, bytes.length, (field, wireType, val) => {
    if (field === 1 && wireType === 2) {
      response.userStatus = decodeUserStatus(bytes, val.start, val.end);
    }
  });
  return response;
}

// -------------------------------------------------------------
// Sanitization & Fetch
// -------------------------------------------------------------

export function sanitizeErrorMessage(errorOrMessage, apiKey) {
  let msg = errorOrMessage instanceof Error
    ? errorOrMessage.message
    : typeof errorOrMessage === "string"
      ? errorOrMessage
      : String(errorOrMessage ?? "");

  if (typeof apiKey === "string" && apiKey.length > 0) {
    msg = msg.split(apiKey).join("[redacted]");
    const encoded = encodeURIComponent(apiKey);
    if (encoded !== apiKey && encoded.length > 0) {
      msg = msg.split(encoded).join("[redacted]");
    }
  }

  // Strip query strings and fragments from any URLs
  msg = msg.replace(/(https?:\/\/[^\s?#]+)[?#][^\s]*/giu, "$1");
  // Strip any bearer/basic/key header or key-value secret leaks (including windsurf_api_key and api_key)
  msg = msg.replace(
    /["']?\b(authorization|windsurf[_-]?api[_-]?key|api[_-]?key)["']?\s*[:=]\s*(?:(?:bearer|basic)\s+)?(?:"[^"]*"|'[^']*'|\[redacted\]|[^\s,;}\])]+)/giu,
    "$1=[redacted]",
  );
  msg = msg.replace(/\s+/gu, " ").trim();
  if (msg.length === 0) {
    return "Devin usage request failed.";
  }
  return msg.length > 300 ? `${msg.slice(0, 297)}...` : msg;
}

function resolveDevinExtensionVersion(options = {}) {
  if (typeof options.extensionVersion === "string" && options.extensionVersion.trim().length > 0) {
    return options.extensionVersion.trim();
  }
  try {
    const binPath = typeof options.resolveBin === "function"
      ? options.resolveBin()
      : resolveDevinBin({ env: options.env, homeDir: options.homeDir });
    let realPath = binPath;
    try {
      const realpathFn = options.realpathSync ?? nodeRealpathSync;
      realPath = realpathFn(binPath);
    } catch {}
    const parts = String(realPath).split(/[/\\]/u);
    for (const part of parts) {
      if (/^\d+\.\d+\.\d+$/u.test(part)) {
        return part;
      }
    }
  } catch {}
  return DEFAULT_EXTENSION_VERSION;
}

function isConnectUnauthenticatedPayload(payload) {
  if (!payload || typeof payload !== "object") {
    return false;
  }
  const code = payload.code;
  return code === "unauthenticated" || code === "UNAUTHENTICATED" || code === 16;
}

function getHeaderCaseInsensitive(headers, name) {
  if (!headers) return "";
  if (typeof headers.get === "function") {
    return String(headers.get(name) ?? "");
  }
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lower) {
      return String(v ?? "");
    }
  }
  return "";
}

export async function parseConnectErrorResponse(response) {
  try {
    const ct = getHeaderCaseInsensitive(response?.headers, "content-type").toLowerCase();
    if (ct.includes("application/json") || ct === "") {
      let parsed = null;
      if (typeof response?.text === "function") {
        const text = await response.text();
        if (typeof text === "string" && text.trim().length > 0) {
          parsed = JSON.parse(text);
        }
      } else if (typeof response?.json === "function") {
        parsed = await response.json();
      }
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const isUnauthenticated = isConnectUnauthenticatedPayload(parsed);
        const codeStr = typeof parsed.code === "string"
          ? parsed.code.trim()
          : typeof parsed.code === "number" && Number.isFinite(parsed.code)
            ? String(parsed.code)
            : "";
        const messageStr = typeof parsed.message === "string" ? parsed.message.trim() : "";
        const parts = [];
        if (codeStr.length > 0) parts.push(codeStr);
        if (messageStr.length > 0) parts.push(messageStr);
        return {
          isUnauthenticated,
          detail: parts.join(" "),
        };
      }
    }
  } catch {}
  return {
    isUnauthenticated: false,
    detail: "",
  };
}

/**
 * Fetches GetUserStatus via binary application/proto with raw Basic auth
 * and decodes successful responses by response Content-Type (proto or JSON).
 */
export async function fetchDevinUserStatus(credentials, options = {}) {
  const apiKey = resolveDevinApiKey(credentials);
  const apiServerUrl = parseValidApiServerUrl(credentials?.api_server_url);
  if (apiKey.length === 0 || apiServerUrl === null) {
    return { kind: "unauthenticated" };
  }

  const fetchFn = options.fetch ?? globalThis.fetch;
  if (typeof fetchFn !== "function") {
    return { kind: "error", message: "Fetch API is unavailable." };
  }

  const url = `${apiServerUrl}${GET_USER_STATUS_PATH}`;
  const extensionVersion = resolveDevinExtensionVersion(options);
  const metadataOs = resolveDevinMetadataOs(options.platform ?? process.platform);
  const protoBody = encodeGetUserStatusRequestProto({
    ideName: DEFAULT_METADATA_IDE_NAME,
    extensionVersion,
    apiKey,
    locale: DEFAULT_METADATA_LOCALE,
    os: metadataOs,
    ideVersion: extensionVersion,
    extensionName: DEFAULT_METADATA_EXTENSION_NAME,
  });
  const timeoutMs = typeof options.timeoutMs === "number" && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
    ? options.timeoutMs
    : DEFAULT_FETCH_TIMEOUT_MS;

  const makeSignal = () => (typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function"
    ? AbortSignal.timeout(timeoutMs)
    : undefined);

  try {
    const response = await fetchFn(url, {
      method: "POST",
      headers: {
        "Connect-Protocol-Version": "1",
        "Content-Type": "application/proto",
        Accept: "application/proto",
        Authorization: `Basic ${apiKey}`,
      },
      body: protoBody,
      signal: makeSignal(),
    });

    if (response.status === 401 || response.status === 403) {
      return { kind: "expired" };
    }

    if (!response.ok) {
      const errInfo = await parseConnectErrorResponse(response);
      if (errInfo.isUnauthenticated) {
        return { kind: "expired" };
      }
      const rawMessage = errInfo.detail
        ? `Devin usage request failed (HTTP ${response.status}: ${errInfo.detail}).`
        : `Devin usage request failed (HTTP ${response.status}).`;
      return {
        kind: "error",
        message: sanitizeErrorMessage(rawMessage, apiKey),
      };
    }

    const contentType = getHeaderCaseInsensitive(response.headers, "content-type").toLowerCase();
    const data = contentType.includes("application/json")
      ? await response.json()
      : decodeGetUserStatusResponseProto(new Uint8Array(await response.arrayBuffer()));

    if (isConnectUnauthenticatedPayload(data)) {
      return { kind: "expired" };
    }
    if (!data || typeof data !== "object" || !(data.userStatus || data.user_status)) {
      return { kind: "error", message: "Devin usage response did not include userStatus." };
    }
    return { kind: "ok", data };
  } catch (error) {
    return {
      kind: "error",
      message: sanitizeErrorMessage(error, apiKey),
    };
  }
}

// -------------------------------------------------------------
// Normalization (§12.3)
// -------------------------------------------------------------

function pick(obj, camel, snake) {
  if (!obj || typeof obj !== "object") return undefined;
  if (obj[camel] !== undefined) return obj[camel];
  if (snake !== undefined && obj[snake] !== undefined) return obj[snake];
  return undefined;
}

function clampPercent(value) {
  if (!Number.isFinite(value)) return 0;
  return Math.min(100, Math.max(0, Math.round(value)));
}

/**
 * Safely parses a positive finite limit, rejecting uint64::MAX ("18446744073709551615" / BigInt),
 * -1, values >= Number.MAX_SAFE_INTEGER, and non-positive or non-finite values without precision loss.
 */
function parseFinitePositiveLimit(value) {
  if (value === null || value === undefined || value === "") {
    return null;
  }
  if (typeof value === "bigint") {
    if (value <= 0n || value === UINT64_MAX_BIGINT || value >= MAX_SAFE_BIGINT) {
      return null;
    }
    return Number(value);
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed.length === 0 || trimmed === UINT64_MAX_STR || trimmed === "-1") {
      return null;
    }
    if (/^-?\d+$/u.test(trimmed)) {
      const b = BigInt(trimmed);
      if (b <= 0n || b === UINT64_MAX_BIGINT || b >= MAX_SAFE_BIGINT) {
        return null;
      }
      return Number(b);
    }
    const n = Number(trimmed);
    if (!Number.isFinite(n) || n <= 0 || n >= Number.MAX_SAFE_INTEGER) {
      return null;
    }
    return n;
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value) || value <= 0 || value >= Number.MAX_SAFE_INTEGER) {
      return null;
    }
    return value;
  }
  return null;
}

function parseFiniteNonNegativeNumber(value) {
  if (value === null || value === undefined || value === "") {
    return 0;
  }
  if (typeof value === "bigint") {
    if (value < 0n || value === UINT64_MAX_BIGINT || value >= MAX_SAFE_BIGINT) {
      return 0;
    }
    return Number(value);
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed.length === 0 || trimmed === UINT64_MAX_STR || trimmed === "-1") {
      return 0;
    }
    if (/^-?\d+$/u.test(trimmed)) {
      const b = BigInt(trimmed);
      if (b < 0n || b === UINT64_MAX_BIGINT || b >= MAX_SAFE_BIGINT) {
        return 0;
      }
      return Number(b);
    }
    const n = Number(trimmed);
    return Number.isFinite(n) && n >= 0 && n < Number.MAX_SAFE_INTEGER ? n : 0;
  }
  if (typeof value === "number") {
    return Number.isFinite(value) && value >= 0 && value < Number.MAX_SAFE_INTEGER ? value : 0;
  }
  return 0;
}

function parseUnixSecondsToIso(value) {
  const sec = parseFinitePositiveLimit(value);
  if (sec === null) {
    return null;
  }
  const date = new Date(sec * 1000);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function parseProtoTimestamp(ts) {
  if (ts === null || ts === undefined) {
    return null;
  }
  if (typeof ts === "string") {
    const trimmed = ts.trim();
    if (trimmed.length === 0) return null;
    const ms = Date.parse(trimmed);
    if (!Number.isFinite(ms) || ms <= 0) return null;
    return new Date(ms).toISOString();
  }
  if (typeof ts === "object") {
    const sec = parseFinitePositiveLimit(pick(ts, "seconds", "seconds"));
    if (sec === null) return null;
    const nanosRaw = Number(pick(ts, "nanos", "nanos") ?? 0);
    const nanosMs = Number.isFinite(nanosRaw) && nanosRaw >= 0 ? Math.floor(nanosRaw / 1e6) : 0;
    const date = new Date(sec * 1000 + nanosMs);
    return Number.isNaN(date.getTime()) ? null : date.toISOString();
  }
  return null;
}

function normalizeEmail(rawEmail) {
  if (typeof rawEmail !== "string") {
    return null;
  }
  const trimmed = rawEmail.trim();
  if (!EMAIL_RE.test(trimmed)) {
    return null;
  }
  // Additional safety checks so Zod's z.string().email() never rejects it
  const [local, domain] = trimmed.split("@");
  if (!local || !domain || local.startsWith(".") || local.endsWith(".") || local.includes("..") || domain.startsWith(".") || domain.endsWith(".") || domain.includes("..")) {
    return null;
  }
  return trimmed;
}

function normalizePlan(rawPlanName) {
  const trimmed = typeof rawPlanName === "string" ? rawPlanName.trim() : "";
  if (trimmed.length === 0) {
    return { planLabel: null, plan: null };
  }
  const lower = trimmed.toLowerCase();
  const planLabel = KNOWN_PLAN_LABELS.get(lower) ?? (trimmed.charAt(0).toUpperCase() + trimmed.slice(1));
  return {
    planLabel,
    plan: { id: lower, multiplier: null },
  };
}

function slugifyModelLabel(label) {
  const slug = label
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-+|-+$/gu, "");
  return slug || "model";
}

function parseOptionalFiniteNumber(value) {
  if (value === undefined || value === null || value === "") {
    return undefined;
  }
  const n = Number(value);
  return Number.isFinite(n) ? n : undefined;
}

/**
 * Normalizes a GetUserStatusResponse (or UserStatus) into provider/usage ok shape
 * compatible with @get-bb/plugin-sdk@0.6.132 providerUsageSchema and provider-usage.v1.
 */
export function normalizeDevinUserStatus(raw) {
  const userStatus = raw && typeof raw === "object"
    ? (pick(raw, "userStatus", "user_status") ?? raw)
    : {};
  const planStatus = pick(userStatus, "planStatus", "plan_status") ?? {};
  const planInfo = pick(planStatus, "planInfo", "plan_info") ?? {};
  const devinInfo = pick(planInfo, "devinInfo", "devin_info") ?? {};

  // 1. Canonical account identity: cognition:devin:<scopeId>:<userId>
  const userIdRaw = pick(userStatus, "userId", "user_id");
  const userId = typeof userIdRaw === "string" ? userIdRaw.trim() : "";
  const orgIdRaw = pick(devinInfo, "orgId", "org_id");
  const orgId = typeof orgIdRaw === "string" ? orgIdRaw.trim() : "";
  const teamIdRaw = pick(userStatus, "teamId", "team_id");
  const teamId = typeof teamIdRaw === "string" ? teamIdRaw.trim() : "";
  const accountKey = userId.length > 0
    ? `cognition:devin:${encodeURIComponent(orgId || teamId || "personal")}:${userId}`
    : null;

  // 2. Plan & Email
  const { planLabel, plan } = normalizePlan(pick(planInfo, "planName", "plan_name"));
  const accountEmail = normalizeEmail(pick(userStatus, "email", "email"));

  // 3. Quota windows
  const windows = [];
  const billingStrategy = pick(planInfo, "billingStrategy", "billing_strategy");
  const isQuotaBilling = billingStrategy === 2 || billingStrategy === "2" || billingStrategy === "BILLING_STRATEGY_QUOTA";
  const hideDailyQuota = pick(planInfo, "hideDailyQuota", "hide_daily_quota") === true;
  const hideWeeklyQuota = pick(planInfo, "hideWeeklyQuota", "hide_weekly_quota") === true;

  const dailyRemaining = parseOptionalFiniteNumber(pick(planStatus, "dailyQuotaRemainingPercent", "daily_quota_remaining_percent"));
  const weeklyRemaining = parseOptionalFiniteNumber(pick(planStatus, "weeklyQuotaRemainingPercent", "weekly_quota_remaining_percent"));
  const dailyResetIso = parseUnixSecondsToIso(pick(planStatus, "dailyQuotaResetAtUnix", "daily_quota_reset_at_unix"));
  const weeklyResetIso = parseUnixSecondsToIso(pick(planStatus, "weeklyQuotaResetAtUnix", "weekly_quota_reset_at_unix"));

  const hasDailySignal = dailyResetIso !== null || dailyRemaining !== undefined;
  if ((isQuotaBilling || hasDailySignal) && !hideDailyQuota && hasDailySignal) {
    const remaining = dailyRemaining !== undefined ? dailyRemaining : 0;
    windows.push({
      id: "daily",
      kind: "daily",
      label: "Daily limit",
      usedPercent: clampPercent(100 - remaining),
      resetsAt: dailyResetIso,
      model: null,
    });
  }

  const hasWeeklySignal = weeklyResetIso !== null || weeklyRemaining !== undefined;
  if ((isQuotaBilling || hasWeeklySignal) && !hideWeeklyQuota && hasWeeklySignal) {
    const remaining = weeklyRemaining !== undefined ? weeklyRemaining : 0;
    windows.push({
      id: "weekly",
      kind: "weekly",
      label: "Weekly limit",
      usedPercent: clampPercent(100 - remaining),
      resetsAt: weeklyResetIso,
      model: null,
    });
  }

  // 3.3 Billing cycle / ACU limit
  const planEndIso = parseProtoTimestamp(pick(planStatus, "planEnd", "plan_end"));
  const rawDollarsLimit = pick(planStatus, "dollarsLimit", "dollars_limit") ?? pick(planInfo, "dollarsLimit", "dollars_limit");
  const rawDollarsUsed =
    pick(planStatus, "dollarsConsumed", "dollars_consumed") ??
    pick(planStatus, "dollarsSpent", "dollars_spent") ??
    pick(planStatus, "dollarsUsed", "dollars_used") ??
    pick(planInfo, "dollarsConsumed", "dollars_consumed");
  const dollarsLimit = parseFinitePositiveLimit(rawDollarsLimit);
  const limitUsdCents = dollarsLimit !== null ? Math.round(dollarsLimit * 100) : 0;

  if (dollarsLimit !== null && limitUsdCents >= 1) {
    const usedDollars = parseFiniteNonNegativeNumber(rawDollarsUsed);
    const usedUsdCents = Math.max(0, Math.round(usedDollars * 100));
    windows.push({
      id: "billing-cycle",
      kind: "custom",
      label: "Billing cycle",
      usedPercent: clampPercent((usedUsdCents / limitUsdCents) * 100),
      resetsAt: planEndIso,
      model: null,
      cost: {
        usedUsdCents,
        limitUsdCents,
      },
    });
  } else {
    const rawAcuLimit = pick(planStatus, "acuLimit", "acu_limit") ?? pick(planInfo, "acuLimit", "acu_limit");
    const rawAcuConsumed = pick(planStatus, "acuConsumed", "acu_consumed") ?? pick(planInfo, "acuConsumed", "acu_consumed");
    const acuLimit = parseFinitePositiveLimit(rawAcuLimit);
    if (acuLimit !== null) {
      const acuConsumed = parseFiniteNonNegativeNumber(rawAcuConsumed);
      windows.push({
        id: "acu-limit",
        kind: "custom",
        label: "ACU limit",
        usedPercent: clampPercent((acuConsumed / acuLimit) * 100),
        resetsAt: planEndIso,
        model: null,
      });
    }
  }

  // 3.4 Extra usage (topUpStatus; overageBalanceMicros without limit is intentionally ignored)
  const topUpStatus = pick(planStatus, "topUpStatus", "top_up_status") ?? pick(userStatus, "topUpStatus", "top_up_status");
  if (topUpStatus && typeof topUpStatus === "object" && pick(topUpStatus, "topUpEnabled", "top_up_enabled") === true) {
    const monthlyTopUpAmount = parseFinitePositiveLimit(pick(topUpStatus, "monthlyTopUpAmount", "monthly_top_up_amount"));
    if (monthlyTopUpAmount !== null) {
      const topUpSpent = parseFiniteNonNegativeNumber(pick(topUpStatus, "topUpSpent", "top_up_spent"));
      windows.push({
        id: "extra-usage",
        kind: "custom",
        label: "Extra usage",
        usedPercent: clampPercent((topUpSpent / monthlyTopUpAmount) * 100),
        resetsAt: planEndIso,
        model: null,
      });
    }
  }

  // 3.5 Model / group quota windows
  const rawModelQuotas =
    pick(planStatus, "modelQuotas", "model_quotas") ??
    pick(planStatus, "modelGroupQuotas", "model_group_quotas") ??
    pick(planStatus, "groupQuotas", "group_quotas") ??
    pick(userStatus, "modelQuotas", "model_quotas") ??
    pick(userStatus, "modelGroupQuotas", "model_group_quotas");

  if (Array.isArray(rawModelQuotas)) {
    const seenIds = new Set(windows.map((w) => w.id));
    const uniqueModelWindowId = (kind, slug) => {
      const base = `model:${kind}:${slug}`;
      if (!seenIds.has(base)) {
        seenIds.add(base);
        return base;
      }
      let idx = 2;
      while (seenIds.has(`${base}-${idx}`)) idx += 1;
      const id = `${base}-${idx}`;
      seenIds.add(id);
      return id;
    };

    for (const entry of rawModelQuotas) {
      if (!entry || typeof entry !== "object") continue;
      if (pick(entry, "hideQuota", "hide_quota") === true) continue;

      const rawName =
        pick(entry, "modelName", "model_name") ??
        pick(entry, "model", "model") ??
        pick(entry, "label", "label") ??
        pick(entry, "name", "name");
      const cleanedModel = cleanDevinModelLabel(rawName);
      if (cleanedModel.length === 0) continue;
      const slug = slugifyModelLabel(cleanedModel);

      const mDailyRem = parseOptionalFiniteNumber(pick(entry, "dailyQuotaRemainingPercent", "daily_quota_remaining_percent"));
      const mWeeklyRem = parseOptionalFiniteNumber(pick(entry, "weeklyQuotaRemainingPercent", "weekly_quota_remaining_percent"));
      const mDailyReset = parseUnixSecondsToIso(pick(entry, "dailyQuotaResetAtUnix", "daily_quota_reset_at_unix"));
      const mWeeklyReset = parseUnixSecondsToIso(pick(entry, "weeklyQuotaResetAtUnix", "weekly_quota_reset_at_unix"));
      const mHideDaily = pick(entry, "hideDailyQuota", "hide_daily_quota") === true;
      const mHideWeekly = pick(entry, "hideWeeklyQuota", "hide_weekly_quota") === true;

      let addedSpecific = false;
      if (!mHideDaily && (mDailyRem !== undefined || mDailyReset !== null)) {
        const rem = mDailyRem !== undefined ? mDailyRem : 0;
        windows.push({
          id: uniqueModelWindowId("daily", slug),
          kind: "daily",
          label: `Daily · ${cleanedModel}`,
          usedPercent: clampPercent(100 - rem),
          resetsAt: mDailyReset,
          model: cleanedModel,
        });
        addedSpecific = true;
      }
      if (!mHideWeekly && (mWeeklyRem !== undefined || mWeeklyReset !== null)) {
        const rem = mWeeklyRem !== undefined ? mWeeklyRem : 0;
        windows.push({
          id: uniqueModelWindowId("weekly", slug),
          kind: "weekly",
          label: `Weekly · ${cleanedModel}`,
          usedPercent: clampPercent(100 - rem),
          resetsAt: mWeeklyReset,
          model: cleanedModel,
        });
        addedSpecific = true;
      }

      if (!addedSpecific) {
        const genericRem = parseOptionalFiniteNumber(pick(entry, "remainingPercent", "remaining_percent"));
        const genericUsed = parseOptionalFiniteNumber(pick(entry, "usedPercent", "used_percent"));
        if (genericRem !== undefined || genericUsed !== undefined) {
          const rawKind = String(pick(entry, "kind", "period") ?? "weekly").toLowerCase();
          const kind = rawKind === "daily" ? "daily" : "weekly";
          const usedPercent = genericUsed !== undefined
            ? clampPercent(genericUsed)
            : clampPercent(100 - genericRem);
          const resetsAt =
            parseUnixSecondsToIso(pick(entry, "resetAtUnix", "reset_at_unix")) ??
            parseProtoTimestamp(pick(entry, "resetsAt", "resets_at"));
          windows.push({
            id: uniqueModelWindowId(kind, slug),
            kind,
            label: `${kind === "daily" ? "Daily" : "Weekly"} · ${cleanedModel}`,
            usedPercent,
            resetsAt,
            model: cleanedModel,
          });
        }
      }
    }
  }

  // 3.6 Credit fallback (only when windows.length === 0)
  if (windows.length === 0) {
    const monthlyPromptCredits = parseFinitePositiveLimit(pick(planInfo, "monthlyPromptCredits", "monthly_prompt_credits"));
    if (monthlyPromptCredits !== null) {
      const usedRaw = pick(planStatus, "usedPromptCredits", "used_prompt_credits");
      const availRaw = pick(planStatus, "availablePromptCredits", "available_prompt_credits");
      const used = usedRaw !== undefined && usedRaw !== null
        ? parseFiniteNonNegativeNumber(usedRaw)
        : availRaw !== undefined && availRaw !== null
          ? Math.max(0, monthlyPromptCredits - parseFiniteNonNegativeNumber(availRaw))
          : 0;
      windows.push({
        id: "prompt-credits",
        kind: "custom",
        label: "Prompt credits",
        usedPercent: clampPercent((used / monthlyPromptCredits) * 100),
        resetsAt: planEndIso,
        model: null,
      });
    }

    const monthlyFlowCredits = parseFinitePositiveLimit(pick(planInfo, "monthlyFlowCredits", "monthly_flow_credits"));
    if (monthlyFlowCredits !== null) {
      const usedRaw = pick(planStatus, "usedFlowCredits", "used_flow_credits");
      const availRaw = pick(planStatus, "availableFlowCredits", "available_flow_credits");
      const used = usedRaw !== undefined && usedRaw !== null
        ? parseFiniteNonNegativeNumber(usedRaw)
        : availRaw !== undefined && availRaw !== null
          ? Math.max(0, monthlyFlowCredits - parseFiniteNonNegativeNumber(availRaw))
          : 0;
      windows.push({
        id: "flow-credits",
        kind: "custom",
        label: "Flow credits",
        usedPercent: clampPercent((used / monthlyFlowCredits) * 100),
        resetsAt: planEndIso,
        model: null,
      });
    }
  }

  return {
    status: "ok",
    accountKey,
    accountEmail,
    planLabel,
    plan,
    windows,
  };
}

/**
 * Local-only account presence check for provider/health (no network, no fetch, no api_key leak).
 */
export async function readDevinAccount(options = {}) {
  const creds = readDevinCredentials(options);
  if (creds === null) {
    return null;
  }
  return { email: null };
}

/**
 * Reads Devin usage for provider/usage on the current host.
 */
export async function readDevinUsage(options = {}) {
  const creds = readDevinCredentials(options);
  if (creds === null) {
    return {
      supported: true,
      usage: { status: "unauthenticated" },
    };
  }

  const fetched = await fetchDevinUserStatus(creds, options);
  if (fetched.kind === "unauthenticated") {
    return {
      supported: true,
      usage: { status: "unauthenticated" },
    };
  }
  if (fetched.kind === "expired") {
    return {
      supported: true,
      usage: { status: "expired" },
    };
  }
  if (fetched.kind === "error") {
    return {
      supported: true,
      usage: {
        status: "error",
        message: fetched.message,
        planLabel: null,
        accountEmail: null,
      },
    };
  }

  return {
    supported: true,
    usage: normalizeDevinUserStatus(fetched.data),
  };
}
