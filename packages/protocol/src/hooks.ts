/**
 * What principiad accepts on POST /v1/hook. Agent state comes ONLY from here (never from scraping the terminal).
 *
 * Claude Code: principiad writes a settings file for each agent whose hooks run `principia hook` (packages/cli),
 * which reads the hook JSON on stdin and posts {agentId, source:'claude', payload} with the agent's token. For
 * PermissionRequest the shim waits for the answer and prints it back to Claude Code as the hook's decision, so an
 * approval tapped on the phone lets the tool run.
 * Codex: `notify = ["principia", "notify"]` in the agent's codex config; Codex passes its JSON as the last argv.
 *
 * Payload schemas are loose (unknown fields kept): the CLIs add fields over time and must not break us.
 */
import { z } from 'zod'
import type { AgentState, StateReason } from './entities.ts'
import { AgentId } from './ids.ts'

const base = {
  session_id: z.string(),
  transcript_path: z.string().optional(),
  cwd: z.string().optional(),
  permission_mode: z.string().optional(),
}

export const ClaudeHookPayload = z.discriminatedUnion('hook_event_name', [
  z.looseObject({ ...base, hook_event_name: z.literal('SessionStart'), source: z.enum(['startup', 'resume', 'clear', 'compact']).or(z.string()) }),
  z.looseObject({ ...base, hook_event_name: z.literal('UserPromptSubmit'), prompt: z.string() }),
  z.looseObject({ ...base, hook_event_name: z.literal('PreToolUse'), tool_name: z.string(), tool_input: z.unknown() }),
  z.looseObject({ ...base, hook_event_name: z.literal('PostToolUse'), tool_name: z.string(), tool_input: z.unknown() }),
  z.looseObject({ ...base, hook_event_name: z.literal('PermissionRequest'), tool_name: z.string(), tool_input: z.unknown() }),
  z.looseObject({ ...base, hook_event_name: z.literal('Notification'), message: z.string(), notification_type: z.string().optional() }),
  z.looseObject({ ...base, hook_event_name: z.literal('Stop'), stop_hook_active: z.boolean().optional() }),
  z.looseObject({ ...base, hook_event_name: z.literal('SubagentStop'), stop_hook_active: z.boolean().optional() }),
  z.looseObject({ ...base, hook_event_name: z.literal('PreCompact'), trigger: z.enum(['manual', 'auto']).or(z.string()) }),
  z.looseObject({ ...base, hook_event_name: z.literal('SessionEnd'), reason: z.string().optional() }),
  /**
   * The reply as it is written: one call per batch of finished lines. `message_id` is not the transcript's id; `delta`
   * is the new text (may be empty on the last batch); `final` marks the message's last batch.
   */
  z.looseObject({
    ...base,
    hook_event_name: z.literal('MessageDisplay'),
    message_id: z.string().max(200),
    index: z.number().int().min(0).max(100_000),
    final: z.boolean(),
    delta: z.string(),
    /** set when a subagent wrote it */
    agent_id: z.string().optional(),
  }),
])
export type ClaudeHookPayload = z.infer<typeof ClaudeHookPayload>
export type ClaudeHookName = ClaudeHookPayload['hook_event_name']
export const CLAUDE_HOOK_NAMES: readonly ClaudeHookName[] = [
  'SessionStart',
  'UserPromptSubmit',
  'PreToolUse',
  'PostToolUse',
  'PermissionRequest',
  'Notification',
  'Stop',
  'SubagentStop',
  'PreCompact',
  'SessionEnd',
  'MessageDisplay',
]

/** Codex `notify`: one JSON argument. Today only agent-turn-complete; other types are accepted and mapped loosely. */
export const CodexNotifyPayload = z.looseObject({
  type: z.string(),
  'thread-id': z.string().optional(),
  'turn-id': z.string().optional(),
  cwd: z.string().optional(),
  'input-messages': z.array(z.string()).optional(),
  'last-assistant-message': z.string().nullable().optional(),
})
export type CodexNotifyPayload = z.infer<typeof CodexNotifyPayload>

export const HookRequest = z.discriminatedUnion('source', [
  z.object({ agentId: AgentId, source: z.literal('claude'), payload: ClaudeHookPayload }),
  z.object({ agentId: AgentId, source: z.literal('codex'), payload: CodexNotifyPayload }),
])
export type HookRequest = z.infer<typeof HookRequest>

/**
 * principiad's answer. For PermissionRequest it holds the request until the owner decides (or `PERMISSION_HOOK_WAIT_S`
 * passes: then `ask`, and Claude Code shows its own prompt in the terminal). The shim maps `permission` to Claude
 * Code's hookSpecificOutput.decision.
 */
export const HookReply = z.object({
  ok: z.literal(true),
  permission: z.object({ behavior: z.enum(['allow', 'deny', 'ask']), message: z.string().optional() }).optional(),
})
export type HookReply = z.infer<typeof HookReply>

export const PERMISSION_HOOK_WAIT_S = 600

export interface StateChange {
  state: AgentState
  reason: StateReason | null
  /** short text for the inbox / list (the question, the tool name) */
  detail: string | null
}

/**
 * The state a hook moves an agent to (null: no change). Pure; the server also applies limits, process exit and
 * account-problem detection on top. Ended states are sticky: hooks never move an agent out of done/failed.
 */
export function stateFromHook(current: AgentState, hook: HookRequest): StateChange | null {
  if (current === 'done' || current === 'failed') return null
  if (hook.source === 'codex') {
    const p = hook.payload
    if (p.type === 'agent-turn-complete') return { state: 'idle', reason: 'turn_ended', detail: null }
    if (p.type.includes('approval')) return { state: 'needs_permission', reason: 'permission', detail: null }
    return null
  }
  const p = hook.payload
  switch (p.hook_event_name) {
    case 'SessionStart':
      return p.source === 'compact' ? { state: 'busy', reason: null, detail: null } : { state: 'idle', reason: null, detail: null }
    case 'UserPromptSubmit':
    case 'PreToolUse':
    case 'PostToolUse':
      return { state: 'busy', reason: null, detail: null }
    case 'PermissionRequest':
      return { state: 'needs_permission', reason: 'permission', detail: p.tool_name }
    case 'Notification':
      if (p.notification_type === 'permission_prompt') return { state: 'needs_permission', reason: 'permission', detail: p.message }
      if (p.notification_type === 'idle_prompt' || p.notification_type === 'elicitation_dialog') {
        return { state: 'needs_input', reason: 'question', detail: p.message }
      }
      return null
    case 'Stop':
      return { state: 'idle', reason: 'turn_ended', detail: null }
    case 'SubagentStop':
      return null
    case 'PreCompact':
      return { state: 'compacting', reason: null, detail: null }
    case 'SessionEnd':
    case 'MessageDisplay':
      return null
  }
}
