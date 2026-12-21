const string = (label: string, value = "") => ({ type: "string" as const, label, default: value });
const number = (label: string, value: number) => ({ type: "number" as const, label, default: value });
const bool = (label: string) => ({ type: "boolean" as const, label, default: true });
export const descriptors = {
  apiKey: { ...string("Linear API key"), secret: true as const },
  mode: {
    type: "select" as const, label: "Mode", default: "dry-run",
    options: ["off", "dry-run", "live"],
  },
  defaultTeamKey: string("Default team", "GH"),
  projectTeams: string("Project to team mapping"),
  ownerUserId: string("Linear owner ID"),
  assignToOwner: bool("Assign new issues to owner"),
  waitingLabelName: string("Waiting label", "bb: ждёт меня"),
  mirrorLabelName: string("Mirror label", "bb: координатор"),
  archivedStateType: {
    type: "select" as const, label: "Archive state type", default: "completed",
    options: ["completed", "canceled"],
  },
  threadLinkBaseUrl: string("BB link base URL"),
  pollIntervalSec: number("Polling interval", 45),
  reconcileIntervalSec: number("Reconciliation interval", 120),
  waitingDebounceSec: number("Idle grace period", 60),
  maxRequestsPerHour: number("Hourly request budget", 600),
  stripCode: bool("Keep code in BB"),
  briefMaxChars: number("Brief length", 1500),
  commentMaxChars: number("Comment length", 4000),
  forwardSkipPrefix: string("Private comment prefix", "//"),
  ackReaction: bool("Acknowledge delivery"),
  inboundMaxPerWindow: number("Inbound comments per ten minutes", 5),
  bindLinearPlugin: bool("Bind Linear plugin chip"),
};

export function settings(values: Partial<{ [K in keyof typeof descriptors]: (typeof descriptors)[K]["default"] }> = {}) {
  const defaults = Object.fromEntries(Object.entries(descriptors).map(([key, spec]) => [key, spec.default]));
  const raw = { ...defaults, ...values } as { [K in keyof typeof descriptors]: (typeof descriptors)[K]["default"] };
  const teams = new Map<string, string>();
  let parseErrors = 0;
  for (const pair of raw.projectTeams.split(",").filter(value => value.trim())) {
    const match = /^([\w-]+)\s*=\s*([A-Z][A-Z0-9]*|-)$/i.exec(pair.trim());
    if (!match) parseErrors++;
    else teams.set(match[1], match[2].toUpperCase());
  }
  const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, Math.floor(value)));
  const mode = raw.mode === "live" ? "live" : raw.mode === "off" ? "off" : "dry-run";
  const defaultTeam = raw.defaultTeamKey.trim().toUpperCase();
  return {
    ...raw, mode, parseErrors, teams, defaultTeam,
    teamFor(projectId: string) {
      const team = teams.get(projectId) ?? defaultTeam;
      return team !== "-" && team ? team : null;
    },
    archivedStateType: raw.archivedStateType === "canceled" ? "canceled" as const : "completed" as const,
    pollIntervalSec: clamp(raw.pollIntervalSec, 30, 300),
    reconcileIntervalSec: clamp(raw.reconcileIntervalSec, 60, 900),
    waitingDebounceSec: clamp(raw.waitingDebounceSec, 0, 600),
    maxRequestsPerHour: clamp(raw.maxRequestsPerHour, 60, 2000),
    briefMaxChars: clamp(raw.briefMaxChars, 40, 10000),
    commentMaxChars: clamp(raw.commentMaxChars, 200, 20000),
    inboundMaxPerWindow: clamp(raw.inboundMaxPerWindow, 1, 1000),
  } as const;
}
export type Settings = ReturnType<typeof settings>;
