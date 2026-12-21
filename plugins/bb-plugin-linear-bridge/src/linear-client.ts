import { z } from "zod";
import type { Store } from "./store.ts";

export function parseResetAt(value: string | null, now: number) {
  if (!value?.trim()) return null;
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0) return null;
  if (number >= 1e12) return number;
  if (number >= 1e9) return number * 1000;
  return now + number * 1000;
}

type Limits = { limit: number | null; remaining: number | null; reset: number | null };
interface Snapshot {
  times: number[];
  requests?: Limits;
  complexity?: Limits;
  blockedUntil?: number;
}
export class Budget {
  readonly store: Store;
  readonly now: () => number;
  readonly maximum: number;
  private snapshot: Snapshot;

  constructor(store: Store, now: () => number, maximum: number) {
    this.store = store;
    this.now = now;
    this.maximum = maximum;
    this.snapshot = store.get<Snapshot>("budget_snapshot", true) ?? { times: [] };
  }

  private prune() { this.snapshot.times = this.snapshot.times.filter(at => at > this.now() - 3600000); }
  status() {
    this.prune();
    const { blockedUntil, requests, complexity } = this.snapshot;
    const fraction = (limits?: Limits) => limits?.limit && limits.remaining !== null &&
      (limits.reset === null || limits.reset > this.now()) ? limits.remaining / limits.limit : 1;
    const left = Math.min(fraction(requests), fraction(complexity));
    const count = this.snapshot.times.length;
    const mode = (blockedUntil ?? 0) > this.now() ? "blocked"
      : count >= this.maximum || left < 0.05 ? "critical"
      : count >= this.maximum * 0.8 || left < 0.2 ? "slow" : "normal";
    return { mode, count, requests, complexity, blockedUntil };
  }
  record() {
    this.prune();
    this.snapshot.times.push(this.now());
    this.persist();
  }
  observe(headers: Headers, limited: boolean) {
    const read = (family: string): Limits | undefined => {
      const prefix = `x-ratelimit-${family}-`;
      const numeric = (name: string) => {
        const value = headers.get(prefix + name);
        return value !== null && Number.isFinite(Number(value)) ? Number(value) : null;
      };
      const limit = numeric("limit"), remaining = numeric("remaining");
      const reset = parseResetAt(headers.get(prefix + "reset"), this.now());
      return limit === null && remaining === null && reset === null ? undefined : { limit, remaining, reset };
    };
    const requests = read("requests"), complexity = read("complexity");
    if (requests) this.snapshot.requests = requests;
    if (complexity) this.snapshot.complexity = complexity;
    if (limited) this.snapshot.blockedUntil = Math.max(requests?.reset ?? 0, complexity?.reset ?? 0) ||
      this.now() + 900000;
    this.persist();
  }
  private persist() { this.store.set("budget_snapshot", this.snapshot, true); }
  pollDelay(seconds: number) { return Math.min(300, seconds * (this.status().mode === "slow" ? 4 : 1)); }
}

type ErrorCode = "auth" | "ratelimited" | "budget" | "invalid" | "transient" | "exists" | "not-found";
export class LinearError extends Error {
  readonly code: ErrorCode;
  constructor(code: ErrorCode) { super(code); this.code = code; }
}

