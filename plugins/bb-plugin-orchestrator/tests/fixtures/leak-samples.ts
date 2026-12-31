/**
 * Leak-scan fixture paths (spec orchestrator-release §4 «Синтетические
 * пути в тестах», r8): the ONLY file allowed to carry literal
 * machine-path strings. Tests import every sample from here — a
 * literal path in any other source or test file is itself a
 * category-3 finding under the installed scanner.
 */

/** Positive samples — the category-3 scanner must flag them. */
export const LEAK_HOME_PATH = "/home/alice/work/secret";
export const LEAK_USERS_PATH = "/Users/bob/work/secret";

/** Negative samples — fixture prefixes the scanner must ignore. */
export const SAFE_HOME_PATH = "/home/example/safe/path";
export const SAFE_USERS_PATH = "/Users/example/safe/path";

/** One line with an exempt fixture prefix next to a real path —
 * the exemption is per occurrence, so this line is still a finding. */
export const MIXED_PATH_LINE = `cp ${SAFE_HOME_PATH} ${LEAK_HOME_PATH}`;

/** Positive sample — a fixture prefix glued to a real path with NO
 * separator: the exempt occurrence (`/…/example`) must not swallow
 * the slash that leads the real path's `home` segment, or the real
 * path loses its own match and the line goes silent (ревью PLUG-231
 * заход 2). */
export const GLUED_PATH_LINE = "/home/example/home/alice/work/secret";

// ── §22.1 / release §4 r11.1: samples for the pre-commit hook and
// release-scan tests. Every sample below is LITERAL — assembling a
// secret sample (concat/template/repeat) is a §5 gate bypass. The ONE
// exception is the r11.1 transition (release §4 «Переход», step 1,
// PLUG-273): the still-installed pre-r11.1 scanner counts a literal
// token/address a finding even inside this allow-listed file, so the
// category 1–2 samples come from the fixture functions `synthetic` /
// `syntheticEmail` until step 2 lands them as literals and removes
// the helpers.

/** Machine-path prefix matching the `home-path` rule. */
export const LEAK_HOME_PREFIX = "/home/alice";
/** A full machine path (the `/home/alice/p` sample of §22.1). */
export const LEAK_MACHINE_PATH = "/home/alice/p";
/** bb thread id matching the `bb-thread-id` rule — allowed here
 * because this file is a `leaks.allow` place (categories 3–4 only). */
export const LEAK_THREAD_ID = "thr_abc123def";
/** Private IP matching the `private-ip` rule — a positive cat-3
 * sample, so it lives only in this fixture file. */
export const LEAK_PRIVATE_IP = "172.16.0.9";
/** Three-octet version string — the `private-ip` rule must NOT match
 * it (only four octets are an address). */
export const IP_VERSION_LIKE = "172.16.0";
/** Transition step 1 helper (release §4 «Переход», PLUG-273): builds a
 * synthetic value — `prefix` plus `len` repeats of one char. The shape
 * (single repeated body after a known prefix, or the `EXAMPLE` marker)
 * is what `isSyntheticSecret`/`isSyntheticEmail` exempt inside `allow`
 * fixture files; step 2 replaces the calls with literals and removes
 * this function. */
export const synthetic = (prefix: string, len: number): string =>
  prefix + "x".repeat(len);

/** §4 r11.1 synthetic samples for `npm_`, `pypi-AgEI` and `sk_live_` forms.
 * Short non-token prefix literals keep them invisible to pre-update scanners;
 * `npm_` matches `SECRET_PREFIX_RE` (`EXAMPLE` and repeated-char body), while
 * `pypi-AgEI` and `sk_live_` rely on the `EXAMPLE` marker only. */
export const SYNTHETIC_NPM_EXAMPLE_TOKEN = synthetic("npm_EXAMPLE", 29);
export const SYNTHETIC_NPM_REPEATED_TOKEN = synthetic("npm_", 36);
export const SYNTHETIC_PYPI_EXAMPLE_TOKEN = synthetic("pypi-AgEIEXAMPLE", 40);
export const SYNTHETIC_STRIPE_LIVE_EXAMPLE_TOKEN = synthetic("sk_live_EXAMPLE", 20);

/** Transition step 1 helper for the category-2 sample: the WHOLE
 * address comes from one fixture function — the `EXAMPLE` marker plus
 * the `domain` — with no concatenation at the call site (release §4
 * «Переход» allows only fixture functions on step 1; assembling a
 * sample outside them is a §5 bypass). Step 2 lands it as a literal
 * and removes this function. */
