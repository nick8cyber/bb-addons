import { parseArgs } from "node:util";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { CommentPoller } from "./inbound.ts";
import { CommandError } from "./reconcile.ts";
import type { Bridge } from "./reconcile.ts";
import { LinearError } from "./linear-client.ts";
import { workflowState } from "./sink.ts";

const usage = {
  status: "status [--json]",
  doctor: "doctor [--json]",
  sync: "sync [<thread>] [--refresh-description] [--resume-inbound <thread>] [--json]",
  link: "link <thread> <KEY-N> [--take-state] [--force] [--json]",
  unlink: "unlink <thread> [--json]",
};

const summaries = {
  status: "Показать локальное состояние",
  doctor: "Проверить настройки и подключения",
  sync: "Запустить сверку и опрос",
  link: "Привязать задачу Linear",
  unlink: "Снять привязку",
};

export function status(bridge: Bridge) {
  const { config, store, linear } = bridge;
  const mirrors = store.mirrors();
  const grouped = (table: "outbox" | "inbound_comments") => store.all<{ status: string; count: number }>(
    `SELECT status,COUNT(*) AS count FROM ${table} GROUP BY status`);
  return {
    ok: true, mode: config.mode, mirror_since: store.get<number>("mirror_since") ?? null,
    budget: linear.budget.status(),
    phases: Object.fromEntries([...new Set(mirrors.map(mirror => mirror.phase))].map(phase =>
      [phase, mirrors.filter(mirror => mirror.phase === phase).length])),
    total: mirrors.length,
    mirrors: mirrors.slice(0, 100).map(m => {
      const key = config.teamFor(m.project_id);
      const team = key && store.one<{ team_id: string }>("SELECT team_id FROM team_cache WHERE team_key=?", key);
      return {
        threadId: m.thread_id, identifier: m.identifier, phase: m.phase, waitingReason: m.waiting_reason,
        waitingSince: m.phase === "waiting" ? m.last_idle_at ?? m.failed_at ?? m.updated_at : null,
        eligibility: m.eligibility, state_managed: !!m.state_managed, bind_status: m.bind_status,
        outOfScope: !key || !!team && team.team_id !== m.team_id,
      };
    }),
    outbox: grouped("outbox"), inbound: grouped("inbound_comments"),
    transitions: store.all("SELECT * FROM transitions ORDER BY id DESC LIMIT 10"),
  };
}

export async function doctor(bridge: Bridge, threadId?: string) {
  const { linear, config, store, orchestrator, plugin } = bridge;
  const checks: Array<{ code: string; level: "error" | "warning" | "info" }> = [];
  const report = (code: string, level: "error" | "warning" | "info") => checks.push({ code: bridge.clean(code), level });
  if (!config.apiKey) report("api-key-missing", "error");
  else {
    try { await linear.viewer(); }
    catch (error) {
      if (error instanceof LinearError && error.code === "auth") report("auth-failed", "error");
      else if (error instanceof LinearError && ["budget", "ratelimited"].includes(error.code)) report("budget-low", "warning");
      else report("linear-unavailable", "warning");
    }
    try {
      if (config.ownerUserId && !(await linear.user(config.ownerUserId))) report("owner-unresolved", "error");
      else if (!config.ownerUserId && !await bridge.owner()) report("owner-unresolved", "error");
    } catch { report("owner-unresolved", "error"); }
  }
  for (let index = 0; index < config.parseErrors; index++) report(`project-teams-parse:${index + 1}`, "error");
  const keys = new Set([config.defaultTeam, ...config.teams.values()].filter(key => key && key !== "-"));
  for (const key of keys) {
    try {
      const team = await linear.team(key);
      if (!team) { report(`team-not-found:${key}`, "error"); continue; }
      for (const type of ["started", "completed", "canceled"] as const) {
        if (!workflowState(team, type)) report(`no-state:${type}`, "error");
      }
      for (const name of [config.waitingLabelName, config.mirrorLabelName]) {
        if (!(await linear.labels(name)).some(label => label.team === null || label.team.id === team.id)) {
          report(`label-missing:${name}`, "info");
        }
      }
    } catch { report(`team-check-unavailable:${key}`, "error"); }
  }
  if (!(config.threadLinkBaseUrl || bridge.appUrl)) report("link-base-missing", "info");
  const probe = store.mirrors()[0]?.thread_id ?? threadId ??
    (await bridge.bb.list(0, 1).catch(() => []))[0]?.id ?? "linear-bridge-doctor-probe";
  if (!probe || !await orchestrator.threadRole(probe)) report("orchestrator-rpc", "error");
  if (await orchestrator.work() === undefined) report("orchestrator-cli", "error");
  const values = await plugin.values();
  if (!values) report("linear-plugin-absent", "info");
  else {
    if (values.threadMovesStatus === true) report("linear-plugin-thread-moves", "warning");
    if (values.prTransitions === true) report("linear-plugin-pr-transitions", "warning");
    if (values.spawnMovesStatus === true) report("linear-plugin-spawn-moves", "info");
    if (values.linkBackComment === true) report("linear-plugin-link-back", "info");
    if (values.agentWrites !== "off") report("linear-agent-writes", "warning");
  }
  if (config.mode !== "live") report(`mode-${config.mode}`, "info");
  if (linear.budget.status().mode !== "normal" && !checks.some(check => check.code === "budget-low")) report("budget-low", "warning");
  const failed = store.one<{ count: number }>("SELECT COUNT(*) AS count FROM outbox WHERE status='failed'")?.count;
  if (failed) report(`outbox-failed:${failed}`, "warning");
  for (const mirror of store.mirrors().slice(0, 100)) {
    if (mirror.bind_status?.startsWith("failed:") && !checks.some(row => row.code === "linear-rpc-bind")) report("linear-rpc-bind", "warning");
    if (mirror.eligibility === "ineligible") report(`mirror-not-coordinator:${mirror.thread_id}`, "warning");
    if (mirror.phase === "orphaned") report(`issue-gone:${mirror.thread_id}`, "warning");
    if (!mirror.state_managed) report(`state-taken-over:${mirror.thread_id}`, "warning");
  }
  const ok = !checks.some(check => check.level === "error");
  return { ok, checks, ...(ok ? {} : { error: { code: "doctor-failed", message: "Проверки выявили ошибки", hint: "См. checks" } }) };
}

