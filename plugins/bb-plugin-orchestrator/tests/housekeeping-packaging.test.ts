import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));
const installCommand =
  "bb plugin install git:https://github.com/nick8cyber/bb-addons.git@main --plugin housekeeping";
const requiredLinks = [
  "docs/specs/housekeeping.md",
  "docs/adr/0046-housekeeping-policy-layer-over-native-retention.md",
  "plugins/bb-plugin-housekeeping/README.md",
] as const;

test("§5.6 (r34.32, PLUG-453) housekeeping packaging: manifest, README commands and links", () => {
  const manifestPath = join(repoRoot, ".bb", "plugins.json");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
    plugins?: unknown[];
  };
  const entries = (manifest.plugins ?? []).filter(
    (entry): entry is Record<string, unknown> =>
      typeof entry === "object" &&
      entry !== null &&
      (entry as { name?: unknown }).name === "housekeeping",
  );
  assert.equal(entries.length, 1, "exactly one housekeeping plugin entry");
  const entry = entries[0]!;
  assert.deepEqual(
    Object.keys(entry).sort(),
    ["name", "source"],
    "housekeeping manifest entry must have exactly two fields",
  );
  assert.deepEqual(entry, {
    name: "housekeeping",
    source: "./plugins/bb-plugin-housekeeping",
  });

  for (const readmeName of ["README.md", "README.ru.md"] as const) {
    const text = readFileSync(join(repoRoot, readmeName), "utf8");
    const firstCommandAt = text.indexOf(installCommand);
    const firstH2At = text.indexOf("\n## ");
    assert.notEqual(firstCommandAt, -1, `${readmeName}: install command missing`);
    assert.ok(
      firstH2At !== -1 && firstCommandAt < firstH2At,
      `${readmeName}: install command must be in the common install block`,
    );

    const heading = "### `housekeeping`";
    const headingAt = text.indexOf(heading);
    assert.notEqual(headingAt, -1, `${readmeName}: housekeeping section missing`);
    const afterHeading = text.slice(headingAt + heading.length);
    const nextHeadingMatch = /\n(?:###|##) /.exec(afterHeading);
    const section = afterHeading.slice(
      0,
      nextHeadingMatch ? nextHeadingMatch.index : undefined,
    );
    assert.ok(
      section.includes(installCommand),
      `${readmeName}: housekeeping section must repeat the install command`,
    );
    assert.match(section, /archived threads|архивных тредов/);
    assert.match(section, /worktree/i);
    assert.match(section, /disk artifacts|дисковых артефактов/);
    assert.match(section, /temporary directories|временных каталогов/);
    assert.match(section, /orchestrator|оркестратора/i);
    assert.match(section, /rescue/i);
    assert.match(section, /fail-closed/i);

    for (const link of requiredLinks) {
      assert.ok(
        section.includes(link),
        `${readmeName}: housekeeping section must link ${link}`,
      );
      assert.ok(
        existsSync(join(repoRoot, link)),
        `${link} must exist in the repository tree`,
      );
    }
    assert.ok(
      !text.includes("docs/adr/0046-housekeeping-plugin.md"),
      `${readmeName}: forbidden stale ADR link`,
    );
    assert.doesNotMatch(section, /\bthr_[a-z0-9]+\b/i);
    assert.doesNotMatch(section, /\bproj_[a-z0-9]+\b/i);
    assert.doesNotMatch(section, /\/home\//);
  }
});
