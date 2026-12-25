// Titles of old chats sit in aria-label of sidebar buttons. A chat named after a tool,
// "Stop" or "Send message" must never be taken for the composer button.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const driver = require("../src/gemini-driver.js");
const source = fs.readFileSync(fileURLToPath(new URL("../src/gemini-driver.js", import.meta.url)), "utf8");

const PAGE = `<!doctype html><meta charset="utf-8">
<!-- as on the live page: the wrapper holds both the sidebar and the chat -->
<side-navigation-v2><bard-sidenav style="position:relative;display:block">
  <a href="#" style="position:absolute;inset:0;z-index:2">[provider tools] Используй встроенные инструменты поиска</a>
  <button aria-label="Другие параметры чата «[provider tools] Используй встроенные инструменты поиска»">more</button>
  <button aria-label="Options for Upload &amp; tools, Stop, Send message">more</button>
  <button><span data-mat-icon-name="add"></span>Новый блокнот</button>
</bard-sidenav><bard-sidenav-content>
<input-container><div class="input-area">
  <div contenteditable="true" role="textbox">x</div>
  <button id="plus" aria-label="Загрузка и инструменты">+</button>
  <button class="send-button" aria-label="Отправить">send</button>
</div></input-container>
</bard-sidenav-content></side-navigation-v2>
<script>
document.getElementById("plus").onclick = () => {
  const input = document.createElement("input");
  input.type = "file";
  input.onchange = () => {
    const chip = document.createElement("uploader-file-preview");
    chip.textContent = input.files[0].name;
    document.querySelector(".input-area").append(chip);
  };
  document.body.append(input);
};
</script>`;

test("a file is attached although old chat titles match the button labels", { timeout: 60_000 }, async (t) => {
  const { chromium } = driver.getPlaywright();
  const browser = await chromium.launch({ executablePath: process.env.GEMINI_CHROME_BIN || undefined, args: ["--no-sandbox"] });
  t.after(() => browser.close());
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gemini-sidebar-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "pkg-sidebar.md");
  fs.writeFileSync(file, "context");
  const page = await browser.newPage();
  await page.setContent(PAGE);
  // The toolbar is drawn later than the text box.
  await page.evaluate(() => {
    const plus = document.getElementById("plus");
    const parent = plus.parentElement;
    plus.remove();
    setTimeout(() => parent.append(plus), 2000);
  });
  await driver.attachFile(page, file, { required: true });
  assert.equal(await page.locator("uploader-file-preview").innerText(), "pkg-sidebar.md");
});

test("every search by a part of a button label skips the sidebar", () => {
  const open = [...source.matchAll(/button\[aria-label\*="([^"]+)"(?: i)?\](?!:not\(bard-sidenav \*\))/g)]
    .map(([, label]) => label).filter((label) => !["Open sidebar", "Expand sidebar", "More options", "Download"].includes(label));
  assert.deepEqual(open, []);
});
