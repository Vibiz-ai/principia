# @principia/daemon

The session daemon: a separate long-lived process that owns the agents' PTYs (node-pty), so they survive principiad
crashing, restarting and upgrading. Protocol: `daemon` in `@principia/protocol` (docs/V2.md §7.5).

- `src/main.ts`: the process (`node src/main.ts --run-dir <dir>`); `systemd/principia-daemon@.service` runs it.
- `src/server.ts`: socket server, rings, spawn/attach/read/write/resize/signal/release/mark/meta/retire/shutdown.
- `src/memcap.ts`: `systemd-run --user --scope -p MemoryMax=<n>M -p MemorySwapMax=0`, OOM from the scope's Result.
- `src/sessions.ts`: the per-daemon sessions file and orphan reaping.
- `src/client.ts`: the client library for principiad (`DaemonClient`, `discoverDaemons`, `attachStream`).

On Linux node-pty has no prebuilt binary: its build script must be allowed (`onlyBuiltDependencies: [node-pty]`)
and python3, make and g++ installed.
