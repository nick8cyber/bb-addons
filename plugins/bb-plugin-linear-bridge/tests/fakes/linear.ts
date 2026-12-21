import type { Comment, Issue, Team } from "../../src/linear-client.ts";

const user = { id: "owner", name: "Owner" };
const team: Team = {
  id: "team", key: "GH", states: { nodes: [
    { id: "late", name: "Running later", type: "started", position: 4 },
    { id: "started", name: "En route", type: "started", position: 1 },
    { id: "complete", name: "Shipped", type: "completed", position: 3 },
    { id: "cancel", name: "Stopped", type: "canceled", position: 2 },
  ] },
};

export class FakeLinear {
  issues = new Map<string, Issue>();
  comments: Comment[] = [];
  labels = [
    { id: "wait-label", name: "bb: ждёт меня", team: null },
    { id: "mirror-label", name: "bb: координатор", team: null },
  ] as Array<{ id: string; name: string; team: { id: string } | null }>;
  requests: Array<{ name: string; vars: Record<string, any> }> = [];
  reactions: Array<{ commentId: string; emoji: string }> = [];
  viewer = user;
  teams = [team];
  hooks = new Map<string, Array<() => Response | undefined>>();
  now: () => number;
  constructor(now: () => number) { this.now = now; }

  once(name: string, callback: () => Response | undefined) {
    const hooks = this.hooks.get(name) ?? [];
    hooks.push(callback);
    this.hooks.set(name, hooks);
  }
  lose(name: string) { this.once(name + ":after", () => { throw new Error("lost response"); }); }
  count(name: string) { return this.requests.filter(entry => entry.name === name).length; }
  add(issue: Issue, id: string, extra: Partial<Comment> = {}) {
    this.comments.push({ id, body: "owner comment", createdAt: new Date(this.now()).toISOString(), user: { id: this.viewer.id },
      botActor: null, externalUser: null, parent: null, issue: { id: issue.id, identifier: issue.identifier, team: issue.team }, ...extra });
  }

  fetch: typeof fetch = async (_url, init) => {
    const { query, variables: vars } = JSON.parse(String(init?.body));
    const name = /(?:query|mutation) (\w+)/.exec(query)?.[1] ?? "";
    this.requests.push({ name, vars });
    const interceptor = this.hooks.get(name)?.shift()?.();
    if (interceptor) return interceptor;
    const data = (payload: unknown) => Response.json({ data: payload });
    const success = { success: true };
    const exists = () => Response.json({ errors: [{ message: "already exists" }] });
    const issue = this.issues.get(vars.id) ?? [...this.issues.values()].find(issue => issue.identifier === vars.id);
    let response: Response;
    switch (name) {
      case "Viewer": return data({ viewer: this.viewer });
      case "User": return data({ user: { id: vars.id } });
      case "Team": return data({ teams: { nodes: this.teams.filter(candidate => candidate.key === vars.key) } });
      case "Labels": return data({ issueLabels: { nodes: this.labels.filter(label => label.name === vars.name),
        pageInfo: { hasNextPage: false, endCursor: null } } });
      case "Issue": return data({ issue: issue ?? null });
      case "Issues": return data({ issues: { nodes: vars.ids.flatMap((id: string) => {
        const match = this.issues.get(id);
        return match ? [match] : [];
      }), pageInfo: { hasNextPage: false, endCursor: null } } });
      case "Comments": {
        const all = this.comments.filter(c => vars.ids.includes(c.issue.id) &&
          c.createdAt > vars.lower && c.createdAt <= vars.upper).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
        const start = Number(vars.after ?? 0);
        const next = Math.min(start + 100, all.length);
        const nodes = all.slice(start, next).map(comment => {
          const issue = this.issues.get(comment.issue.id);
          return issue ? { ...comment,
            issue: { id: issue.id, identifier: issue.identifier, team: issue.team, trashed: issue.trashed } } : comment;
        });
        return data({ comments: { nodes,
          pageInfo: { hasNextPage: next < all.length, endCursor: String(next) } } });
      }
      case "CreateLabel": {
        const label = { ...vars.input, id: "label-" + this.labels.length, team: null };
        if (this.labels.some(item => item.name === label.name)) return exists();
        this.labels.push(label);
        response = data({ issueLabelCreate: { ...success, issueLabel: label } });
        break;
      }
      case "CreateIssue": {
        const input = vars.input;
        if (this.issues.has(input.id)) return exists();
        const value: Issue = { id: input.id, identifier: "GH-" + (this.issues.size + 1), url: "",
          title: input.title, description: input.description ?? null, state: { id: input.stateId },
          team: { id: input.teamId }, labels: { nodes: input.labelIds.map((id: string) => ({ id })) }, trashed: false };
        this.issues.set(input.id, value);
        response = data({ issueCreate: { ...success, issue: value } });
        break;
      }
      case "UpdateIssue":
        if (!issue) throw new Error("unavailable");
        if (vars.input.title !== undefined) issue.title = vars.input.title;
        if (vars.input.description !== undefined) issue.description = vars.input.description;
        if (vars.input.stateId) issue.state = { id: vars.input.stateId };
        if (vars.input.addedLabelIds) issue.labels = { nodes: [...(issue.labels?.nodes ?? []),
          ...vars.input.addedLabelIds.filter((id: string) => !issue.labels?.nodes.some(label => label.id === id))
            .map((id: string) => ({ id }))] };
        if (vars.input.removedLabelIds) issue.labels = { nodes: (issue.labels?.nodes ?? [])
          .filter(label => !vars.input.removedLabelIds.includes(label.id)) };
        response = data({ issueUpdate: success });
        break;
      case "CreateComment": {
        const parent = this.comments.find(comment => comment.id === vars.input.parentId);
        if (this.comments.some(comment => comment.id === vars.input.id)) return exists();
        const current = this.issues.get(vars.input.issueId);
        if (!current) throw new Error("unavailable");
        this.add(current, vars.input.id, { body: vars.input.body, parent: parent ?? null });
        response = data({ commentCreate: success });
        break;
      }
      case "React":
        this.reactions.push(vars.input);
        response = data({ reactionCreate: success });
        break;
      default: throw new Error("Unsupported operation " + name);
    }
    return this.hooks.get(name + ":after")?.shift()?.() ?? response;
  };
}
