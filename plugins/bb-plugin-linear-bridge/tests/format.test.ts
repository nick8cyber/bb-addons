import assert from "node:assert/strict";
import { test } from "node:test";
import { clip, formatComment, mergeDescription, redactSecrets, startMarker, endMarker, threadLink } from "../src/format.ts";
import { sdkPort } from "../src/bb-port.ts";
import type { BbPluginApi } from "@get-bb/plugin-sdk";

const specimens = [
  ["aUtHoRiZaTiOn: Bearer ", "dummy-auth-value"], ["Authorization: Basic ", "dummy-basic-value"],
  ["Bearer ", "dummy-bearer-value"], ["api-key=", "dummy-parameter-value"],
  ["X-API-Key: ", '"dummy quoted value"'], ["", "lin_api_" + "dummy_linear"],
  ["", "lin_oauth_" + "dummy_oauth"], ["", "sk-" + "X".repeat(18)], ["", "ghp_" + "X".repeat(22)],
  ["", "xoxb-" + "dummy-chat-token"], ["", "AKIA" + "X".repeat(16)],
  ["", ["-----BEGIN ", "PRIVATE KEY-----\nfixture\n-----END ", "PRIVATE KEY-----"].join("")],
];

for (const [prefix, specimen] of specimens) test(`T8 redaction template ${specimens.findIndex(item => item[1] === specimen)}`, () => {
  const sample = `first line\n${prefix}${specimen}\nnext line`;
  const result = redactSecrets(sample);
  assert.match(result, /\[скрыто\]/);
  assert.ok(!result.includes(specimen));
  assert.ok(result.endsWith("\nnext line"));
  assert.ok(!clip(result, 43).includes(specimen.slice(0, 8)));
});

test("T8 description merge preserves external text and appends missing blocks", () => {
  const before = `${startMarker}\nold\n${endMarker}`;
  const after = `${startMarker}\nnew\n${endMarker}`;
  assert.equal(mergeDescription("left\n" + before + "\r\nright", after), "left\n" + after + "\r\nright");
  assert.equal(mergeDescription("owner", after), "owner\n\n" + after);
  assert.equal(threadLink("", "project", "thread", "Title"), "`bb thread show thread`");
  assert.match(threadLink("https://bb.example.test/", "project", "thread", "Title"), /projects\/project\/threads\/thread/);
  const bounded = formatComment("Heading", "first\n" + "x".repeat(200), "", 96);
  assert.ok(bounded.length <= 96);
  assert.match(bounded, /first…\(усечено/);
});

test("T8 masks header values through CRLF and preserves adjacent parameter fields", () => {
  for (const field of ["proxy-authorization", "Set-Cookie", "Cookie", "AUTHORIZATION"]) {
    assert.equal(redactSecrets(`"${field}" = "value" trailing fragment\r\npublic`),
      `"${field}" = [скрыто]\npublic`);
  }
  for (const field of ["Api_Key", "accessToken", "clientSecret", "PASSWORD", "bearer", "private_key"]) {
    assert.equal(redactSecrets(`'${field}' = "value", keep=ok\r\npublic`),
      `'${field}' = [скрыто], keep=ok\npublic`);
  }
});

test("T8 escapes quotes, handles a bare value on the next line and hides an unterminated value", () => {
  const multiline = 'password :\r\n  fragment-one; keep=ok\r\napiKey="line \\"escaped\r\nline-two"&keep=yes';
  assert.equal(redactSecrets(multiline), "password :\n  [скрыто]; keep=ok\napiKey=[скрыто]&keep=yes");
  assert.equal(redactSecrets("keep=ok, clientSecret='fragment\n\nprivate-tail\nend"),
    "keep=ok, clientSecret=[скрыто]");
});

test("T4/T8 SDK reads first user turn in ascending sequence and rejects an incomplete read", async () => {
  const calls: string[] = [];
  let broken = true;
  const sdk = { threads: { events: { async list({ afterSeq }: { afterSeq: string }) {
    calls.push(afterSeq);
    if (afterSeq === "0") return Array.from({ length: 20 }, (_, index) =>
      ({ seq: index + 1, type: "client/turn/requested", data: { initiator: "system", input: [] } }));
    if (broken) throw new Error("temporary");
    return [
      { seq: 21, type: "client/turn/requested", data: { initiator: "user", input: [{ type: "text", text: "one" }, { type: "text", text: "two" }] } },
      { seq: 22, type: "client/turn/requested", data: { initiator: "user", input: [{ type: "text", text: "later" }] } },
    ];
  } } } } as unknown as BbPluginApi["sdk"];
  const port = sdkPort(sdk);
  await assert.rejects(() => port.firstBrief("thread"));
  broken = false;
  assert.equal(await port.firstBrief("thread"), "one\ntwo");
  assert.deepEqual(calls, ["0", "20", "0", "20"]);
});

test("T6 SDK adapter sends the exact message in queue-if-active mode", async () => {
  let payload: unknown;
  const sdk = { threads: { async send(input: unknown) {
    payload = input;
    return { ok: true, delivery: "queued" };
  } } } as unknown as BbPluginApi["sdk"];
  const port = sdkPort(sdk);
  const text = "[linear GH-1] Комментарий владельца в Linear:\n\nHi";
  assert.equal(await port.send("thread", text), "queued");
  assert.deepEqual(payload, { threadId: "thread", input: [{ type: "text", mentions: [], text }], mode: "queue-if-active" });
});

test("T8 comment limit includes the link, signature and astral characters", () => {
  const signature = "— bb-linear-bridge";
  const body = "👀".repeat(120);
  const oversized = formatComment("Heading", body, "https://bb.example.test/" + "x".repeat(220), 200);
  assert.ok(oversized.length <= 200);
  assert.ok(oversized.endsWith(signature));
  const formatted = formatComment("Heading", body, "https://bb.example.test/", 200);
  assert.ok(formatted.length <= 200);
  assert.match(formatted, /…\(усечено[\s\S]*https:\/\/bb.example.test\//);
});

test("T8 masks prefixed CLI fields and preserves adjacent arguments", () => {
  assert.equal(redactSecrets("tool --api-key=synthetic-unpublished --verbose"),
    "tool --api-key=[скрыто] --verbose");
  assert.equal(redactSecrets('tool "-api-key"=synthetic-unpublished --verbose'),
    'tool "-api-key"=[скрыто] --verbose');
  assert.equal(redactSecrets("public-api-key=value --verbose"), "public-api-key=[скрыто] --verbose");
});

test("T8 masks a parameter's complete credential scheme and value", () => {
  assert.equal(redactSecrets("X-API-Key: Bearer synthetic-unpublished, keep=yes"),
    "X-API-Key: [скрыто], keep=yes");
  assert.equal(redactSecrets("token=Basic\u2009synthetic-unpublished&keep=ok"),
    "token=[скрыто]&keep=ok");
});

test("T8 uses Unicode whitespace at both ends of a secret value", () => {
  for (const space of ["\t", "\u0085", "\u00A0", "\u2000", "\u2009", "\u200A", "\u200B", "\u3000"]) {
    assert.equal(redactSecrets(`apiKey=${space}"synthetic-unpublished", keep=yes`),
      `apiKey=${space}[скрыто], keep=yes`);
    assert.equal(redactSecrets(`apiKey=${space}synthetic-unpublished${space}public`),
      `apiKey=${space}[скрыто]${space}public`);
    assert.equal(redactSecrets(`Bearer${space}synthetic-unpublished${space}public`),
      `Bearer${space}[скрыто]${space}public`);
  }
});
