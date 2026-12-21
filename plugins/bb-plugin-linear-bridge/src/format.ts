import type { Settings } from "./settings.ts";

export const startMarker = "<!-- bb-linear-bridge:start -->";
export const endMarker = "<!-- bb-linear-bridge:end -->";
const hidden = "[скрыто]";
const codePlaceholder = "[код — в треде]";
const clipSuffix = "…(усечено, полностью в треде)";
const identifier = String.raw`[\p{L}\p{N}_-]+`;
const whitespace = "\\s\\p{White_Space}\\u200B";
const gap = "(?:(?![\\r\\n])[" + whitespace + "])";
const quoteDelimiter = String.raw`(?:\\{1,3}")|["']`;
const fieldStart = new RegExp(String.raw`(?<![\p{L}\p{N}_-])(?:` +
  String.raw`^[ \t]*ENV[ \t]+(?<docker>${identifier})[ \t]+(?![ \t=:])|` +
  String.raw`set[ \t]+"(?<cmd>${identifier})[ \t]*=|(?<short>-p)${gap}*=|` +
  String.raw`(?:-{1,2}(?=${quoteDelimiter}))?(?<quote>(?:${quoteDelimiter})?)-{0,2}(?<field>${identifier})\k<quote>${gap}*(?:=|:(?!//))|` +
  String.raw`(?<flag>--${identifier}|-p)${gap}+(?![${whitespace}:=]))`, "gimu");