export const syntheticEmail = (domain: string): string =>
  `EXAMPLE@${domain}`;

/** §4 r11.1 synthetic address. The `EXAMPLE` marker makes it exempt
 * inside this allow-listed fixture file only; the same address in any
 * other file is a category-2 `personal-email` finding. */
export const LEAK_PERSONAL_EMAIL = syntheticEmail("gmail.com");
/** §4 r11.1 synthetic secret: `ghp_` + a single repeated char. Exempt
 * inside this fixture file only; anywhere else it is a category-1
 * `github-token` finding. */
export const LEAK_GHP_SECRET = synthetic("ghp_", 36);

/** §4 r11.1 synthetic private key sample. The `EXAMPLE` marker makes it exempt
 * inside this allow-listed fixture file only; anywhere else it is a category-1
 * `private-key` finding. */
export const LEAK_PRIVATE_KEY = "-----BEGIN EXAMPLE RSA PRIVATE KEY-----";

/** §20.2 (PLUG-269): token-shaped samples for the tool-less packet
 * tests — `synthetic` keeps each exempt inside this allow-listed
 * file; the same value anywhere else is a category-1 `github-token`
 * finding. */
export const LEAK_GH_TOKEN = synthetic("ghp_", 12);
export const LEAK_GH_TOKEN_2 = synthetic("ghp_", 18);
/** The packet tests' mask pattern over the sample shape — a regex,
 * not a secret value. */
export const GH_TOKEN_RE = /ghp_[A-Za-z0-9]+/g;

/** Literal synthetic samples for zero-leak DLP. */
export const DLP_TEST_SECRET = "ghp_yyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyy";
export const DLP_TEST_PEM = `-----BEGIN EXAMPLE PRIVATE KEY-----
Ynl0ZXMtZm9yLXRlc3Rz
-----END EXAMPLE PRIVATE KEY-----`;
export const DLP_REGISTRY_SECRET = "example-auth:packages.example.test/path";
export const DLP_ENTITY_SECRET = {
  decoded: "example-report-secret",
  encoded: "exa&#109;ple-report-secret",
  beforeStderrEscape: "example<diagnostic",
  afterStderrEscape: "example&lt;diagnostic",
} as const;
export const DLP_STDERR_PATHS = {
  service: "/srv/internal/app/config.ts",
  data: "/data/vault/key.pem",
  mount: "/mnt/vol/file",
  app: "/app/config.json",
  windowsBackslash: String.raw`C:\vault\release notes.txt`,
  windowsSlash: "D:/vault/file",
  sandbox: "/tmp/bb-sandbox-t1/src/index.ts",
  configuredSandbox: "/cache/test worktree",
  configuredSandboxFile: "/cache/test worktree/src/check.ts",
} as const;
export const DLP_CONFIG_SECRETS = {
  token: "abc123",
  auth: "ZGVm",
  password: "ghi789",
  userInfo: "secret",
  proxyPassword: "pw-secret",
  identity: "def456",
  firstLine: "first part",
  secondLine: "second part",
  npmQuotedToken: String.raw`first \"quoted\" tail`,
  npmQuotedPassword: String.raw`second \'quoted\' tail`,
  yamlSingleQuoted: "first ''nested''",
  yamlDoubleQuoted: String.raw`first \"nested\"`,
  yamlEscapedValue: String.raw`exa\u006dple-quoted`,
  yamlEscapedProxy: String.raw`https://user:exa\u006dple-proxy@proxy.example.test`,
} as const;

/** Literal samples for PLUG-614 docs email check (orchestrator-release §4 r11.37).
 * None use real addresses or personal-provider domains; tests import these
 * literals directly instead of assembling addresses from parts. */
