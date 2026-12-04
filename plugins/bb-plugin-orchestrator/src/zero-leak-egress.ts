/**
 * Zero-Leak outbound response filter (spec orchestrator-zero-leak §4.4).
 * DLP validation/unmasking always runs before egress classification; patches
 * are never neutralized in place — unsafe patch content fails closed instead.
 */
import { parse, postprocess, preprocess } from "micromark";
import type { DlpRedactionEngine } from "./zero-leak-dlp.js";
import { markdownDestinations, maskMarkdownCode } from "./zero-leak-markdown.js";
import {
  applyDiffToSnapshot,
  parseUnifiedDiff,
  type ParsedDiffFile,
} from "./zero-leak-diff.js";
import {
  attrValue,
  canonicalizeEgressValue,
  classifyEgressUrl,
  decodeCssEscapes,
  decodeHtmlEntitiesDeep,
  eventAttributes,
  parseSrcsetCandidates,
  projectCssValue,
  projectHtmlValue,
  stripTagsInRanges,
  stripUrlControls,
  trimUrlPunctuation,
  type HtmlAttribute,
  type HtmlTag,
} from "./zero-leak-egress-canon.js";

export const RENDERABLE_DOC_EXTENSIONS = [
  ".md",
  ".markdown",
  ".mdx",
  ".html",
  ".htm",
  ".rst",
  ".adoc",
  ".svg",
] as const;

export type EgressTrustLevel = "trusted-local" | "trusted-cloud" | "public";

export interface EgressSecurityEvent {
  timestamp: string;
  taskKey: string;
  route: string;
  constructClass: string;
  action: "neutralized" | "rejected";
  host: string;
  url: string;
  reason?: string;
  filePath?: string;
}

export interface EgressFilterInput {
  trust: EgressTrustLevel;
  taskKey: string;
  route: string;
  reportText: string;
  comments?: readonly string[];
  patchDiff?: string | null;
  readOriginalFile?: (relPath: string) => string | null;
  allowedDomains?: readonly string[];
  dlp?: DlpRedactionEngine;
}

export type EgressFilterResult =
  | {
      ok: true;
      sanitizedReport: string;
      sanitizedComments: string[];
      sanitizedPatch: string | null;
      events: EgressSecurityEvent[];
    }
  | {
      ok: false;
      code: "dlp-context-missing" | "dlp-violation" | "egress-violation";
      message: string;
      sanitizedReport: null;
      sanitizedComments: null;
      sanitizedPatch: null;
      events: EgressSecurityEvent[];
    };

type FindingCategory = "autoload" | "hyperlink" | "forbidden" | "active" | "malformed";

interface SourceRange {
  start: number;
  end: number;
}

interface EgressScanFinding extends SourceRange {
  constructRange?: SourceRange;
  referenceRange?: SourceRange;
  category: FindingCategory;
  placeholder: "url" | "active";
  constructClass: string;
  host: string;
  url: string;
  reason?: string;
  excerpt: string;
}

interface ScanOptions {
  allowedDomains: readonly string[];
  includeHyperlinks: boolean;
  includeBareNetwork: boolean;
  includeActive: boolean;
  systemMode: boolean;
}

interface NeutralizeResult {
  text: string;
  findings: EgressScanFinding[];
}

const AUTOLOAD_TAGS = new Set([
  "img",
  "source",
  "video",
  "audio",
  "track",
  "iframe",
  "object",
  "embed",
  "link",
  "script",
  "input",
  "image",
  "use",
  "feimage",
]);

const URL_ATTRS = new Set([
  "src",
  "srcdoc",
  "srcset",
  "poster",
  "background",
  "href",
  "xlink:href",
  "data",
  "codebase",
  "action",
  "formaction",
  "dynsrc",
  "lowsrc",
  "ping",
]);

const HYPERLINK_TAGS = new Set(["a", "area"]);

function nowIso(): string {
  return new Date().toISOString();
}

function eventFor(
  input: Pick<EgressFilterInput, "taskKey" | "route" | "dlp">,
  finding: Partial<EgressSecurityEvent> & Pick<EgressSecurityEvent, "constructClass" | "action">,
): EgressSecurityEvent {
  const safe = (value: string) => input.dlp?.containsOutputSecret(value) ? "" : value;
  return {
    timestamp: nowIso(),
    taskKey: safe(input.taskKey),
    route: safe(input.route),
    host: safe(finding.host ?? ""),
    url: safe(finding.url ?? ""),
    constructClass: finding.constructClass,
    action: finding.action,
    ...(finding.reason === undefined ? {} : { reason: safe(finding.reason) }),
    ...(finding.filePath === undefined ? {} : { filePath: safe(finding.filePath) }),
  };
}

function failure(
  input: Pick<EgressFilterInput, "taskKey" | "route" | "dlp">,
  code: Extract<EgressFilterResult, { ok: false }>["code"],
  message: string,
  eventSeed: Omit<EgressSecurityEvent, "timestamp" | "taskKey" | "route">,
  events: EgressSecurityEvent[] = [],
): Extract<EgressFilterResult, { ok: false }> {
  return {
    ok: false,
    code,
    message,
    sanitizedReport: null,
    sanitizedComments: null,
    sanitizedPatch: null,
    events: [...events, eventFor(input, eventSeed)],
  };
}

function addFinding(findings: EgressScanFinding[], finding: EgressScanFinding): void {
  if (finding.end <= finding.start) return;
  findings.push(finding);
}

function selectNonOverlapping(findings: EgressScanFinding[]): EgressScanFinding[] {
  const sorted = [...findings].sort((a, b) =>
    a.start - b.start || b.end - a.end || a.constructClass.localeCompare(b.constructClass),
  );
  const out: EgressScanFinding[] = [];
  let coveredUntil = -1;
  for (const finding of sorted) {
    if (finding.start < coveredUntil) continue;
    out.push(finding);
    coveredUntil = finding.end;
  }
  return out;
}

function classifyFinding(
  rawUrl: string,
  context: "autoload" | "hyperlink" | "image" | "css" | "generic",
  constructClass: string,
  start: number,
  end: number,
  allowedDomains: readonly string[],
  constructRange?: SourceRange,
): EgressScanFinding | null {
  const verdict = classifyEgressUrl(rawUrl, context, allowedDomains);
  if (verdict.allowed) return null;
  const category: FindingCategory = verdict.malformed
    ? "malformed"
    : verdict.reason === "forbidden-scheme" || verdict.reason === "forbidden-data-url"
      ? "forbidden"
      : context === "hyperlink"
        ? "hyperlink"
        : "autoload";
  return {
    start,
    end,
    category,
    placeholder: "url",
    ...(constructRange ? { constructRange } : {}),
    constructClass,
    host: verdict.host,
    url: verdict.url,
    ...(verdict.reason === undefined ? {} : { reason: verdict.reason }),
    excerpt: rawUrl,
  };
}

function collectActiveBlockFindings(
  scan: string,
  tags: readonly HtmlTag[],
  findings: EgressScanFinding[],
): void {
  const closingScript = /<\/script(?=[\s/>])[^>]*>/gi;
  let scriptEnd = 0;
  for (const tag of tags) {
    if (tag.lowerName !== "script" || tag.closing || tag.start < scriptEnd) continue;
    closingScript.lastIndex = tag.end;
    const closing = closingScript.exec(scan);
    scriptEnd = closing ? closingScript.lastIndex : scan.length;
    const body = scan.slice(tag.end, closing?.index ?? scan.length);
    if (attrValue(tag, "src")?.value.trim() && !body.trim()) continue;
    addFinding(findings, {
      start: tag.start,
      end: scriptEnd,
      category: "active",
      placeholder: "active",
      constructClass: "inline-script",
      host: "",
      url: "",
      reason: "active-html",
      excerpt: scan.slice(tag.start, scriptEnd),
    });
  }
  for (const match of scan.matchAll(/<svg\b[\s\S]*?(?:<\/svg\s*>|$)/gi)) {
    const block = match[0];
    if (!/<script\b|\son[a-z0-9_-]+\s*=|<foreignObject\b|<animate\b|<set\b/i.test(block)) {
      continue;
    }
    addFinding(findings, {
      start: match.index,
      end: match.index + block.length,
      category: "active",
      placeholder: "active",
      constructClass: "executable-svg",
      host: "",
      url: "",
      reason: "active-svg",
      excerpt: block,
    });
  }
}

function rangeForValue(attr: HtmlTag["attrs"][number]): { start: number; end: number } {
  return attr.valueEnd > attr.valueStart
    ? { start: attr.valueStart, end: attr.valueEnd }
    : { start: attr.start, end: attr.end };
}

interface JsxAttributeExpression {
  kind: "spread" | "value";
  name?: string;
  start: number;
  end: number;
  innerStart: number;
  innerEnd: number;
}

interface EgressTag extends HtmlTag {
  attrs: EgressAttribute[];
  expressions: JsxAttributeExpression[];
}

interface EgressAttribute extends HtmlAttribute {
  jsxLiteral?: boolean;
}

function scanJsxQuoted(text: string, start: number): number {
  const quote = text[start];
  let i = start + 1;
  while (i < text.length) {
    if (text[i] === "\\") {
      i += 2;
      continue;
    }
    if (text[i] === quote) return i + 1;
    i += 1;
  }
  return text.length;
}

function scanJsxTemplate(text: string, start: number): number {
  let i = start + 1;
  while (i < text.length) {
    if (text[i] === "\\") {
      i += 2;
      continue;
    }
    if (text[i] === "`") return i + 1;
    if (text[i] === "$" && text[i + 1] === "{") {
      i = scanJsxExpressionEnd(text, i + 1);
      continue;
    }
    i += 1;
  }
  return text.length;
}

/** Return the end of a balanced JSX expression, skipping strings, template
 * literals and comments. An unterminated expression consumes the available
 * tag text and is still treated as a dynamic construct (fail closed). */
function scanJsxExpressionEnd(text: string, start: number): number {
  let depth = 0;
  let i = start;
  const lineComment = /\/\/[^\r\n\u2028\u2029]*/y;
  while (i < text.length) {
    const ch = text[i]!;
    const next = text[i + 1];
    if (ch === "/" && next === "/") {
      lineComment.lastIndex = i;
      lineComment.exec(text);
      i = lineComment.lastIndex;
      continue;
    }
    if (ch === "/" && next === "*") {
      const close = text.indexOf("*/", i + 2);
      i = close < 0 ? text.length : close + 2;
      continue;
    }
    if (ch === "'" || ch === '"') {
      i = scanJsxQuoted(text, i);
      continue;
    }
    if (ch === "`") {
      i = scanJsxTemplate(text, i);
      continue;
    }
    if (ch === "{") depth += 1;
    if (ch === "}") {
      depth -= 1;
      if (depth === 0) return i + 1;
    }
    i += 1;
  }
  return text.length;
}

function normalizeJsxAttributeName(name: string): string {
  const lower = name.toLowerCase();
  if (lower === "xlinkhref") return "xlink:href";
  if (lower === "httpequiv") return "http-equiv";
  return lower;
}

function skipJsxTrivia(expression: string, start: number): number {
  const trivia = /(?:\s+|\/\*[\s\S]*?\*\/|\/\/[^\r\n\u2028\u2029]*)*/y;
  trivia.lastIndex = start;
  trivia.exec(expression);
  return trivia.lastIndex;
}

