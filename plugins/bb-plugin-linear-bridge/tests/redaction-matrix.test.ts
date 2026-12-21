import assert from "node:assert/strict";
import { test } from "node:test";
import { cleanExcerpt, cleanStoredBrief, cleanStoredTitle, descriptionBlock, endMarker, formatDescription, redactSecrets,
  startMarker, stripMarkdownCode } from "../src/format.ts";
import { settings } from "../src/settings.ts";
import { setup } from "./fakes/bb.ts";

const names = ["apiKey", "api_key", "api-key", "X-API-Key", "token", "access_token",
  "secret", "client_secret", "password", "private_key", "Authorization", "Cookie"];
const cases = [(name: string) => name, (name: string) => name.toUpperCase(),
  (name: string) => Array.from(name, (char, index) => index % 2 ? char.toUpperCase() : char.toLowerCase()).join("")];
const quotes = ["", '"', "'"];
const prefixes = ["", "-", "--"];
const separators = ["=", ":", ": ", " = "];
const spaces = ["", " ", "\t", "\u00A0", "\u2009", "\u3000"];
const values = [
  (value: string) => value,
  (value: string) => `"${value}"`,
  (value: string) => `'${value}'`,
  (value: string) => `"head \\"escaped ${value}"`,
  (value: string) => `"head\n${value}"`,
  (value: string) => `'head\n\n${value}'`,
  (value: string) => `Bearer ${value}`,
  (value: string) => `Basic ${value}`,
];
const neighbors = ["&keep=ok", ", keep=yes", " --verbose", "\npublic"];
interface Example {
  input: string;
  canary: string;
  neighbor: string;
  header: boolean;
  sampled: boolean;
  variant: string;
}

// A fixed seed selects one outbox case per name and value form from the same exhaustive matrix.
function* matrix(): Generator<Example> {
  let seed = 0x21bbad13;
  let index = 0;
  const perGroup = cases.length * quotes.length * prefixes.length * separators.length * spaces.length * neighbors.length;
  for (const name of names) for (const [form, value] of values.entries()) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    const sampled = index + seed % perGroup;
    const header = name === "Authorization" || name === "Cookie";
    for (const [casing, spell] of cases.entries()) for (const quote of quotes) for (const prefix of prefixes)
      for (const separator of separators) for (const space of spaces) for (const neighbor of neighbors) {
        const canary = `fixture-canary-${index}`;
        const input = `tool ${prefix}${quote}${spell(name)}${quote}${separator}${space}${value(canary)}${neighbor}`;
        yield { input, canary, neighbor, header, sampled: index === sampled,
          variant: JSON.stringify({ name, casing, quote, prefix, separator, space, form, neighbor }) };
        index++;
      }
  }
}

function problems(example: Example, text: string) {
  const { canary, neighbor, header } = example;
  const publicField = neighbor.trim();
  return [
    text.includes(canary) && "canary retained",
    !text.includes("[скрыто]") && "mask missing",
    text.includes(publicField) !== (!header || neighbor.startsWith("\n")) && "wrong neighbor visibility",
  ].filter(Boolean);
}

const stripCodeConfig = settings({ stripCode: true });
const cleanWithStripCode = (text: string) => cleanExcerpt(text, stripCodeConfig);

test("T8 generated matrix covers 248832 credential combinations", () => {
  let count = 0;
  let failures = 0;
  const examples = new Map<string, string>();
  for (const example of matrix()) {
    count++;
    const masked = redactSecrets(example.input);
    const stripped = cleanWithStripCode(example.input);
    const findings = problems(example, masked);
    if (redactSecrets(masked) !== masked) findings.push("redaction is not idempotent");
    if (cleanWithStripCode(stripped) !== stripped) findings.push("cleanup with stripCode is not idempotent");
    if (findings.length) failures++;
    for (const finding of findings) if (finding && !examples.has(finding)) examples.set(finding, example.variant);
  }
  assert.equal(count, 248832);
  assert.equal(failures, 0, JSON.stringify(Object.fromEntries(examples)));
});