const secretHeader = /^(?:proxy[-_]?authorization|authorization|set[-_]?cookie|cookie)$/i;
const legacySecret = /^(?:bearer|(?:access|refresh|auth|session)token|clientsecret|privatekey)$/i;
const secretSegment = /(?:^|[_-])(?:api[_-]+key|apikey|token|secret|password|passwd|private[_-]+key|access[_-]+key|client[_-]+secret|auth)(?=$|[_-])/i;
const bareValue = "[^" + whitespace + ",;&]+";
const bearer = new RegExp("(\\bBearer" + gap + "+)" + bareValue, "giu");
const uriPassword = /(\b[a-z][a-z0-9+.-]*:\/\/[^\s/:@<>"'\x60]*:)[^\s/@<>"'\x60]+(?=@)/gi;
const httpPassword = new RegExp(
  String.raw`((?<![\p{L}\p{N}_-])(?:-u|--user)(?:${gap}*=${gap}*|${gap}+))` +
  String.raw`("[^${whitespace}":]*:[^"\r\n]*"|'[^${whitespace}':]*:[^'\r\n]*'|` +
  String.raw`[^${whitespace}"':]*:(?:"(?:\\[^\n]|[^"\\\n])*"|'(?:\\[^\n]|[^'\\\n])*'|[^${whitespace}",;&']+))`, "gu");
const knownToken = new RegExp([
  "lin_(?:api|oauth)_[A-Za-z0-9_-]+",
  "sk-[A-Za-z0-9_-]{16,}",
  "gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]+",
  "xox[abposr]-[A-Za-z0-9-]+",
  "AKIA[0-9A-Z]{16}",
  "glpat-[A-Za-z0-9_-]+",
  String.raw`eyJ[A-Za-z0-9_-]*\.eyJ[A-Za-z0-9_-]*\.[A-Za-z0-9_-]+`,
].join("|"), "g");

function hasSecretSegment(name: string) {
  if (legacySecret.test(name) || secretSegment.test(name)) return true;
  const words = name.replace(/(\p{Lu})(\p{Lu}\p{Ll})/gu, "$1_$2")
    .replace(/([\p{Ll}\p{N}])(\p{Lu})/gu, "$1_$2");
  return secretSegment.test(words);
}

function quotedEnd(text: string, start: number, quote: string) {
  for (let index = start + 1; index < text.length; index++) {
    if (text[index] === quote) return index + 1;
    if (text[index] === "\\") index++;
  }
  return text.length;
}

function blockScalarEnd(text: string, field: number, start: number) {
  const marker = /[|>](?:[1-9][+-]?|[+-][1-9]?)?[ \t]*(?:#[^\r\n]*)?(?=\r?\n|$)/y;
  marker.lastIndex = start;
  if (!marker.test(text)) return null;

  const lineStart = text.lastIndexOf("\n", field - 1) + 1;
  const indent = /^[ \t]*(?:-[ \t]+)?/.exec(text.slice(lineStart, field))![0].length;
  const lines = /\r?\n([ \t]*)([^\r\n]*)/y;
  lines.lastIndex = marker.lastIndex;
  let end = marker.lastIndex;
  for (let next; (next = lines.exec(text));) {
    if (next[2] && next[1].length <= indent) break;
    end = lines.lastIndex;
  }
  return end;
}

function redactFields(text: string) {
  const fields = new RegExp(fieldStart);
  const space = new RegExp("[" + whitespace + "]*", "uy");
  const followingKey = new RegExp(fieldStart, "imuy");
  const lineSpace = new RegExp(gap + "*", "uy");
  const line = /[^\r\n]*/y;
  const cmdValue = /[^"\r\n]*/y;
  const valueQuote = new RegExp(quoteDelimiter, "y");
  const escapedQuotes = /\\+"/g;
  const jsonTail = new RegExp(String.raw`\s*(?:[}\]]|,\s*(?:${quoteDelimiter})[^\r\n]*?\s*:)`, "uy");
  const token = new RegExp("(?:(?:Bearer|Basic)" + gap + "+)?[^" + whitespace + ",;&}\\]]+", "iuy");
  const chunks: string[] = [];
  let from = 0;
  let field: RegExpExecArray | null;
  while ((field = fields.exec(text))) {
    const { docker, cmd, field: key, short, flag, quote } = field.groups!;
    const name = docker ?? cmd ?? key ?? (short || flag === "-p" ? "password" : flag);
    const header = secretHeader.test(name);
    if (!header && !hasSecretSegment(name)) continue;

    const separatorEnd = fields.lastIndex;
    const jsonField = quote && text[separatorEnd - 1] === ":";
    const valueGap = header && !jsonField || docker || cmd || flag ? lineSpace : space;
    valueGap.lastIndex = separatorEnd;
    valueGap.exec(text);
    const start = valueGap.lastIndex;
    if (start === text.length || flag && text[start] === "-") continue;
    if (!cmd && !docker && text.startsWith(hidden, start)) {
      jsonTail.lastIndex = start + hidden.length;
      if (flag || !header || jsonField && jsonTail.test(text)) {
        fields.lastIndex = start + hidden.length;
        continue;
      }
    }
    if (!cmd && !docker && !flag) {
      // A mapping or object introduces more fields. Scan its members independently.
      if (text[start] === "{" || /^\[\s*[{\[]/.test(text.slice(start))) continue;
      if (!header && text.startsWith(codePlaceholder, start)) continue;
      if (/[\r\n]/.test(text.slice(separatorEnd, start))) {
        if (header && text[start] !== '"' && text[start] !== "'") continue;
        followingKey.lastIndex = start;
        if (followingKey.test(text)) continue;
      }
    }

    let end = start;
    const scalarEnd = !cmd && !docker && !flag ? blockScalarEnd(text, field.index, start) : null;
    if (cmd || docker) {
      const value = cmd ? cmdValue : line;
      value.lastIndex = start;
      value.exec(text);
      end = value.lastIndex;
    } else if (scalarEnd !== null) {
      end = scalarEnd;
    } else {
      valueQuote.lastIndex = start;
      const delimiter = valueQuote.exec(text)?.[0];
      if (delimiter?.length === 1) {
        end = quotedEnd(text, start, delimiter);
      } else if (delimiter) {
        escapedQuotes.lastIndex = valueQuote.lastIndex;
        let closing;
        while ((closing = escapedQuotes.exec(text)) && closing[0] !== delimiter) { /* nested escape */ }
        end = closing ? escapedQuotes.lastIndex : text.length;
      } else if (!header || flag) {
        token.lastIndex = start;
        const value = token.exec(text);
        if (value) {
          // A bare assignment can appear inside a quoted command in JSON or TOML.
          end = token.lastIndex - (/["']$/.test(value[0]) ? 1 : 0);
        }
      }
      jsonTail.lastIndex = end;
      if (header && !flag && !quote?.startsWith("\\") && !(quote && delimiter && jsonTail.test(text))) {
        line.lastIndex = end;
        line.exec(text);
        end = line.lastIndex;
      }
    }
    if (end === start) continue;
    chunks.push(text.slice(from, start), hidden);
    from = fields.lastIndex = end;
  }
  chunks.push(text.slice(from));
  return chunks.join("");
}

function normalizeNewlines(text: string) {
  return text.replace(/\r\n?/g, "\n");
}

// A replacement can expose an adjacent field or fence. Reduce the remaining
// source text in the same call so a later outbox pass cannot change the result.
function untilStable(text: string, clean: (text: string) => string) {
  for (;;) {
    const next = clean(text);
    if (next === text) return text;
    text = next;
  }
}

export function redactSecrets(text: string, key = "") {
  return untilStable(normalizeNewlines(text), value => {
    // Mask whole PEM blocks before a header or parameter match can consume the opening marker.
    const parameters = redactFields(value
      .replace(/-----BEGIN ([A-Z0-9][A-Z0-9 -]*)-----[\s\S]*?-----END \1-----/g, hidden)
      .replace(uriPassword, "$1" + hidden)
      .replace(httpPassword, (_match, flag: string, credentials: string) => {
        const quote = /^["']/.test(credentials) ? credentials[0] : "";
        return flag + credentials.slice(0, credentials.indexOf(":") + 1) + hidden + quote;
      }));
    // The mask is an output token, even when the configured key is part of it.
    const masked = key && parameters.includes(key)
      ? parameters.split(hidden).map(part => part.replaceAll(key, hidden)).join(hidden)
      : parameters;
    return masked
      .replace(bearer, "$1" + hidden)
      .replace(knownToken, hidden);
  });
}

export function stripMarkdownCode(text: string) {
  return untilStable(normalizeNewlines(text), stripCodePass);
}

function stripCodePass(text: string) {
  const name = new RegExp(`^(${identifier})(?:[ \\t]*[:=])?$`, "u");
  const inline = (value: string) => value.replace(/(?<![\\`])(`+)(?!`)([\s\S]*?)(?<!`)\1(?!`)/g,
    (_match, _ticks: string, content: string) => {
      const key = content.trim();
      const field = name.exec(key)?.[1];
      return field && (secretHeader.test(field) || hasSecretSegment(field) || field === "-p") ? key : codePlaceholder;
    });
  const fence = /^[ \t]*(?:>[ \t]*)*(?:(?:[-+*]|[0-9]{1,9}[.)])[ \t]+)?(`{3,}(?!`)[^`\r\n]*|~{3,}(?!~)[^\r\n]*)(?=\r?$)/gm;
  const chunks: string[] = [];
  let from = 0;
  let opening: RegExpExecArray | null;
  while ((opening = fence.exec(text))) {
    const run = /^[`~]+/.exec(opening[1])![0];
    const closing = new RegExp(`^ {0,3}${run[0]}{${run.length},}[ \\t]*(?=\\r?$)`, "gm");
    closing.lastIndex = fence.lastIndex + 1;
    const end = closing.exec(text);
    chunks.push(inline(text.slice(from, opening.index)), codePlaceholder);
    from = fence.lastIndex = end ? closing.lastIndex : text.length;
  }
  chunks.push(inline(text.slice(from)));
  return chunks.join("");
}

type CleanupSettings = Pick<Settings, "stripCode" | "apiKey">;

export function cleanExcerpt(text: string, config: CleanupSettings) {
  if (!config.stripCode || !/[`~]/.test(text)) return redactSecrets(text, config.apiKey);
  return untilStable(text, value => redactSecrets(stripMarkdownCode(value), config.apiKey));
}

function cleanStoredText(text: string, config: CleanupSettings) {
  const suffix = text.endsWith(clipSuffix) ? clipSuffix : text.endsWith("…") ? "…" : "";
  const excerpt = suffix ? text.slice(0, -suffix.length) : text;
  // An older formatter may have clipped the closing inline delimiter.
  const complete = config.stripCode && suffix
    ? stripMarkdownCode(excerpt).replace(/(?<![\\`])`[\s\S]*$/, codePlaceholder)
    : excerpt;
  return cleanExcerpt(complete, config) + suffix;
}

export function cleanStoredTitle(title: string, config: Settings) {
  return untilStable(title, value => clip(cleanStoredText(value, config), 255, "…", false));
}

export function cleanStoredBrief(brief: string, config: Settings) {
  return untilStable(brief, value => clip(cleanStoredText(value, config), config.briefMaxChars));
}

function cleanStoredLink(text: string, config: Settings) {
  const link = /^\[([^\r\n]*)\]\(<(https?:\/\/[^\s>]+)>\)$/.exec(text);
  if (link) {
    const title = cleanStoredTitle(link[1].replace(/\\([\[\]\\])/g, "$1"), config);
    return `[${escapeLinkTitle(title)}](<${redactSecrets(link[2], config.apiKey)}>)`;
  }
  return /^`bb thread show [^\r\n`]+`$/.test(text) ? redactSecrets(text, config.apiKey) : cleanStoredText(text, config);
}

// Keep generated formatting intact and clean the excerpt before merging with the owner's text.
export function cleanStoredDescription(description: string, config: Settings) {
  return normalizeNewlines(description)
    .replace(/^(\*\*Тред BB:\*\* )([^\r\n]*)$/m,
      (_match, label: string, link: string) => label + cleanStoredLink(link, config))
    .replace(/^(\*\*Проект BB:\*\* )([^\r\n]*)$/m,
      (_match, label: string, project: string) => label + cleanStoredText(project, config))
    .replace(/^(\*\*Окружение:\*\* )([^\r\n]*)$/m,
      (_match, label: string, environment: string) => label + redactSecrets(environment, config.apiKey))
    .replace(/(\n\n)((?:>[^\r\n]*\r?\n)+)(?=\r?\n_Задачу ведёт)/,
      (_match, separator: string, quote: string) => {
        const excerpt = quote.replace(/^> ?/gm, "").slice(0, -1);
        const clean = cleanStoredBrief(excerpt, config).split("\n").map(line => "> " + line).join("\n");
        return separator + clean + "\n";
      });
}

const commentSignature = "\n\n— bb-linear-bridge";

export function cleanStoredComment(body: string, config: Settings) {
  body = normalizeNewlines(body);
  if (!body.endsWith(commentSignature)) return clip(cleanStoredText(body, config), config.commentMaxChars);
  const content = body.slice(0, -commentSignature.length);
  const footer = /\n\n(`bb thread show [^\r\n`]+`|\[[^\r\n]+\]\(<https?:\/\/[^\s>]+>\))$/.exec(content);
  const link = footer ? cleanStoredLink(footer[1], config) : "";
  const text = footer ? content.slice(0, footer.index) : content;
  const separator = text.indexOf("\n\n");
  const title = cleanStoredText(separator < 0 ? text : text.slice(0, separator), config);
  const excerpt = separator < 0 ? "" : text.slice(separator + 2);
  const lines = excerpt.split("\n");
  const quoted = lines.every(line => line.startsWith(">"));
  const clean = quoted
    ? cleanStoredText(excerpt.replace(/^> ?/gm, ""), config).split("\n").map(line => "> " + line).join("\n")
    : cleanStoredText(excerpt, config);
  return formatComment(title, clean, link, config.commentMaxChars);
}

export function clip(text: string, max: number, suffix = clipSuffix, line = true) {
  const chars = Array.from(text);
  if (chars.length <= max) return text;
  const prefix = chars.slice(0, Math.max(0, max - suffix.length)).join("");
  const newline = line ? prefix.lastIndexOf("\n") : -1;
  return (newline > 0 ? prefix.slice(0, newline) : prefix) + suffix.slice(0, max);
}

export function descriptionBlock(text: string) {
  let from = -1;
  for (const marker of text.matchAll(/<!-- bb-linear-bridge:(?:start|end) -->/g)) {
    if (marker[0] === startMarker) from = marker.index!;
    else if (from >= 0) return text.slice(from, marker.index! + endMarker.length);
  }
  return null;
}
export function mergeDescription(text: string, block: string) {
  const old = descriptionBlock(text);
  return old ? text.replace(old, () => block) : [text, block].filter(Boolean).join("\n\n");
}

function escapeLinkTitle(title: string) {
  return title.replace(/[\[\]\\]/g, "\\$&");
}

export function threadLink(base: string, projectId: string, threadId: string, title: string) {
  const href = /^https?:\/\//i.test(base) && !/[\s<>]/.test(base)
    ? `${base.replace(/\/+$/, "")}/projects/${encodeURIComponent(projectId)}/threads/${encodeURIComponent(threadId)}`
    : null;
  return href ? `[${escapeLinkTitle(title)}](<${href}>)` : `\`bb thread show ${threadId}\``;
}

export function formatDescription(link: string, project: string, environment: string, brief: string | null, skip: string) {
  const escapeMarkers = (value: string) => value.replaceAll(/<!-- bb-linear-bridge:(?:start|end) -->/g,
    marker => "&lt;" + marker.slice(1));
  const quote = escapeMarkers(normalizeNewlines(brief ?? "постановка недоступна"))
    .split("\n").map(line => `> ${line}`).join("\n");
  const hint = skip ? ` Начни с \`${escapeMarkers(skip)}\`, чтобы не отправлять.` : "";
  return `${startMarker}
**Тред BB:** ${escapeMarkers(link)}
**Проект BB:** ${escapeMarkers(project)}
**Окружение:** ${escapeMarkers(environment)}

${quote}

_Задачу ведёт bb-linear-bridge. Комментарий владельца уходит в тред.${hint}_
${endMarker}`;
}

export function formatComment(title: string, body: string, link: string, max: number) {
  const signature = commentSignature;
  const linked = link ? `\n\n${link}${signature}` : signature;
  const closing = linked.length < max ? linked : signature;
  if (closing.length >= max) return signature.trim().slice(0, max);
  const fit = (text: string, limit: number, suffix?: string, line?: boolean) => {
    const prefix = text.slice(0, limit);
    const safe = prefix.replace(/[\uD800-\uDBFF]$/, "");
    const length = Array.from(safe).length;
    return clip(text, length, suffix, line);
  };
  const opening = fit(title, max - closing.length, "…", false);
  const remaining = max - opening.length - closing.length - 2;
  const excerpt = remaining > 0 && body ? `\n\n${fit(body, remaining)}` : "";
  return opening + excerpt + closing;
}
