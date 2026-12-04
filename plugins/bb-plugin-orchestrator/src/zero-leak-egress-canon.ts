/**
 * Canonicalization helpers for the Zero-Leak egress filter (spec §4.4).
 * The helpers are deliberately small and deterministic: entity/CSS decoding
 * happens before URL classification, and every absolute URL is compared only
 * through the WHATWG URL parser.
 */
import { isIPv4 } from "node:net";

export interface CanonicalUrlVerdict {
  allowed: boolean;
  malformed: boolean;
  host: string;
  url: string;
  protocol: string;
  reason?: string;
}

export type EgressUrlContext = "autoload" | "hyperlink" | "image" | "css" | "generic";

const HTML_ENTITY_NAMES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  colon: ":",
  sol: "/",
  bsol: "\\",
  num: "#",
  lpar: "(",
  rpar: ")",
  lsqb: "[",
  rsqb: "]",
  lcub: "{",
  rcub: "}",
  verbar: "|",
  period: ".",
  comma: ",",
  semi: ";",
  equals: "=",
  quest: "?",
  commat: "@",
  excl: "!",
  percent: "%",
  dollar: "$",
  hyphen: "-",
  dash: "-",
  minus: "-",
  lowbar: "_",
  newline: "\n",
  tab: "\t",
  copy: "©",
  reg: "®",
};

function decodeEntity(entity: string, original: string): string {
  const lower = entity.toLowerCase();
  if (lower.startsWith("#x")) {
    const cp = Number.parseInt(lower.slice(2), 16);
    return Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff
      ? String.fromCodePoint(cp)
      : original;
  }
  if (lower.startsWith("#")) {
    const cp = Number.parseInt(lower.slice(1), 10);
    return Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff
      ? String.fromCodePoint(cp)
      : original;
  }
  return HTML_ENTITY_NAMES[lower] ?? original;
}

/** Decode named, decimal and hexadecimal HTML entities. Repetition closes
 * double-encoded constructions such as `&amp;#x3a;` without looping forever. */
