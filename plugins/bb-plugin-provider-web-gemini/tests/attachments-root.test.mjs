import "./fixtures/test-watchdog.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { server } from "./fixtures/isolated-server.mjs";

const { collectUploadFiles } = server;

function fixture(t, prefix) {
  const tmp = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const cwd = join(tmp, "workspace");
  const storage = join(tmp, "storage", "t" + "hr_self");
  const attachments = join(storage, "Attachments");
  mkdirSync(cwd, { recursive: true });
  mkdirSync(attachments, { recursive: true });
  return { tmp, cwd, storage, attachments, session: { cwd, roots: [] } };
}

function keepThreadStorage(t, value) {
  const previous = process.env.BB_THREAD_STORAGE;
  process.env.BB_THREAD_STORAGE = value;
  t.after(() => {
    if (previous === undefined) delete process.env.BB_THREAD_STORAGE;
    else process.env.BB_THREAD_STORAGE = previous;
  });
}

function write(file, text = "fixture\n") {
  writeFileSync(file, text);
  return file;
}

function link(file) {
  return { type: "resource_link", uri: pathToFileURL(file).href };
}

function outside(result) {
  assert.match(result.error ?? "", /outside session roots/);
}

test("attachments root is limited to the thread's Attachments folder", async (t) => {
  const fx = fixture(t, "wg-attachments-root-");
  keepThreadStorage(t, fx.storage);
  const accepted = write(join(fx.attachments, "notes.md"), "# notes\n");
  const storageFile = write(join(fx.storage, "other.md"));
  const foreignAttachments = join(fx.tmp, "storage", "t" + "hr_other", "Attachments");
  mkdirSync(foreignAttachments, { recursive: true });
  const foreign = write(join(foreignAttachments, "foreign.md"));

  delete process.env.BB_THREAD_STORAGE;
  outside(collectUploadFiles([link(accepted)], fx.session));

  process.env.BB_THREAD_STORAGE = fx.storage;
  const ok = collectUploadFiles([link(accepted)], fx.session);
  assert.equal(ok.error, undefined);
  assert.deepEqual(ok.files, [realpathSync(accepted)]);
  outside(collectUploadFiles([link(storageFile)], fx.session));
  outside(collectUploadFiles([link(foreign)], fx.session));

  const outsideAttachments = join(fx.tmp, "outside-attachments");
  mkdirSync(outsideAttachments);
  const outsideFile = write(join(outsideAttachments, "outside.md"));
  const linkedStorage = join(fx.tmp, "linked-storage");
  mkdirSync(linkedStorage);
  symlinkSync(outsideAttachments, join(linkedStorage, "Attachments"), "dir");
  process.env.BB_THREAD_STORAGE = linkedStorage;
  outside(collectUploadFiles([link(outsideFile)], fx.session));

  process.env.BB_THREAD_STORAGE = fx.storage;
  const leaked = write(join(fx.tmp, "leaked.md"));
  const linkInside = join(fx.attachments, "linked.md");
  symlinkSync(leaked, linkInside);
  outside(collectUploadFiles([link(linkInside)], fx.session));
});

test("attachment sensitivity uses isSensitivePath on real names", async (t) => {
  const fx = fixture(t, "wg-attachments-sensitive-");
  keepThreadStorage(t, fx.storage);

  for (const name of [".env", "id_ed25519", "server.pem"]) {
    const file = write(join(fx.attachments, name), "secret fixture\n");
    assert.match(collectUploadFiles([link(file)], fx.session).error ?? "", /sensitive/, name);
  }

  const notes = write(join(fx.attachments, "notes.md"), "safe text\n");
  const ok = collectUploadFiles([link(notes)], fx.session);
  assert.equal(ok.error, undefined);
  assert.deepEqual(ok.files, [realpathSync(notes)]);

  const safeCopy = write(join(fx.attachments, "safe-copy.md"), "safe text\n");
  const uri = pathToFileURL(safeCopy).href;
  const cases = [
    { type: "resource_link", uri, name: ".env" },
    { type: "resource_link", uri, title: "id_ed25519" },
    { type: "resource_link", uri, filename: "server.pem" },
    { type: "resource_link", uri, fileName: ".env" },
    { type: "resource_link", uri, resource: { name: "server.pem" } },
    { type: "localFile", path: safeCopy, name: ".env" },
  ];
  for (const block of cases) {
    assert.match(collectUploadFiles([block], fx.session).error ?? "", /sensitive/, JSON.stringify(block));
  }
});

test("no attach- prefix heuristics in the server", async () => {
  const source = new URL("../acp-server.mjs", import.meta.url);
  const text = await import("node:fs/promises").then((fs) => fs.readFile(source, "utf8"));
  assert.equal(text.includes("attach-"), false);
});
