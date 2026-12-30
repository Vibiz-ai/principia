/**
 * Apps agents can use (Linear, Notion, …), connected once per server over MCP. principiad signs in and keeps the
 * login; agents of either CLI reach the app through principiad (GET/POST /v1/mcp/<slug>) and never see it.
 */
import { z } from 'zod'
import { Timestamp } from './ids.ts'

/** Names the connector everywhere: the agents' tools are `mcp__<slug>__…` */
export const ConnectorSlug = z.string().regex(/^[a-z][a-z0-9-]{0,39}$/, 'expected lowercase letters, digits and dashes')

export const Connector = z.object({
  slug: ConnectorSlug,
  name: z.string(),
  url: z.string(),
  auth: z.enum(['oauth', 'key', 'none']),
  /** waiting: the owner has the sign-in page open; needs_login: it worked before and must be signed in to again */
  state: z.enum(['waiting', 'connected', 'needs_login', 'failed']),
  error: z.string().nullable(),
  /** how many tools it offered when it was connected */
  tools: z.number().int().min(0).nullable(),
  connectedAt: Timestamp.nullable(),
})
export type Connector = z.infer<typeof Connector>

export interface CatalogApp {
  slug: string
  name: string
  url: string
  about: string
  /** open without a login */
  open?: boolean
  /** takes no unknown clients: the owner makes the app's own client once, in their account, and pastes its id and secret */
  ownClient?: { scopes: readonly string[] }
}

/** What Slack's MCP tools use (docs.slack.dev/ai/slack-mcp-server): read, search and send as the person who allows it. */
const SLACK_SCOPES = [
  ...['channels', 'groups', 'im', 'mpim'].flatMap((c) => [`${c}:history`, `${c}:read`, `${c}:write`]),
  ...['public', 'private', 'im', 'mpim', 'files', 'users'].map((c) => `search:read.${c}`),
  ...['canvases', 'files', 'lists', 'pins', 'reactions', 'todos'].flatMap((c) => [`${c}:read`, `${c}:write`]),
  'chat:write',
  'emoji:read',
  'users:read',
  'users:read.email',
]

/**
 * Slack's "create an app" page with everything filled in. Slack lets only marketplace apps and a workspace's own apps
 * use its MCP server, so one app of ours cannot serve everybody: each workspace makes its own.
 */
export function slackAppPage(callbackUrl: string): string {
  const manifest = {
    display_information: { name: 'Principia', description: 'Your Principia agents read and send messages as you' },
    oauth_config: { redirect_urls: [callbackUrl], scopes: { user: SLACK_SCOPES } },
    settings: { org_deploy_enabled: false, socket_mode_enabled: false, token_rotation_enabled: false, is_mcp_enabled: true },
  }
  return `https://api.slack.com/apps?new_app=1&manifest_json=${encodeURIComponent(JSON.stringify(manifest))}`
}

/**
 * The apps offered by name. Each accepts a sign-in from any Principia (open client registration, checked 2026-12-30);
 * apps that only let approved clients in (Figma, Vercel, Intercom, HubSpot, Canva…) are not here.
 */
