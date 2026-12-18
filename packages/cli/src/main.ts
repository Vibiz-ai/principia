#!/usr/bin/env node
/**
 * The `principia` binary. Kept tiny so the hook shims arm their deadline before anything heavy loads: a hook can
 * never hold the agent longer than 2s (20s for the events that retry while principiad restarts: Stop, Notification,
 * SessionEnd, Codex notify; hook.ts DURABLE_*), whatever happens below. PermissionRequest arms its own below.
 */
const argv = process.argv.slice(2)
const isShim = argv[0] === 'hook' || argv[0] === 'notify'
if (isShim && !(argv[0] === 'hook' && argv[1] === 'PermissionRequest')) {
  const durable = argv[0] === 'notify' || ['Stop', 'Notification', 'SessionEnd'].includes(argv[1] ?? '')
  setTimeout(() => process.exit(0), durable ? 20_000 : 2000).unref()
}

const exit = (code: number): void => {
  process.stdout.write('', () => process.exit(code))
}

try {
  if (isShim) {
    const hook = await import('./hook.ts')
    if (argv[0] === 'hook' && argv[1] === 'PermissionRequest') setTimeout(() => process.exit(0), hook.PERMISSION_BUDGET_MS + 500).unref()
    const code =
      argv[0] === 'hook'
        ? await hook.runHook(argv[1], { env: process.env, readStdin: hook.readProcessStdin, write: (s) => process.stdout.write(s) })
        : await hook.runNotify(argv.slice(1), { env: process.env })
    exit(code)
  } else {
    const [{ run }, { readProcessStdin }] = await Promise.all([import('./run.ts'), import('./hook.ts')])
    const code = await run(argv, {
      env: process.env,
      stdout: (s) => process.stdout.write(s),
      stderr: (s) => process.stderr.write(s),
      readStdin: readProcessStdin,
    })
    exit(code)
  }
} catch (e) {
  // the shims fail open; anything else is a bug worth seeing
  if (!isShim) process.stderr.write(`principia: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}\n`)
  exit(isShim ? 0 : 1)
}
