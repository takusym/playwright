
### Bridge recovery and diagnostics

Connection attempts write private, append-only `.bridge.jsonl` files under
`PLAYWRIGHT_MCP_BRIDGE_LOG_DIR` or `~/.cache/ms-playwright/bridge`. Each random
attempt ID records only timestamps, elapsed milliseconds, process ID and fixed
phase names; URLs, credentials, page contents and exception strings are excluded.
CLI startup stderr also uses a unique private file per launch, preserving earlier
failures instead of truncating the session's previous `.err` file. Raw stderr is
separate from the sanitized phase records.

An automated connection page carries its attempt ID and deadline. An unsuccessful
page can retire only itself, and only while it remains at its original URL. The
profile's background worker retires superseded pages only when extension ID,
attempt ID and relay endpoint all match; attached pages and navigated tabs are
excluded. Recovery never calls `chrome.runtime.reload()`: one stalled request
must not disconnect unrelated clients. A persistently unresponsive worker still
fails explicitly and requires operator intervention.

When a connection starts Chrome with `--load-extension`, the connection page can open
before the extension is enabled and stay on an `ERR_BLOCKED_BY_CLIENT` error page. On
startup the background worker reloads such pages once, while their deadline is in the
future. Pages that did load have an extension context and are never reloaded. The
extension does not reload itself for a newer version until a blocked or reloaded page
has asked for its connection, for 30 seconds at most. If the reloaded page and the
recovery page overlap, only one may open the connection. The recovery page is closed
when the first page connects. Otherwise it takes over and the first page is closed. A
connection page reads the token before it contacts the worker: if a page that is being
closed were the first to use `localStorage`, Chrome would give every extension page in
that process an empty one.

Tests: `bun test tests/rechrome/bridge-{attempt,cold-start,overlap,recovery}.test.ts`, plus the
concurrent-client and expired-page scenarios in `tests/extension/concurrent-clients.spec.ts`
and `tests/extension/cold-start.spec.ts`.