test("T8 96 seeded samples stay masked through SQLite outbox and FakeLinear", async () => {
  let count = 0;
  for (const example of matrix()) {
    if (!example.sampled) continue;
    count++;
    const f = setup({ waitingDebounceSec: 0 });
    const thread = f.bb.add("redaction", { title: example.input });
    f.bb.briefs.set(thread.id, example.input);
    await f.bridge.event(thread.id, { type: "dispatched" });
    const payload = (op: string) => JSON.parse(f.store.one<{ payload_json: string }>(
      "SELECT payload_json FROM outbox WHERE op=?", op)!.payload_json);
    const check = (text: string) => assert.deepEqual(problems(example, text), [], example.variant);
    const create = payload("issue.create");
    check(create.title);
    check(create.description);
    await f.bridge.outbox.drain();

    thread.status = "idle";
    await f.bridge.event(thread.id, { type: "idle", assistant: example.input });
    check(payload("comment.create").body);
    await f.bridge.outbox.drain();
    const [issue] = f.linear.issues.values();
    check(issue.title);
    check(issue.description!);
    check(f.linear.comments[0].body);
  }
  assert.equal(count, 96);
});

const compoundNames = [
  "OPENAI_API_KEY", "GITHUB_TOKEN", "AWS_SECRET_ACCESS_KEY", "LINEAR_API_KEY", "DB_PASSWORD",
  "openaiApiKey", "x-auth-token", "npm_config__authToken", "deploy-apikey-current", "access_key_id",
  "loadPrivateKeyFromFile", "db_passwd_primary", "serviceCLIENTSecretValue", "AUTH_FALLBACK",
  "linux-auth-method", "backupSecretPath", "primaryAPITokenV2", "legacy_client_secret_backup",
];
const assignmentPrefixes = ["", "export ", "set ", "$env:", "ENV "];
const fileFormats = {
  shell: {
    field: (name: string, value: string) => `echo before\n${name}=${value}\necho after`,
    command: (command: string) => `echo before\n${command}\necho after`,
  },
  dotenv: {
    field: (name: string, value: string) => `BEFORE=ok\n${name}=${value}\nAFTER=ok`,
    command: (command: string) => `BEFORE=ok\n${command}\nAFTER=ok`,
  },
  yaml: {
    field: (name: string, value: string) => `before: ok\n${name}: ${value}\nafter: ok`,
    command: (command: string) => `before: ok\nrun: |\n  ${command}\nafter: ok`,
  },
  json: {
    field: (name: string, value: string) => `{"before":"ok",${JSON.stringify(name)}:${value},"after":"ok"}`,
    command: (command: string) => `{"before":"ok","run":${JSON.stringify(command)},"after":"ok"}`,
  },
  toml: {
    field: (name: string, value: string) => `before = "ok"\n${name} = ${value}\nafter = "ok"`,
    command: (command: string) => `before = "ok"\nrun = "${command}"\nafter = "ok"`,
  },
};

test("T8 generated matrix masks 900 compound assignments and preserves their neighbors", () => {
  let count = 0;
  const failures = new Map<string, number>();
  for (const [file, format] of Object.entries(fileFormats)) for (const prefix of assignmentPrefixes)
    for (const name of compoundNames) for (const withSpaces of [false, true]) {
      const canary = `fixture-only-${count++}`;
      const value = withSpaces ? `before ${canary} after` : canary;
      const fieldValue = !prefix && (file === "json" || file === "toml")
        ? JSON.stringify(value)
        : withSpaces ? `'${value}'` : value;
      const render = (fieldValue: string) => prefix
        ? format.command(`${prefix}${name}=${fieldValue}`)
        : format.field(name, fieldValue);
      const input = render(fieldValue);
      const actual = redactSecrets(input);
      const stripped = cleanWithStripCode(input);
      if (actual !== render("[скрыто]") || redactSecrets(actual) !== actual || cleanWithStripCode(stripped) !== stripped) {
        const variant = `${file} / ${prefix || "field"} / ${withSpaces ? "with spaces" : "single word"}`;
        failures.set(variant, (failures.get(variant) ?? 0) + 1);
      }
    }
  assert.equal(count, 900);
  assert.deepEqual(Object.fromEntries(failures), {});
});

