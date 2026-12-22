# @principia/web

The browser client of Principia v2: Inbox (approvals and needs-you items), Agents (live state, chat transcript,
live terminal with one-writer take-over), Projects (add, launch an agent), Routines (enable/disable, run now, last
runs) and People (contacts, invites, pending coworker requests).

- `pnpm build` writes static files to `dist/`; principiad serves them at `/`, same origin as `/v1/cmd` and
  `/v1/stream`. On a Mac, open it in Safari or Chrome and use Add to Dock.
- All server access goes through `src/lib/client.ts` (typed by `@principia/protocol`). Every mutating call carries
  an idempotency key made once per user intent and reused on retries (`useAction`).
- First run: pair the browser with a `principia://pair?d=…` link from `principia device pair.start`.
- Risky approvals can only be denied here; approving them needs Face ID on the phone.
- `pnpm test` runs component tests against a mocked client (jsdom); `pnpm dev` proxies `/v1` to 127.0.0.1:7433.
