/**
 * May a tree be run on the host? (orchestrator §64.7 п.6, r34.96, PLUG-648)
 *
 * A commit of a public round is foreign code until a static code review of
 * the whole range up to it says OK. Origin is a property of commits, not of
 * names: any commit with an unadmitted public one in its history is refused,
 * whichever task, branch or alias leads to it.
 */
import { OrchestratorError } from "./errors.js";
import type { T } from "./i18n/index.js";
import { attachPublicShas, STATIC_REVIEW_PROVIDERS } from "./public-egress.js";
import { isGuardedRound } from "./public-packet.js";
import { publicReviewRangeProblem } from "./public-review-range.js";
import type { DelegationRow, DelegationStore } from "./store.js";
import { projectGit } from "./trusted-git.js";
import { parseDelegateAttach, serializeDelegateAttach } from "./zero-leak-gate.js";

const FULL_SHA_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
/** Names given by `finishPublicRound`. */
const PUBLIC_BRANCH_RE = /-public-\d+$/;

export interface PublicReviewRange {
  base: string;
  head: string;
}

/** `attach.public_review` of a code review: the pinned range, then — written
 * by the store with the outcome — the verdict, and `admitted` once the second
 * barrier has passed. An admission does not lapse with old events, nor when
 * the mask patterns of the review provider change later. */
interface PublicReviewRecord extends PublicReviewRange {
  verdict?: unknown;
  blockers?: unknown;
  target?: unknown;
  admitted?: boolean;
}

/** The range pinned by the orchestrator when it launched a code review. The
 * reviewer's report never overrides it. */
export function attachPublicReview(attach: string | null | undefined): PublicReviewRecord | null {
  const raw = parseDelegateAttach(attach).public_review as PublicReviewRecord | null | undefined;
  return typeof raw?.base === "string" && FULL_SHA_RE.test(raw.base) &&
    typeof raw.head === "string" && FULL_SHA_RE.test(raw.head)
    ? raw
    : null;
}

export function withPublicReview(
  attach: string | null | undefined,
  range: PublicReviewRange | null,
): string | null {
  const obj = parseDelegateAttach(attach);
  if (range) obj.public_review = { base: range.base, head: range.head };
  else delete obj.public_review;
  return serializeDelegateAttach(obj);
}

export const isStaticReviewProvider = (provider: string | null | undefined): boolean =>
  (STATIC_REVIEW_PROVIDERS as readonly string[]).includes(provider ?? "");

export type PublicAdmission =
  /** `sha` is `null` when public rounds are no concern of this launch: then
   * the caller goes on with the name it had, as before. */
  | { admitted: true; sha: string | null }
  /** `base` — the nearest ancestor that may be launched by itself. */
  | { admitted: false; sha: string | null; base: string | null };

type AdmissionStore = Pick<DelegationStore, "publicOriginRows" | "publicReviewRows" | "get" | "setAttach">;

/** §64.7 п.6 «Порядок проверки». Without a single public round on the stand
 * this reads nothing but the delegation table: no request to bb or Git. */
