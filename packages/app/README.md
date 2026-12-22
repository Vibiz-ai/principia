# @principia/app

The Principia v2 phone app (Expo SDK 58, expo-router, iOS + Android).

- **Pairing**: scan the QR from `principia device pair` (or open its `principia://pair?d=…` link). The phone makes
  an Ed25519 key (presence proofs, Face ID gated in the secure store) and an X25519 key (relay tunnel), and calls
  `device.pair.complete` over Tailscale.
- **Connection**: the relay tunnel first (end-to-end encrypted, `src/lib/tunnel.ts`), Tailscale direct as fallback
  (`src/lib/direct.ts`). Every mutating call carries one idempotency key per tap, reused on retries.
- **Screens**: Inbox (approve/deny on the card; risky ones need Face ID), Agents, agent detail (transcript, send,
  read-only live terminal), approval detail (untrusted peer text shown in full), Settings.
- **Push**: native APNs/FCM token registered with `push.register`; pushes carry no content, a tap opens the inbox.

```sh
pnpm --filter @principia/app typecheck
pnpm --filter @principia/app test      # src/lib only, in Node
pnpm --filter @principia/app export    # Metro bundles for iOS and Android into dist/
```

Not built or submitted to the stores here. Store builds ship under the v1 bundle id only at cutover.