const fakeTokens = [
  "lin_api_" + "FIXTURE_ONLY",
  "lin_oauth_" + "FIXTURE_ONLY",
  "sk-" + "X".repeat(24),
  "sk-proj-" + "X".repeat(24),
  ...["p", "o", "u", "s", "r"].map(kind => `gh${kind}_` + "X".repeat(36)),
  "github_pat_" + "X".repeat(22) + "_" + "X".repeat(59),
  ...["a", "b", "p", "r", "s"].map(kind => `xox${kind}-` + "fixture-only-1234"),
  "AKIA" + "X".repeat(16),
  "glpat-" + "X".repeat(20),
  ["eyJ" + "fixtureHeader", "eyJ" + "fixturePayload", "fixture_signature-123"].join("."),
  ["-----BEGIN ", "PRIVATE KEY-----\nfixture\n-----END ", "PRIVATE KEY-----"].join(""),
];

test("T8 generated matrix masks 57 known token shapes in arbitrary text", () => {
  const contexts = [
    (value: string) => `before (${value}), after`,
    (value: string) => `before="ok" label="${value}" after="yes"`,
    (value: string) => `source:\n  ${value}\nend`,
  ];
  const failures = fakeTokens.flatMap((token, index) => contexts.flatMap((render, context) => {
    const input = render(token);
    const actual = redactSecrets(input);
    const stripped = cleanWithStripCode(input);
    return actual === render("[скрыто]") && redactSecrets(actual) === actual && cleanWithStripCode(stripped) === stripped
      ? [] : [{ index, context }];
  }));
  assert.equal(fakeTokens.length * contexts.length, 57);
  assert.deepEqual(failures, []);
});

test("T8 leaves names without a secret segment and their values intact", () => {
  const input = "tokenizer=ok secretary=ok passwordless_mode=true myAuthenticator=ok " +
    "notapikey=ok tokens_remaining=1 secretariat=ok passwordlength=16 API_KEYBOARD=us";
  assert.equal(redactSecrets(input), input);
});

test("T8 masks a Dockerfile space-form ENV and a quoted Windows set while preserving adjacent fields", () => {
  assert.equal(redactSecrets("ENV OPENAI_API_KEY fixture value\nENV PORT 8080"),
    "ENV OPENAI_API_KEY [скрыто]\nENV PORT 8080");
  assert.equal(redactSecrets('set "DB_PASSWORD=fixture value" & echo ok'),
    'set "DB_PASSWORD=[скрыто]" & echo ok');
  assert.equal(redactSecrets("export OPENAI_API_KEY=CANARY5\necho ok"),
    "export OPENAI_API_KEY=[скрыто]\necho ok");
});

const masked = "[скрыто]";
type Render = (value: string) => string;

function checkVariants(group: string, variants: Render[], expectedCount: number) {
  test(`T8 new matrix ${group} covers ${expectedCount} combinations`, () => {
    const failures: number[] = [];
    variants.forEach((render, index) => {
      const input = render(`fixture-only-${index}`);
      const actual = redactSecrets(input);
      const stripped = cleanWithStripCode(input);
      if (actual !== render(masked).replace(/\r\n?/g, "\n") ||
          redactSecrets(actual) !== actual || cleanWithStripCode(stripped) !== stripped) failures.push(index);
    });
    assert.equal(variants.length, expectedCount);
    assert.equal(failures.length, 0, `Failed indices: ${failures.slice(0, 12).join(", ")}`);
  });
}

const nested: Render[] = [];
const serialized: Render[] = [];
for (const depth of [1, 2, 3]) for (const outer of ["auth", "password", "publicSettings"])
  for (const [key, prefix] of [["apiKey", ""], ["Authorization", "Basic "], ["client_secret", ""]]) {
    const yaml = (value: string) => {
      const lines = Array.from({ length: depth }, (_, level) => "  ".repeat(level) + outer + ":");
      const indent = "  ".repeat(depth);
      return [...lines, `${indent}${key}: ${value === masked ? masked : prefix + value}`,
        `${indent}neighbor: yes`, "public: true"].join("\n");
    };
    const json = (value: string) => `{"${outer}":`.repeat(depth) +
      `{"${key}":${value === masked ? value : JSON.stringify(prefix + value)},"neighbor":"yes"}` +
      `,"public":true}`.repeat(depth);
    nested.push(yaml, json);
    for (const encodings of [1, 2]) {
      serialized.push(value => {
        let body = json(value);
        for (let i = 0; i < encodings; i++) body = JSON.stringify({ body, keep: "outer" });
        return body;
      });
    }
  }
checkVariants("nested YAML and JSON", nested, 54);
checkVariants("serialized JSON", serialized, 54);

