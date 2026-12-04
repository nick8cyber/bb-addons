import { parse, postprocess, preprocess } from "micromark";
import { stripTagsInRanges } from "./zero-leak-egress-canon.js";

type Range = { start: number; end: number };
type Destination = Range & {
  value: string;
  image: boolean;
  definition: boolean;
  constructRange: Range;
  referenceRange?: Range;
};

function markdownEvents(text: string, document: boolean) {
  // The destinations scanner also examines Markdown fragments in source code
  // and diagnostics. Actual document code ranges are masked separately.
  const options = document ? undefined : {
    extensions: [{ disable: { null: ["codeIndented", "codeFenced", "codeText", "htmlFlow", "htmlText"] } }],
  };
  // micromark strips a leading BOM; restore its offset when slicing source.
  const offset = text.startsWith("\ufeff") ? 1 : 0;
  const events = postprocess(parse(options).document().write(preprocess()(text.slice(offset), undefined, true)));
  return { events, offset };
}

export function maskMarkdownCode(text: string): string {
  if (!text.includes("`") && !text.includes("~~~")) return text;
  const ranges: Range[] = [];
  const { events, offset } = markdownEvents(text, true);
  for (const [phase, token] of events) {
    if (phase === "enter" && (token.type === "codeFenced" || token.type === "codeText")) {
      ranges.push({ start: token.start.offset + offset, end: token.end.offset + offset });
    }
  }
  return stripTagsInRanges(text, ranges);
}

function normalizeLabel(label: string): string {
  return label.replace(/[ \t\r\n]+/g, " ").trim().toLowerCase().toUpperCase();
}

export function markdownDestinations(text: string): Destination[] {
  if (!text.includes("[")) return [];
  const destinations: Destination[] = [];
  const definitions: Array<{ label: string; range: Range; constructRange: Range }> = [];
  const references = new Map<string, Array<{ range: Range; image: boolean }>>();
  const links: Array<{ image: boolean; label: string; reference?: string; inline: boolean; range: Range }> = [];
  let definitionLabel = "";
  let definitionRange: Range;

  const valueAt = ({ start, end }: Range) =>
    text.slice(start, end).replace(/\\([!-/:-@[-~])/g, "$1");
  const { events, offset } = markdownEvents(text, false);
  for (const [phase, token] of events) {
    const { type } = token;
    const link = links.at(-1);
    const start = token.start.offset + offset;
    const end = token.end.offset + offset;
    if (phase === "exit") {
      if (type === "image" || type === "link") {
        const closed = links.pop()!;
        if (!closed.inline) {
          const label = closed.reference ?? closed.label;
          const uses = references.get(label) ?? [];
          uses.push({ range: closed.range, image: closed.image });
          references.set(label, uses);
        }
      }
      continue;
    }
    if (type === "image" || type === "link") {
      links.push({ image: type === "image", label: "", inline: false, range: { start, end } });
    } else if (type === "label" && link) {
      link.label = normalizeLabel(text.slice(start + (link.image ? 2 : 1), end - 1));
    } else if (type === "referenceString" && link) {
      link.reference = normalizeLabel(text.slice(start, end));
    } else if (type === "resource" && link) {
      link.inline = true;
    } else if (type === "resourceDestinationString" && link) {
      destinations.push({
        start, end, value: valueAt({ start, end }), image: link.image,
        definition: false, constructRange: link.range,
      });
    } else if (type === "definition") {
      definitionRange = { start, end };
    } else if (type === "definitionLabelString") {
      definitionLabel = normalizeLabel(text.slice(start, end));
    } else if (type === "definitionDestinationString") {
      definitions.push({ label: definitionLabel, range: { start, end }, constructRange: definitionRange! });
    }
  }
  for (const { label, range, constructRange } of definitions) {
    const uses = references.get(label) ?? [undefined];
    for (const use of uses) {
      destinations.push({
        ...range, value: valueAt(range), image: use?.image ?? false,
        definition: true, constructRange, ...(use ? { referenceRange: use.range } : {}),
      });
    }
  }
  return destinations;
}
