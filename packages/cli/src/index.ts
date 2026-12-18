/** Library surface of @principia/cli (the binary is src/main.ts). */
export { run, type Io } from './run.ts'
export { agentContext } from './context.ts'
export { runHook, runNotify, HOOK_BUDGET_MS, PERMISSION_BUDGET_MS } from './hook.ts'
export { resolveEndpoint, sendCmd, SERVER_SOCKET_NAME, type Endpoint } from './transport.ts'
export { serviceFiles, type ServiceSpec } from './service.ts'