function staticJsxUrl(expression: string): { value: string; start: number; end: number } | undefined {
  let cursor = skipJsxTrivia(expression, 0);
  let groups = 0;
  while (expression[cursor] === "(") {
    groups += 1;
    cursor = skipJsxTrivia(expression, cursor + 1);
  }

  const quoted = expression[cursor] === "\x60"
    ? /\x60(?:\\(?:\r\n|[\s\S])|\$(?!\{)|[^\x60\\$])*\x60/y
    : /"(?:\\(?:\r\n|[\s\S])|[^"\\\r\n])*"|'(?:\\(?:\r\n|[\s\S])|[^'\\\r\n])*'/y;
  quoted.lastIndex = cursor;
  const literal = quoted.exec(expression)?.[0];
  if (!literal) return;
  const start = cursor + 1;
  const end = quoted.lastIndex - 1;
  cursor = skipJsxTrivia(expression, quoted.lastIndex);
  // The only permitted tokens after the literal close its enclosing groups.
  while (groups > 0 && expression[cursor] === ")") {
    groups -= 1;
    cursor = skipJsxTrivia(expression, cursor + 1);
  }
  if (groups > 0 || cursor !== expression.length) return;

  const contents = literal[0] === "\x60"
    ? expression.slice(start, end).replace(/\r\n?/g, "\n")
    : expression.slice(start, end);
  const escapes: Record<string, string> = { b: "\b", f: "\f", n: "\n", r: "\r", t: "\t", v: "\v" };
  let valid = true;
  const value = contents.replace(
    /\\(?:u\{([a-fA-F0-9]+)\}|u([a-fA-F0-9]{4})|x([a-fA-F0-9]{2})|(\r\n|[\s\S]))/g,
    (_match, codePoint: string | undefined, unicode: string | undefined, hex: string | undefined, simple: string | undefined) => {
      const code = codePoint ?? unicode ?? hex;
      if (code !== undefined) {
        const number = Number.parseInt(code, 16);
        if (number <= 0x10ffff) return String.fromCodePoint(number);
      } else if (simple !== undefined && !/^[0-9ux]$/.test(simple)) {
        return /[\r\n\u2028\u2029]/.test(simple) ? "" : escapes[simple] ?? simple;
      }
      valid = false;
      return "";
    },
  );
  return valid ? { value, start, end } : undefined;
}

