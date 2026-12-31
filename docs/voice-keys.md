# Shared voice API keys

Open **Settings → Plugins → Gemini STT Live Voice → API keys** over HTTPS or on localhost. The manager follows the browser language (Russian or English). Install Voice STT to manage keys even if you only use another plugin.

| Provider | Consumers |
| --- | --- |
| Gemini | Voice STT, Live Call, Speak on Google's endpoint, External Compact |
| Groq | Voice STT transcription fallback after Codex |

## Add and rotate keys

1. Choose Gemini or Groq. Select **Add key** and paste one credential. Names are optional and visible to anyone who can open settings.
2. Select **Save and check**. Saving and checking are separate. A duplicate highlights the existing card and keeps its name, position, enabled state and history.
3. Add a different key for each backup. Open **•••** on a card to reorder, rename, disable or delete it. Deleting a key removes its local counters. Revoke compromised credentials at the provider as well.
4. Use **Check all** to query the model catalogue for enabled keys. A successful check does not guarantee access or available quota for every model. Only work requests count toward successes and failures.

The first available key normally goes first. Live Call keeps its session key and prefers a spare for its separate reasoning engine. Before reconnecting, Live Call skips disabled, removed and paused credentials from the starting list. New credentials become available on the next call. A quota error starts a one-minute cooldown, an authentication error starts at 15 minutes and a network failure at 15 seconds. Repeated failures extend the pause. Speak tracks model-specific quota separately. After a pause the next request can use the key at its original priority. Credentials in one Google project can share quota.

For a custom Speak endpoint set **Proxy URL** and **Custom proxy key** in Speak. Shared Google keys never go to this endpoint. If an older installation used the Google field for a proxy, enter the proxy credential in the dedicated field.

## Upgrading and backups

Keep the repository layout when building an individual plugin. Run `npm ci` in the plugin directory before `bb plugin build .` so npm links the local `@bb-addons/voice-keys` package from [shared](../shared/voice-keys.ts). Stop calls and dictation and upgrade all four consumers together. Older builds cannot read the encrypted database.

On first start each plugin imports its own previous bb secret fields once. Empty lines and repeated credentials are ignored. The importer leaves bb-owned files untouched. An existing pool is upgraded in a SQLite transaction, preserving disabled entries, order, cooldowns and counters. Protect previous backups and any original bb secret files separately.

Each bb data directory has a separate namespace. On the server, back up both locations securely and separately.

- `~/.local/share/bb-voice-pools/<namespace>/shared-voice-keys/pool.sqlite` stores AES-256-GCM ciphertext, keyed fingerprints and readable metadata such as labels and counters.
- `~/.config/bb-voice-pools/<namespace>/master.key` holds 32 random bytes. Both files are created with owner-only permissions (0600 on POSIX). Losing the master key makes the encrypted credentials unrecoverable. A missing or mismatched key stops access.

Encryption protects a copied database. Processes with access to both files can recover credentials. Use only a trusted bb server and primary host. Voice STT sends the required credentials to the primary host for transcription. The settings list returns metadata only.