const cliCredentials: Render[] = [];
for (const flag of ["-p", "--password", "--passwd", "--token", "--api-key", "--secret", "--client-secret",
  "--access-token", "--private-key"])
  for (const separator of [" ", "=", "\u00A0", "\u2009=\u3000"])
    for (const quote of ["", '"', "'"]) {
      cliCredentials.push(value => `docker login --username test ${flag}${separator}` +
        (value === masked ? value : quote + value + quote) + " --verbose registry.example.test");
    }
checkVariants("CLI credentials", cliCredentials, 108);

const uriAndHttp: Render[] = [];
for (const protocol of ["https", "ftp", "redis", "postgresql", "git+ssh", "db.mock-2", "auth"])
  for (const host of ["host", "host:1443/path", "[::1]:99"]) {
    uriAndHttp.push(value => `curl ${protocol}://app:${value}@${host} --verbose`);
  }
for (const flag of ["-u", "--user"]) for (const separator of [" ", "=", "\u00A0"])
  for (const quote of ["", '"', "'"]) {
    uriAndHttp.push(value => `curl ${flag}${separator}${quote}app:${value}${quote} --verbose`);
  }
checkVariants("URI and HTTP credentials", uriAndHttp, 39);

const scalars: Render[] = [];
for (const marker of ["|", "|-", "|+", ">", ">-", ">+", "|2", ">-2"])
  for (const indent of ["", "  ", "    "]) for (const newline of ["\n", "\r\n"])
    for (const key of ["apiKey", "Authorization", "clientSecret"]) {
      scalars.push(value => {
        const payload = value === masked ? masked :
          [marker + " # fixture", indent + "  " + value, "", indent + "    continuation"].join(newline);
        return `before: yes${newline}${indent}${key}: ${payload}${newline}${indent}public: true`;
      });
    }
checkVariants("YAML block scalars", scalars, 144);

const unicode: Render[] = [];
for (const left of ["\u00A0", "\u2009", "\u202F", "\u200B", "\u3000"])
  for (const right of ["\u00A0", "\u2009", "\u202F", "\u200B", "\u3000"])
    for (const separator of [":", "="]) {
      unicode.push(value => `apiKey${left}${separator}${right}${value === masked ? value : JSON.stringify(value)}\npublic: true`);
    }
checkVariants("Unicode whitespace around the separator", unicode, 50);

const codePlaceholder = "[код — в треде]";
test("T8 cleanup is stable when masking and inline removal expose adjacent syntax", () => {
  const inlineExposesFence = "```lang `apiKey =`";
  assert.equal(stripMarkdownCode(inlineExposesFence), codePlaceholder);
  const maskingExposesFence = "```lang apiKey=`fixture-code";
  assert.equal(cleanWithStripCode(maskingExposesFence), codePlaceholder);
  const adjacentHeader = "lin_api_" + 'fixture"Authorization": Basic fixture-canary';
  const clean = redactSecrets(adjacentHeader);
  assert.doesNotMatch(clean, /fixture/);
  assert.equal(redactSecrets(clean), clean);
  const shortKey = "[";
  assert.equal(redactSecrets(redactSecrets(shortKey, shortKey), shortKey), masked);
});

test("T8 normalizes mixed line endings before scanning fences and credential fields", () => {
  const input = "start\r\n~~~sh\rfixture-code\r\n~~~\rAuthorization: Basic fixture-canary\rpublic";
  assert.equal(stripMarkdownCode(input), `start\n${codePlaceholder}\nAuthorization: Basic fixture-canary\npublic`);
  assert.equal(redactSecrets(input), `start\n~~~sh\nfixture-code\n~~~\nAuthorization: ${masked}\npublic`);
  assert.equal(cleanWithStripCode(input), `start\n${codePlaceholder}\nAuthorization: ${masked}\npublic`);
});

test("T8 clipped titles and briefs remain stable during send-time cleanup", () => {
  const config = settings({ stripCode: false, briefMaxChars: 50 });
  const title = "a".repeat(243) + " apiKey=fixture-canary";
  const brief = "a".repeat(17) + " apiKey=fixture-canary " + "b".repeat(30);
  const cleanedTitle = cleanStoredTitle(title, config);
  const cleanedBrief = cleanStoredBrief(brief, config);
  assert.equal(cleanStoredTitle(cleanedTitle, config), cleanedTitle);
  assert.equal(cleanStoredBrief(cleanedBrief, config), cleanedBrief);
  assert.doesNotMatch(cleanedTitle + cleanedBrief, /fixture-canary/);
});

