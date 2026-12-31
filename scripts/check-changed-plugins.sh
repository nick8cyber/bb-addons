#!/usr/bin/env bash
# Check only the plugins changed vs a base ref: npm test (if the plugin
# defines a "test" script) and tsc --noEmit (if it has tsconfig.json).
#
# Dependencies: `node_modules` must be a real directory carrying every
# binary the plugin's devDependencies declare — a symlink (shared store)
# or a missing .bin entry means `npm ci` runs again.
#
# Usage: scripts/check-changed-plugins.sh [base-ref]   (default: origin/main)
# Exit:  0 when every affected plugin passes, 1 on any failure.
# On failure the tail of the output lists the failed test names per
# plugin — TAP `not ok` lines and vitest `FAIL`/`×` lines; the release
# journal keeps only the tail, so the names must live there.

set -u -o pipefail

BASE="${1:-origin/main}"

cd "$(dirname "$0")/.." || exit 1

# Serialize npm ci runs of this script: npm ci holds an exclusive flock on
# .deps-install.lock in the repository root, so concurrent runs of the script
# cannot race installs or wipe node_modules/.bin mid-check. The lock file is
# gitignored.
LOCK_FILE="$(git rev-parse --show-toplevel)/.deps-install.lock"

# Resolve the canonical cross-checkout run lock path in the shared Git common
# directory so all worktrees of the same repository serialize npm test + tsc.
resolve_run_lock_file() {
  local common_dir canon_dir
  common_dir=$(git rev-parse --path-format=absolute --git-common-dir 2>/dev/null) || \
    common_dir=$(git rev-parse --git-common-dir 2>/dev/null) || return 1
  [ -n "$common_dir" ] || return 1
  canon_dir=$(cd -- "$common_dir" 2>/dev/null && pwd -P) || return 1
  printf '%s/check-changed-plugins-run.lock\n' "$canon_dir"
}

if ! git rev-parse --verify --quiet "$BASE^{commit}" >/dev/null; then
  echo "check-changed-plugins: base ref '$BASE' not found (fetch first?)" >&2
  exit 1
fi

if ! git merge-base "$BASE" HEAD >/dev/null; then
  echo "check-changed-plugins: no merge base with $BASE" >&2
  exit 1
fi

if [ -n "$(git status --porcelain --untracked-files=no)" ]; then
  echo "check-changed-plugins: working tree is dirty — commit or stash first (only committed changes are checked)" >&2
  exit 1
fi

DOCS_TYPE=$(git cat-file -t HEAD:docs 2>/dev/null || true)
if [ "$DOCS_TYPE" = "tree" ]; then
  DOCS_EMAILS_SCRIPT="scripts/check-docs-emails.mjs"
  if [ ! -f "$DOCS_EMAILS_SCRIPT" ]; then
    echo "check-changed-plugins: missing $DOCS_EMAILS_SCRIPT" >&2
    echo "check-changed-plugins: FAILED: docs-emails" >&2
    exit 1
  fi
  if ! command -v node >/dev/null 2>&1; then
    echo "check-changed-plugins: node not found in PATH" >&2
    echo "check-changed-plugins: FAILED: docs-emails" >&2
    exit 1
  fi
  if ! node "$DOCS_EMAILS_SCRIPT"; then
    echo "check-changed-plugins: FAILED: docs-emails" >&2
    exit 1
  fi
fi

CHANGED=$(git diff --name-only "$BASE"...HEAD) || {
  echo "check-changed-plugins: git diff failed" >&2
  exit 1
}

SCRIPT_CHANGED=0
if printf '%s\n' "$CHANGED" | grep -qxE 'scripts/(check-changed-plugins\.sh|check-docs-emails\.mjs)'; then
  SCRIPT_CHANGED=1
fi

PLUGIN_DIRS=()
while IFS= read -r dir; do
  [ -n "$dir" ] && PLUGIN_DIRS+=("$dir")
done <<EOF
$(
  {
    printf '%s\n' "$CHANGED" | sed -n 's|^plugins/\([^/]*\)/.*$|plugins/\1|p'
    if printf '%s\n' "$CHANGED" | grep -qxE 'shared/(voice-keys\.ts|package\.json)'; then
      printf '%s\n' plugins/bb-plugin-{voice-stt,live-call,speak,external-compact}
    fi
    if [ "$SCRIPT_CHANGED" -eq 1 ] && [ -d "plugins/bb-plugin-orchestrator" ]; then
      printf '%s\n' "plugins/bb-plugin-orchestrator"
    fi
  } | sort -u
)
EOF

if [ "${#PLUGIN_DIRS[@]}" -eq 0 ]; then
  echo "check-changed-plugins: no plugins affected vs $BASE — nothing to check"
  exit 0
fi

