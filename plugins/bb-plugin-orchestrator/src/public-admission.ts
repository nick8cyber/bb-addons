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
  /** `base` — the nearest ancestor without unadmitted public commits. */
  | { admitted: false; sha: string | null; base: string | null };

type AdmissionStore = Pick<DelegationStore, "publicOriginRows" | "publicReviewRows" | "get" | "setAttach">;

/** §64.7 п.6. Without a single public round on the stand this reads nothing
 * but the delegation table, so other projects notice no difference. */
export async function publicAdmission(input: {
  store: AdmissionStore;
  repoRoot: string | null | undefined;
  ref: string;
  /** Decides what an unreadable ref means: a project that has public rounds
   * is refused, a project that never had any is left alone. */
  projectId?: string | null;
}): Promise<PublicAdmission> {
  const { store, repoRoot } = input;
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
  const unknown = (): PublicAdmission => {
    const name = ref.toLowerCase();
    const suspicious = ownRounds || PUBLIC_BRANCH_RE.test(ref) ||
      (/^[0-9a-f]{7,64}$/.test(name) && [...origins.keys()].some((sha) => sha.startsWith(name)));
    return suspicious ? { admitted: false, sha: null, base: null } : { admitted: true, sha: null };
  };
  if (!repoRoot || !ref || ref.startsWith("-")) return unknown();

  // The last verdict on a commit counts: a later CHANGES takes an OK back.
  const reviews = new Map<string, { row: DelegationRow; range: PublicReviewRecord; ok: boolean }>();
  for (const row of store.publicReviewRows()) {
    const range = attachPublicReview(row.attach);
    if (!range?.verdict || !origins.has(range.head) || (range.target !== undefined && range.target !== "code")) continue;
    reviews.set(range.head, {
      row, range, ok: range.verdict === "OK" && range.blockers === 0 && isStaticReviewProvider(row.provider),
    });
  }

  let sha: string;
  /** Children before parents. */
  let order: string[] = [];
  const parents = new Map<string, string[]>();
  const readHistory = async (heads: string[]) => {
    const { stdout } = await projectGit(repoRoot, ["rev-list", "--topo-order", "--parents", "--stdin"], {
      input: `${heads.join("\n")}\n`,
    });
    order = stdout.toString("utf8").split("\n").filter(Boolean).map((line) => {
      const [commit, ...rest] = line.split(" ");
      parents.set(commit!, rest);
      return commit!;
    });
  };
  try {
    sha = (await projectGit(repoRoot, ["rev-parse", "--verify", "--quiet", "--end-of-options", `${ref}^{commit}`]))
      .stdout.toString("utf8").trim();
    await readHistory([sha]);
  } catch {
    return unknown();
  }
  if (!order.some((commit) => origins.has(commit))) return { admitted: true, sha: ownRounds ? sha : null };
  // From here on a public commit is known to be behind the ref: whatever goes
  // wrong below leaves it refused.
  try {
    // The OK that opens a commit may stand on a later one, outside its
    // history: a fix reviewed over the whole range opens the first result.
    const heads = [...reviews].filter(([, review]) => review.ok).map(([head]) => head);
    const { stdout } = await projectGit(repoRoot, ["cat-file", "--batch-check"], { input: `${heads.join("\n")}\n` });
    const here = stdout.toString("utf8").split("\n").filter((line) => / commit \d+$/.test(line)).map((line) => line.split(" ")[0]!);
    if (here.length) await readHistory([sha, ...here]);
  } catch {
    return { admitted: false, sha, base: null };
  }
  const pending = new Set(order.filter((commit) => origins.has(commit)));

  /** Everything reachable from `head`, itself included. */
  const history = (head: string): Set<string> => {
    const seen = new Set<string>([head]);
    for (const commit of seen) for (const parent of parents.get(commit) ?? []) seen.add(parent);
    return seen;
  };
  /** The nearest commit of `head`'s history with no pending one behind it. */
  const lastAdmitted = (head: string): string | null => {
    const inside = history(head);
    const tainted = new Set<string>();
    for (let i = order.length - 1; i >= 0; i -= 1) {
      const commit = order[i]!;
      if (pending.has(commit) || parents.get(commit)!.some((parent) => tainted.has(parent))) tainted.add(commit);
    }
    return order.find((commit) => inside.has(commit) && !tainted.has(commit)) ?? null;
  };

  for (let progress = true; progress;) {
    progress = false;
    for (const [head, review] of reviews) {
      if (!review.ok || !pending.has(head)) continue;
      const sameTask = origins.get(head)!.some((origin) =>
        origin.task_key === review.row.task_key && (origin.project_id ?? null) === (review.row.project_id ?? null));
      const base = lastAdmitted(head);
      // The pinned base is the last admitted one or its ancestor: a shorter
      // diff has not shown the reviewer everything.
      if (!sameTask || !base || !history(base).has(review.range.base)) continue;
      if (!review.range.admitted) {
        if (await publicReviewRangeProblem({
          repoRoot, base: review.range.base, head, projectId: review.row.project_id ?? null,
        }) !== null) {
          review.ok = false;
          continue;
        }
        const obj = parseDelegateAttach(store.get(review.row.id)?.attach);
        obj.public_review = { ...review.range, admitted: true };
        store.setAttach(review.row.id, serializeDelegateAttach(obj));
      }
      const covered = history(head);
      for (const commit of history(review.range.base)) covered.delete(commit);
      for (const commit of covered) pending.delete(commit);
      progress = true;
    }
  }
  const base = lastAdmitted(sha);
  return base === sha ? { admitted: true, sha } : { admitted: false, sha, base };
}

export const publicResultNotAdmitted = (t: T): OrchestratorError =>
  new OrchestratorError("public-result-not-admitted", t("pub.notAdmitted"), t("pub.notAdmittedHint"));

export const publicReviewRouteUnavailable = (t: T, route: string | null, skippedRoutes: string[] = []): OrchestratorError =>
  new OrchestratorError(
    "public-review-route-unavailable",
    t("pub.reviewRoute", { route: route ?? "—" }),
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