const roundTripCode = [
  ["backtick fence", ["before", "```ts", startMarker, "fixture-code", endMarker, "````", "after"].join("\n")],
  ["tilde fence", ["before", "~~~~sh", "~~~", "fixture-code", "~~~~", "after"].join("\r\n")],
  ["inline code", "before ``inline ` fixture-code`` after"],
  ["unclosed backtick fence", "before\n```js\nfixture-code\nafter"],
  ["unclosed tilde fence", "before\n~~~sh\nfixture-code\nafter"],
] as const;

for (const [form, excerpt] of roundTripCode) test(`T8 strips ${form} from four paths through outbox and Linear`, async () => {
  const stripped = stripMarkdownCode(excerpt);
  assert.equal(stripMarkdownCode(stripped), stripped);
  const cleanExcerpt = cleanWithStripCode(excerpt);
  assert.equal(cleanWithStripCode(cleanExcerpt), cleanExcerpt);
  const f = setup({ waitingDebounceSec: 0 });
  const thread = f.bb.add("code-boundary", { title: "title" });
  f.bb.briefs.set(thread.id, excerpt);
  const queued = (op: string, field: string) => {
    const row = f.store.one<{ payload_json: string }>(
      "SELECT payload_json FROM outbox WHERE op=? AND status='pending' ORDER BY id DESC LIMIT 1", op);
    assert.ok(row, op);
    return JSON.parse(row.payload_json)[field] as string;
  };
  const clean = (text: string) => {
    assert.ok(text.includes("before"));
    assert.ok(text.includes(codePlaceholder));
    assert.equal(text.includes("after"), !form.startsWith("unclosed"));
    assert.doesNotMatch(text, /fixture-code|&lt;!-- bb-linear-bridge:/);
  };

  await f.bridge.event(thread.id, { type: "dispatched" });
  clean(f.store.mirror(thread.id)!.first_brief!);
  clean(queued("issue.create", "description"));
  await f.bridge.outbox.drain();
  clean([...f.linear.issues.values()][0].description!);

  thread.status = "idle";
  f.bb.turns.set(thread.id, { seq: 1, at: f.bb.now(), success: true });
  await f.bridge.event(thread.id, { type: "idle", assistant: excerpt });
  clean(queued("comment.create", "body"));
  await f.bridge.outbox.drain();
  clean(f.linear.comments.at(-1)!.body);

  thread.status = "error";
  f.bb.turns.set(thread.id, { seq: 2, at: f.bb.now(), success: false, error: excerpt });
  await f.bridge.event(thread.id, { type: "failed", error: excerpt });
  assert.match(queued("comment.create", "body"), /Тред упал/);
  clean(queued("comment.create", "body"));
  await f.bridge.outbox.drain();
  clean(f.linear.comments.at(-1)!.body);

  thread.status = "idle";
  f.bb.turns.set(thread.id, { seq: 3, at: f.bb.now(), success: true });
  f.bb.output = async () => excerpt;
  await f.restart().bridge.reconcile(thread.id);
  clean(queued("comment.create", "body"));
  await f.bridge.outbox.drain();
  clean(f.linear.comments.at(-1)!.body);
});

test("T8 removes code before redacting and clipping the first brief", async () => {
  const f = setup({ briefMaxChars: 75 });
  const thread = f.bb.add("code-order");
  f.bb.briefs.set(thread.id, 'before\n```txt\napiKey="unterminated ' + "fixture-code".repeat(100) +
    "\n```\nafter apiKey=fixture-outside");
  await f.bridge.event(thread.id, { type: "dispatched" });
  assert.equal(f.store.mirror(thread.id)?.first_brief, `before\n${codePlaceholder}\nafter apiKey=${masked}`);
  await f.bridge.outbox.drain();
  assert.match([...f.linear.issues.values()][0].description!, /after apiKey=\[скрыто\]/);
});

test("T8 stripCode=false keeps Markdown code and still masks credentials", async () => {
  const f = setup({ stripCode: false });
  const thread = f.bb.add("code-opt-out");
  f.bb.briefs.set(thread.id, "before\n~~~txt\napiKey=fixture-code\n~~~\nafter");
  await f.bridge.event(thread.id, { type: "dispatched" });
  await f.bridge.outbox.drain();
  const description = [...f.linear.issues.values()][0].description!;
  assert.match(description, /~~~txt\n> apiKey=\[скрыто\]\n> ~~~/);
  assert.doesNotMatch(description, /fixture-code|код — в треде/);
});