type Cli = Parameters<BbPluginApi["cli"]["register"]>[0];
export function cli(bridge: Bridge, inbound: CommentPoller, exclusive: <T>(run: () => Promise<T>) => Promise<T>): Cli {
  return {
    name: "linear-bridge", summary: "Зеркала координаторов BB в Linear", rendersHelp: true,
    commands: Object.entries(usage).map(([name, command]) => ({
      name, summary: summaries[name as keyof typeof summaries], usage: `bb linear-bridge ${command}`,
    })),
    async run(argv, context) {
      const json = argv.includes("--json");
      const [command, ...args] = argv;
      const respond = (result: { ok: boolean; [key: string]: unknown }, fallback = "Готово") => ({
        exitCode: result.ok ? 0 : 1,
        stdout: json ? JSON.stringify(result, (_, value) => typeof value === "string" ? bridge.clean(value) : value) + "\n" : bridge.clean(fallback) + "\n",
      });
      if (!command || argv.includes("--help") || argv.includes("-h")) {
        return respond({ ok: true, usage }, Object.values(usage).map(line => "bb linear-bridge " + line).join("\n"));
      }
      try {
        if (!Object.hasOwn(usage, command)) throw new CommandError("unknown-command");
        const parsed = parseArgs({
          args, allowPositionals: true, strict: true, options: {
            json: { type: "boolean" },
            ...(command === "sync" ? { "refresh-description": { type: "boolean" }, "resume-inbound": { type: "string" } } : {}),
            ...(command === "link" ? { "take-state": { type: "boolean" }, force: { type: "boolean" } } : {}),
          },
        });
        const [id, identifier] = parsed.positionals;
        if (command === "link" ? parsed.positionals.length !== 2 || !/^[A-Z][A-Z0-9]*-\d+$/i.test(identifier)
          : command === "unlink" ? parsed.positionals.length !== 1
          : command === "sync" ? parsed.positionals.length > 1 : parsed.positionals.length !== 0) {
          throw new CommandError("invalid-arguments");
        }
        if (command === "status") {
          const value = status(bridge);
          return respond(value, `Режим ${value.mode}. Зеркал ${value.total}.\n` +
            value.mirrors.map(m => `${m.identifier ?? m.threadId} ${m.phase}`).join("\n"));
        }
        if (command === "doctor") {
          const result = await doctor(bridge, context.threadId);
          return respond(result, result.checks.map(check => `${check.level} ${check.code}`).join("\n") || "Проверки прошли");
        }
        if (bridge.stopped()) throw new CommandError("mode-off");
        return await exclusive(async () => {
          if (command === "link") {
            const mirror = await bridge.link(id, identifier.toUpperCase(), !!parsed.values.force, !!parsed.values["take-state"]);
            await bridge.outbox.drain();
            return respond({ ok: true, identifier: mirror.identifier, phase: mirror.phase });
          }
          if (command === "unlink") {
            await bridge.unlink(id);
            await bridge.outbox.drain();
            return respond({ ok: true });
          }
          const resume = parsed.values["resume-inbound"];
          if (typeof resume === "string") inbound.resume(resume);
          bridge.clearTeamCache();
          await bridge.reconcile(id, !!parsed.values["refresh-description"]);
          await inbound.poll();
          await inbound.deliver();
          await bridge.outbox.drain();
          return respond({ ok: true });
        });
      } catch (error) {
        const code = error instanceof CommandError || error instanceof LinearError ? error.code
          : error instanceof TypeError ? "invalid-arguments" : "operation-unavailable";
        return respond({ ok: false, error: { code, message: "Команда не выполнена", hint: "Проверь аргументы и вывод doctor" } },
          `Команда не выполнена (${code})`);
      }
    },
  };
}