export const DOCS_EMAIL_HYPHEN_TLD = "qzpuser@zqxcorp.x-y";
export const DOCS_EMAIL_HYPHEN_TLD_LOCAL = "qzpuser";
export const DOCS_EMAIL_HYPHEN_TLD_DOMAIN = "zqxcorp.x-y";
export const DOCS_EMAIL_SUBDOMAIN = "qzpuser@sub.example.com";
export const DOCS_EMAIL_SUBDOMAIN_DOMAIN = "sub.example.com";
export const DOCS_EMAIL_PREFIX_SPOOF = "qzpuser@example.com.zqx";
export const DOCS_EMAIL_PREFIX_SPOOF_DOMAIN = "example.com.zqx";
export const DOCS_EMAIL_PREFIX_HYPHEN = "qzpuser@example.com-zqx.tld";
export const DOCS_EMAIL_PREFIX_HYPHEN_DOMAIN = "example.com-zqx.tld";
export const DOCS_EMAIL_ENC_BACKSLASH = String.raw`qzpuser\@zqxcorp.x-y`;
export const DOCS_EMAIL_ENC_PERCENT = "qzpuser%40zqxcorp.x-y";
export const DOCS_EMAIL_ENC_PERCENT_UPPER = "qzpuser%40ZQXCORP.X-Y";
export const DOCS_EMAIL_ENC_DEC = "qzpuser&#64;zqxcorp.x-y";
export const DOCS_EMAIL_ENC_HEX = "qzpuser&#x40;zqxcorp.x-y";
export const DOCS_EMAIL_ENC_HEX_UPPER = "qzpuser&#X40;ZQXCORP.X-Y";
export const DOCS_EMAIL_ENC_COMMAT = "qzpuser&commat;zqxcorp.x-y";
export const DOCS_EMAIL_ENC_COMMAT_UPPER = "qzpuser&COMMAT;ZQXCORP.X-Y";
export const DOCS_EMAIL_CYRILLIC = "иванч@почтаз.рф";
export const DOCS_EMAIL_CYRILLIC_LOCAL = "иванч";
export const DOCS_EMAIL_CYRILLIC_DOMAIN = "почтаз.рф";
export const DOCS_EMAIL_MIXED_LINE = "ok user@example.com and qzpuser@zqxcorp.x-y";
export const DOCS_EMAIL_DOUBLE_DISALLOWED = "qzpuser@zqxcorp.x-y and secondqzp@zqxother.x-y";
export const DOCS_EMAIL_INVALID_TRAIL = "qzpuser@example.com.1";
export const DOCS_EMAIL_INVALID_TRAIL_HYPHEN = "qzpuser@example.com.-zqx";
export const DOCS_EMAIL_ALLOWED_TRAIL_HYPHEN = "qzpuser@example.com-";
export const DOCS_EMAIL_ALLOWED_MODEL_LABEL = "label@claude-4.5-sonnet";
export const DOCS_EMAIL_TRAIL_HYPHEN_DISALLOWED = "qzpuser@zqxcorp.x-y-";
export const DOCS_EMAIL_TRAIL_DOT_DIGIT_DISALLOWED = "qzpuser@zqxcorp.x-y.1";
export const DOCS_EMAIL_TRAIL_DOT_YEAR_DISALLOWED = "qzpuser@zqxcorp.x-y.2026";
export const DOCS_EMAIL_TRAIL_ELLIPSIS_DISALLOWED = "qzpuser@zqxcorp.x-y...next";
export const DOCS_EMAIL_TRAIL_DOT_HYPHEN_DISALLOWED = "qzpuser@zqxcorp.x-y.-x";
export const DOCS_EMAIL_PREFIX_SPOOF_TRAIL_HYPHEN = "qzpuser@example.com.zqx-";

/** §64 (PLUG-648) synthetic samples for public-egress / egress-guard / public-round tests.
 * Kept strictly inside this allow-listed fixture file so Zero-Leak stays at 0 findings. */
export const PUBLIC_EGRESS_SAMPLES = {
  apiKey: synthetic("sk-EXAMPLE", 16),
  githubToken: synthetic("ghp_", 36),
  unmaskedToken: synthetic("npm_EXAMPLE", 29),
  personalEmail: syntheticEmail("gmail.com"),
  getbbHost: "demo-stand.getbb.app",
  serverUrl: "https://demo-stand.getbb.app",
  hostPath: "/home/alice/work/demo-repo",
  threadId: "thr_abc123def0",
  projectId: "proj_abc123def0",
  envId: "env_abc123def0",
  hostId: "host_abc123def0",
  fakeGatewayApiKey: synthetic("sk-EXAMPLE", 20),
} as const;

/** §64.7 п.3 (PLUG-648): executable text that the static review masks as a
 * key, so the reviewer would see a mark instead of the call. */
export const REVIEW_MASKED_NAME = "PrivateKey";
export const REVIEW_MASKED_CALL = `${REVIEW_MASKED_NAME}=runAnything(process.argv);`;