test("T8 restarting with stripCode enabled cleans stored briefs and pending writes", async () => {
  const f = setup({ stripCode: false, waitingDebounceSec: 0 });
  const queued = f.bb.add("pending-create", { title: "title `fixture-title`" });
  const { thread } = await f.create("pending-comment");

  f.bb.briefs.set(queued.id, "before\n```\nfixture-code\n```\nafter");
  await f.bridge.event(queued.id, { type: "dispatched" });
  thread.status = "idle";
  await f.bridge.event(thread.id, { type: "idle", assistant: "answer\n~~~\nfixture-code" });
  const pending = f.store.one<{ payload_json: string }>(
    "SELECT payload_json FROM outbox WHERE thread_id=? AND op='issue.create'", queued.id);
  assert.match(JSON.parse(pending!.payload_json).description, /fixture-code/);
  const r = f.restart({ waitingDebounceSec: 0 });
  await r.bridge.outbox.drain();

  const newIssue = f.linear.issues.get(f.store.mirror(queued.id)!.issue_id)!;
  const creation = f.linear.requests.find(request =>
    request.name === "CreateIssue" && request.vars.input.id === newIssue.id);
  assert.match(creation!.vars.input.description, /before\n> \[код — в треде\]\n> after/);
  assert.doesNotMatch(creation!.vars.input.description, /fixture-code|fixture-title/);
  assert.equal(creation!.vars.input.title, `title ${codePlaceholder}`);
  assert.match(newIssue.description!, /before\n> \[код — в треде\]\n> after/);
  assert.match(f.linear.comments.at(-1)!.body, /> answer\n> \[код — в треде\][\s\S]*— bb-linear-bridge$/);
  for (const text of [newIssue.description!, f.linear.comments.at(-1)!.body]) assert.doesNotMatch(text, /fixture-code/);

  await r.bridge.reconcile(queued.id);
  await r.bridge.outbox.drain();
  assert.match(newIssue.description!, /before\n> \[код — в треде\]\n> after/);
});

test("T8 the first CreateIssue after enabling stripCode cleans a legacy description with mixed line endings", async () => {
  const f = setup({ stripCode: false });
  const thread = f.bb.add("legacy-newlines");
  const excerpt = "before\r~~~sh\r\nfixture-code\r~~~\rafter\rAuthorization: Basic fixture-canary";
  f.bb.briefs.set(thread.id, excerpt);
  await f.bridge.event(thread.id, { type: "dispatched" });
  const row = f.store.one<{ id: number; payload_json: string }>(
    "SELECT id, payload_json FROM outbox WHERE op='issue.create'")!;
  const original = JSON.parse(row.payload_json).description as string;
  assert.match(original, /> before\n> ~~~sh\n> fixture-code\n> ~~~\n> after\n> Authorization: \[скрыто\]/);
  assert.doesNotMatch(original, /\r|fixture-canary/);

  // Restore a payload as it could have been stored by an older version of the bridge.
  const legacy = original.replaceAll("\n", "\r").replace("~~~sh\r", "~~~sh\r\n")
    .replace(`Authorization: ${masked}`, "Authorization: Basic fixture-canary");
  f.store.run("UPDATE outbox SET payload_json=json_set(payload_json,'$.description',?) WHERE id=?", legacy, row.id);
  await f.restart({ stripCode: true }).bridge.outbox.drain();

  const [creation] = f.linear.requests.filter(request => request.name === "CreateIssue");
  const sent = creation.vars.input.description;
  assert.match(sent, /> before\n> \[код — в треде\]\n> after\n> Authorization: \[скрыто\]/);
  assert.doesNotMatch(sent, /\r|~~~|fixture-code|fixture-canary/);
});