const id = z.object({ id: z.string().min(1) });
const viewer = id.extend({ name: z.string().optional() });
const state = id.extend({ type: z.string(), position: z.number(), name: z.string().optional() });
export const issueSchema = id.extend({
  identifier: z.string(), url: z.string(), title: z.string(),
  description: z.string().nullable().optional(),
  team: id, state: id.extend({ type: z.string().optional() }).optional(),
  labels: z.object({ nodes: z.array(id) }).optional(),
  archivedAt: z.string().nullable().optional(), trashed: z.boolean().optional(),
});
export type Issue = z.infer<typeof issueSchema>;
const teamSchema = id.extend({ key: z.string(), states: z.object({ nodes: z.array(state) }) });
export type Team = z.infer<typeof teamSchema>;
const labelSchema = id.extend({ name: z.string(), team: id.nullable() });
const pageInfo = z.object({ hasNextPage: z.boolean(), endCursor: z.string().nullable() });
const labelsPage = z.object({ issueLabels: z.object({ nodes: z.array(labelSchema), pageInfo }) });
const comment = id.extend({
  body: z.string(), createdAt: z.string(), user: id.nullable(), botActor: z.object({ id: z.string().nullable() }).nullable(), externalUser: id.nullable(),
  parent: id.extend({ body: z.string() }).nullable(), issue: id.extend({ identifier: z.string(), team: id, trashed: z.boolean().optional() }),
});
export type Comment = z.infer<typeof comment>;
const issueFields = "id identifier url title description team { id } state { id type } labels { nodes { id } } archivedAt trashed";

export class LinearClient {
  readonly budget: Budget;
  private key: string;
  private transport: typeof fetch;
  authFailed = false;

  constructor(key: string, budget: Budget, transport = fetch) {
    this.key = key;
    this.budget = budget;
    this.transport = transport;
  }

  async query<T>(query: string, variables: object, schema: z.ZodType<T>, priority = false): Promise<T> {
    if (!this.key || this.authFailed) throw new LinearError("auth");
    const { mode } = this.budget.status();
    if (mode === "blocked") throw new LinearError("ratelimited");
    if (mode === "critical" && !priority) throw new LinearError("budget");
    this.budget.record();
    let response: Response;
    let envelope: unknown;
    try {
      response = await this.transport("https://api.linear.app/graphql", {
        method: "POST", redirect: "error", signal: AbortSignal.timeout(15000),
        headers: { authorization: this.key, "content-type": "application/json" },
        body: JSON.stringify({ query, variables }),
      });
      if (response.ok || response.status === 400) envelope = await response.json().catch(() => undefined);
    } catch { throw new LinearError("transient"); }
    const result = z.object({
      data: z.unknown().optional(),
      errors: z.array(z.object({ message: z.string(), extensions: z.record(z.string(), z.unknown()).optional() })).optional(),
    }).safeParse(envelope);
    const errors = result.success ? result.data.errors ?? [] : [];
    const hasCode = (code: string) => errors.some(error => error.extensions?.code === code);
    const limited = response.status === 429 || hasCode("RATELIMITED");
    this.budget.observe(response.headers, limited);
    if (limited) throw new LinearError("ratelimited");
    if ([401, 403].includes(response.status) || hasCode("AUTHENTICATION_ERROR") || hasCode("FORBIDDEN")) {
      this.authFailed = true;
      throw new LinearError("auth");
    }
    if (response.status >= 500) throw new LinearError("transient");
    if (errors.length || !response.ok) {
      if (hasCode("ENTITY_NOT_FOUND") || hasCode("NOT_FOUND")) throw new LinearError("not-found");
      if (errors.some(error => /already exists|duplicate key/i.test(error.message))) throw new LinearError("exists");
      if (hasCode("INTERNAL_SERVER_ERROR")) throw new LinearError("transient");
      throw new LinearError("invalid");
    }
    const parsed = schema.safeParse(result.success ? result.data.data : undefined);
    if (!parsed.success) throw new LinearError("transient");
    return parsed.data;
  }

