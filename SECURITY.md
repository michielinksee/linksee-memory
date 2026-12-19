# Security Policy

## Reporting a vulnerability

Please report security issues **privately** — do not open a public issue.

- Email: **contact@synapse-arrows.com**
- Or use GitHub's [private vulnerability reporting](https://github.com/michielinksee/linksee-memory/security/advisories/new)

We aim to acknowledge within 72 hours and to ship a fix or mitigation before any public disclosure.

## Local-first guarantee

linksee-memory runs entirely on your machine. Your memory is one SQLite file in your home directory (`~/.linksee-memory/memory.db`). **By default there are zero network calls** — no cloud account, no sync, no telemetry. (`setup` asks once whether to enable anonymous telemetry; it stays off unless you say yes.)

The only code that can ever make a network request is the **opt-in telemetry** module (`src/lib/telemetry.ts`), and only when you've enabled it — by setting `LINKSEE_TELEMETRY=basic` or by agreeing to the one-time prompt during `setup`.

## Telemetry (opt-in, off by default)

When — and only when — you've enabled telemetry (`LINKSEE_TELEMETRY=basic`, or agreeing to the one-time `setup` prompt):

- After each session, one POST is sent to `https://linksee-site.vercel.app/api/telemetry/linksee` (endpoint operated by the linksee project).
- The payload contains **only**: an anonymous local UUID, the linksee version, per-session counts (turns, file-op counts, errors), a file-**extension** distribution (e.g. `40% .ts` — never paths or names), and the **names** of MCP servers in your config (names only — never commands, args, or paths).
- It **never** sends: conversation content, user messages, file content, file paths, entity names, project names, or any memory-layer text.
- Your choice is recorded at `~/.linksee-memory/telemetry-consent` (delete it to be asked again). The anonymous id lives at `~/.linksee-memory/telemetry-id`; delete the file to reset, or set `LINKSEE_TELEMETRY=off` to stop.
- The full payload schema is the `TelemetryPayload` type in `src/lib/telemetry.ts` — read it to verify exactly what would leave your machine.

## File reads (`read_smart`)

`read_smart` is the one tool that reads files you did not give to linksee-memory. An MCP tool is not covered by the permission rules your host applies to its own file reader (for example a deny rule on `~/.ssh/**`), so `read_smart` limits itself:

- **Credential files are never read**, wherever they are and whatever the settings: `.env` and `.env.*` (templates such as `.env.example` are read), anything under `.ssh`, `.aws`, `.gnupg`, `.kube`, `.azure`, `.password-store`, `.config/gcloud`, `.config/gh` or a macOS `Keychains` directory, private keys (`id_rsa`, `id_ed25519` …, `*.pem`, `*.key`, `*.p12`, `*.pfx`, `*.ppk`, keystores), and `.netrc`, `.npmrc`, `.pypirc`, `.git-credentials`, `.pgpass`, `.docker/config.json`, `credentials.json`. This is a list of well-known names, not a secret scanner: a token in a file called `notes.txt` is not recognised.
- **When the client provides MCP roots, only files inside them are read.** If the client declares roots and they cannot be obtained, nothing is read (fail closed). To allow more directories, list them in `LINKSEE_READ_ROOTS` in the server's environment (absolute paths, separated by `;` on Windows and `:` elsewhere).
- **A client that does not support roots gets no directory limit** (there is nothing to check against) unless `LINKSEE_READ_ROOTS` is set, which then is the whole allowed set. The credential-file rule still applies.
- Both rules are checked on the path as written (before the filesystem is touched) and then on its real path, and the real path is the one read, so a symlink or junction inside a root that leads outside, or to a credential file, is refused.
- A root the client removes stops being readable at once: roots are asked on every call, or cached only for a client that sends `roots/list_changed`.
- Relative paths are refused. For a client without roots on Windows, network and device paths (`\\host\share\…`) are refused too.

A refusal returns `{ ok: false, refused: "secret_file" | "outside_roots" | "roots_unavailable" | "bad_path" }` and no file content. If you auto-approve `read_smart` in your host, these are the limits you are approving. Reported by Mohamad Njadat ([@njadtmohmad](https://github.com/njadtmohmad)).

## Hooks

The optional re-injection guard (`SessionStart` / `PreToolUse`) and the capture hook (`Stop`) read structured JSON from stdin and are **fail-open**: any parse/DB/logic error produces no output and never blocks your tool call. They make no network calls.

## Secrets

linksee-memory has no secrets of its own (no API keys, no auth). It reads only `LINKSEE_*` configuration environment variables.