/** Skip balanced JSX expressions while collecting every attribute of the tag. */
function scanEgressTag(text: string, start: number, name: string, closing: boolean): EgressTag {
  const expressions: JsxAttributeExpression[] = [];
  const attrs: EgressAttribute[] = [];
  let i = start + (closing ? 2 : 1) + name.length;
  let unterminated = true;
  while (i < text.length) {
    while (i < text.length && /\s/.test(text[i]!)) i += 1;
    if (i >= text.length) break;
    if (text[i] === ">") {
      i += 1;
      unterminated = false;
      break;
    }
    if (text[i] === "/") {
      i += 1;
      continue;
    }
    if (text[i] === "{") {
      const expressionEnd = scanJsxExpressionEnd(text, i);
      const innerEnd = Math.max(i + 1, expressionEnd - 1);
      if (/^\s*\.\.\./.test(text.slice(i + 1, innerEnd))) {
        expressions.push({
          kind: "spread",
          start: i,
          end: expressionEnd,
          innerStart: i + 1,
          innerEnd,
        });
      }
      i = Math.max(expressionEnd, i + 1);
      continue;
    }

    const attrStart = i;
    while (i < text.length && !/[\s=/>{]/.test(text[i]!)) i += 1;
    const attrName = text.slice(attrStart, i);
    if (!attrName) {
      i += 1;
      continue;
    }
    while (i < text.length && /\s/.test(text[i]!)) i += 1;
    const lowerName = normalizeJsxAttributeName(attrName);
    if (text[i] === "=") {
      i += 1;
      while (i < text.length && /\s/.test(text[i]!)) i += 1;
      if (text[i] === "{") {
        const expressionEnd = Math.min(text.length, scanJsxExpressionEnd(text, i));
        const innerStart = i + 1;
        const innerEnd = text[expressionEnd - 1] === "}" ? expressionEnd - 1 : expressionEnd;
        const inner = text.slice(innerStart, innerEnd);
        const literal = URL_ATTRS.has(lowerName) && text[expressionEnd - 1] === "}"
          ? staticJsxUrl(inner)
          : undefined;
        if (literal) {
          attrs.push({
            name: attrName, lowerName, value: literal.value, start: attrStart, end: expressionEnd,
            valueStart: innerStart + literal.start, valueEnd: innerStart + literal.end,
            quoted: true, jsxLiteral: true,
          });
        } else {
          expressions.push({ kind: "value", name: lowerName, start: i, end: expressionEnd, innerStart, innerEnd });
        }
        i = expressionEnd;
        continue;
      }
      const quoted = text[i] === "'" || text[i] === '"';
      const valueStart = quoted ? i + 1 : i;
      let valueEnd: number;
      if (quoted) {
        // Backslash escapes apply in JSX expressions, not HTML attribute strings.
        const close = text.indexOf(text[i]!, valueStart);
        valueEnd = close < 0 ? text.length : close;
        i = close < 0 ? text.length : close + 1;
      } else {
        while (i < text.length && !/[\s>]/.test(text[i]!)) i += 1;
        valueEnd = i;
      }
      attrs.push({
        name: attrName, lowerName, value: text.slice(valueStart, valueEnd), start: attrStart,
        end: i, valueStart, valueEnd, quoted,
      });
      continue;
    }
    attrs.push({
      name: attrName, lowerName, value: "", start: attrStart,
      end: i, valueStart: i, valueEnd: i, quoted: false,
    });
  }
  const raw = text.slice(start, i);
  return {
    start, end: i, raw, name, lowerName: name.toLowerCase(), closing,
    selfClosing: /\/\s*>$/.test(raw), attrs, expressions, unterminated,
  };
}

function rawTextCloseStart(text: string, tag: EgressTag): number {
  const closePattern = new RegExp(`</${tag.lowerName}(?=[\\s/>])`, "gi");
  closePattern.lastIndex = tag.end;
  return closePattern.exec(text)?.index ?? text.length;
}

function scanEgressTags(text: string, comments?: SourceRange[]): EgressTag[] {
  const tags: EgressTag[] = [];
  const startPattern = /<!--(>|->)?|<(\/?)([A-Za-z][A-Za-z0-9:-]*)/g;
  const commentClose = /--!?>/g;
  let foreignDepth = 0;
  for (let match = startPattern.exec(text); match; match = startPattern.exec(text)) {
    const start = match.index;
    if (!match[3]) {
      if (!comments) continue;
      commentClose.lastIndex = startPattern.lastIndex;
      const end = match[1] ? startPattern.lastIndex
        : commentClose.exec(text) ? commentClose.lastIndex : text.length;
      comments.push({ start, end });
      startPattern.lastIndex = end;
      continue;
    }
    const tag = scanEgressTag(text, start, match[3], match[2] === "/");
    tags.push(tag);
    startPattern.lastIndex = tag.end;
    const foreign = foreignDepth > 0;
    if (!tag.closing) {
      if ((tag.lowerName === "svg" || tag.lowerName === "math") && !tag.selfClosing) foreignDepth += 1;
      if (!tag.unterminated && !foreign && (tag.lowerName === "script" || tag.lowerName === "style")) {
        startPattern.lastIndex = rawTextCloseStart(text, tag);
      }
    } else if ((tag.lowerName === "svg" || tag.lowerName === "math") && foreignDepth > 0) {
      foreignDepth -= 1;
    }
  }
  return tags;
}

function jsxSpreadIsRisky(tag: HtmlTag): boolean {
  // In JSX every lowercase intrinsic element can receive event handlers and
  // style through a spread. Uppercase component names are application code and
  // are outside the HTML/MDX egress surface covered here.
  return /^[a-z]/.test(tag.name);
}

function jsxAttrIsRisky(tag: HtmlTag, name: string | undefined): boolean {
  if (!name) return false;
  return URL_ATTRS.has(name) ||
    name === "style" ||
    name === "dangerouslysetinnerhtml" ||
    (tag.lowerName === "meta" && name === "content") ||
    /^on[a-z0-9_-]*$/.test(name);
}

function unsafeUrlIn(text: string): { host: string; url: string } | null {
  for (const match of text.matchAll(BARE_URI_RE)) {
    const candidate = trimUrlPunctuation(match[0]).url;
    if (!isBareEgressUri(stripUrlControls(canonicalizeEgressValue(candidate)), true)) continue;
    const verdict = classifyEgressUrl(candidate, "generic", []);
    if (!verdict.allowed) return { host: verdict.host, url: verdict.url };
  }
  return null;
}

function collectJsxExpressionFindings(
  scan: string,
  tags: readonly EgressTag[],
  options: ScanOptions,
  findings: EgressScanFinding[],
): void {
  for (const tag of tags) {
    if (tag.closing) continue;
    const { expressions } = tag;
    if (!expressions.length) continue;
    const risky = expressions.find((expression) =>
      expression.kind === "spread"
        ? jsxSpreadIsRisky(tag)
        : jsxAttrIsRisky(tag, expression.name),
    );
    const tagRange = { start: tag.start, end: tag.end };
    if (risky && options.includeActive) {
      const unsafe = unsafeUrlIn(tag.raw);
      addFinding(findings, {
        start: tag.start,
        end: tag.end,
        category: "active",
        placeholder: "active",
        constructClass: risky.kind === "spread"
          ? "jsx-spread-attribute"
          : `jsx-${risky.name}-expression`,
        host: unsafe?.host ?? "",
        url: unsafe?.url ?? "",
        reason: "jsx-dynamic-attribute",
        excerpt: tag.raw,
      });
      continue;
    }

    // Source files may contain ordinary React/TSX dynamic attributes. A
    // literal egress URL inside such an expression is still an autoloading
    // construct and must not hide behind JSX braces in non-renderable files.
    for (const expression of expressions) {
      if (expression.kind !== "value" || !jsxAttrIsRisky(tag, expression.name)) continue;
      const rawExpression = scan.slice(expression.innerStart, expression.innerEnd);
      const unsafe = unsafeUrlIn(rawExpression);
      if (!unsafe) continue;
      const imageContext = expression.name === "srcset" || expression.name === "poster" ||
        expression.name === "background" || expression.name === "src";
      const finding = classifyFinding(
        unsafe.url,
        imageContext ? "image" : "autoload",
        `jsx-${expression.name}-expression`,
        expression.start,
        expression.end,
        options.allowedDomains,
        tagRange,
      );
      if (finding) addFinding(findings, finding);
    }
  }
}

function collectAttrUrl(
  options: ScanOptions,
  findings: EgressScanFinding[],
  protectedRanges: SourceRange[],
  tag: HtmlTag,
  attr: EgressAttribute,
  context: "autoload" | "hyperlink" | "image" | "css" | "generic",
  constructClass: string,
): void {
  const tagRange = { start: tag.start, end: tag.end };
  const valueRange = rangeForValue(attr);
  if (attr.jsxLiteral) {
    // JS escapes can change offsets. Replace a rejected list as a whole,
    // leaving the JSX quotes and braces intact.
    protectedRanges.push(valueRange);
    constructClass = "jsx-" + attr.lowerName + "-expression";
  }
  if (attr.lowerName === "srcset") {
    const value = projectHtmlValue(attr.value);
    for (const candidate of parseSrcsetCandidates(value.text)) {
      const local = value.sourceRange(candidate.start, candidate.end);
      const range = attr.jsxLiteral ? valueRange
        : { start: attr.valueStart + local.start, end: attr.valueStart + local.end };
      const finding = classifyFinding(
        candidate.value,
        "image",
        `${constructClass}-srcset`,
        range.start,
        range.end,
        options.allowedDomains,
        tagRange,
      );
      if (!attr.jsxLiteral) protectedRanges.push(range);
      if (finding) addFinding(findings, finding);
    }
    return;
  }
  if (attr.lowerName === "ping") {
    const value = projectHtmlValue(attr.value);
    for (const match of value.text.matchAll(/\S+/g)) {
      const local = value.sourceRange(match.index, match.index + match[0].length);
      const range = attr.jsxLiteral ? valueRange
        : { start: attr.valueStart + local.start, end: attr.valueStart + local.end };
      const finding = classifyFinding(
        match[0],
        "autoload",
        "ping-beacon",
        range.start,
        range.end,
        options.allowedDomains,
        tagRange,
      );
      if (!attr.jsxLiteral) protectedRanges.push(range);
      if (finding) addFinding(findings, finding);
    }
    return;
  }
  if (!attr.jsxLiteral) protectedRanges.push(valueRange);
  const finding = classifyFinding(
    attr.value,
    context,
    constructClass,
    valueRange.start,
    valueRange.end,
    options.allowedDomains,
    tagRange,
  );
  if (attr.jsxLiteral && finding) addFinding(findings, finding);
  else addLinkAwareFinding(findings, finding, options);
}

function addLinkAwareFinding(
  findings: EgressScanFinding[],
  finding: EgressScanFinding | null,
  options: ScanOptions,
): void {
  if (finding && (options.includeHyperlinks || finding.reason !== "external-link")) {
    addFinding(findings, finding);
  }
}

function collectHtmlTagFindings(
  tags: readonly EgressTag[],
  options: ScanOptions,
  findings: EgressScanFinding[],
  protectedRanges: { start: number; end: number }[],
  srcdocDepth: number,
): void {
  for (const tag of tags) {
    if (tag.closing) continue;
    const lower = tag.lowerName;
    const srcdoc = attrValue(tag, "srcdoc");
    if (lower === "iframe" && srcdoc) {
      const nested = srcdocDepth < 4 ? collectEgressFindings(decodeHtmlEntitiesDeep(srcdoc.value, 1), {
        ...options,
        allowedDomains: [],
        includeHyperlinks: true,
        includeBareNetwork: true,
      }, srcdocDepth + 1) : [];
      const destination = nested.find((finding) => finding.host) ?? nested.find((finding) => finding.url);
      addFinding(findings, {
        start: tag.start,
        end: tag.end,
        category: "active",
        placeholder: "url",
        constructClass: "iframe-srcdoc",
        host: destination?.host ?? "",
        url: destination?.url ?? "",
        reason: "iframe-srcdoc",
        excerpt: tag.raw,
      });
      continue;
    }
    const handlers = eventAttributes(tag);
    if (handlers.length && (options.includeActive || AUTOLOAD_TAGS.has(lower))) {
      addFinding(findings, {
        start: tag.start,
        end: tag.end,
        category: "active",
        placeholder: "active",
        constructClass: "event-handler",
        host: "",
        url: "",
        reason: `active-attribute:${handlers[0]!.lowerName}`,
        excerpt: tag.raw,
      });
    }

    const baseHref = attrValue(tag, "href");
    if (lower === "base" && baseHref) {
      const verdict = classifyEgressUrl(baseHref.value, "autoload", options.allowedDomains);
      addFinding(findings, {
        start: tag.start,
        end: tag.end,
        category: "autoload",
        placeholder: "url",
        constructClass: "base-href",
        host: verdict.host,
        url: verdict.url,
        reason: "base-href",
        excerpt: tag.raw,
      });
      continue;
    }

    const httpEquiv = attrValue(tag, "http-equiv");
    if (lower === "meta" && httpEquiv && /^refresh$/i.test(canonicalizeEgressValue(httpEquiv.value).trim())) {
      const content = canonicalizeEgressValue(attrValue(tag, "content")?.value ?? "");
      const rawUrl = /url\s*=\s*([^;]+)$/i.exec(content)?.[1]?.trim() ?? "";
      const verdict = rawUrl
        ? classifyEgressUrl(rawUrl, "autoload", options.allowedDomains)
        : { host: "", url: "" };
      addFinding(findings, {
        start: tag.start,
        end: tag.end,
        category: "autoload",
        placeholder: "url",
        constructClass: "meta-refresh",
        host: verdict.host ?? "",
        url: verdict.url ?? "",
        reason: "meta-refresh",
        excerpt: tag.raw,
      });
      continue;
    }

    for (const attr of tag.attrs) {
      if (!URL_ATTRS.has(attr.lowerName) || attr.lowerName === "srcdoc") continue;
      const hyperlinkAttr = HYPERLINK_TAGS.has(lower) &&
        (attr.lowerName === "href" || attr.lowerName === "xlink:href");
      if (hyperlinkAttr) {
        collectAttrUrl(options, findings, protectedRanges, tag, attr, "hyperlink", `html-${lower}-link`);
        continue;
      }
      if (lower === "form" && attr.lowerName === "action") {
        collectAttrUrl(options, findings, protectedRanges, tag, attr,
          "hyperlink", "html-form-link");
        continue;
      }
      const relevantTag = AUTOLOAD_TAGS.has(lower) ||
        ["action", "formaction", "ping", "background"].includes(attr.lowerName);
      if (!relevantTag) {
        // A URI scheme in a URL attribute must still pass the scheme allowlist.
        const range = rangeForValue(attr);
        const finding = classifyFinding(attr.value, "generic", `html-${lower}-${attr.lowerName}`,
          range.start, range.end, options.allowedDomains, { start: tag.start, end: tag.end });
        if (finding?.category === "forbidden" || finding?.category === "malformed") {
          addFinding(findings, finding);
        }
        continue;
      }
      const imageContext =
        lower === "img" || lower === "image" ||
        ["srcset", "poster", "background"].includes(attr.lowerName);
      collectAttrUrl(
        options,
        findings,
        protectedRanges,
        tag,
        attr,
        imageContext ? "image" : "autoload",
        `autoload-${lower}-${attr.lowerName}`,
      );
    }

    if (tag.unterminated && (AUTOLOAD_TAGS.has(lower) || lower === "base" || lower === "meta")) {
      addFinding(findings, {
        start: tag.start,
        end: tag.end,
        category: "malformed",
        placeholder: "active",
        constructClass: "malformed-tag",
        host: "",
        url: "",
        reason: "malformed-tag",
        excerpt: tag.raw,
      });
    }
  }
}

function collectMarkdownFindings(
  scan: string,
  options: ScanOptions,
  findings: EgressScanFinding[],
  protectedRanges: { start: number; end: number }[],
): void {
  for (const { value, start, end, image, definition, constructRange, referenceRange } of markdownDestinations(scan)) {
    protectedRanges.push({ start, end });
    const finding = classifyFinding(
      value,
      image ? "image" : "hyperlink",
      `markdown-${image ? "image" : "link"}${definition ? "-reference" : ""}`,
      start,
      end,
      options.allowedDomains,
      constructRange,
    );
    if (finding && referenceRange) finding.referenceRange = referenceRange;
    addLinkAwareFinding(findings, finding, options);
  }
}

interface CssImageString {
  start: number;
  end: number;
  constructStart: number;
  constructEnd: number;
  functionName: string;
  malformed: boolean;
}

function scanCssCommentEnd(text: string, start: number): number {
  const close = text.indexOf("*/", start + 2);
  return close < 0 ? text.length : close + 2;
}

function scanCssStringEnd(text: string, start: number): { end: number; closed: boolean } {
  const quote = text[start];
  let i = start + 1;
  while (i < text.length) {
    if (text[i] === "\\") {
      const next = text[i + 1];
      if (next === "\r" && text[i + 2] === "\n") i += 3;
      else if (next === "\n" || next === "\r" || next === "\f") i += 2;
      else i = scanCssEscapeEnd(text, i);
      continue;
    }
    if (text[i] === quote) return { end: i + 1, closed: true };
    // CSS Syntax §4.3.5 leaves the newline for the next token.
    if (text[i] === "\n" || text[i] === "\r" || text[i] === "\f") return { end: i, closed: false };
    i += 1;
  }
  return { end: text.length, closed: false };
}

function scanCssFunctionEnd(text: string, open: number): number {
  let depth = 0;
  let i = open;
  while (i < text.length) {
    const ch = text[i]!;
    if (ch === "/" && text[i + 1] === "*") {
      i = scanCssCommentEnd(text, i);
      continue;
    }
    if (ch === "'" || ch === '"') {
      i = scanCssStringEnd(text, i).end;
      continue;
    }
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (ch === "(") depth += 1;
    if (ch === ")") {
      depth -= 1;
      if (depth === 0) return i + 1;
    }
    i += 1;
  }
  return -1;
}

/** Find CSS string boundaries before escapes can introduce quotes or parens. */
function scanCssImageFunctionStrings(text: string): CssImageString[] {
  const out: CssImageString[] = [];
  const identifier = /(?:[a-z0-9_-]|\\(?:[a-f0-9]{1,6}(?:\r\n|[ \t\r\n\f])?|[^\r\n\f]))+/gi;
  const opener = /(?:\s|\/\*[\s\S]*?\*\/)*\(/y;
  for (const match of text.matchAll(identifier)) {
    const functionName = decodeCssEscapes(match[0]).toLowerCase();
    if (!/^(?:-webkit-)?(?:image-set|cross-fade)$|^image$/.test(functionName)) continue;
    opener.lastIndex = match.index + match[0].length;
    if (!opener.test(text)) continue;
    const open = opener.lastIndex - 1;
    const close = scanCssFunctionEnd(text, open);
    const constructEnd = close >= 0 ? close : text.length;
    if (close < 0) {
      out.push({
        start: match.index,
        end: constructEnd,
        constructStart: match.index,
        constructEnd,
        functionName,
        malformed: true,
      });
      continue;
    }
    let malformed = false;
    let i = open + 1;
    while (i < close - 1) {
      if (text[i] === "/" && text[i + 1] === "*") {
        i = scanCssCommentEnd(text, i);
        continue;
      }
      if (text[i] === "'" || text[i] === '"') {
        const { end, closed } = scanCssStringEnd(text, i);
        if (!closed || end > close) {
          malformed = true;
          break;
        }
        out.push({
          start: i + 1,
          end: end - 1,
          constructStart: match.index,
          constructEnd,
          functionName,
          malformed: false,
        });
        i = end;
        continue;
      }
      if (text[i] === "\\") {
        i += 2;
        continue;
      }
      i += 1;
    }
    if (malformed) {
      out.push({
        start: match.index,
        end: constructEnd,
        constructStart: match.index,
        constructEnd,
        functionName,
        malformed: true,
      });
    }
  }
  return out;
}

interface CssUrlCandidate {
  start: number;
  end: number;
  constructStart: number;
  constructEnd: number;
  context: "css" | "autoload";
  kind: "css-url" | "css-import";
  malformed?: true;
}

function malformedCssUrlString(start: number, end: number, kind: CssUrlCandidate["kind"]): CssUrlCandidate {
  return {
    start,
    end,
    constructStart: start,
    constructEnd: end,
    context: kind === "css-import" ? "autoload" : "css",
    kind,
    malformed: true,
  };
}

function skipCssTrivia(text: string, start: number): number {
  let i = start;
  for (;;) {
    while (i < text.length && /\s/.test(text[i]!)) i += 1;
    if (text[i] !== "/" || text[i + 1] !== "*") return i;
    i = scanCssCommentEnd(text, i);
  }
}

function isCssIdentChar(ch: string | undefined): boolean {
  return ch !== undefined && /[A-Za-z0-9_-]/.test(ch);
}

const CSS_ESCAPE_AT_RE = /\\(?:[a-f0-9]{1,6}(?:\r\n|[ \t\r\n\f])?|[^\r\n\f])/iy;

function scanCssEscapeEnd(text: string, start: number): number {
  CSS_ESCAPE_AT_RE.lastIndex = start;
  return CSS_ESCAPE_AT_RE.test(text) ? CSS_ESCAPE_AT_RE.lastIndex : start + 1;
}

function scanCssIdentEnd(text: string, start: number): number {
  let end = start;
  while (end < text.length) {
    if (isCssIdentChar(text[end])) {
      end += 1;
      continue;
    }
    if (text[end] !== "\\") break;
    end = scanCssEscapeEnd(text, end);
  }
  return end;
}

function cssIdentifier(text: string, start: number, end: number): string {
  return decodeCssEscapes(text.slice(start, end)).toLowerCase();
}

function scanCssUrlFunctionAt(
  text: string,
  constructStart: number,
  nameEnd: number,
  imported: boolean,
): CssUrlCandidate | undefined {
  const open = skipCssTrivia(text, nameEnd);
  if (text[open] !== "(") return;
  let cursor = skipCssTrivia(text, open + 1);
  let valueStart: number;
  let valueEnd: number;
  const quote = text[cursor];
  if (quote === "'" || quote === '"') {
    const { end, closed } = scanCssStringEnd(text, cursor);
    if (!closed) return malformedCssUrlString(constructStart, end, imported ? "css-import" : "css-url");
    valueStart = cursor + 1;
    valueEnd = end - 1;
    cursor = skipCssTrivia(text, end);
  } else {
    valueStart = cursor;
    let end = cursor;
    while (end < text.length) {
      const ch = text[end]!;
      if (/\s/.test(ch) || ch === "'" || ch === '"' || ch === "(" || ch === ")" ||
          (ch === "/" && text[end + 1] === "*")) break;
      end = ch === "\\" ? scanCssEscapeEnd(text, end) : end + 1;
    }
    valueEnd = end;
    if (valueEnd === valueStart) return;
    cursor = skipCssTrivia(text, end);
  }
  if (text[cursor] !== ")") return;
  return {
    start: valueStart,
    end: valueEnd,
    constructStart,
    constructEnd: cursor + 1,
    context: imported ? "autoload" : "css",
    kind: imported ? "css-import" : "css-url",
  };
}

function scanCssImportAt(
  text: string,
  constructStart: number,
  keywordEnd: number,
): CssUrlCandidate | undefined {
  const cursor = skipCssTrivia(text, keywordEnd);
  const quote = text[cursor];
  if (quote === "'" || quote === '"') {
    const { end, closed } = scanCssStringEnd(text, cursor);
    if (!closed) return malformedCssUrlString(constructStart, end, "css-import");
    return {
      start: cursor + 1,
      end: end - 1,
      constructStart,
      constructEnd: end,
      context: "autoload",
      kind: "css-import",
    };
  }

  const identEnd = scanCssIdentEnd(text, cursor);
  if (cssIdentifier(text, cursor, identEnd) === "url") {
    const candidate = scanCssUrlFunctionAt(text, cursor, identEnd, true);
    return candidate ? { ...candidate, constructStart } : undefined;
  }

  let end = cursor;
  while (end < text.length) {
    const ch = text[end]!;
    if (/\s/.test(ch) || ch === ";" || ch === "'" || ch === '"' || ch === "(" || ch === ")" ||
        (ch === "/" && text[end + 1] === "*")) break;
    end = ch === "\\" ? scanCssEscapeEnd(text, end) : end + 1;
  }
  if (end === cursor) return;
  return {
    start: cursor,
    end,
    constructStart,
    constructEnd: end,
    context: "autoload",
    kind: "css-import",
  };
}

function scanCssUrlAndImportCandidates(text: string): CssUrlCandidate[] {
  const out: CssUrlCandidate[] = [];
  let i = 0;
  while (i < text.length) {
    const triviaEnd = skipCssTrivia(text, i);
    if (triviaEnd !== i) {
      i = triviaEnd;
      continue;
    }
    const ch = text[i]!;
    if (ch === "'" || ch === '"') {
      i = scanCssStringEnd(text, i).end;
      continue;
    }
    if (ch === "@") {
      const end = scanCssIdentEnd(text, i + 1);
      if (cssIdentifier(text, i + 1, end) === "import") {
        const candidate = scanCssImportAt(text, i, end);
        if (candidate) {
          out.push(candidate);
          i = candidate.constructEnd;
          continue;
        }
      }
    }
    if (isCssIdentChar(ch) || ch === "\\") {
      const end = scanCssIdentEnd(text, i);
      if (cssIdentifier(text, i, end) === "url") {
        const candidate = scanCssUrlFunctionAt(text, i, end, false);
        if (candidate) {
          out.push(candidate);
          i = candidate.constructEnd;
          continue;
        }
      }
      i = Math.max(end, i + 1);
      continue;
    }
    i += 1;
  }
  return out;
}

function collectCssFindings(
  scan: string,
  options: ScanOptions,
  findings: EgressScanFinding[],
  protectedRanges: { start: number; end: number }[],
  locate: (start: number, end: number) => SourceRange = (start, end) => ({ start, end }),
  constructRange?: SourceRange,
  cssContext = false,
): void {
  const projected = projectCssValue(scan);
  if (cssContext) {
    // CSS declarations use the same `name:value` shape as an opaque URI.
    // Protect only the property label: a URL in the value remains visible to
    // the CSS and bare-URL scanners, while `background:red` is not mistaken
    // for a `background:` URI.
    const propertyRe = /(?:^|[;{])\s*([-a-zA-Z_][-a-zA-Z0-9_]*)\s*:/gd;
    for (const match of projected.text.matchAll(propertyRe)) {
      const [start, end] = match.indices?.[1] ?? [];
      if (start === undefined || end === undefined) continue;
      const local = projected.sourceRange(start, end);
      protectedRanges.push(locate(local.start, local.end));
    }
  }
  const html = projectHtmlValue(scan);
  for (const candidate of scanCssUrlAndImportCandidates(html.text)) {
    const localRange = html.sourceRange(candidate.start, candidate.end);
    const range = locate(localRange.start, localRange.end);
    protectedRanges.push(range);
    const localConstruct = html.sourceRange(candidate.constructStart, candidate.constructEnd);
    const mappedConstruct = constructRange ?? locate(localConstruct.start, localConstruct.end);
    const value = html.text.slice(candidate.start, candidate.end);
    if (candidate.malformed) {
      addFinding(findings, {
        ...range,
        category: "malformed",
        placeholder: "active",
        constructClass: candidate.kind,
        host: "",
        url: "",
        reason: "malformed-css-string",
        excerpt: value,
        constructRange: mappedConstruct,
      });
      continue;
    }
    const finding = classifyFinding(
      value.replace(/\r\n?/g, "\n"),
      candidate.context,
      candidate.kind,
      range.start,
      range.end,
      options.allowedDomains,
      mappedConstruct,
    );
    if (finding) addFinding(findings, finding);
  }

  for (const candidate of scanCssImageFunctionStrings(html.text)) {
    const localConstruct = html.sourceRange(candidate.constructStart, candidate.constructEnd);
    const mappedConstruct = constructRange ?? locate(localConstruct.start, localConstruct.end);
    if (candidate.malformed) {
      const localRange = html.sourceRange(candidate.start, candidate.end);
      const range = locate(localRange.start, localRange.end);
      protectedRanges.push(range);
      addFinding(findings, {
        start: range.start,
        end: range.end,
        category: "malformed",
        placeholder: "active",
        constructClass: `css-${candidate.functionName}`,
        host: "",
        url: "",
        reason: "malformed-css-image-function",
        excerpt: html.text.slice(candidate.constructStart, candidate.constructEnd),
        constructRange: mappedConstruct,
      });
      continue;
    }
    const localRange = html.sourceRange(candidate.start, candidate.end);
    const range = locate(localRange.start, localRange.end);
    protectedRanges.push(range);
    const finding = classifyFinding(
      html.text.slice(candidate.start, candidate.end).replace(/\r\n?/g, "\n"),
      "css",
      `css-${candidate.functionName}`,
      range.start,
      range.end,
      options.allowedDomains,
      mappedConstruct,
    );
    if (finding) addFinding(findings, finding);
  }
}

const CTRL_CLASS = "\\x00-\\x1f\\x7f";
function flexibleScheme(word: string): string {
  return [...word].join(`[${CTRL_CLASS}]*`) + `[${CTRL_CLASS}]*`;
}
const URI_SCHEME = "[a-z][a-z0-9+.-]*";
const URI_COLON = ":(?=[^\\s])|&(?:amp;)*(?:colon|#(?:0*58|x0*3a));?";
const CONTROL_SPLIT_SCHEMES = ["https", "http", "javascript", "vbscript", "file", "ftp", "data", "ws", "wss", "tel", "mailto"]
  .map(flexibleScheme).join("|");
// Known schemes take precedence over source and diagnostic syntax.
const NAMED_URI_SCHEMES = new Set([
  "http", "https", "javascript", "vbscript", "file", "ftp", "data", "mailto", "tel",
  "urn", "blob", "filesystem", "intent", "irc", "ircs", "magnet", "geo", "cid", "mid",
  "news", "nntp", "sip", "sips", "xmpp", "ws", "wss", "gopher", "ldap", "ldaps",
  "about", "chrome", "view-source", "ssh", "git", "sftp", "ftps", "smb", "rsync",
]);
// Human-readable diagnostic/key-value words are not treated as opaque URI
// schemes when both sides are simple identifiers. Structured forms such as
// `count://host` still go through the classifier.
const DIAGNOSTIC_SCHEME_WORDS = new Set([
  "at", "code", "column", "count", "date", "debug", "error", "exception", "file",
  "host", "id", "info", "key", "line", "message", "path", "status", "time", "type",
  "value", "warn", "warning",
]);
const AUTOLINK_RE = new RegExp(`<(${URI_SCHEME}:[^<>\\s]*)>`, "gi");
const BARE_URI_RE = new RegExp(
  `(?<![a-z0-9+.-])(?:(?:${CONTROL_SPLIT_SCHEMES}|${URI_SCHEME})(?:${URI_COLON})|[\\\\/]{2})[^\\s"'\\x60<>()|}]+`,
  "gi",
);
const SCHEME_PREFIX = new RegExp(`^(${URI_SCHEME}):(.*)$`, "i");

export function isBareEgressUri(
  canonical: string,
  includeArbitraryOpaque = false,
  allowedDomains: readonly string[] = [],
): boolean {
  if (/^[\\/]{2}/.test(canonical)) return true;
  const match = SCHEME_PREFIX.exec(canonical);
  if (!match) return false;
  const rawScheme = match[1]!;
  const scheme = rawScheme.toLowerCase();
  const opaque = match[2]!;
  if (NAMED_URI_SCHEMES.has(scheme)) return true;
  if (/^[\\/\[]/.test(opaque) &&
      (scheme.length === 1 || /^E[A-Z][A-Z0-9]*$/.test(rawScheme) || scheme === "error")) return false;
  if (/^\d+$/.test(opaque) && Number(opaque) >= 1 && Number(opaque) <= 65535 &&
      (scheme === "localhost" || /^host-\d+\.bb-mask\.internal$/.test(scheme) ||
        allowedDomains.some((domain) => domain.toLowerCase() === scheme))) return false;
  if (/^\d+(?::\d+)?$/.test(opaque) &&
      /\.(?:[cm]?[jt]sx?|py|go|rs|rb|sh|java|cpp|c|h|css|scss|jsonc?|ya?ml|toml|sql|txt|log|mdx?|html?|vue|svelte|ext)$/i.test(scheme)) return false;
  if (/^[\\/]{2}/.test(opaque)) return true;
  if (/[/?#@:]/.test(opaque)) return true;
  if (DIAGNOSTIC_SCHEME_WORDS.has(scheme) && /^[A-Za-z_$][A-Za-z0-9_$-]*$/.test(opaque)) {
    return false;
  }
  return includeArbitraryOpaque && opaque.length > 0;
}

function skipBareUriInCodeContext(
  scan: string,
  start: number,
  end: number,
  canonical: string,
  options: ScanOptions,
): boolean {
  const match = SCHEME_PREFIX.exec(canonical);
  if (!match) return false;
  const scheme = match[1]!.toLowerCase();
  const opaque = match[2]!;
  if (NAMED_URI_SCHEMES.has(scheme)) return false;
  // Module specifiers such as node:fs are ordinary source-code vocabulary in
  // non-renderable files, not browser-navigable URLs.
  if (!options.includeActive && /^(?:node|npm|jsr|bun|deno)$/.test(scheme) &&
      /^[A-Za-z0-9_/@.-]+$/.test(opaque) && !opaque.startsWith("//")) {
    return true;
  }
  if (/["'`]/.test(scan[start - 1] ?? "")) return false;
  if (!/^[a-z][a-z0-9_]*$/i.test(scheme) || !/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(opaque)) return false;
  if (!options.includeActive && !options.systemMode) return true;

  // In prose and renderable documents require surrounding code syntax before
  // treating two identifiers separated by a colon as a language construct.
  const before = scan.slice(scan.lastIndexOf("\n", start - 1) + 1, start);
  const after = scan.slice(end);
  return /(?:^|[\s{;(])(?:const|let|var|function|type|interface|class|return|case)\s+(?:[\w$\s,(={?]*?)$/.test(before) ||
    (/[(:,{]\s*$/.test(before) && /^\s*[,)=};]/.test(after)) ||
    /\?\s*$/.test(before);
}

const TS_ANNOTATION_PREFIX = String.raw`(?<![\w$+.-])(?:[A-Za-z_$][\w$]*\??:|type[ \t]+[A-Za-z_$][\w$]*[ \t]*=)|\)[ \t]*:`;
const TS_COMMENT = /\/\*[\s\S]*?\*\/|\/\/[^\r\n]*/;
const TS_STRING = /"(?:\\[\s\S]|[^"\\\r\n])*"|'(?:\\[\s\S]|[^'\\\r\n])*'/;
const TS_CONTEXT_TOKEN = [
  TS_COMMENT, TS_STRING, /`(?:\\[\s\S]|[^`\\])*`/, /([([{])|([)\]}])/,
  /[$_\p{ID_Start}][$\u200c\u200d\p{ID_Continue}]*|=>|\+\+|--|\/=|!==?|\S/u,
].map(({ source }) => source).join("|");
const TS_TYPE_TOKEN = String.raw`\s*(${TS_COMMENT.source}|${TS_STRING.source}|[A-Za-z_$][\w$]*|\d+(?:\.\d+)?|=>|[[\]<>(){}.,:;?&|=+-])`;
const TS_GROUP_OPENERS: Record<string, string> = { ")": "(", "]": "[", "}": "{" };
const TS_REGEXP_LITERAL = /\/(?:\\[^\r\n\u2028\u2029]|\[(?:\\[^\r\n\u2028\u2029]|[^\]\\\r\n\u2028\u2029])*\]|[^[/\\\r\n\u2028\u2029])+\/[a-z]*/y;
const TS_EXPRESSION_START = /^(?:[(\[{,:;=?&|^+*%~<>-]|=>|!==?)$/;
const TS_EXPRESSION_KEYWORD = /^(?:return|case|throw|typeof|void|delete|in|instanceof|of|await|yield|new|else|do)$/;

function trackTypeScriptContext(scan: string) {
  const tokens = new RegExp(TS_CONTEXT_TOKEN, "gu");
  const regExpLiteral = new RegExp(TS_REGEXP_LITERAL);
  const groups: number[] = [];
  let token = tokens.exec(scan);
  let commentStart = -1;
  let commentEnd = -1;
  let canStartRegExp = true;
  let previous = "";
  // URI candidates arrive in source order. Advance the group stack once,
  // ignoring bracket characters inside strings, comments and regex literals.
  return (start: number) => {
    while (token && token.index < start) {
      const [part, opener, closer] = token;
      if (part.startsWith("//") || part.startsWith("/*")) {
        if (commentEnd < 0 || /\S/.test(scan.slice(commentEnd, token.index))) commentStart = token.index;
        commentEnd = tokens.lastIndex;
        token = tokens.exec(scan);
        continue;
      }
      if (part === "/" || part === "/=") {
        regExpLiteral.lastIndex = token.index;
        if (canStartRegExp && regExpLiteral.test(scan)) {
          tokens.lastIndex = regExpLiteral.lastIndex;
          canStartRegExp = false;
        } else {
          // Division and division assignment expect another operand.
          canStartRegExp = true;
        }
      } else if (part !== "!" && part !== "++" && part !== "--") {
        canStartRegExp =
          TS_EXPRESSION_START.test(part) || (previous !== "." && TS_EXPRESSION_KEYWORD.test(part));
      }
      // Prefix and postfix !, ++ and -- preserve the operand expectation.
      if (opener) {
        groups.push(token.index);
      } else if (closer && scan[groups.at(-1) ?? -1] === TS_GROUP_OPENERS[closer]) {
        groups.pop();
      }
      previous = part;
      token = tokens.exec(scan);
    }

    const afterComment = commentEnd >= 0 && commentEnd <= start && !/\S/.test(scan.slice(commentEnd, start));
    let preceding = (afterComment ? commentStart : start) - 1;
    while (preceding >= 0 && /\s/.test(scan[preceding]!)) preceding -= 1;
    return { preceding, groupStart: groups.at(-1) ?? -1 };
  };
}

function scanTypeScriptAnnotation(
  scan: string,
  start: number,
  prefix: string,
  insideType: boolean,
  { preceding, groupStart }: { preceding: number; groupStart: number },
): { end: number; inspectRanges: SourceRange[] } | undefined {
  const key = prefix.slice(0, -1).replace(/\?$/, "").trimEnd();
  if (NAMED_URI_SCHEMES.has(key.toLowerCase())) return;
  const line = scan.slice(scan.lastIndexOf("\n", start - 1) + 1, start);
  const afterKeyword = /(?:^|[\s{;(])(?:const|let|var|type|interface|class|readonly|private|public|protected|return)\s+$/.test(line);
  const separator = scan[preceding];
  const group = scan[groupStart];
  const inParams = group === "(" && (separator === "(" || separator === ",");
  const fieldHeader = group === "{" ? scan.slice(scan.lastIndexOf("\n", groupStart - 1) + 1, groupStart) : "";
  const inTypeBody = /\b(?:class|interface)\s+[A-Za-z_$][\w$]*/.test(fieldHeader);
  const inFields = group === "{" &&
    (separator === "{" || separator === ";" || separator === "," || (inTypeBody && !line.trim()));
  const startsType = key === ")" || prefix.endsWith("=");
  const tupleLabel = insideType && group === "[" && (separator === "[" || separator === ",");
  if (!afterKeyword && !inParams && !inFields && !startsType && !tupleLabel) return;

  const token = new RegExp(TS_TYPE_TOKEN, "y");
  const closing: Record<string, string> = { "[": "]", "<": ">", "(": ")", "{": "}" };
  const groups: string[] = [];
  const inspectRanges: SourceRange[] = [];
  const pendingComments: SourceRange[] = [];
  let typeEnd = start + prefix.length;
  let cursor = typeEnd;
  let needsType = true;
  let needsGenericParameters = false;
  let previous = "";
  for (;;) {
    token.lastIndex = cursor;
    const part = token.exec(scan)?.[1];
    if (!part) break;
    const tokenEnd = token.lastIndex;
    if (part.startsWith("/")) {
      const range = {
        start: tokenEnd - part.length + 2,
        end: part.startsWith("/*") ? tokenEnd - 2 : tokenEnd,
      };
      if (groups.length || needsType || needsGenericParameters) inspectRanges.push(range);
      else pendingComments.push(range);
      cursor = tokenEnd;
      continue;
    }
    const literal = /^["']/.test(part);
    if (groups.length === 0) {
      if (needsType) {
        if (!literal && !/^[\w$]/.test(part) && !Object.hasOwn(closing, part)) return;
        needsGenericParameters = part === "<";
        needsType = /^(?:typeof|keyof|readonly|infer)$/.test(part);
      } else if (needsGenericParameters) {
        if (part !== "(") return;
        needsGenericParameters = false;
      } else if (part === "|" || part === "&" || part === "." || (part === "=>" && previous === ")")) {
        needsType = true;
      } else if ((part !== "[" && part !== "<") ||
          /[\r\n\u2028\u2029]/.test(scan.slice(typeEnd, tokenEnd - part.length))) {
        // Postfix type brackets and type arguments must start on the same line.
        break;
      }
    }
    if (Object.hasOwn(closing, part)) groups.push(closing[part]!);
    else if (/^[\]>)}]$/.test(part) && groups.pop() !== part) return;
    // At a complete type, comments belong to it only when the next token
    // continues the type.
    for (const comment of pendingComments) inspectRanges.push(comment);
    pendingComments.length = 0;
    if (literal) inspectRanges.push({ start: tokenEnd - part.length, end: tokenEnd });
    previous = part;
    typeEnd = tokenEnd;
    cursor = tokenEnd;
  }
  if (needsType || needsGenericParameters || groups.length) return;
  const declaredType = afterKeyword || startsType || insideType || inTypeBody;
  const boundary = declaredType ? /[^\S\r\n]*(?:[\r\n=;,){}]|\/\/|\/\*|$)/y : /\s*[,)=};{]/y;
  // A parameter or field can have comments before its required delimiter.
  boundary.lastIndex = declaredType ? typeEnd : cursor;
  if (!boundary.test(scan) && !(insideType && /^\s*[\]>]/.test(scan.slice(typeEnd)))) return;

  // A member in an arbitrary brace-delimited value can be an object
  // initializer. Its ordinary URL string values keep the source-code policy.
  return { end: typeEnd, inspectRanges: inFields && !declaredType ? [] : inspectRanges };
}

function collectBareUrlFindings(
  scan: string,
  options: ScanOptions,
  findings: EgressScanFinding[],
): void {
  const autolinks: Array<{ start: number; end: number }> = [];
  for (const match of scan.matchAll(AUTOLINK_RE)) {
    const raw = match[1]!;
    const start = match.index + 1;
    const end = start + raw.length;
    autolinks.push({ start, end });
    const finding = classifyFinding(raw, "hyperlink", "autolink", start, end, options.allowedDomains);
    addLinkAwareFinding(findings, finding, options);
  }

  const bareScan = stripTagsInRanges(scan, autolinks);
  const uri = new RegExp(BARE_URI_RE.source + "|" + TS_ANNOTATION_PREFIX, "gi");
  const annotationPrefix = new RegExp(TS_ANNOTATION_PREFIX, "y");
  const contextAt = trackTypeScriptContext(bareScan);
  let type: ReturnType<typeof scanTypeScriptAnnotation>;
  let inspectIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = uri.exec(bareScan)) !== null) {
    const start = match.index;
    if (type && start >= type.end) type = undefined;
    while (type?.inspectRanges[inspectIndex] && start >= type.inspectRanges[inspectIndex]!.end) inspectIndex += 1;
    const range = type?.inspectRanges[inspectIndex];
    if (range && start === range.start - 2 && bareScan.startsWith("//", start)) {
      // The line comment marker can be matched as a protocol-relative URL.
      uri.lastIndex = range.start;
      continue;
    }
    const inTypeContent = range !== undefined && start >= range.start;
    annotationPrefix.lastIndex = start;
    const prefix = !inTypeContent ? annotationPrefix.exec(bareScan)?.[0] : undefined;
    if (prefix) {
      const annotation = scanTypeScriptAnnotation(bareScan, start, prefix, type !== undefined, contextAt(start));
      if (annotation) {
        if (!type) {
          type = annotation;
          inspectIndex = 0;
        }
        // Resume after the prefix so comments, literals and nested
        // candidates still reach the ordinary URI classifier.
        uri.lastIndex = start + prefix.length;
        continue;
      }
    }

    if (inTypeContent) uri.lastIndex = Math.min(uri.lastIndex, range.end);
    const { url } = trimUrlPunctuation(inTypeContent ? bareScan.slice(start, uri.lastIndex) : match[0]);
    if (!url) continue;
    const canonical = stripUrlControls(canonicalizeEgressValue(url));
    if (!isBareEgressUri(canonical, true, options.allowedDomains)) continue;
    const network = /^(?:https?:|[\\/]{2})/i.test(canonical);
    const end = start + url.length;
    if (!inTypeContent && skipBareUriInCodeContext(scan, start, end, canonical, options)) continue;
    const finding = classifyFinding(
      url,
      network ? "hyperlink" : "generic",
      network ? "bare-url" : "forbidden-scheme",
      start,
      end,
      options.allowedDomains,
    );
    if (finding && (!network || inTypeContent || options.includeBareNetwork || finding.category === "forbidden")) {
      addFinding(findings, finding);
    }
  }
}

function collectSystemNavigationFindings(
  scan: string,
  findings: EgressScanFinding[],
): void {
  const navRe = /\b(?:window\.open|(?:window\.)?location(?:\.href|\.assign|\.replace)?|document\.location)\s*(?:\(|=)\s*["'`]?[^\s"'`);]*/gi;
  for (const match of scan.matchAll(navRe)) {
    addFinding(findings, {
      start: match.index,
      end: match.index + match[0].length,
      category: "active",
      placeholder: "active",
      constructClass: "active-navigation",
      host: "",
      url: "",
      reason: "javascript-navigation",
      excerpt: match[0],
    });
  }
}

function collectEgressFindings(text: string, options: ScanOptions, srcdocDepth = 0): EgressScanFinding[] {
  const comments: SourceRange[] = [];
  const tags = scanEgressTags(text, options.systemMode ? undefined : comments);
  const scan = stripTagsInRanges(text, comments);
  const findings: EgressScanFinding[] = [];
  const protectedRanges: { start: number; end: number }[] = [];
  if (options.includeActive) collectActiveBlockFindings(scan, tags, findings);
  collectHtmlTagFindings(tags, options, findings, protectedRanges, srcdocDepth);
  collectJsxExpressionFindings(scan, tags, options, findings);
  collectMarkdownFindings(scan, options, findings, protectedRanges);
  const styles: SourceRange[] = [];
  for (const tag of tags) {
    const style = attrValue(tag, "style");
    if (!style?.value) continue;
    const locate = (start: number, end: number) => ({
      start: style.valueStart + start,
      end: style.valueStart + end,
    });
    collectCssFindings(style.value, options, findings, protectedRanges, locate, tag, true);
    styles.push(rangeForValue(style));
  }
  for (const [index, tag] of tags.entries()) {
    if (tag.lowerName !== "style" || tag.closing || tag.unterminated) continue;
    const closing = tags.slice(index + 1).find((candidate) =>
      candidate.lowerName === "style" && candidate.closing,
    );
    const start = tag.end;
    const end = closing?.start ?? text.length;
    if (end <= start) continue;
    const locate = (localStart: number, localEnd: number) => ({
      start: start + localStart,
      end: start + localEnd,
    });
    collectCssFindings(text.slice(start, end), options, findings, protectedRanges, locate, undefined, true);
    styles.push({ start, end });
  }
  collectCssFindings(stripTagsInRanges(scan, styles), options, findings, protectedRanges);
  collectBareUrlFindings(stripTagsInRanges(scan, protectedRanges), options, findings);
  if (options.systemMode) collectSystemNavigationFindings(scan, findings);
  return findings;
}

interface PlaceholderCounters {
  url: number;
  active: number;
}

function neutralizeText(
  text: string,
  options: ScanOptions,
  counters: PlaceholderCounters = { url: 0, active: 0 },
): NeutralizeResult {
  const findings = selectNonOverlapping(collectEgressFindings(text, options));
  if (!findings.length) return { text, findings };
  let out = "";
  let cursor = 0;
  for (const finding of findings) {
    out += text.slice(cursor, finding.start);
    const n = finding.placeholder === "active" ? ++counters.active : ++counters.url;
    out += finding.placeholder === "active"
      ? `__BB_EGRESS_BLOCKED_ACTIVE_${String(n).padStart(3, "0")}__`
      : `__BB_EGRESS_BLOCKED_URL_${String(n).padStart(3, "0")}__`;
    cursor = finding.end;
  }
  out += text.slice(cursor);
  return { text: out, findings };
}

interface Class2Violation {
  constructClass: string;
  host: string;
  url: string;
}

function outboundUrlIn(text: string): { host: string; url: string } | null {
  for (const match of text.matchAll(BARE_URI_RE)) {
    const candidate = trimUrlPunctuation(match[0]).url;
    if (!isBareEgressUri(stripUrlControls(canonicalizeEgressValue(candidate)))) continue;
    const verdict = classifyEgressUrl(candidate, "generic", []);
    if (!verdict.allowed && verdict.host) return { host: verdict.host, url: verdict.url };
  }
  return null;
}

const CLOSE_FOR_OPEN: Record<string, string> = {
  "(": ")",
  "[": "]",
  "{": "}",
};

function scanFirstCallArgument(source: string, start: number): string {
  const expectedCloses: string[] = [];
  for (let i = start; i < source.length;) {
    const ch = source[i]!;
    if (ch === "'" || ch === '"') {
      i = scanJsxQuoted(source, i);
      continue;
    }
    if (ch === "\x60") {
      i = scanJsxTemplate(source, i);
      continue;
    }
    const close = CLOSE_FOR_OPEN[ch];
    if (close) {
      expectedCloses.push(close);
      i += 1;
      continue;
    }
    if (ch === expectedCloses.at(-1)) {
      expectedCloses.pop();
      i += 1;
      continue;
    }
    if (!expectedCloses.length && (ch === ")" || ch === "]" || ch === "}")) {
      return source.slice(start, i);
    }
    if (!expectedCloses.length && ch === ",") return source.slice(start, i);
    i += 1;
  }
  return source.slice(start);
}

const ASSIGNMENT_CONTINUATION_CHARS = "+-*/%&|^?=<>!,.([:";

function assignmentContinuesAfterNewline(
  source: string,
  newline: number,
  lastSignificant: string,
): boolean {
  let nextIndex = newline + 1;
  while (nextIndex < source.length && /\s/.test(source[nextIndex]!)) nextIndex += 1;
  if (nextIndex >= source.length) return false;
  const next = source[nextIndex]!;
  if (ASSIGNMENT_CONTINUATION_CHARS.includes(next)) return true;
  if (lastSignificant && ASSIGNMENT_CONTINUATION_CHARS.includes(lastSignificant)) return true;
  if (/[A-Za-z_$]/.test(next)) {
    const word = /^[A-Za-z_$][A-Za-z0-9_$]*/.exec(source.slice(nextIndex))?.[0];
    return word === "in" || word === "instanceof";
  }
  return false;
}

function scanAssignmentRhs(source: string, start: number): string {
  const expectedCloses: string[] = [];
  let lastSignificant = "";
  for (let i = start; i < source.length;) {
    const ch = source[i]!;
    if (ch === "'" || ch === '"') {
      const end = scanJsxQuoted(source, i);
      lastSignificant = end < source.length ? ch : "";
      i = end;
      continue;
    }
    if (ch === "\x60") {
      if (source.slice(start, i).trim()) return source.slice(start, i);
      const end = scanJsxTemplate(source, i);
      lastSignificant = end < source.length ? ch : "";
      i = end;
      continue;
    }
    const close = CLOSE_FOR_OPEN[ch];
    if (close) {
      expectedCloses.push(close);
      lastSignificant = ch;
      i += 1;
      continue;
    }
    if (ch === expectedCloses.at(-1)) {
      expectedCloses.pop();
      lastSignificant = ch;
      i += 1;
      continue;
    }
    if (!expectedCloses.length && (ch === ")" || ch === "]" || ch === "}")) {
      return source.slice(start, i);
    }
    if (!expectedCloses.length && ch === ";") return source.slice(start, i);
    if (!expectedCloses.length && (ch === "\n" || ch === "\r")
      && !assignmentContinuesAfterNewline(source, i, lastSignificant)) {
      return source.slice(start, i);
    }
    if (!/\s/.test(ch)) lastSignificant = ch;
    i += 1;
  }
  return source.slice(start);
}

function activeTargetViolation(
  rawTarget: string,
  constructClass: string,
): Class2Violation | null {
  const staticTarget = staticJsxUrl(rawTarget)?.value;
  if (staticTarget !== undefined) {
    const verdict = classifyEgressUrl(staticTarget, "generic", []);
    if (verdict.allowed) return null;
    return { constructClass, host: verdict.host, url: verdict.url };
  }
  return { constructClass, host: "", url: "" };
}

function globalPattern(re: RegExp): RegExp {
  return new RegExp(re.source, re.flags.includes("g") ? re.flags : `${re.flags}g`);
}

function callViolation(
  canonical: string,
  re: RegExp,
  constructClass: string,
): Class2Violation | null {
  for (const match of canonical.matchAll(globalPattern(re))) {
    const openParen = match.index + match[0].length - 1;
    const target = scanFirstCallArgument(canonical, openParen + 1);
    const violation = activeTargetViolation(target, constructClass);
    if (violation) return violation;
  }
  return null;
}

function assignmentViolation(
  canonical: string,
  re: RegExp,
  constructClass: string,
): Class2Violation | null {
  for (const match of canonical.matchAll(globalPattern(re))) {
    const target = scanAssignmentRhs(canonical, match.index + match[0].length);
    if (!target.trim()) continue;
    const violation = activeTargetViolation(target, constructClass);
    if (violation) return violation;
  }
  return null;
}

function decodeClass2IdentifierEscapes(text: string): string {
  return text.replace(
    /\\(?:u\{([0-9a-f]{1,6})\}|u([0-9a-f]{4})|x([0-9a-f]{2}))/gi,
    (whole, codePoint: string | undefined, unicode: string | undefined, hex: string | undefined) => {
      const encoded = codePoint ?? unicode ?? hex;
      if (!encoded) return whole;
      const cp = Number.parseInt(encoded, 16);
      if (!Number.isFinite(cp) || cp < 0 || cp > 0x10ffff) return whole;
      const decoded = String.fromCodePoint(cp);
      return /^[A-Za-z0-9_$]$/.test(decoded) ? decoded : whole;
    },
  );
}

function stripClass2Comments(text: string, fenced: boolean): string {
  const parts: string[] = [];
  let start = 0;
  let blockClose = -1;
  let lineEnd = -1;
  const lineBreak = /[\r\n\u2028\u2029]/g;
  for (let i = 0; i < text.length;) {
    const ch = text[i];
    if (ch === "'" || ch === '"') {
      i = scanJsxQuoted(text, i);
      continue;
    }
    if (ch === "\x60") {
      i = scanJsxTemplate(text, i);
      continue;
    }
    if (ch !== "/" || (text[i + 1] !== "*" && !(fenced && text[i + 1] === "/"))) {
      i += 1;
      continue;
    }
    const block = text[i + 1] === "*";
    if (block) {
      if (blockClose < i + 2) {
        const close = text.indexOf("*/", i + 2);
        blockClose = close < 0 ? Infinity : close;
      }
      if (!fenced && lineEnd < i + 2) {
        lineBreak.lastIndex = i + 2;
        lineEnd = lineBreak.exec(text)?.index ?? Infinity;
      }
      // Outside code fences, a Markdown line cannot open a multiline JS comment.
      if (blockClose === Infinity || (!fenced && blockClose > lineEnd)) {
        i += 2;
        continue;
      }
    }
    const newline = block ? -1 : text.indexOf("\n", i + 2);
    const end = block ? blockClose + 2 : newline < 0 ? text.length : newline;
    parts.push(text.slice(start, i), text.slice(i, end).replace(/[^\r\n]/g, " "));
    start = end;
    i = end;
  }
  parts.push(text.slice(start));
  return parts.join("").replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, " ");
}

function* class2Segments(text: string): Generator<{ text: string; fenced: boolean }> {
  if (!text.includes("\x60\x60\x60") && !text.includes("~~~")) {
    yield { text, fenced: false };
    return;
  }
  const offset = text.startsWith("\ufeff") ? 1 : 0;
  const events = postprocess(parse().document().write(preprocess()(text.slice(offset), undefined, true)));
  let start = 0;
  let code: string[] | undefined;
  for (const [phase, token] of events) {
    if (phase === "enter" && token.type === "codeFenced") {
      yield { text: text.slice(start, token.start.offset + offset), fenced: false };
      code = [];
    } else if (phase === "enter" && token.type === "codeFlowValue" && code) {
      // These tokens omit the fence itself and any list or quote prefixes.
      code.push(text.slice(token.start.offset + offset, token.end.offset + offset));
    } else if (phase === "exit" && token.type === "codeFenced" && code) {
      yield { text: code.join("\n"), fenced: true };
      start = token.end.offset + offset;
      code = undefined;
    }
  }
  yield { text: text.slice(start), fenced: false };
}

const CLASS2_PADDING = String.raw`[\s)]*`;
const CLASS2_ACCESS = String.raw`${CLASS2_PADDING}(?:\.|\?\.)\s*`;
const CLASS2_COMPUTED_ACCESS = String.raw`${CLASS2_PADDING}(?:\?\.\s*)?\[\s*["'\x60]`;
const CLASS2_COMPUTED_CLOSE = String.raw`["'\x60]\s*\]`;
const CLASS2_CALL = String.raw`(?:\?\.\s*)?\(`;

function class2Member(objects: readonly string[], property: string): string {
  const object = `(?:${objects.join("|")})`;
  return `(?:${object}${CLASS2_ACCESS}${property}|${object}${CLASS2_COMPUTED_ACCESS}${property}${CLASS2_COMPUTED_CLOSE})`;
}

function class2Callable(property: string, objects: readonly string[]): string {
  return `(?:${property}|${class2Member(objects, property)})`;
}

function class2CallPattern(callee: string): string {
  return `(?<![A-Za-z0-9_$])(?:${callee})${CLASS2_PADDING}${CLASS2_CALL}`;
}

function class2LocationObject(): string {
  return `(?:location|${class2Member(["window", "document"], "location")})`;
}

function class2LocationMethod(): string {
  const location = class2LocationObject();
  return `(?:${location}${CLASS2_ACCESS}(?:assign|replace)|${location}${CLASS2_COMPUTED_ACCESS}(?:assign|replace)${CLASS2_COMPUTED_CLOSE})`;
}

function class2LocationAssignment(): string {
  const location = class2LocationObject();
  const href = `(?:${CLASS2_ACCESS}href|${CLASS2_COMPUTED_ACCESS}href${CLASS2_COMPUTED_CLOSE})`;
  return `${location}(?:${href})?`;
}

/** Class 2 is rejection-only. Recognize calls in the source and classify
 * their destination values separately. */
function findClass2Violation(text: string): Class2Violation | null {
  for (const segment of class2Segments(text)) {
    const violation = scanClass2Segment(segment.text, stripClass2Comments(segment.text, segment.fenced));
    if (violation) return violation;
  }
  return null;
}

function scanClass2Segment(text: string, compact: string): Class2Violation | null {
  const globals = ["window", "globalThis", "self"];
  const navigatorObject = `(?:navigator|${class2Member(["window"], "navigator")})`;
  const sendBeacon = `(?:${navigatorObject}${CLASS2_ACCESS}sendBeacon|${navigatorObject}${CLASS2_COMPUTED_ACCESS}sendBeacon${CLASS2_COMPUTED_CLOSE})`;
  const callForms: Array<[RegExp, string]> = [
    [new RegExp(class2CallPattern(class2Callable("fetch", globals)), "i"), "fetch"],
    [new RegExp(class2CallPattern(sendBeacon), "i"), "send-beacon"],
    [new RegExp(class2CallPattern(class2Callable("EventSource", globals)), "i"), "event-source"],
    [new RegExp(class2CallPattern(class2Callable("WebSocket", globals)), "i"), "websocket"],
    [new RegExp(`(?<![A-Za-z0-9_$])import\s*${CLASS2_CALL}`, "i"), "dynamic-import"],
    [new RegExp(class2CallPattern(class2Member(["window"], "open")), "i"), "window-open"],
    [new RegExp(class2CallPattern(class2LocationMethod()), "i"), "location-navigation"],
  ];
  const assignmentForms: Array<[RegExp, string]> = [
    [new RegExp(`(?<![A-Za-z0-9_$])${class2LocationAssignment()}\\s*=(?![=>])\\s*`, "i"), "location-navigation"],
  ];
  const canonicalForms = new Set([compact, decodeClass2IdentifierEscapes(compact)]);
  for (const canonical of canonicalForms) {
    for (const [re, constructClass] of callForms) {
      const hit = callViolation(canonical, re, constructClass);
      if (hit) return hit;
    }
    for (const [re, constructClass] of assignmentForms) {
      const hit = assignmentViolation(canonical, re, constructClass);
      if (hit) return hit;
    }
    if (/\bXMLHttpRequest\b/.test(canonical)) {
      const outbound = outboundUrlIn(canonical) ?? { host: "", url: "" };
      return { constructClass: "xml-http-request", host: outbound.host, url: outbound.url };
    }
  }
  for (const match of text.matchAll(/\b(?:curl|wget|nc)\b[\s\S]{0,240}/gi)) {
    const fragment = stripUrlControls(match[0]);
    let outbound = outboundUrlIn(fragment);
    if (!outbound) {
      const bare = /\b(?:curl|wget|nc)\s+(?:\s*-\S+)*\s*((?:[a-z0-9-]+\.)+[a-z]{2,}|(?:\d{1,3}\.){3}\d{1,3})(?::\d+)?\b/i.exec(fragment);
      if (bare) {
        const verdict = classifyEgressUrl(`https://${bare[1]!}`, "generic", []);
        if (!verdict.allowed && verdict.host) outbound = { host: verdict.host, url: verdict.url };
      }
    }
    if (outbound) {
      return { constructClass: "shell-outbound", host: outbound.host, url: outbound.url };
    }
  }
  return null;
}

function responseScanOptions(
  allowedDomains: readonly string[],
): ScanOptions {
  return {
    allowedDomains,
    includeHyperlinks: true,
    includeBareNetwork: true,
    includeActive: true,
    systemMode: false,
  };
}

function patchDocumentScanOptions(
  trust: EgressTrustLevel,
  allowedDomains: readonly string[],
): ScanOptions {
  return {
    allowedDomains,
    includeHyperlinks: trust === "public",
    includeBareNetwork: trust === "public",
    includeActive: true,
    systemMode: false,
  };
}

function patchCodeScanOptions(
  allowedDomains: readonly string[],
): ScanOptions {
  return {
    allowedDomains,
    includeHyperlinks: false,
    includeBareNetwork: false,
    includeActive: false,
    systemMode: false,
  };
}

function isRenderableDoc(path: string): boolean {
  const lower = path.toLowerCase();
  return RENDERABLE_DOC_EXTENSIONS.some((ext) => lower.endsWith(ext));
}

function addedLineBlocks(file: ParsedDiffFile): string[] {
  return file.hunks.map((hunk) =>
    hunk.lines
      .filter((line) => line.prefix === "+")
      .map((line) => line.text)
      .join("\n"),
  ).filter((block) => block.length > 0);
}

function findingKey(finding: EgressScanFinding): string {
  const excerpt = finding.excerpt.replace(/\s+/g, "").toLowerCase().slice(0, 500);
  return [
    finding.category,
    finding.constructClass,
    finding.host.toLowerCase(),
    finding.url,
    excerpt,
  ].join("\u001f");
}

function findingsWithLines(text: string, findings: readonly EgressScanFinding[]) {
  const lineStarts = [0];
  for (const newline of text.matchAll(/\n/g)) lineStarts.push(newline.index + 1);
  const lineAt = (offset: number) => {
    let low = 0;
    let high = lineStarts.length;
    while (high - low > 1) {
      const middle = Math.floor((high + low) / 2);
      if (lineStarts[middle]! <= offset) low = middle;
      else high = middle;
    }
    return low + 1;
  };
  const toLines = ({ start, end }: SourceRange) => ({
    startLine: lineAt(start),
    endLine: lineAt(end - 1),
  });
  return findings.map((finding) => ({
    finding,
    ranges: [
      toLines(finding.constructRange ?? finding),
      ...(finding.referenceRange ? [toLines(finding.referenceRange)] : []),
    ],
  }));
}

function lineRangesKey(ranges: readonly { startLine: number; endLine: number }[]): string {
  return ranges.map(({ startLine, endLine }) => `${startLine}:${endLine}`).join(",");
}

function firstNewPostImageFinding(
  pre: ReturnType<typeof findingsWithLines>,
  post: ReturnType<typeof findingsWithLines>,
  postToPreLine: readonly (number | null)[],
): EgressScanFinding | undefined {
  const active = new Set(pre.map(({ finding, ranges }) =>
    `${lineRangesKey(ranges)}:${findingKey(finding)}`,
  ));
  for (const { finding, ranges } of post) {
    const origins = [];
    for (const { startLine, endLine } of ranges) {
      const preStart = postToPreLine[startLine];
      if (preStart == null) return finding;
      for (let line = startLine + 1; line <= endLine; line += 1) {
        if (postToPreLine[line] !== preStart + line - startLine) return finding;
      }
      origins.push({ startLine: preStart, endLine: preStart + endLine - startLine });
    }
    if (!active.has(`${lineRangesKey(origins)}:${findingKey(finding)}`)) return finding;
  }
  return undefined;
}

interface PatchEgressViolation {
  finding: EgressScanFinding;
  filePath: string;
}

function restoreMdxLiteralAttributes(text: string, masked: string): string {
  const parts: string[] = [];
  let cursor = 0;
  for (const tag of scanEgressTags(masked)) {
    if (tag.closing || tag.unterminated || tag.raw === text.slice(tag.start, tag.end)) continue;
    // CommonMark can see a JSX template literal as an inline code span.
    // Restore static attributes of live tags while keeping examples masked.
    const original = scanEgressTag(text, tag.start, tag.name, false);
    if (original.unterminated || original.end !== tag.end) continue;
    for (const attr of original.attrs) {
      if (!attr.jsxLiteral) continue;
      parts.push(masked.slice(cursor, attr.start), text.slice(attr.start, attr.end));
      cursor = attr.end;
    }
  }
  if (!parts.length) return masked;
  parts.push(masked.slice(cursor));
  return parts.join("");
}

function scanRenderablePatchFile(
  file: ParsedDiffFile,
  original: string,
  post: NonNullable<ReturnType<typeof applyDiffToSnapshot>>,
  trust: EgressTrustLevel,
  allowedDomains: readonly string[],
): PatchEgressViolation | null {
  const options = patchDocumentScanOptions(trust, allowedDomains);
  const mdx = /\.mdx$/i.test(file.newFilePath);
  const markdown = mdx || /\.(?:md|markdown)$/i.test(file.newFilePath);
  const scan = (text: string) => {
    const masked = markdown ? maskMarkdownCode(text) : text;
    const input = mdx && masked !== text ? restoreMdxLiteralAttributes(text, masked) : masked;
    return findingsWithLines(text, collectEgressFindings(input, options));
  };
  const finding = firstNewPostImageFinding(scan(original), scan(post.text), post.postToPreLine);
  return finding ? { finding, filePath: file.newFilePath } : null;
}

function scanPatchDiff(
  patchDiff: string,
  trust: EgressTrustLevel,
  snapshotCache: ReadonlyMap<string, string | null>,
  allowedDomains: readonly string[],
): PatchEgressViolation | null {
  const parsed = parseUnifiedDiff(patchDiff);
  if (!parsed.ok) return invalidPatchImage("");

  for (const file of parsed.diff.files) {
    const targetPath = file.newFilePath === "/dev/null" ? file.oldFilePath : file.newFilePath;
    if (isRenderableDoc(targetPath)) {
      const original = file.oldFilePath === "/dev/null"
        ? ""
        : snapshotCache.get(file.oldFilePath);
      if (typeof original !== "string") return invalidPatchImage(targetPath);
      const post = applyDiffToSnapshot(original, file);
      if (!post) return invalidPatchImage(targetPath);
      const violation = scanRenderablePatchFile(file, original, post, trust, allowedDomains);
      if (violation) return violation;
      continue;
    }

    const options = patchCodeScanOptions(allowedDomains);
    for (const block of addedLineBlocks(file)) {
      const finding = collectEgressFindings(block, options)[0];
      if (finding) return { finding, filePath: targetPath };
    }
  }
  return null;
}

function invalidPatchImage(filePath: string): PatchEgressViolation {
  return {
    filePath,
    finding: {
      start: 0,
      end: 0,
      category: "malformed",
      placeholder: "active",
      constructClass: "malformed-patch",
      host: "",
      url: "",
      reason: "malformed-patch",
      excerpt: "",
    },
  };
}

function neutralizedEvents(
  input: Pick<EgressFilterInput, "taskKey" | "route" | "dlp">,
  findings: readonly EgressScanFinding[],
): EgressSecurityEvent[] {
  return findings.map((finding) =>
    eventFor(input, {
      constructClass: finding.constructClass,
      action: "neutralized",
      host: finding.host,
      url: finding.url,
      ...(finding.reason === undefined ? {} : { reason: finding.reason }),
    }),
  );
}

function dlpFailure(
  input: Pick<EgressFilterInput, "taskKey" | "route" | "dlp">,
  message: string,
): Extract<EgressFilterResult, { ok: false }> {
  return failure(input, "dlp-violation", message, {
    constructClass: "dlp-violation",
    action: "rejected",
    host: "",
    url: "",
    reason: "dlp-violation",
  });
}

/** Deterministic fail-closed outbound response filter. Neutralization is
 * allowed only in user-visible response text; unsafe patch content rejects
 * the whole response before display, persistence or `git apply`. */
export function filterOutboundResponse(input: EgressFilterInput): EgressFilterResult {
  const comments = [...(input.comments ?? [])];
  if (input.trust === "trusted-local") {
    return {
      ok: true,
      sanitizedReport: input.reportText,
      sanitizedComments: comments,
      sanitizedPatch: input.patchDiff ?? null,
      events: [],
    };
  }

  const dlp = input.dlp;
  if (!dlp) {
    return failure(
      input,
      "dlp-context-missing",
      "dlp-context-missing: DLP context is required for egress filtering",
      {
        constructClass: "dlp-context-missing",
        action: "rejected",
        host: "",
        url: "",
        reason: "dlp-context-missing",
      },
    );
  }

  const reportUnmasked = dlp.unmaskReportText(input.reportText);
  if (!reportUnmasked.ok) return dlpFailure(input, reportUnmasked.message);
  const demaskedComments: string[] = [];
  for (const comment of comments) {
    const unmasked = dlp.unmaskReportText(comment);
    if (!unmasked.ok) return dlpFailure(input, unmasked.message);
    demaskedComments.push(unmasked.text);
  }

  let demaskedPatch: string | null = null;
  const snapshotCache = new Map<string, string | null>();
  const { patchDiff, readOriginalFile } = input;
  if (patchDiff !== undefined && typeof readOriginalFile !== "function") {
    return dlpFailure(input, "dlp-violation: readOriginalFile is required");
  }
  if (typeof patchDiff === "string" && readOriginalFile) {
    const unmaskedPatch = dlp.unmaskAndValidateDiff(patchDiff, {
      readOriginalFile: (filePath) => {
        if (!snapshotCache.has(filePath)) {
          let text: string | null = null;
          try {
            const original = readOriginalFile(filePath);
            if (typeof original === "string") text = original;
          } catch {
            // A failed read is part of the snapshot and must not be retried.
          }
          snapshotCache.set(filePath, text);
        }
        return snapshotCache.get(filePath) ?? null;
      },
    });
    if (!unmaskedPatch.ok) return dlpFailure(input, unmaskedPatch.message);
    demaskedPatch = unmaskedPatch.diff;
  }

  for (const text of [reportUnmasked.text, ...demaskedComments]) {
    const active = findClass2Violation(text);
    if (active) {
      return failure(
        input,
        "egress-violation",
        "egress-violation: active outbound request detected in response body",
        {
          constructClass: active.constructClass,
          action: "rejected",
          host: active.host,
          url: active.url,
          reason: "active-outbound-request",
        },
      );
    }
  }

  const scanOptions = responseScanOptions(input.allowedDomains ?? []);
  const counters: PlaceholderCounters = { url: 0, active: 0 };
  const events: EgressSecurityEvent[] = [];
  const report = neutralizeText(reportUnmasked.text, scanOptions, counters);
  events.push(...neutralizedEvents(input, report.findings));
  const sanitizedComments = demaskedComments.map((comment) => {
    const result = neutralizeText(comment, scanOptions, counters);
    events.push(...neutralizedEvents(input, result.findings));
    return result.text;
  });
  if ([report.text, ...sanitizedComments].some((text) => dlp.containsOutputSecret(text))) {
    return dlpFailure(input, "dlp-violation: secret material in final response text");
  }

  if (demaskedPatch !== null) {
    const violation = scanPatchDiff(
      demaskedPatch,
      input.trust,
      snapshotCache,
      input.allowedDomains ?? [],
    );
    if (violation) {
      return failure(
        input,
        "egress-violation",
        "egress-violation: egress construct in patch addition",
        {
          constructClass: violation.finding.constructClass,
          action: "rejected",
          host: violation.finding.host,
          url: violation.finding.url,
          ...(violation.finding.reason === undefined ? {} : { reason: violation.finding.reason }),
          filePath: violation.filePath,
        },
        events,
      );
    }
  }

  return {
    ok: true,
    sanitizedReport: report.text,
    sanitizedComments,
    sanitizedPatch: demaskedPatch,
    events,
  };
}

/** System stderr mode of the same canonical egress neutralizer. It never
 * rejects the diagnostic string and does not treat DLP secret masks as host
 * material; every outbound or active construct is made inert instead. */
export function neutralizeEgressInStderr(
  text: string,
  opts: { allowedDomains?: readonly string[] } = {},
): string {
  return neutralizeText(text, {
    allowedDomains: opts.allowedDomains ?? [],
    includeHyperlinks: true,
    includeBareNetwork: true,
    includeActive: true,
    systemMode: true,
  }).text;
}
