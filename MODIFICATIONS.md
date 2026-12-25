
### Bridge recovery and diagnostics

Connection attempts write private, append-only `.bridge.jsonl` files under
`PLAYWRIGHT_MCP_BRIDGE_LOG_DIR` or `~/.cache/ms-playwright/bridge`. Each random
attempt ID records only timestamps, elapsed milliseconds, process ID and fixed
phase names; URLs, credentials, page contents and exception strings are excluded.
`timeout` is only recorded when the handshake deadline passes; any other failure
ends with `failed`.
CLI startup stderr also uses a unique private file per launch, preserving earlier
failures instead of truncating the session's previous `.err` file. Raw stderr is
separate from the sanitized phase records.

New attempts prune old diagnostics in the background: `.bridge.jsonl` files older
than 7 days beyond the newest 50, unless the process that wrote them is still
running, and `.err` files older than 7 days, unless their session still accepts
connections.

Definite failures end the attempt at once instead of waiting for the 30-second
deadline: a browser that cannot be spawned, a browser that exits with an error
during launch (Linux only; exit codes of a hand-off to a running browser are
unverified elsewhere), and, with protocol v2, a connection page that rejects the
client, e.g. because of a wrong token. The page reports the latter by opening the
relay connection and closing it with a fixed reason, which requires both an updated
extension and an updated client.

An automated connection page carries its attempt ID and deadline. An unsuccessful
page can retire only itself, and only while it remains at its original URL. The
profile's background worker retires superseded pages only when extension ID,
attempt ID and relay endpoint all match; attached pages and navigated tabs are
excluded. Recovery never calls `chrome.runtime.reload()`: one stalled request
must not disconnect unrelated clients. A persistently unresponsive worker still
fails explicitly and requires operator intervention.

Tests: `bun test tests/rechrome/bridge-{attempt,recovery}.test.ts`, plus the
concurrent-client and expired-page scenarios in `tests/extension/concurrent-clients.spec.ts`
and the failure scenarios in `tests/extension/bridge-failures.spec.ts`.