test("T8 two reconciles of unchanged masked facts do not grow the outbox", async () => {
  const f = setup();
  const input = "deploy --token fixture-canary --verbose";
  const thread = f.bb.add("idempotent-redaction", { title: input });
  f.bb.briefs.set(thread.id, input);
  await f.bridge.event(thread.id, { type: "dispatched" });
  await f.bridge.outbox.drain();

  const rows = () => f.store.all("SELECT id, op, status FROM outbox ORDER BY id");
  const initial = rows();
  for (let count = 0; count < 2; count++) {
    await f.bridge.reconcile(thread.id);
    await f.bridge.outbox.drain();
    assert.deepEqual(rows(), initial);
  }
  const [issue] = f.linear.issues.values();
  assert.equal(issue.title, `deploy --token ${masked} --verbose`);
  assert.ok(issue.description!.includes(`> deploy --token ${masked} --verbose`));
});

test("T8 a persisted brief clipped inside inline code stays clean after enabling stripCode", async () => {
  const f = setup({ stripCode: false, briefMaxChars: 80 });
  const thread = f.bb.add("clipped-inline");
  f.bb.briefs.set(thread.id, "before `" + "fixture-code".repeat(10) + "` after");
  await f.bridge.event(thread.id, { type: "dispatched" });
  assert.match(f.store.mirror(thread.id)!.first_brief!, /fixture-code/);
  await f.restart({ briefMaxChars: 80 }).bridge.outbox.drain();
  for (const request of f.linear.requests.filter(request => request.vars.input?.description)) {
    assert.match(request.vars.input.description, /before \[код — в треде\]/);
    assert.doesNotMatch(request.vars.input.description, /fixture-code/);
  }
  assert.equal(f.linear.count("CreateIssue"), 1);
});

test("T8 round 16 cleans stored create, update and comment payloads on every send", async () => {
  const f = setup();
  const { mirror, issue } = await f.create("legacy-update");
  issue.description = "Owner text: apiKey=owner-fixture\n\n" + issue.description;
  const queued = f.bb.add("legacy-create");
  await f.bridge.event(queued.id, { type: "dispatched" });
  const brief = "before\n`apiKey` = fixture-assignment\n\n" + "brief-tail ".repeat(30);
  const block = formatDescription("[Thread](<https://bb.example.test/thread>)", "A `fixture-project-code`",
    "branch", brief, "//");
  f.store.run(`UPDATE outbox SET payload_json=json_set(payload_json,'$.title',?,'$.description',?)
    WHERE thread_id=? AND op='issue.create'`, "create fixture-rotated-key", block, queued.id);
  f.bridge.sink.field(mirror, "description", block, issue.description, f.bb.now());
  f.bridge.sink.comment(mirror, "waiting", "legacy-comment",
    "Heading\n\n> answer\n> `Authorization`: Basic fixture-header\n> " + "comment-tail ".repeat(50) +
    "\n\n[Thread](<https://bb.example.test/thread>)\n\n— bb-linear-bridge", f.bb.now());

  const r = f.restart({ apiKey: "fixture-rotated-key", briefMaxChars: 80, commentMaxChars: 200 });
  // This row is added after the worker starts, so it must also pass through send-time cleanup.
  r.bridge.sink.field(mirror, "title", "update `fixture-title-code` apiKey=fixture-title", issue.title, f.bb.now());
  await r.bridge.outbox.drain();

  const createdId = f.store.mirror(queued.id)!.issue_id;
  const created = f.linear.requests.find(request => request.name === "CreateIssue" && request.vars.input.id === createdId)!.vars.input;
  assert.equal(created.title, `create ${masked}`);
  assert.equal(issue.title, `update ${codePlaceholder} apiKey=${masked}`);
  for (const description of [created.description!, descriptionBlock(issue.description!)!]) {
    assert.match(description, /> apiKey = \[скрыто\]/);
    assert.match(description, /Проект BB:\*\* A \[код — в треде\]/);
    assert.match(description, /усечено/);
    assert.doesNotMatch(description, /fixture-assignment|fixture-project-code|brief-tail/);
  }
  assert.ok(issue.description!.startsWith("Owner text: apiKey=owner-fixture\n\n"));
  const body = f.linear.comments.at(-1)!.body;
  assert.match(body, /> Authorization: \[скрыто\]/);
  assert.match(body, /усечено[\s\S]*\[Thread\][\s\S]*— bb-linear-bridge$/);
  assert.doesNotMatch(body, /fixture-header|comment-tail/);
  assert.ok(body.length <= 200);
});