export const CONNECTOR_CATALOG: readonly CatalogApp[] = [
  { slug: 'thelastapi', name: 'thelastapi', url: 'https://thelastapi.dev/mcp', about: 'Deploy, databases, email, payments, ads and web data' },
  { slug: 'linear', name: 'Linear', url: 'https://mcp.linear.app/mcp', about: 'Issues, projects and cycles' },
  { slug: 'slack', name: 'Slack', url: 'https://mcp.slack.com/mcp', about: 'Read, search and send messages as you', ownClient: { scopes: SLACK_SCOPES } },
  { slug: 'notion', name: 'Notion', url: 'https://mcp.notion.com/mcp', about: 'Pages, docs and databases' },
  { slug: 'sentry', name: 'Sentry', url: 'https://mcp.sentry.dev/mcp', about: 'Errors and performance' },
  { slug: 'stripe', name: 'Stripe', url: 'https://mcp.stripe.com', about: 'Payments, customers and subscriptions' },
  { slug: 'supabase', name: 'Supabase', url: 'https://mcp.supabase.com/mcp', about: 'Databases, auth and storage' },
  { slug: 'posthog', name: 'PostHog', url: 'https://mcp.posthog.com/mcp', about: 'Product analytics and feature flags' },
  { slug: 'atlassian', name: 'Atlassian', url: 'https://mcp.atlassian.com/v1/mcp', about: 'Jira and Confluence' },
  { slug: 'cloudflare', name: 'Cloudflare', url: 'https://mcp.cloudflare.com/mcp', about: 'Workers, DNS and storage' },
  { slug: 'neon', name: 'Neon', url: 'https://mcp.neon.tech/mcp', about: 'Serverless Postgres' },
  { slug: 'resend', name: 'Resend', url: 'https://mcp.resend.com/mcp', about: 'Email for developers' },
  { slug: 'airtable', name: 'Airtable', url: 'https://mcp.airtable.com/mcp', about: 'Bases, tables and records' },
  { slug: 'clickup', name: 'ClickUp', url: 'https://mcp.clickup.com/mcp', about: 'Tasks, docs and goals' },
  { slug: 'monday', name: 'monday.com', url: 'https://mcp.monday.com/mcp', about: 'Boards and work management' },
  { slug: 'granola', name: 'Granola', url: 'https://mcp.granola.ai/mcp', about: 'Meeting notes' },
  { slug: 'webflow', name: 'Webflow', url: 'https://mcp.webflow.com/mcp', about: 'Sites and CMS' },
  { slug: 'paypal', name: 'PayPal', url: 'https://mcp.paypal.com/mcp', about: 'Invoices, orders and disputes' },
  { slug: 'zapier', name: 'Zapier', url: 'https://mcp.zapier.com/api/v1/connect', about: 'Actions in thousands of other apps' },
  { slug: 'huggingface', name: 'Hugging Face', url: 'https://huggingface.co/mcp', about: 'Models, datasets and Spaces' },
  { slug: 'context7', name: 'Context7', url: 'https://mcp.context7.com/mcp', about: 'Up-to-date docs for libraries', open: true },
]

/** Where apps send the browser back after a sign-in: on the relay, or on principiad itself when it has none. */
export const OAUTH_CALLBACK_PATH = '/oauth/callback'

/** What came back in the browser. Useless without the PKCE verifier, which never leaves principiad. */
export const OAuthAnswer = z.object({
  code: z.string().max(4096).nullable(),
  error: z.string().max(300).nullable(),
  iss: z.string().max(500).nullable(),
})
export type OAuthAnswer = z.infer<typeof OAuthAnswer>

/** `<serverId>.<random>`: only that server may collect the answer from the relay */
export const OAUTH_STATE = /^([A-Za-z0-9_-]{22})\.[A-Za-z0-9_-]{43}$/
export const OAuthClaim = z.object({ state: z.string().regex(OAUTH_STATE) })
export const OAuthClaimResult = z.object({ answer: OAuthAnswer.nullable() })

/** The answer in a callback address; null: not one. */
export function oauthAnswerOf(q: URLSearchParams): { state: string; answer: OAuthAnswer } | null {
  const state = q.get('state') ?? ''
  const code = q.get('code')
  const error = q.get('error')
  if (!OAUTH_STATE.test(state) || (!code && !error)) return null
  const a = OAuthAnswer.safeParse({ code: code || null, error: error ? (q.get('error_description') || error).slice(0, 300) : null, iss: q.get('iss') })
  return a.success ? { state, answer: a.data } : null
}

/** The page the browser lands on. Fixed text: nothing from the address is shown. */
export function oauthDonePage(ok: boolean): string {
  const [title, text] = ok ? ['Almost there', 'Go back to Principia: it finishes the connection. You can close this tab.'] : ['That link did not work', 'Go back to Principia and press Connect again.']
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Principia</title><style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#0a0c0d;color:#edf1f2;font:16px/1.5 system-ui,sans-serif;text-align:center}main{padding:24px;max-width:26em}h1{font-size:24px;margin:0 0 8px}p{margin:0;color:#98a2a6}</style></head><body><main><h1>${title}</h1><p>${text}</p></main></body></html>`
}
export const OAUTH_PAGE_HEADERS = {
  'content-type': 'text/html; charset=utf-8',
  'cache-control': 'no-store',
  'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'",
  'referrer-policy': 'no-referrer',
  'x-content-type-options': 'nosniff',
} as const
