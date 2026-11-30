import { OrchestratorError } from "./errors.js";

/** Server-side write-once/atomic-spawn contract facts required by ADR-0049. */
export interface ServerCapabilitiesSnapshot {
  atomicThreadSpawnMetadata?: boolean;
  immutablePluginMetadata?: boolean;
  /** BB server version (`system.version().currentVersion` in production). */
  version?: string | null;
}

export type ServerCapabilitiesProbe = () => Promise<
  ServerCapabilitiesSnapshot | null | undefined
>;

const parseVersion = (version: string | null | undefined): number[] | null => {
  const m = /^(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/.exec((version ?? "").trim());
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3])];
};

export function versionAtLeast(
  version: string | null | undefined,
  minimum: string,
): boolean {
  const a = parseVersion(version);
  const b = parseVersion(minimum);
  if (!a || !b) return false;
  for (let i = 0; i < 3; i++) {
    if (a[i]! > b[i]!) return true;
    if (a[i]! < b[i]!) return false;
  }
  return true;
}

const readSnapshot = async (
  probe?: ServerCapabilitiesProbe,
): Promise<ServerCapabilitiesSnapshot | null> => {
  if (!probe) return null;
  try {
    return (await probe()) ?? null;
  } catch {
    return null;
  }
};

/** ADR-0049: exact-negative `thread-not-created` is meaningful only when
 * the server commits thread row + plugin metadata atomically. A missing
 * probe is a legacy unit double; production always wires the probe. */
export async function atomicThreadSpawnMetadataSupported(
  probe?: ServerCapabilitiesProbe,
): Promise<boolean> {
  if (!probe) return true; // legacy unit double; production always wires it
  const snap = await readSnapshot(probe);
  if (!snap) return false;
  return (
    snap.atomicThreadSpawnMetadata === true ||
    versionAtLeast(snap.version, "0.50.0")
  );
}

/** Fail-closed step-1 gate for delegate/release. BB >=0.50.0 is the
 * versioned contract; explicit capability flags also accept newer/older
 * compatible servers that expose them. */
export async function requireServerMetadataContracts(
  probe?: ServerCapabilitiesProbe,
): Promise<void> {
  if (!probe) return; // legacy unit double; production always wires it
  const snap = await readSnapshot(probe);
  const versionOk = versionAtLeast(snap?.version, "0.50.0");
  if (!snap || (snap.atomicThreadSpawnMetadata !== true && !versionOk)) {
    throw new OrchestratorError(
      "server-atomic-spawn-unsupported",
      "BB server does not confirm atomic thread spawn metadata (BB >= 0.50.0 required)",
      "upgrade BB to 0.50.0 or newer",
    );
  }
  if (snap.immutablePluginMetadata !== true && !versionOk) {
    throw new OrchestratorError(
      "server-immutable-metadata-unsupported",
      "BB server does not confirm immutable plugin metadata (BB >= 0.50.0 required)",
      "upgrade BB to 0.50.0 or newer",
    );
  }
}
