/**
 * Apps agents can use (Linear, Notion, …), connected once for every agent of either CLI: pick one, sign in on its own
 * page, done. "Add your own" takes any MCP server's address.
 */
import { CONNECTOR_CATALOG, slackAppPage, type Connector } from '@principia/protocol'
import { useRef, useState, type FormEvent } from 'react'
import { useAction, useEvents, useQuery } from '../lib/hooks.tsx'
import { useWhere } from '../lib/servers.tsx'
import { Button, ErrorLine, Kicker, SearchIcon, Tile, colors } from './kit.tsx'

/** logos drawn for a white page */
const ON_WHITE = new Set(['atlassian', 'paypal', 'huggingface'])
const BY_SLUG = new Map(CONNECTOR_CATALOG.map((a) => [a.slug, a]))

export function AppLogo({ slug, name }: { slug: string; name: string }) {
  return BY_SLUG.has(slug) ? (
    <img className={`app-logo${ON_WHITE.has(slug) ? ' app-logo-white' : ''}`} src={`/apps/${slug}.png`} alt="" width={40} height={40} />
  ) : (
    <span className="app-logo app-logo-letter" aria-hidden="true">
      {name.slice(0, 1).toUpperCase()}
    </span>
  )
}

const open = (url: string) => void globalThis.open(url, '_blank', 'noopener,noreferrer')

/** "My tools!" → my-tools: what agents call it */
export const slugOf = (name: string): string =>
  name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^[^a-z]+|-+$/g, '')
    .slice(0, 40)

function line(c: Connector): string {
  if (c.state === 'waiting') return 'Waiting for you to allow it in the browser…'
  if (c.state === 'failed') return c.error ?? 'It did not work'
  if (c.state === 'needs_login') return `${c.error ?? 'Signed out'}. Connect it again.`
  return c.tools === null ? 'Connected' : `Connected · ${c.tools} ${c.tools === 1 ? 'tool' : 'tools'}`
}

