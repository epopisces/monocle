# Installing, upgrading and adding a second host

Monocle has no server and no database to migrate. The Markdown in your synced vault is authoritative. Each host keeps
its own derived indexes, conversations, change proposals and secrets **outside** the vault, and your own sync tool
(Obsidian Sync, iCloud, Syncthing, Git, …) moves only the vault folder. Monocle never syncs anything itself.

## Prerequisites (per host)

- Node.js ≥ 22 (the index uses the built-in, still experimental, `node:sqlite`).
- Obsidian ≥ 1.8.7.
- GitHub Copilot CLI on `PATH`, signed in with `copilot login`. Set `MONOCLE_COPILOT_PATH` to the real executable, not an npm `.cmd` shim, if it is not found.
- Optional semantic retrieval: a running Chroma server (default `http://127.0.0.1:8000`) plus Ollama with `nomic-embed-text`.
- Optional Curator note renderer: Curator's `create-obsidian-note` installed on this host.

## Install

```sh
git clone https://github.com/epopisces/monocle && cd monocle
npm ci
npm run build
npm run bundle:plugin -- --vault "<path to vault>"   # copies the plugin into <vault>/.obsidian/plugins/monocle
```

In Obsidian, enable **Monocle** under Community plugins. Start the companion and leave it running. Obsidian never
starts or stops it.

```sh
node packages/companion/dist/cli.js --config "<host config file>"
```

The companion prints one JSON `listening` line. It includes the URL and `tokenFile`, plus `hostConfig` and
`portableSettings` when those files were used. Configuration errors exit with code 2 and print a message on stderr. If
the companion is not on `http://127.0.0.1:48765`, set **Settings → Monocle → Companion endpoint**. That setting is
stored in this machine's local storage, not in the vault.

**Companion token.** Every companion route except `GET /v1/health` requires the companion's per-host bearer token.
The companion creates it on first start as `companion-token` in its data directory (owner-only permissions on
macOS/Linux) and keeps it across restarts; the path is the `tokenFile` of the `listening` line. Paste the file's
contents into **Settings → Monocle → Companion token** once per host. Until then the panel shows *Companion token
needed*. The token is stored in this machine's local storage, never in the vault or synced settings. To rotate it,
stop the companion, delete the file, restart, and paste the new token. The agent never receives this token: its change
proposals use a per-execution token instead.

## Configuration: host-local vs portable

Settings resolve in this order, highest first:

1. CLI flags.
2. `MONOCLE_*` environment variables.
3. The host-local config file.
4. The portable vault file.

`exclude` and `sensitive` lists are **unioned** across all sources, so a host can add exclusions but never remove one.

The vault's Obsidian templates folder (from `.obsidian/templates.json`, else `templates`) is always excluded: template
notes are not indexed, not readable by the agent and never written by it. `/new-note` still reads its template from
there. To index templates anyway, set `includeTemplates: true` in the host config or pass `--include-templates`.

### Host-local config (never in the vault)

The file is `--config <file>` or `MONOCLE_CONFIG`, or else `config.json` in the data directory when that file exists.
The data directory defaults to `%LOCALAPPDATA%\Monocle`, `~/Library/Application Support/Monocle` or
`$XDG_STATE_HOME/monocle`. The companion refuses a host config located inside the vault. Keep paths, provider choices
and **all secrets** here:

```json
{
  "vault": "D:/Notes/MyVault",
  "stateDir": "D:/MonocleState/my-vault",
  "port": 48765,
  "writes": { "enabled": true },
  "notes": { "renderer": "C:/Tools/curator/create-obsidian-note.exe", "rendererArgs": ["--stdin"] },
  "semantic": {
    "enabled": true,
    "provider": { "kind": "ollama", "model": "nomic-embed-text" },
    "store": { "kind": "chroma" }
  }
}
```

The following settings are host-only. Writes are opt-in per host.

| Setting | Notes |
|---|---|
| `host` / `port` | Loopback addresses only |
| `dataDir` | Conversations, proposals, `mutations.jsonl` and `companion-token` |
| `vault` | Path to the vault |
| `includeTemplates` | Index and expose the templates folder (excluded by default) |
| `stateDir` | Derived SQLite and semantic indexes; default `<dataDir>/state/<vault hash>`, so all machine-local Monocle state is in one place to back up or wipe. Older builds used `~/.monocle/state/<vault hash>`: the companion logs a hint if that exists, and it can be deleted (the index rebuilds) |
| `semantic` | Includes any `apiKey` |
| `notes.renderer` / `notes.rendererArgs` | External note renderer |
| `writes.enabled` | Writes are opt-in per host |
| `portableSettings` | Overrides the portable file's location, e.g. if your Obsidian config folder isn't `.obsidian` |

