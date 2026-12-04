/**
 * CLI-FIRST.md §10: `principia mcp` in every session. Next to the `hive` server in a session's --mcp-config (claude) or
 * its `-c mcp_servers` (codex), the generated server runs as the session (its own token, in the env the session's
 * spawn tag gives it) and lists one tool per command that session may run. A cloud chat gets it the same way: the chat
 * hub hosts every server of the chat's --mcp-config on this Mac (chat/hostedMcp.ts), and the reaper adopts it so the
 * token's peer check holds. The old tool names stay the `hive` server's (PRINCIPIA_MCP_ALIASES=0 here).
 */
import type { McpServerSpec } from '../../shared/engine'
import { COMMANDS } from '../../shared/commands/registry'
import { mcpToolName } from '../../shared/commands/mcp'

export const PRINCIPIA_MCP_SERVER = 'principia'

let cli: { execPath: string; script: string } | null = null
/** Set once the socket is up and the CLI bundle is there (commands/wire.ts); null = attach nothing. */
export function setPrincipiaCli(v: { execPath: string; script: string } | null): void {
  cli = v
}

/** The server for one spawn, from its spawn tag (the session's token and socket); null when there is no token. */
export function principiaMcpServer(tag: Readonly<Record<string, string>> | null | undefined): McpServerSpec | null {
  if (!cli || !tag?.PRINCIPIA_TOKEN || !tag.PRINCIPIA_SOCKET) return null
  return {
    name: PRINCIPIA_MCP_SERVER,
    command: cli.execPath,
    args: [cli.script, 'mcp'],
    env: { ...tag, ELECTRON_RUN_AS_NODE: '1', PRINCIPIA_MCP_ALIASES: '0' }
  }
}

/**
 * Tool names to pre-allow: `read` the commands that only read (claude asks in the pane for the rest; dispatch decides
 * who may run what either way), `all` every agent command (codex lists only enabled tools).
 */
export function principiaToolNames(which: 'read' | 'all'): string[] {
  return COMMANDS.filter((c) => c.audience === 'agent' && !c.stream && (which === 'all' || c.risk === 'read')).map((c) => mcpToolName(c.path))
}