# Validate total run-lock wait budget for this invocation (0..7200s, default 1800s).
LOCK_BUDGET_SEC=1800
if [ -n "${BB_CHECK_LOCK_TIMEOUT_SEC:-}" ]; then
  raw_budget="$BB_CHECK_LOCK_TIMEOUT_SEC"
  if [[ "$raw_budget" =~ ^[0-9]+$ ]]; then
    trimmed_budget="${raw_budget#"${raw_budget%%[!0]*}"}"
    [ -z "$trimmed_budget" ] && trimmed_budget=0
    if [ "${#trimmed_budget}" -le 4 ] && [ "$trimmed_budget" -le 7200 ]; then
      LOCK_BUDGET_SEC="$trimmed_budget"
    else
      echo "check-changed-plugins: invalid BB_CHECK_LOCK_TIMEOUT_SEC='$raw_budget' — using 1800" >&2
    fi
  else
    echo "check-changed-plugins: invalid BB_CHECK_LOCK_TIMEOUT_SEC='$raw_budget' — using 1800" >&2
  fi
fi

# Determine whether to hold the cross-checkout run lock.
USE_RUN_LOCK=0
RUN_LOCK_FILE=""
if [ "${BB_CHECK_NO_LOCK:-}" = "1" ]; then
  echo "check-changed-plugins: BB_CHECK_NO_LOCK=1 — running checks without the cross-checkout lock" >&2
elif ! RUN_LOCK_FILE=$(resolve_run_lock_file); then
  echo "check-changed-plugins: git common dir not found — running checks without the cross-checkout lock" >&2
elif [ -n "${BB_CHECK_LOCK_HELD:-}" ] && [ "$BB_CHECK_LOCK_HELD" = "$RUN_LOCK_FILE" ]; then
  USE_RUN_LOCK=0
elif ! command -v flock >/dev/null 2>&1; then
  echo "check-changed-plugins: flock not found — running checks without the cross-checkout lock" >&2
else
  USE_RUN_LOCK=1
fi