const HTML_ENTITY_RE = /&(#x[0-9a-f]+|#\d+|[a-z][a-z0-9]+);?/gi;

export function decodeHtmlEntitiesDeep(text: string, rounds = 5): string {
  let out = text;
  for (let round = 0; round < rounds; round += 1) {
    const next = out.replace(
      HTML_ENTITY_RE,
      (whole, entity: string) => decodeEntity(entity, whole),
    );
    if (next === out) break;
    out = next;
  }
  return out;
}

/** Decode a value for a nested grammar, retaining the source span of each
 * decoded character so replacements can be applied to the original input. */
export function projectHtmlValue(value: string) {
  let text = value;
  let spans: { start: number; end: number }[] | undefined;
  const sourceRange = (start: number, end: number) => ({
    start: spans?.[start]?.start ?? start,
    end: spans?.[end - 1]?.end ?? end,
  });
  for (let round = 0; round < 5; round += 1) {
    const parts: string[] = [];
    const nextSpans: typeof spans = [];
    let cursor = 0;
    const copy = (end: number) => {
      parts.push(text.slice(cursor, end));
      for (let offset = cursor; offset < end; offset += 1) {
        nextSpans.push(sourceRange(offset, offset + 1));
      }
    };
    for (const match of text.matchAll(HTML_ENTITY_RE)) {
      const decoded = decodeEntity(match[1]!, match[0]);
      if (decoded === match[0]) continue;
      copy(match.index);
      cursor = match.index + match[0].length;
      const span = sourceRange(match.index, cursor);
      parts.push(decoded);
      for (let offset = 0; offset < decoded.length; offset += 1) nextSpans.push(span);
    }
    if (!cursor) break;
    copy(text.length);
    text = parts.join("");
    spans = nextSpans;
  }
  return { text, sourceRange };
}

const CSS_ESCAPE_RE = /\\(?:([0-9a-f]{1,6})(?:\r\n|[\t\n\f ])?|(\r\n|[\n\f])|([\s\S]))/gis;

function decodeCssEscape(hex?: string, lineBreak?: string, simple?: string): string {
  if (hex !== undefined) {
    const cp = Number.parseInt(hex, 16);
    return Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff
      ? String.fromCodePoint(cp)
      : "";
  }
  if (lineBreak !== undefined) return "";
  return simple ?? "";
}

/** Decode CSS escapes (`\3a ` and simple escaped characters). */
export function decodeCssEscapes(text: string): string {
  return text.replace(
    CSS_ESCAPE_RE,
    (_whole, hex: string | undefined, lineBreak: string | undefined, simple: string | undefined) =>
      decodeCssEscape(hex, lineBreak, simple),
  );
}

/** Decode HTML entities and CSS escapes for a CSS value while retaining the
 * source span of every decoded character. */
export function projectCssValue(value: string) {
  const html = projectHtmlValue(value);
  let text = html.text;
  let spans = Array.from({ length: text.length }, (_unused, index) => html.sourceRange(index, index + 1));
  const sourceRange = (start: number, end: number) => ({
    start: spans[start]?.start ?? start,
    end: spans[end - 1]?.end ?? end,
  });
  for (let round = 0; round < 4; round += 1) {
    const parts: string[] = [];
    const nextSpans: typeof spans = [];
    let cursor = 0;
    let changed = false;
    const copy = (end: number) => {
      parts.push(text.slice(cursor, end));
      for (let offset = cursor; offset < end; offset += 1) nextSpans.push(spans[offset]!);
    };
    for (const match of text.matchAll(CSS_ESCAPE_RE)) {
      const decoded = decodeCssEscape(match[1], match[2], match[3]);
      if (decoded === match[0]) continue;
      changed = true;
      copy(match.index);
      cursor = match.index + match[0].length;
      const span = {
        start: spans[match.index]?.start ?? match.index,
        end: spans[cursor - 1]?.end ?? cursor,
      };
      parts.push(decoded);
      for (let offset = 0; offset < decoded.length; offset += 1) nextSpans.push(span);
    }
    if (!changed) break;
    copy(text.length);
    text = parts.join("");
    spans = nextSpans;
  }
  return { text, sourceRange };
}

const URL_BACKSLASH_GUARD = "\ue000";

/** CSS escapes do not apply to URL separators. Guard URL-like backslashes so
 * CSS canonicalization cannot erase the leading byte of a host name. */
function protectUrlBackslashes(text: string): string {
  return text
    .replace(/\b(https?:)(\\+)(?=[a-z0-9%])/gi, (_whole, scheme: string, slashes: string) =>
      `${scheme}${slashes.replace(/\\/g, URL_BACKSLASH_GUARD)}`,
    )
    .replace(/(^|[\s"'(=])([\\/]{2,})(?=[a-z0-9])/gim, (_whole, prefix: string, slashes: string) =>
      `${prefix}${slashes.replace(/\\/g, URL_BACKSLASH_GUARD)}`,
    );
}

function restoreUrlBackslashes(text: string): string {
  return text.replaceAll(URL_BACKSLASH_GUARD, "\\");
}

/** Normalize an extracted value for classification. Source ranges belong to
 * the original document, where entities cannot change syntax boundaries. */
export function canonicalizeEgressValue(text: string): string {
  let out = text;
  for (let round = 0; round < 4; round += 1) {
    const next = restoreUrlBackslashes(
      decodeCssEscapes(decodeHtmlEntitiesDeep(protectUrlBackslashes(out), 2)),
    );
    if (next === out) break;
    out = next;
  }
  return out;
}

export function stripUrlControls(text: string): string {
  return text.replace(/[\x00-\x1f\x7f]/g, "");
}

export function trimUrlPunctuation(raw: string): { url: string; suffix: string } {
  const closes: Record<string, string> = { "(": ")", "[": "]", "{": "}" };
  const balance: Record<string, number> = { ")": 0, "]": 0, "}": 0 };
  for (const char of raw) {
    const closing = closes[char];
    if (closing) balance[closing] = balance[closing]! + 1;
    if (char in balance) balance[char] = balance[char]! - 1;
  }
  let end = raw.length;
  for (; end > 0; end -= 1) {
    const last = raw[end - 1]!;
    if (/[.,;!?]/.test(last)) continue;
    if (!(last in balance) || balance[last]! >= 0) break;
    balance[last] = balance[last]! + 1;
  }
  return { url: raw.slice(0, end), suffix: raw.slice(end) };
}

const RELATIVE_URL_ORIGIN = "https://bb-egress-relative.invalid";

function normalizedHost(url: URL): string {
  return url.hostname.toLowerCase().replace(/^\[/, "").replace(/\]$/, "").replace(/\.$/, "");
}

function isLoopbackHost(host: string): boolean {
  return host === "localhost" || host === "::1" || (isIPv4(host) && host.startsWith("127."));
}

function domainAllowed(host: string, allowedDomains: readonly string[]): boolean {
  return allowedDomains.some((domain) =>
    domain.toLowerCase().replace(/\.$/, "") === host,
  );
}

/** Classify a canonical URL through WHATWG. Relative URLs and loopback are
 * allowed; `allowedDomains` opens hyperlinks only, never autoloaded resources. */
export function classifyEgressUrl(
  rawInput: string,
  context: EgressUrlContext,
  allowedDomains: readonly string[] = [],
): CanonicalUrlVerdict {
  const raw = stripUrlControls(canonicalizeEgressValue(rawInput)).trim();
  if (!raw) {
    return { allowed: true, malformed: false, host: "", url: raw, protocol: "" };
  }

  if (/^data:/i.test(raw)) {
    const raster = /^data:image\/(?:png|jpeg|gif|webp)(?:;base64)?,/i.test(raw);
    const imageContext = context === "image" || context === "css";
    return raster && imageContext
      ? { allowed: true, malformed: false, host: "", url: raw, protocol: "data:" }
      : {
          allowed: false,
          malformed: false,
          host: "",
          url: raw,
          protocol: "data:",
          reason: "forbidden-data-url",
        };
  }

  const networkRelative = /^[\\/]{2}/.test(raw);
  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(raw)?.[1]?.toLowerCase() ?? "";
  let parsed: URL;
  try {
    parsed = scheme ? new URL(raw) : new URL(raw, RELATIVE_URL_ORIGIN);
  } catch {
    return {
      allowed: false,
      malformed: true,
      host: "",
      url: raw,
      protocol: scheme ? `${scheme}:` : "",
      reason: "malformed-url",
    };
  }
  const host = normalizedHost(parsed);
  const href = parsed.href;
  if (raw.includes("\\")) {
    return {
      allowed: false,
      malformed: true,
      host: parsed.origin === RELATIVE_URL_ORIGIN && !networkRelative && !scheme ? "" : host,
      url: href,
      protocol: parsed.protocol,
      reason: "ambiguous-url",
    };
  }
  if (!scheme && !networkRelative && parsed.origin === RELATIVE_URL_ORIGIN) {
    return { allowed: true, malformed: false, host: "", url: raw, protocol: "" };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return {
      allowed: false,
      malformed: false,
      host,
      url: href,
      protocol: parsed.protocol,
      reason: "forbidden-scheme",
    };
  }
  if (parsed.username || parsed.password) {
    return {
      allowed: false,
      malformed: false,
      host,
      url: href,
      protocol: parsed.protocol,
      reason: "userinfo",
    };
  }
  if (isLoopbackHost(host)) {
    return { allowed: true, malformed: false, host, url: href, protocol: parsed.protocol };
  }
  if (context === "hyperlink" && domainAllowed(host, allowedDomains)) {
    return { allowed: true, malformed: false, host, url: href, protocol: parsed.protocol };
  }
  return {
    allowed: false,
    malformed: false,
    host,
    url: href,
    protocol: parsed.protocol,
    reason: context === "hyperlink" ? "external-link" : "external-resource",
  };
}

export interface SrcsetCandidate {
  value: string;
  start: number;
  end: number;
}

/** Best-effort srcset splitter: every comma-separated candidate is examined;
 * data URLs are consumed up to whitespace so their MIME comma is retained. */
export function parseSrcsetCandidates(value: string, baseOffset = 0): SrcsetCandidate[] {
  const out: SrcsetCandidate[] = [];
  let i = 0;
  while (i < value.length) {
    while (i < value.length && /[\s,]/.test(value[i]!)) i += 1;
    if (i >= value.length) break;
    const start = i;
    const isData = /^data:/i.test(value.slice(i));
    while (
      i < value.length &&
      (isData ? !/\s/.test(value[i]!) : !/[\s,]/.test(value[i]!))
    ) {
      i += 1;
    }
    const end = i;
    if (end > start) {
      out.push({ value: value.slice(start, end), start: baseOffset + start, end: baseOffset + end });
    }
    while (i < value.length && value[i] !== ",") i += 1;
    if (i < value.length && value[i] === ",") i += 1;
  }
  return out;
}

export interface HtmlAttribute {
  name: string;
  lowerName: string;
  value: string;
  start: number;
  end: number;
  valueStart: number;
  valueEnd: number;
  quoted: boolean;
}

export interface HtmlTag {
  start: number;
  end: number;
  raw: string;
  name: string;
  lowerName: string;
  closing: boolean;
  selfClosing: boolean;
  attrs: HtmlAttribute[];
  unterminated: boolean;
}

function isAsciiLetter(ch: string | undefined): boolean {
  return ch !== undefined && /[A-Za-z]/.test(ch);
}

function isTagNameChar(ch: string | undefined): boolean {
  return ch !== undefined && /[A-Za-z0-9:-]/.test(ch);
}

/** Small HTML tag lexer. It is not a browser DOM parser, but it understands
 * quoted attribute values, unquoted values, multiline tags and unterminated
 * tags; malformed dangerous tags are therefore visible to the fail-closed
 * classifier instead of disappearing inside regex edge cases. */
function htmlCommentEnd(text: string, start: number): number {
  const body = start + 4;
  if (text.startsWith(">", body)) return body + 1;
  if (text.startsWith("->", body)) return body + 2;
  for (let cursor = body; cursor < text.length; cursor += 1) {
    if (text.startsWith("-->", cursor)) return cursor + 3;
    if (text.startsWith("--!>", cursor)) return cursor + 4;
  }
  return text.length;
}

export function parseHtmlTags(
  text: string,
  comments?: { start: number; end: number }[],
): HtmlTag[] {
  const tags: HtmlTag[] = [];
  let cursor = 0;
  while (cursor < text.length) {
    const start = text.indexOf("<", cursor);
    if (start < 0) break;
    if (comments && text.startsWith("<!--", start)) {
      cursor = htmlCommentEnd(text, start);
      comments.push({ start, end: cursor });
      continue;
    }
    let i = start + 1;
    let closing = false;
    if (text[i] === "/") {
      closing = true;
      i += 1;
    }
    if (!isAsciiLetter(text[i])) {
      cursor = start + 1;
      continue;
    }
    const nameStart = i;
    while (isTagNameChar(text[i])) i += 1;
    const name = text.slice(nameStart, i);
    const attrs: HtmlAttribute[] = [];
    let end = -1;
    let unterminated = true;

    while (i < text.length) {
      while (i < text.length && /\s/.test(text[i]!)) i += 1;
      if (i >= text.length) break;
      if (text[i] === ">") {
        end = i + 1;
        unterminated = false;
        break;
      }
      if (text[i] === "/") {
        i += 1;
        continue;
      }

      const attrStart = i;
      while (
        i < text.length &&
        !/[\s=/>]/.test(text[i]!)
      ) {
        i += 1;
      }
      const attrName = text.slice(attrStart, i);
      if (!attrName) {
        i += 1;
        continue;
      }
      while (i < text.length && /\s/.test(text[i]!)) i += 1;
      let value = "";
      let valueStart = i;
      let valueEnd = i;
      let quoted = false;
      if (text[i] === "=") {
        i += 1;
        while (i < text.length && /\s/.test(text[i]!)) i += 1;
        const quote = text[i];
        if (quote === '"' || quote === "'") {
          quoted = true;
          i += 1;
          valueStart = i;
          while (i < text.length && text[i] !== quote) i += 1;
          valueEnd = i;
          value = text.slice(valueStart, valueEnd);
          if (i < text.length && text[i] === quote) i += 1;
        } else {
          valueStart = i;
          while (i < text.length && !/[\s>]/.test(text[i]!)) i += 1;
          valueEnd = i;
          value = text.slice(valueStart, valueEnd);
        }
      }
      attrs.push({
        name: attrName,
        lowerName: attrName.toLowerCase(),
        value,
        start: attrStart,
        end: Math.max(i, valueEnd),
        valueStart,
        valueEnd,
        quoted,
      });
    }

    if (end < 0) end = text.length;
    const raw = text.slice(start, end);
    tags.push({
      start,
      end,
      raw,
      name,
      lowerName: name.toLowerCase(),
      closing,
      selfClosing: /\/\s*>$/.test(raw),
      attrs,
      unterminated,
    });
    cursor = Math.max(end, start + 1);
  }
  return tags;
}

export function attrValue(tag: HtmlTag, name: string): HtmlAttribute | undefined {
  const lower = name.toLowerCase();
  return tag.attrs.find((attr) => attr.lowerName === lower);
}

export function eventAttributes(tag: HtmlTag): HtmlAttribute[] {
  return tag.attrs.filter((attr) => /^on[a-z0-9_-]*$/i.test(attr.name));
}

export function stripTagsInRanges(text: string, ranges: readonly { start: number; end: number }[]): string {
  if (!ranges.length) return text;
  const chars = text.split("");
  for (const range of ranges) {
    for (let i = range.start; i < Math.min(range.end, chars.length); i += 1) {
      if (chars[i] !== "\n" && chars[i] !== "\r") chars[i] = " ";
    }
  }
  return chars.join("");
}