export async function publicAdmission(input: {
  store: AdmissionStore;
  /** A function is asked only when public rounds exist at all. */
  repoRoot: string | null | undefined | (() => Promise<string | null | undefined>);
  ref: string;
  /** Decides what an unreadable ref means: a project that has public rounds
   * is refused, a project that never had any is left alone. */
  projectId?: string | null;
  /** @internal Test seam overriding project Git calls. */
  git?: (args: readonly [string, ...string[]], lines?: readonly string[]) => Promise<string[]>;
}): Promise<PublicAdmission> {
  const { store } = input;
  const ref = input.ref.trim();
  const origins = new Map<string, DelegationRow[]>();
  for (const row of store.publicOriginRows()) {
    const shas = new Set(attachPublicShas(row.attach));
    if (row.result_sha && isGuardedRound(row.attach)) shas.add(row.result_sha.toLowerCase());
    for (const sha of shas) origins.set(sha, [...(origins.get(sha) ?? []), row]);
  }
  if (!origins.size) return { admitted: true, sha: null };

  const ownRounds = input.projectId != null &&
    [...origins.values()].flat().some((row) => row.project_id === input.projectId);
  const repoRoot = typeof input.repoRoot === "function" ? await input.repoRoot() : input.repoRoot;
  const git =
    input.git ??
    (async (args: readonly [string, ...string[]], lines: readonly string[] = []) =>
      (await projectGit(repoRoot!, args, { input: lines.map((line) => `${line}\n`).join("") }))
        .stdout.toString("utf8").split("\n").filter(Boolean));
  const sha = repoRoot && ref && !ref.startsWith("-")
    ? (await git(["rev-parse", "--verify", "--quiet", "--end-of-options", `${ref}^{commit}`]).catch(() => []))[0]
    : undefined;
  if (!sha) {
    const name = ref.toLowerCase();
    const suspicious = ownRounds || PUBLIC_BRANCH_RE.test(ref) ||
      (/^[0-9a-f]{7,64}$/.test(name) && [...origins.keys()].some((known) => known.startsWith(name)));
    return { admitted: !suspicious, sha: null, base: null };
  }

  // The commit is known: whatever goes wrong from here on is a refusal.
  try {
    // A history cut after the round may hide a public commit behind the cut.
    if (ownRounds && (await git(["rev-parse", "--is-shallow-repository"]))[0] !== "false") {
      return { admitted: false, sha, base: null };
    }
    const objects = await git(["cat-file", "--batch-check"], [...origins.keys()]);
    if (objects.length !== origins.size) throw new Error("incomplete answer");
    if (objects.every((line) => line.endsWith(" missing"))) return { admitted: true, sha: ownRounds ? sha : null };
    // §64.7 п.6 (r34.97): a foreign repository that holds a known public object
    // cannot be walked safely while shallow — `rev-list` exits 0 at the cut.
    if (!ownRounds && (await git(["rev-parse", "--is-shallow-repository"]))[0] !== "false") {
      return { admitted: false, sha, base: null };
    }

    /** Children before parents. */
    const order: string[] = [];
    const parents = new Map<string, string[]>();
    for (const line of await git(["rev-list", "--topo-order", "--parents", "--stdin"], [sha])) {
      const [commit, ...rest] = line.split(" ");
      order.push(commit!);
      parents.set(commit!, rest);
    }

    // The last verdict on a commit counts, among the reviews of its own task
    // and project: a later CHANGES takes an OK back, a foreign one does not.
    const reviews = new Map<string, { row: DelegationRow; range: PublicReviewRecord }>();
    for (const row of store.publicReviewRows()) {
      const range = attachPublicReview(row.attach);
      if (!range?.verdict || (range.target !== undefined && range.target !== "code")) continue;
      if (origins.get(range.head)?.some((origin) =>
        origin.task_key === row.task_key && (origin.project_id ?? null) === (row.project_id ?? null))) {
        reviews.set(range.head, { row, range });
      }
    }

    /** Everything reachable from `head`, itself included. */
    const history = (head: string): Set<string> => {
      const seen = new Set<string>([head]);
      for (const commit of seen) for (const parent of parents.get(commit)!) seen.add(parent);
      return seen;
    };
    /** Per commit, the public commits behind it and whether an OK standing in
     * its own history opens each. An OK opens its head and what grows from
     * it, so an earlier public commit stays closed when launched by itself. */
    const behind = new Map<string, ReadonlyMap<string, boolean>>();
    const launchable = (commit: string) => [...behind.get(commit)!.values()].every(Boolean);
    /** The nearest commit of `head`'s history that may be launched itself. */
    const lastAdmitted = (head: string): string | null => {
      const inside = history(head);
      return order.find((commit) => commit !== head && inside.has(commit) && launchable(commit)) ?? null;
    };
    const opens = async (head: string): Promise<boolean> => {
      const review = reviews.get(head);
      if (review?.range.verdict !== "OK" || review.range.blockers !== 0 || !isStaticReviewProvider(review.row.provider)) return false;
      const base = lastAdmitted(head);
      // The pinned base is the last admitted one or its ancestor: a shorter
      // diff has not shown the reviewer everything.
      if (!base || !history(base).has(review.range.base)) return false;
      if (review.range.admitted) return true;
      if (await publicReviewRangeProblem({
        repoRoot: repoRoot!, base: review.range.base, head, projectId: review.row.project_id ?? null,
      }) !== null) return false;
      const obj = parseDelegateAttach(store.get(review.row.id)?.attach);
      obj.public_review = { ...review.range, admitted: true };
      store.setAttach(review.row.id, serializeDelegateAttach(obj));
      return true;
    };
    for (const commit of [...order].reverse()) {
      const inherited = parents.get(commit)!.map((parent) => behind.get(parent)!);
      if (inherited.length === 1 && !origins.has(commit)) {
        behind.set(commit, inherited[0]!);
        continue;
      }
      const known = new Map<string, boolean>();
      for (const map of inherited) for (const [origin, open] of map) known.set(origin, open || known.get(origin) === true);
      if (origins.has(commit)) {
        known.set(commit, false);
        if (await opens(commit)) for (const origin of known.keys()) known.set(origin, true);
      }
      behind.set(commit, known);
    }
    return launchable(sha) ? { admitted: true, sha } : { admitted: false, sha, base: lastAdmitted(sha) };
  } catch {
    return { admitted: false, sha, base: null };
  }
}

export const publicResultNotAdmitted = (t: T): OrchestratorError =>
  new OrchestratorError("public-result-not-admitted", t("pub.notAdmitted"), t("pub.notAdmittedHint"));

/** `skippedRoutes` — every route passed over, whatever kept it out. */
export const publicReviewRouteUnavailable = (t: T, skippedRoutes: string[]): OrchestratorError =>
  new OrchestratorError(
    "public-review-route-unavailable",
    t("pub.reviewRoute", { routes: skippedRoutes.join(", ") || "—" }),
    t("pub.reviewRouteHint", { providers: STATIC_REVIEW_PROVIDERS.join(", ") }),
    { skippedRoutes },
  );

/** Refuse before anything of the tree runs; otherwise the SHA to work on
 * instead of a name that may move (`null` — nothing public is known). */
export async function requirePublicAdmission(
  input: Parameters<typeof publicAdmission>[0] & { t: T },
): Promise<string | null> {
  const state = await publicAdmission(input);
  if (!state.admitted) throw publicResultNotAdmitted(input.t);
  return state.sha;
}