# node_modules is usable only as a real directory where every binary the
# plugin's devDependencies declare exists under .bin — a symlink or a
# missing binary (e.g. tsc) means npm ci must run.
deps_ok() {
  local dir="$1" nm="$1/node_modules"
  [ -d "$nm" ] && [ ! -L "$nm" ] || return 1
  (cd "$dir" && node -e '
    const fs = require("fs"), path = require("path");
    const pkg = JSON.parse(fs.readFileSync("package.json", "utf8"));
    for (const dep of Object.keys(pkg.devDependencies || {})) {
      let dp;
      try {
        dp = JSON.parse(fs.readFileSync(path.join("node_modules", dep, "package.json"), "utf8"));
      } catch { process.exit(1); }
      const bin = dp.bin;
      const names = typeof bin === "string" ? [dep.split("/").pop()] : Object.keys(bin || {});
      for (const b of names) {
        if (!fs.existsSync(path.join("node_modules", ".bin", b))) process.exit(1);
      }
    }
  ')
}

failed=()
failed_tests=()
TOTAL_LOCK_WAIT_SEC=0
LOCK_BUSY=0

for (( idx=0; idx<${#PLUGIN_DIRS[@]}; idx++ )); do
  dir="${PLUGIN_DIRS[$idx]}"
  name="${dir#plugins/}"
  if [ ! -f "$dir/package.json" ]; then
    echo "==> $name: no package.json — skipped"
    continue
  fi

  echo "==> $name"
  ok=1

  if ! deps_ok "$dir"; then
    (
      flock -x 200 || exit 1
      # Double-checked locking: a concurrent process may have finished
      # `npm ci` while we waited for the lock — no need to reinstall.
      if ! deps_ok "$dir"; then
        # a node_modules symlink points into a shared store — `npm ci`
        # would delete every entry INSIDE the link target (the store of
        # the main checkout or other worktrees). Unlink it first
        # (rm -f, never -r); npm ci then creates a real directory.
        if [ -L "$dir/node_modules" ]; then rm -f "$dir/node_modules"; fi
        # The release pipeline runs the checks from the plugin host process
        # with NODE_ENV=production, where npm omits devDependencies — tsc and
        # other devDeps would go missing. --include=dev overrides the omit.
        echo "    npm ci --include=dev"
        (cd "$dir" && nice -n 19 npm ci --include=dev --silent) || exit 1
      fi
    ) 200>"$LOCK_FILE" || ok=0
  fi

  has_test=0
  if [ "$ok" -eq 1 ] && [ -n "$(cd "$dir" && npm pkg get scripts.test 2>/dev/null | grep -v '^{}')" ]; then
    has_test=1
  fi
  has_tsc=0
  if [ "$ok" -eq 1 ] && [ -f "$dir/tsconfig.json" ]; then
    has_tsc=1
  fi

  run_lock_acquired=0
  if [ "$ok" -eq 1 ] && [ "$USE_RUN_LOCK" -eq 1 ] && { [ "$has_test" -eq 1 ] || [ "$has_tsc" -eq 1 ]; }; then
    if exec 9>>"$RUN_LOCK_FILE"; then
      if flock -n 9; then
        run_lock_acquired=1
      else
        remaining=$((LOCK_BUDGET_SEC - TOTAL_LOCK_WAIT_SEC))
        if [ "$remaining" -le 0 ]; then
          remaining=0
          echo "    $name: run lock not acquired in ${remaining}s"
          failed_tests+=("$name: run lock timeout (${remaining}s)")
          LOCK_BUSY=1
          ok=0
          exec 9>&-
        else
          echo "    waiting for run lock (another checkout is running checks, up to ${remaining}s)"
          wait_start=$SECONDS
          if flock -w "$remaining" 9; then
            waited=$((SECONDS - wait_start))
            TOTAL_LOCK_WAIT_SEC=$((TOTAL_LOCK_WAIT_SEC + waited))
            echo "    run lock acquired after ${waited}s"
            run_lock_acquired=1
          else
            waited=$((SECONDS - wait_start))
            if [ "$waited" -lt "$remaining" ]; then
              waited="$remaining"
            fi
            TOTAL_LOCK_WAIT_SEC=$((TOTAL_LOCK_WAIT_SEC + waited))
            echo "    $name: run lock not acquired in ${remaining}s"
            failed_tests+=("$name: run lock timeout (${remaining}s)")
            LOCK_BUSY=1
            ok=0
            exec 9>&-
          fi
        fi
      fi
    else
      echo "check-changed-plugins: failed to open run lock — running checks without the cross-checkout lock" >&2
    fi
  fi

  if [ "$ok" -eq 1 ] && [ "$has_test" -eq 1 ]; then
    echo "    npm test"
    test_log=$(mktemp "${TMPDIR:-/tmp}/check-plugins-test-XXXXXX.log")
    if [ "$run_lock_acquired" -eq 1 ]; then
      (cd "$dir" && BB_CHECK_LOCK_HELD="$RUN_LOCK_FILE" nice -n 19 npm test) 9>&- >"$test_log" 2>&1
    else
      (cd "$dir" && nice -n 19 npm test) >"$test_log" 2>&1
    fi
    test_rc=$?
    if [ "$test_rc" -eq 0 ]; then
      cat "$test_log"
    else
      ok=0
      cat "$test_log"
      # Failing test names — TAP `not ok` lines and vitest
      # `FAIL`/`×`/`✗` lines — the summary below keeps them inside
      # the journal tail (nested subtests included, deduped).
      while IFS= read -r line; do
        [ -n "$line" ] && failed_tests+=("$name: $line")
      done <<EOF2
$(grep -E '^[[:space:]]*(not ok |FAIL[[:space:]]|[×✗✘][[:space:]])' "$test_log" | sed 's/^[[:space:]]*//' | sort -u)
EOF2
    fi
    rm -f "$test_log"
  fi

  if [ "$ok" -eq 1 ] && [ "$has_tsc" -eq 1 ]; then
    echo "    npx --no-install tsc --noEmit"
    if [ "$run_lock_acquired" -eq 1 ]; then
      (cd "$dir" && BB_CHECK_LOCK_HELD="$RUN_LOCK_FILE" nice -n 19 npx --no-install tsc --noEmit) 9>&- || ok=0
    else
      (cd "$dir" && nice -n 19 npx --no-install tsc --noEmit) || ok=0
    fi
  fi

  if [ "$run_lock_acquired" -eq 1 ]; then
    exec 9>&-
    run_lock_acquired=0
  fi

  if [ "$ok" -eq 1 ]; then
    echo "    $name: OK"
  else
    echo "    $name: FAILED"
    failed+=("$name")
  fi

  if [ "$LOCK_BUSY" -eq 1 ]; then
    for (( rem=idx+1; rem<${#PLUGIN_DIRS[@]}; rem++ )); do
      rem_dir="${PLUGIN_DIRS[$rem]}"
      rem_name="${rem_dir#plugins/}"
      if [ ! -f "$rem_dir/package.json" ]; then
        continue
      fi
      echo "==> $rem_name: not checked (run queue busy)"
      failed+=("$rem_name")
      failed_tests+=("$rem_name: not checked (run queue busy)")
    done
    break
  fi
done

if [ "${#failed[@]}" -gt 0 ]; then
  echo "check-changed-plugins: FAILED: ${failed[*]}" >&2
  if [ "${#failed_tests[@]}" -gt 0 ]; then
    echo "check-changed-plugins: failed tests:" >&2
    printf '    %s\n' "${failed_tests[@]}" >&2
  fi
  if [ "$LOCK_BUSY" -eq 1 ]; then
    echo "check-changed-plugins: run queue busy — another checkout or release holds the run lock (waited ${TOTAL_LOCK_WAIT_SEC}s); retry" >&2
  fi
  exit 1
fi

echo "check-changed-plugins: all affected plugins passed (${#PLUGIN_DIRS[@]})"
exit 0