for (const stripCode of [true, false]) test(`T8 round 16 cleans first_brief and project with stripCode=${stripCode}`, async () => {
  const f = setup();
  const { thread, issue } = await f.create("legacy-brief");
  f.store.run("UPDATE mirrors SET first_brief=? WHERE thread_id=?",
    "first\nAuthorization: Basic fixture-stored-brief\n" + "brief-tail ".repeat(30), thread.id);
  f.bb.branch = "new branch";
  f.bb.projectName = "Project `fixture-project-code`";
  const r = f.restart({ stripCode, briefMaxChars: 68 });
  await r.bridge.reconcile(thread.id);
  const row = r.store.one<{ payload_json: string }>(
    "SELECT payload_json FROM outbox WHERE op='issue.update' AND json_extract(payload_json,'$.field')='description'")!;
  const project = stripCode ? codePlaceholder : "`fixture-project-code`";
  const description = JSON.parse(row.payload_json).target;
  assert.ok(description.includes("**Проект BB:** Project " + project));
  assert.match(description, /> Authorization: \[скрыто\]/);
  assert.doesNotMatch(description, /fixture-stored-brief|brief-tail/);
  await r.bridge.outbox.drain();
  assert.equal(issue.description, description);
});

test("T8 round 16 masks queued content even with stripCode disabled", async () => {
  const f = setup();
  const thread = f.bb.add();
  await f.bridge.event(thread.id, { type: "dispatched" });
  f.store.run("UPDATE outbox SET payload_json=json_set(payload_json,'$.title',?) WHERE op='issue.create'",
    "`public code` apiKey=fixture-queued-key");
  await f.restart({ stripCode: false }).bridge.outbox.drain();
  assert.equal(f.linear.requests.find(request => request.name === "CreateIssue")!.vars.input.title, "`public code` apiKey=" + masked);
});

const outboundCases = [
  ["inline header", "Укажи `Authorization`: Basic fixture-canary", `Укажи Authorization: ${masked}`],
  ["inline name", "`apiKey` = fixture-canary", `apiKey = ${masked}`],
  ["quoted closing fence", "before\n````sh\n> ````\nfixture-canary\n   `````\nafter", `before\n${codePlaceholder}\nafter`],
  ["over-indented closing fence", "before\n~~~~sh\n    ~~~~\nfixture-canary\n   ~~~~~\nafter", `before\n${codePlaceholder}\nafter`],
  ["multiline JSON", '{"Authorization":\n  "Basic fixture-canary",\n  "public": true\n}',
    `{"Authorization":\n  ${masked},\n  "public": true\n}`],
  ["empty URI user", "redis://:fixture-canary@cache:6379/0", `redis://:${masked}@cache:6379/0`],
  ["empty curl user", "curl -u :fixture-canary --verbose", `curl -u :${masked} --verbose`],
  ["inline header with separator", "Укажи `Authorization:` Basic fixture-canary", `Укажи Authorization: ${masked}`],
  ["inline name with separator", '`apiKey =` "fixture-canary"', `apiKey = ${masked}`],
  ["curl double quoted password", 'curl --user admin:"fixture-canary with spaces" --verbose', `curl --user admin:${masked} --verbose`],
  ["curl double quoted password with empty user", 'curl -u :"fixture-canary" --verbose', `curl -u :${masked} --verbose`],
  ["curl single quoted password", "curl --user admin:'fixture-canary with spaces' --verbose", `curl --user admin:${masked} --verbose`],
  ["curl single quoted password with empty user", "curl -u :'fixture-canary' --verbose", `curl -u :${masked} --verbose`],
] as const;

for (const [label, input, expected] of outboundCases) test(`T8 protects ${label} through outbox and restart`, async () => {
  const f = setup({ waitingDebounceSec: 0 });
  const thread = f.bb.add("outbound");
  f.bb.briefs.set(thread.id, input);
  await f.bridge.event(thread.id, { type: "dispatched" });
  await f.restart().bridge.outbox.drain();
  const quoted = expected.split("\n").map(line => "> " + line).join("\n");
  const issue = [...f.linear.issues.values()][0];
  assert.ok(issue.description!.includes(quoted), issue.description!);
  assert.doesNotMatch(issue.description!, /fixture-canary/);

  thread.status = "idle";
  await f.bridge.event(thread.id, { type: "idle", assistant: input });
  await f.restart().bridge.outbox.drain();
  const body = f.linear.comments.at(-1)!.body;
  assert.ok(body.includes(quoted), body);
  assert.doesNotMatch(body, /fixture-canary/);
});
