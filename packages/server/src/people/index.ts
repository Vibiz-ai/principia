/**
 * People (spec §4): server identity, invites, contacts and their policy, signed + encrypted peer messages through
 * relay mailboxes, untrusted requests -> inbox approvals -> sandboxed runs, Watch / Work-here shares, revocation.
 *
 * Wiring in principiad:
 *   const identity = loadOrCreateIdentity(join(dataDir, 'identity.json'), { name, relayUrl })
 *   const people = new People({ db, identity, mailbox: new RelayMailbox(identity), approvals, inbox, agents, audit,
 *                               sandbox: { cliFile: 'claude', cliArgs: [...], modelEnvKeys: ['ANTHROPIC_API_KEY'] },
 *                               shareBase: webGuestUrl })
 *   handlers = { ...peopleHandlers(people, (ctx) => ctx.agentId), ...rest }
 *   setInterval(() => people.poll(), 15_000)
 *   approvals: on a peer_request decision -> people.onApprovalDecided(id, decision)
 *   agents: when a sandboxed agent (origin.kind 'peer') reports or exits -> people.onSandboxedAgentEnded(id, result)
 *   guest requests: people.authorizeShare(token, 'watch' | 'work'), then limit the caller to share.agentId
 * See sandbox.ts for what the sandbox isolates and the no-bwrap fallback (refuse to run).
 */
export * from './crypto.ts'
export * from './store.ts'
export * from './mailbox.ts'
export * from './sandbox.ts'
export * from './people.ts'
export * from './handlers.ts'