export function Apps() {
  const q = useQuery('connector.list', {})
  const action = useAction()
  const where = useWhere()
  const [query, setQuery] = useState('')
  const [adding, setAdding] = useState(false)
  /** Slack: its own app first. What was pasted stays here, so a second try does not start over */
  const [setup, setSetup] = useState(false)
  const [client, setClient] = useState({ id: '', secret: '' })
  const [confirm, setConfirm] = useState<string | null>(null)
  /** sign-in pages opened from here, to open again */
  const [pages, setPages] = useState<Record<string, string>>({})
  const [fresh, setFresh] = useState(false)
  const n = useRef(0)
  useEvents((e) => {
    if (e && e.body.type !== 'connector.updated') return
    if (e?.body.type === 'connector.updated' && e.body.connector?.state === 'connected') setFresh(true)
    q.reload()
  })

  const mine = q.data?.items ?? []
  const has = new Set(mine.map((c) => c.slug))
  const find = query.trim().toLowerCase()
  const more = CONNECTOR_CATALOG.filter((a) => !has.has(a.slug) && (!find || `${a.name} ${a.about}`.toLowerCase().includes(find)))

  const connect = async (args: { slug: string; address?: string; name?: string; key?: string; clientId?: string; clientSecret?: string }) => {
    const r = await action.run(`connect:${args.slug}:${n.current}`, 'connector.connect', args)
    if (r?.status !== 'ok') return false
    n.current++
    const { authUrl } = r.result
    if (authUrl) {
      setPages((p) => ({ ...p, [args.slug]: authUrl }))
      open(authUrl)
    }
    q.reload()
    return true
  }
  const remove = async (slug: string) => {
    setConfirm(null)
    if (await action.run(`remove:${slug}:${n.current}`, 'connector.remove', { slug })) n.current++
    q.reload()
  }
  const connecting = (slug: string) => action.busy(`connect:${slug}:${n.current}`)

  if (q.errorCode === 'unknown_command') {
    return (
      <section aria-labelledby="k-apps">
        <Kicker id="k-apps" text="Apps" />
        <p className="muted small">Update Principia there to connect apps.</p>
      </section>
    )
  }
  return (
    <section aria-labelledby="k-apps">
      <Kicker id="k-apps" text="Apps" />
      <p className="muted small">Connect an app once and every agent can use it, Claude and Codex. The login stays on {where}; agents never see it.</p>
      <ErrorLine text={action.error ?? q.error} onClose={action.error ? action.clearError : undefined} />
      {mine.length ? (
        <ul className="rows">
          {mine.map((c) => (
            <li key={c.slug} className="row" aria-label={c.name}>
              <AppLogo slug={c.slug} name={c.name} />
              <div className="row-text">
                <h3 className="row-title">{c.name}</h3>
                <span className={`row-sub small${c.state === 'failed' || c.state === 'needs_login' ? ' fail' : ''}`} role="status">
                  <Tile color={c.state === 'connected' ? colors.ok : c.state === 'waiting' ? colors.run : colors.fail} running={c.state === 'waiting'} size={8} /> {line(c)}
                </span>
              </div>
              {c.state === 'waiting' ? (
                <div className="actions tight">
                  {pages[c.slug] ? (
                    <Button small onClick={() => open(pages[c.slug]!)}>
                      Open again
                    </Button>
                  ) : null}
                  <Button small onClick={() => void remove(c.slug)}>
                    Cancel
                  </Button>
                </div>
              ) : c.state !== 'connected' ? (
                <div className="actions tight">
                  {c.auth === 'key' ? null : (
                    <Button small kind="primary" busy={connecting(c.slug)} aria-label={`Connect ${c.name} again`} onClick={() => (c.state === 'failed' && BY_SLUG.get(c.slug)?.ownClient ? setSetup(true) : void connect({ slug: c.slug }))}>
                      Connect
                    </Button>
                  )}
                  <Button small aria-label={`Remove ${c.name}`} onClick={() => void remove(c.slug)}>
                    {c.state === 'failed' ? 'Dismiss' : 'Remove'}
                  </Button>
                </div>
              ) : confirm === c.slug ? (
                <div className="actions tight" role="group" aria-label={`Disconnect ${c.name}?`}>
                  <Button small kind="danger" onClick={() => void remove(c.slug)}>
                    Yes, disconnect
                  </Button>
                  <Button small onClick={() => setConfirm(null)}>
                    Keep
                  </Button>
                </div>
              ) : (
                <Button small aria-label={`Disconnect ${c.name}`} onClick={() => setConfirm(c.slug)}>
                  Disconnect
                </Button>
              )}
            </li>
          ))}
        </ul>
      ) : null}
      {fresh ? <p className="note small">New chats have it. For a chat that is already open: Stop, then Resume.</p> : null}
      {setup ? (
        <SlackSetup
          callbackUrl={q.data?.callbackUrl}
          client={client}
          onClient={setClient}
          busy={connecting('slack')}
          onConnect={async () => (await connect({ slug: 'slack', clientId: client.id.trim(), clientSecret: client.secret.trim() })) && setSetup(false)}
          onClose={() => setSetup(false)}
        />
      ) : null}
      <div className="apps-tools">
        <label className="apps-search">
          <SearchIcon size={16} />
          <input className="input" type="search" aria-label="Search apps" placeholder="Search apps" value={query} onChange={(e) => setQuery(e.target.value)} />
        </label>
        <Button small aria-expanded={adding} onClick={() => setAdding((v) => !v)}>
          Add your own
        </Button>
      </div>
      {adding ? <AddOwn busy={connecting} taken={(s) => has.has(s) || BY_SLUG.has(s)} onAdd={async (a) => (await connect(a)) && setAdding(false)} onClose={() => setAdding(false)} /> : null}
      <ul className="apps">
        {more.map((a) => (
          <li key={a.slug}>
            <button type="button" className="app-card" aria-label={`Connect ${a.name}`} disabled={connecting(a.slug)} aria-busy={connecting(a.slug) || undefined} onClick={() => (a.ownClient ? setSetup(true) : void connect({ slug: a.slug }))}>
              <AppLogo slug={a.slug} name={a.name} />
              <span className="app-text">
                <span className="app-name">{a.name}</span>
                <span className="muted small clamp2">{a.about}</span>
              </span>
              <span className="app-go">{connecting(a.slug) ? 'Opening…' : 'Connect'}</span>
            </button>
          </li>
        ))}
      </ul>
      {find && !more.length ? <p className="muted small">No app called that here. If it has an MCP address, use Add your own.</p> : null}
    </section>
  )
}

