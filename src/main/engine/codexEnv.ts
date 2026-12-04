/**
 * CLI-FIRST.md §3.2: a secret is never in argv (`ps -ww -o command` shows every `-c` override to any local user).
 * Codex gets such a variable by name (`mcp_servers.<name>.env_vars`, passed through from codex's own environment;
 * verified on codex-cli 0.163) and its value goes in the attachment's env, which the spawn puts in codex's
 * environment. Plain settings (ELECTRON_RUN_AS_NODE, …) stay `-c …env.X=…` so they never reach the agent's shells.
 */
export const SECRET_ENV_NAME = /(^|_)(TOKEN|SECRET|KEY|PASSWORD|PASSWD|AUTH|CREDENTIALS?|COOKIE|PAT)(_|$)/i
const SECRET_VALUE = /^(pct|pst|sk|ghp|gho|ghs|github_pat|xox[a-z])[-_]/i

export function isSecretEnv(name: string, value: string): boolean {
  return SECRET_ENV_NAME.test(name) || SECRET_VALUE.test(value)
}

/**
 * The `-c` overrides for one codex MCP server's env, and the attachment env that carries its secrets. `env` is the
 * attachment env so far (other servers' secrets); a name two servers need with different values cannot share codex's
 * one environment, so it is refused rather than leaked or mixed.
 */
export function codexServerEnv(key: string, serverName: string, serverEnv: Readonly<Record<string, string>>, env: Readonly<Record<string, string>> = {}): { args: string[]; env: Record<string, string> } {
  const args: string[] = []
  const out = { ...env }
  const byName: string[] = []
  for (const [name, value] of Object.entries(serverEnv)) {
    if (!isSecretEnv(name, value)) {
      args.push('-c', `${key}.env.${name}=${JSON.stringify(value)}`)
      continue
    }
    if (out[name] !== undefined && out[name] !== value) throw new Error(`MCP server ${serverName}: ${name} differs from another server's; not attached`)
    out[name] = value
    byName.push(name)
  }
  if (byName.length) args.push('-c', `${key}.env_vars=${JSON.stringify(byName)}`)
  return { args, env: out }
}
