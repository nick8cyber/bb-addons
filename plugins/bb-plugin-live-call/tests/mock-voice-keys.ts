import { vi } from "vitest";

// These server tests exercise call handling without reading a developer's real credentials.
export const keys = vi.fn(() => ["synthetic-live-primary", "synthetic-live-backup"]);
vi.mock("@bb-addons/voice-keys", () => ({
  poolFor: () => ({ keys, record: vi.fn() }),
  migrateFile: vi.fn(),
  classify: vi.fn(),
}));