/** Slack only lets a workspace's own app in: make it (all filled in), paste its id and secret, then sign in. */
function SlackSetup({ callbackUrl, client, onClient, busy, onConnect, onClose }: { callbackUrl: string | undefined; client: { id: string; secret: string }; onClient: (c: { id: string; secret: string }) => void; busy: boolean; onConnect: () => Promise<unknown>; onClose: () => void }) {
  const id = client.id.trim()
  const secret = client.secret.trim()
  const badId = !!id && !/^\d+\.\d+$/.test(id)
  const badSecret = !!secret && !/^[0-9a-f]{32}$/i.test(secret)
  return (
    <form
      className="card add-app"
      aria-label="Connect Slack"
      onSubmit={(e) => {
        e.preventDefault()
        void onConnect()
      }}
    >
      <div className="app-setup-head">
        <AppLogo slug="slack" name="Slack" />
        <p className="soft small">Slack only lets in apps that belong to your workspace, so you make one, once. It is already filled in.</p>
      </div>
      <ol className="app-steps">
        <li>
          <span>Open Slack, pick your workspace, then Next and Create.</span>
          <Button small disabled={!callbackUrl} onClick={() => callbackUrl && open(slackAppPage(callbackUrl))}>
            Create the Slack app
          </Button>
        </li>
        <li>On the page that opens, under App Credentials, copy these two:</li>
      </ol>
      <input className="input mono" aria-label="Client ID" placeholder="Client ID" autoComplete="off" spellCheck={false} value={client.id} onChange={(e) => onClient({ ...client, id: e.target.value })} />
      {badId ? <p className="fail small">The Client ID is two numbers with a dot between them.</p> : null}
      <input className="input mono" type="password" aria-label="Client Secret" placeholder="Client Secret" autoComplete="off" value={client.secret} onChange={(e) => onClient({ ...client, secret: e.target.value })} />
      {badSecret ? <p className="fail small">The Client Secret is 32 letters and numbers. (Not the Signing Secret.)</p> : null}
      <p className="muted small">Agents will read and send messages as you.</p>
      <div className="actions">
        <Button kind="primary" small type="submit" disabled={!id || !secret || badId || badSecret} busy={busy}>
          Connect Slack
        </Button>
        <Button small onClick={onClose}>
          Cancel
        </Button>
      </div>
    </form>
  )
}

function AddOwn({ busy, taken, onAdd, onClose }: { busy: (slug: string) => boolean; taken: (slug: string) => boolean; onAdd: (a: { slug: string; address: string; name: string; key?: string }) => Promise<unknown>; onClose: () => void }) {
  const [name, setName] = useState('')
  const [url, setUrl] = useState('')
  const [key, setKey] = useState('')
  const slug = slugOf(name)
  const clash = !!slug && taken(slug)
  const submit = (e: FormEvent) => {
    e.preventDefault()
    void onAdd({ slug, address: url.trim(), name: name.trim(), ...(key.trim() ? { key: key.trim() } : {}) })
  }
  return (
    <form className="card add-app" aria-label="Add your own app" onSubmit={submit}>
      <input className="input" aria-label="Name" placeholder="Name" autoFocus maxLength={60} value={name} onChange={(e) => setName(e.target.value)} />
      <input className="input mono" aria-label="MCP address" placeholder="https://… (its MCP address)" inputMode="url" autoComplete="off" spellCheck={false} value={url} onChange={(e) => setUrl(e.target.value)} />
      <input className="input mono" type="password" aria-label="Key" placeholder="Key (only if it gave you one)" autoComplete="off" value={key} onChange={(e) => setKey(e.target.value)} />
      {clash ? <p className="fail small">There is already an app with that name.</p> : null}
      <div className="actions">
        <Button kind="primary" small type="submit" disabled={!slug || clash || !/^https?:\/\/\S+$/.test(url.trim())} busy={busy(slug)}>
          Connect
        </Button>
        <Button small onClick={onClose}>
          Cancel
        </Button>
      </div>
    </form>
  )
}
