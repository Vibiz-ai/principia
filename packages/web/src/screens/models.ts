/** What a new chat can run on. The first is the default: the CLI's own model. */
export interface LaunchChoice {
  id: string
  label: string
  cli: 'claude' | 'codex'
  model?: string
}

export const AGENT_CLIS_AND_MODELS: LaunchChoice[] = [
  { id: 'claude', label: 'Claude · default model', cli: 'claude' },
  { id: 'fable', label: 'Claude · Fable 5.2', cli: 'claude', model: 'claude-fable-5-2' },
  { id: 'opus', label: 'Claude · Opus 5.6', cli: 'claude', model: 'claude-opus-5-6' },
  { id: 'sonnet', label: 'Claude · Sonnet 5.6', cli: 'claude', model: 'claude-sonnet-5-6' },
  { id: 'haiku', label: 'Claude · Haiku 5.5', cli: 'claude', model: 'claude-haiku-5-5' },
  { id: 'codex', label: 'Codex · default model', cli: 'codex' },
]