  async viewer() {
    return (await this.query("query Viewer { viewer { id name } }", {}, z.object({ viewer }))).viewer;
  }
  async user(userId: string) {
    return (await this.query("query User($id: String!) { user(id: $id) { id } }", { id: userId },
      z.object({ user: id.nullable() }))).user;
  }
  async team(key: string, priority = false) {
    return (await this.query(`query Team($key: String!) {
      teams(filter: {key:{eq:$key}}) { nodes { id key states { nodes { id name type position } } } }
    }`, { key }, z.object({ teams: z.object({ nodes: z.array(teamSchema) }) }), priority)).teams.nodes[0];
  }
  async labels(name: string, priority = false) {
    const labels: z.infer<typeof labelSchema>[] = [];
    let after: string | null = null;
    do {
      const result: z.infer<typeof labelsPage> = await this.query(`query Labels($name: String!, $after: String) {
        issueLabels(filter: {name:{eq:$name}}, first:100, after:$after) {
          nodes { id name team { id } } pageInfo { hasNextPage endCursor }
        }
      }`, { name, after }, labelsPage, priority);
      labels.push(...result.issueLabels.nodes);
      const page = result.issueLabels.pageInfo;
      if (page.hasNextPage && (!page.endCursor || page.endCursor === after)) throw new LinearError("transient");
      after = page.hasNextPage ? page.endCursor : null;
    } while (after);
    return labels;
  }
  async issue(issueId: string, priority = false) {
    try {
      return (await this.query(`query Issue($id: String!) { issue(id:$id) { ${issueFields} } }`,
        { id: issueId }, z.object({ issue: issueSchema.nullable() }), priority)).issue;
    } catch (error) {
      if (error instanceof LinearError && error.code === "not-found") return null;
      throw error;
    }
  }
  async issues(ids: string[]) {
    const result = await this.query(`query Issues($ids: [ID!]!) {
      issues(first:50, includeArchived:true, filter:{id:{in:$ids}}) { nodes { ${issueFields} } pageInfo {hasNextPage endCursor} }
    }`, { ids }, z.object({ issues: z.object({ nodes: z.array(issueSchema), pageInfo }) }));
    if (result.issues.pageInfo.hasNextPage) throw new LinearError("transient");
    return result.issues.nodes;
  }
  async comments(ids: string[], lower: number, upper: number, after: string | null) {
    return (await this.query(`query Comments($ids: [ID!]!, $lower: DateTimeOrDuration!, $upper: DateTimeOrDuration!, $after: String) {
      comments(filter:{issue:{id:{in:$ids}},createdAt:{gt:$lower,lte:$upper}},
        orderBy:createdAt,first:100,after:$after) {
        nodes { id body createdAt user { id } botActor { id } externalUser { id } parent { id body } issue { id identifier team { id } trashed } }
        pageInfo { hasNextPage endCursor }
      }
    }`, { ids, lower: new Date(lower).toISOString(), upper: new Date(upper).toISOString(), after },
    z.object({ comments: z.object({ nodes: z.array(comment), pageInfo }) }))).comments;
  }

  async createIssue(input: object) {
    const result = await this.query(`mutation CreateIssue($input: IssueCreateInput!) {
      issueCreate(input:$input) { success issue { ${issueFields} } }
    }`, { input }, z.object({ issueCreate: z.object({ success: z.literal(true), issue: issueSchema }) }), true);
    return result.issueCreate.issue;
  }
  async updateIssue(issueId: string, input: object, priority: boolean) {
    await this.query(`mutation UpdateIssue($id: String!, $input: IssueUpdateInput!) {
      issueUpdate(id:$id,input:$input) { success }
    }`, { id: issueId, input }, z.object({ issueUpdate: z.object({ success: z.literal(true) }) }), priority);
  }
  async createLabel(name: string, color: string, labelId?: string) {
    const result = await this.query(`mutation CreateLabel($input: IssueLabelCreateInput!) {
      issueLabelCreate(input:$input) { success issueLabel { id } }
    }`, { input: { name, color, id: labelId } }, z.object({ issueLabelCreate: z.object({ success: z.literal(true), issueLabel: id }) }));
    return result.issueLabelCreate.issueLabel.id;
  }
  async createComment(input: object) {
    await this.query(`mutation CreateComment($input: CommentCreateInput!) { commentCreate(input:$input) { success } }`,
      { input }, z.object({ commentCreate: z.object({ success: z.literal(true) }) }));
  }
  async reaction(commentId: string) {
    await this.query(`mutation React($input: ReactionCreateInput!) { reactionCreate(input:$input) { success } }`,
      { input: { commentId, emoji: "👀" } }, z.object({ reactionCreate: z.object({ success: z.literal(true) }) }));
  }
}