### Portable settings (synced with the vault)

The portable file is `<vault>/.obsidian/plugins/monocle/portable-settings.json`. It lives in the plugin folder, so it
travels wherever your sync tool carries plugin files. It may contain only vault-relative, non-secret, host-independent
settings:

```json
{
  "exclude": ["Private"],
  "writes": { "reviewAll": false, "sensitive": ["People"] },
  "notes": { "template": "Default", "folder": "Inbox", "fields": { "status": "draft" } }
}
```

The companion refuses to start (exit 2) if this file contains anything else. It refuses:

- secret-looking keys (`apiKey`, `token`, `password`, …);
- host-only keys;
- unknown keys;
- paths that are absolute or contain `..`.

## Second host

1. Let your sync tool bring the vault to the new machine. Do not copy anything from the old host's data or state
   directories: conversations and change proposals are deliberately machine-local, and are not synced across devices
   (non-goal).
2. Install as above and write a host-local config for this machine, with its own vault path, state dir and secrets.
3. Start the companion. It builds the indexes from the Markdown on first start. Check that the status-bar health
   indicator is green, or use **Rebuild** in the maintenance panel.

**No vault migration is needed.** Monocle writes nothing into the vault except:

- your accepted note changes;
- the plugin files;
- the optional portable settings file.

The automated test `test/mvp-acceptance.integration.test.ts` (second-host scenario) reproduces this flow on a copy of
the fixture vault.

## Upgrade

```sh
git pull
npm ci
npm run build
npm run bundle:plugin -- --vault "<path to vault>"
```

Then reload the plugin (or restart Obsidian), and restart the companion.

- **Index schema:** if a release changes the index schema (`SCHEMA_VERSION`), the derived index is rebuilt from the
  Markdown on start. Nothing in the vault changes.
- **Other hosts:** bundling the plugin into a synced vault updates the plugin files on other hosts as well, so upgrade
  each host's companion at the same time.

## Verification

```sh
npm run check                                 # build + all unit/integration tests, incl. the MVP acceptance suite
npm run smoke:obsidian                        # real Obsidian, temporary vault + profile, fake Copilot CLI (ports 48765/9333)
MONOCLE_SMOKE_LIVE=1 npm run smoke:obsidian   # same, with the real Copilot CLI (one premium request)
```

## Known limitations (MVP)

- **Model catalog:** discovered by parsing `copilot --help`, so a CLI release can break it.
- **No user-presence proof:** apply, reject and approve-pending need the companion token but no proof of user
  presence. Any local process that can read the token file (i.e. runs as your OS user) can call them.
- **Portable-settings secret check is a heuristic:** secret-looking key names are refused, but a secret stored under
  an innocuous `notes.fields` key would sync. Keep secrets in the host config.
- **Embedding API keys are plaintext** in the host config (`semantic.provider.apiKey`). It never syncs, but protect the
  data directory accordingly. Remote providers stay off unless `allowRemoteProviders` is set.
- **Conversations, proposals and the mutation log are machine-local.**
  - `mutations.jsonl` is a local log, not an audit trail.
  - Pending reviews do not follow you to another host.
- **`/new-note` writes directly** (validated and exclusive-create) rather than through a proposal. The write is
  recorded in `mutations.jsonl` (`actor: "user"`, `command: "new-note"`).
- **Apply can race an editor save:** if Obsidian or a sync tool saves a note in the milliseconds between Monocle's
  base-hash check and its write, that save is overwritten.
- **Approve all** reports changes refused for unresolved rebase markers, and superseded ones, as *skipped* (with the
  reason), not *conflicted*.
- **Line endings:** if a sync tool rewrites CRLF↔LF, a stale-change rebase becomes one large conflict.
- **Plain-text diff:** the review diff is plain text, not rendered Markdown.
- **Semantic retrieval** (Chroma and Ollama) is optional and not exercised against a live store. Lexical FTS5 search
  is the baseline; `/search` and the agent's `search_notes` both use it (fused with semantic results when enabled).
- **SQLite:** `node:sqlite` is experimental in Node 22 and logs a warning. CI runs Node 22.x.
