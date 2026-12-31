/**
 * Everything this server is connected to, and the place to add more: the CLIs' logins on the server (the phone's
 * accounts.tsx), paired devices (pair a new one with a QR), coworkers (invites, contacts and their requests), and
 * this server itself.
 */
import type { VM_SIZES, AccountInfo, AccountTool, Contact, Device, Invite, LoginSession, PeerMessage } from '@principia/protocol'
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { machineFacts, meters, RESIZE_NOTE, RESIZING, sizeChoices } from '@principia/link/machine'
import { useAction, useConnection, useEvents, useQuery } from '../lib/hooks.tsx'
import { useChatView } from '../lib/prefs.ts'
import { useWhere } from '../lib/servers.tsx'
import { Button, CopyButton, Empty, ErrorLine, Kicker, Tile, Title, ago, colors, relative } from './kit.tsx'
import { Apps } from './Apps.tsx'
import { QrCode } from './Qr.tsx'
import { fromQr, loadServerInfo, saveServerInfo, type ServerInfo } from './serverInfo.ts'
import { ServersSection } from './Servers.tsx'

export const NAME: Record<AccountTool, string> = { claude: 'Claude Code', codex: 'Codex', gh: 'GitHub', vibiz: 'vibiz' }
const WHAT: Record<AccountTool, string> = {
  claude: 'Runs your Claude agents',
  codex: 'Runs Codex agents',
  gh: 'Pull requests, and git push over HTTPS',
  vibiz: 'Deploys, databases and the rest of thelastapi',
}
const PLATFORM: Record<Device['platform'], string> = { ios: 'iPhone', android: 'Android', web: 'Browser', cli: 'Command line' }

/** Re-renders every second while `on` (countdowns). */
function useNow(on: boolean): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!on) return
    const t = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(t)
  }, [on])
  return now
}

function countdown(iso: string, now: number): string | null {
  const s = Math.floor((Date.parse(iso) - now) / 1000)
  if (s <= 0) return null
  return s >= 3600 ? `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m` : `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`
}

// ---- a. logins on the server ----------------------------------------------------------------------------------

function loginStatus(l: LoginSession): string {
  if (l.state === 'done') return 'Logged in. Agents use it from now on.'
  if (l.state === 'canceled') return 'Canceled.'
  if (l.state === 'failed') return 'The login did not finish.'
  if (!l.url) return 'Starting the login…'
  if (l.code) return '1. Copy the code. 2. Open the link and paste it there. This updates when it is done.'
  if (l.needsCode) return '1. Open the link and sign in. 2. Copy the code the page shows and paste it below.'
  return 'Open the link and approve. This updates when it is done.'
}

export function Login({ login, onClose }: { login: LoginSession; onClose: () => void }) {
  const action = useAction()
  const [code, setCode] = useState('')
  const n = useRef(0)
  const live = login.state === 'starting' || login.state === 'waiting'
  const send = async () => {
    const text = code.trim()
    if (!text) return
    const r = await action.run(`login.input:${login.id}:${n.current}`, 'account.login.input', { loginId: login.id, text })
    if (r) {
      n.current++
      setCode('')
    }
  }
  return (
    <article className="card card-strong login" aria-label={`${NAME[login.tool]} login`}>
      <div className="card-top">
        <Tile color={login.state === 'done' ? colors.ok : login.state === 'failed' || login.state === 'canceled' ? colors.fail : colors.ink} running={live} />
        <h3 className="kicker-text kicker-inline grow">{NAME[login.tool]} login</h3>
        <Button small onClick={onClose}>
          {live ? 'Cancel' : 'Close'}
        </Button>
      </div>
      <p role="status" aria-live="polite" className={login.state === 'failed' || login.state === 'canceled' ? 'fail' : login.state === 'done' ? '' : 'soft'}>
        {loginStatus(login)}
      </p>
      {live && login.url ? (
        <>
          {login.code ? (
            <div className="big-code">
              <span className="mono" aria-label={`Code ${login.code}`}>
                {login.code}
              </span>
              <CopyButton text={login.code} label="Copy code" />
            </div>
          ) : null}
          <a className="btn btn-primary" href={login.url} target="_blank" rel="noopener noreferrer">
            Open the link
          </a>
          {login.needsCode ? (
            <form
              className="form-row"
              onSubmit={(e) => {
                e.preventDefault()
                void send()
              }}
            >
              <input className="input" aria-label="Code from the login page" placeholder="Paste the code" autoComplete="off" spellCheck={false} value={code} onChange={(e) => setCode(e.target.value)} />
              <Button kind="primary" type="submit" disabled={!code.trim() || action.busy(`login.input:${login.id}:${n.current}`)}>
                Send
              </Button>
            </form>
          ) : null}
        </>
      ) : null}
      <ErrorLine text={action.error} onClose={action.clearError} />
      {login.output && login.state !== 'done' ? <pre className="code faint">{login.output.split('\n').slice(-4).join('\n')}</pre> : null}
    </article>
  )
}

/** The CLIs' logins on the server, and the one that is running. */
export function useLogins() {
  const q = useQuery('account.list', {})
  const action = useAction()
  const [accounts, setAccounts] = useState<AccountInfo[]>([])
  const [login, setLogin] = useState<LoginSession | null>(null)
  const n = useRef(0)
  useEffect(() => {
    if (q.data) setAccounts(q.data.items)
  }, [q.data])
  useEvents((e) => {
    if (!e) return q.reload()
    const b = e.body
    if (b.type === 'account.login') setLogin((cur) => (cur && cur.id === b.login.id ? b.login : cur))
    if (b.type === 'account.updated') setAccounts((list) => (list.some((a) => a.tool === b.account.tool) ? list.map((a) => (a.tool === b.account.tool ? b.account : a)) : [...list, b.account]))
  })

  const start = async (tool: AccountTool) => {
    const r = await action.run(`login.start:${tool}:${n.current}`, 'account.login.start', { tool })
    if (r) n.current++
    if (r && r.status === 'ok') setLogin(r.result)
  }
  const close = async () => {
    const cur = login
    setLogin(null)
    if (cur && (cur.state === 'starting' || cur.state === 'waiting')) await action.run(`login.cancel:${cur.id}`, 'account.login.cancel', { loginId: cur.id })
    q.reload()
  }
  return { q, action, accounts, login, start, close, starting: (tool: AccountTool) => action.busy(`login.start:${tool}:${n.current}`) }
}

function Logins() {
  const where = useWhere()
  const { q, action, accounts, login, start, close, starting } = useLogins()
  return (
    <section aria-labelledby="k-logins">
      <Kicker id="k-logins" text={`Logins on ${where}`} />
      <p className="muted small">The logins your agents use on {where}. Log in from here: it runs the CLI’s own login there and shows its link and code.</p>
      {login ? <Login login={login} onClose={() => void close()} /> : null}
      <ErrorLine text={q.error ?? action.error} onClose={action.error ? action.clearError : undefined} />
      {!q.data && !q.error ? <p className="muted">Checking…</p> : null}
      <ul className="rows">
        {accounts.map((a) => {
          const color = !a.installed ? colors.faint : a.loggedIn ? colors.ok : colors.fail
          const line = !a.installed ? `Not installed on ${where}` : a.loggedIn ? `${a.who ?? 'Logged in'}${a.expiresAt ? ` · until ${new Date(a.expiresAt).toLocaleDateString()}` : ''}` : 'Not logged in'
          return (
            <li key={a.tool} className="row" aria-label={NAME[a.tool]}>
              <Tile color={color} label={!a.installed ? 'not installed' : a.loggedIn ? 'logged in' : 'not logged in'} />
              <div className="row-text">
                <h3 className="row-title">{NAME[a.tool]}</h3>
                <span className="row-sub small clip">{line}</span>
                <span className="row-sub small faint clip">{a.detail ?? WHAT[a.tool]}</span>
              </div>
              {a.installed ? (
                <Button small kind={a.loggedIn ? 'secondary' : 'primary'} disabled={starting(a.tool)} onClick={() => void start(a.tool)} aria-label={`${a.loggedIn ? 'Log in again to' : 'Log in to'} ${NAME[a.tool]}`}>
                  {a.loggedIn ? 'Again' : 'Log in'}
                </Button>
              ) : null}
            </li>
          )
        })}
      </ul>
    </section>
  )
}

// ---- b. devices -----------------------------------------------------------------------------------------------

type Pairing = { uri: string; expiresAt: string }

function PairCard({ pairing, onClose }: { pairing: Pairing; onClose: () => void }) {
  const now = useNow(true)
  const left = countdown(pairing.expiresAt, now)
  return (
    <article className="card card-strong pair" aria-label="Pair a new device">
      <div className="card-top">
        <Tile color={left ? colors.ink : colors.faint} running={!!left} />
        <h3 className="kicker-text kicker-inline grow">Pair a new device</h3>
        <Button small onClick={onClose}>
          Done
        </Button>
      </div>
      {left ? (
        <>
          <div className="pair-body">
            <QrCode value={pairing.uri} label="Pairing QR code" />
            <div className="pair-text">
              <p className="soft">Scan this with the Principia app on the phone, or paste the link into another browser’s pairing screen.</p>
              <input className="input mono" readOnly aria-label="Pairing link" value={pairing.uri} onFocus={(e) => e.target.select()} />
              <div className="actions">
                <CopyButton text={pairing.uri} label="Copy link" />
              </div>
              <p className="muted small" aria-live="polite">
                One use. Expires in {left}.
              </p>
            </div>
          </div>
        </>
      ) : (
        <p className="muted">This pairing expired. Start a new one.</p>
      )}
    </article>
  )
}

function Devices({ info, onInfo }: { info: ServerInfo; onInfo: (i: ServerInfo) => void }) {
  const where = useWhere()
  const q = useQuery('device.list', {})
  const action = useAction()
  const [confirm, setConfirm] = useState<string | null>(null)
  const [name, setName] = useState('')
  const [pairing, setPairing] = useState<Pairing | null>(null)
  const n = useRef(0)
  useEvents((e) => {
    if (!e || e.body.type === 'device.updated') q.reload()
  })
  const start = async () => {
    const nm = name.trim()
    const r = await action.run(`pair.start:${n.current}`, 'device.pair.start', nm ? { name: nm.slice(0, 80) } : {})
    if (r) n.current++
    if (r && r.status === 'ok') {
      setPairing({ uri: r.result.uri, expiresAt: r.result.qr.expiresAt })
      onInfo(saveServerInfo(fromQr(r.result.qr)))
    }
  }
  const revoke = async (d: Device) => {
    const r = await action.run(`device.revoke:${d.id}`, 'device.revoke', { deviceId: d.id })
    if (r) {
      setConfirm(null)
      q.reload()
    }
  }
  const items = q.data?.items ?? []
  return (
    <section aria-labelledby="k-devices">
      <Kicker id="k-devices" text="Devices" />
      <p className="muted small">Phones and browsers paired with {where}. Revoking one stops its access at once.</p>
      <ErrorLine text={q.error ?? action.error} onClose={action.error ? action.clearError : undefined} />
      {q.data && items.length === 0 ? <Empty>No devices paired yet.</Empty> : null}
      <ul className="rows">
        {items.map((d) => {
          const me = info.deviceId === d.id
          return (
            <li key={d.id} className="row" aria-label={d.name}>
              <Tile color={d.revokedAt ? colors.fail : d.lastSeenAt ? colors.ok : colors.faint} />
              <div className="row-text">
                <h3 className="row-title">
                  {d.name}
                  {me ? <span className="tag">This browser</span> : null}
                </h3>
                <span className="row-sub small clip">
                  {PLATFORM[d.platform]} · paired {ago(d.pairedAt)} ago · {d.lastSeenAt ? `seen ${ago(d.lastSeenAt)} ago` : 'not seen yet'} · push {d.pushRegistered ? 'on' : 'off'}
                </span>
              </div>
              {d.revokedAt ? (
                <span className="muted small">Revoked</span>
              ) : confirm === d.id ? (
                <div className="actions tight" role="group" aria-label={`Revoke ${d.name}?`}>
                  <Button small kind="danger" disabled={action.busy(`device.revoke:${d.id}`)} onClick={() => void revoke(d)}>
                    {me ? 'Revoke and sign out' : 'Yes, revoke'}
                  </Button>
                  <Button small onClick={() => setConfirm(null)}>
                    Keep
                  </Button>
                </div>
              ) : (
                <Button small aria-label={`Revoke ${d.name}`} onClick={() => setConfirm(d.id)}>
                  Revoke
                </Button>
              )}
            </li>
          )
        })}
      </ul>
      {pairing ? (
        <PairCard pairing={pairing} onClose={() => setPairing(null)} />
      ) : (
        <form
          className="form-row add-row"
          onSubmit={(e) => {
            e.preventDefault()
            void start()
          }}
        >
          <input className="input" aria-label="New device name" placeholder="Name (optional), e.g. Ana’s iPhone" value={name} maxLength={80} onChange={(e) => setName(e.target.value)} />
          <Button kind="primary" type="submit" disabled={action.busy(`pair.start:${n.current}`)}>
            Pair a new device
          </Button>
        </form>
      )}
    </section>
  )
}

// ---- c. coworkers ---------------------------------------------------------------------------------------------

function PeerRequest({ message, contact, onDecided }: { message: PeerMessage; contact: Contact | undefined; onDecided: () => void }) {
  const action = useAction()
  const p = message.payload
  if (p.kind !== 'request') return null
  const decide = async (decision: 'approve' | 'deny') => {
    if (!message.approvalId) return
    const r = await action.run(`decide:${message.approvalId}:${decision}`, 'approval.decide', { approvalId: message.approvalId, decision })
    if (r) onDecided()
  }
  const busy = message.approvalId ? action.busy(`decide:${message.approvalId}:approve`) || action.busy(`decide:${message.approvalId}:deny`) : true
  return (
    <article className="card card-strong" aria-label={`Request from ${contact?.name ?? 'a contact'}`}>
      <div className="card-top">
        <Tile color={colors.ink} />
        <span className="kicker-text kicker-inline grow">
          {contact?.name ?? 'Unknown contact'} → {p.toAgent}
        </span>
        <span className="muted small">{ago(message.createdAt)} ago</span>
      </div>
      <p className="note">Untrusted text, shown in full. It runs in a sandbox (shared worktree only, no secrets) after you approve.</p>
      <pre className="detail untrusted">{p.text}</pre>
      <ErrorLine text={action.error} onClose={action.clearError} />
      <div className="actions">
        <Button className="grow" disabled={busy} onClick={() => void decide('deny')}>
          Deny
        </Button>
        <Button kind="primary" className="grow" disabled={busy} onClick={() => void decide('approve')}>
          Approve
        </Button>
      </div>
    </article>
  )
}

function Invites({ onAccepted }: { onAccepted: () => void }) {
  const action = useAction()
  const [invite, setInvite] = useState<Invite | null>(null)
  const [code, setCode] = useState('')
  const n = useRef(0)
  const now = useNow(!!invite)
  const create = async (kind: 'link' | 'code') => {
    const r = await action.run(`invite.create:${kind}:${n.current}`, 'invite.create', { kind })
    if (r) n.current++
    if (r && r.status === 'ok') setInvite(r.result)
  }
  const accept = async () => {
    const v = code.trim()
    if (v.length < 4) return
    const r = await action.run(`invite.accept:${v}`, 'invite.accept', { invite: v })
    if (r) {
      setCode('')
      onAccepted()
    }
  }
  const left = invite ? countdown(invite.expiresAt, now) : null
  return (
    <div className="invites">
      <div className="actions">
        <Button kind="primary" small disabled={action.busy(`invite.create:link:${n.current}`)} onClick={() => void create('link')}>
          Invite a coworker (link, 24h)
        </Button>
        <Button small disabled={action.busy(`invite.create:code:${n.current}`)} onClick={() => void create('code')}>
          Short code (1h)
        </Button>
      </div>
      {invite ? (
        <article className="card invite" aria-label={invite.kind === 'link' ? 'Invite link' : 'Invite code'}>
          <span className={`mono ${invite.kind === 'code' ? 'big-code-text' : 'wrap'}`}>{invite.value}</span>
          <div className="actions">
            <CopyButton text={invite.value} label={invite.kind === 'link' ? 'Copy link' : 'Copy code'} />
            <Button small onClick={() => setInvite(null)}>
              Done
            </Button>
          </div>
          <p className="muted small">{left ? `One use. Expires in ${left}.` : 'Expired.'} Send it to your coworker; their Principia adds yours as a contact.</p>
        </article>
      ) : null}
      <form
        className="form-row"
        onSubmit={(e) => {
          e.preventDefault()
          void accept()
        }}
      >
        <input className="input" aria-label="Invite link or code" placeholder="Join a coworker: paste their link or code" value={code} onChange={(e) => setCode(e.target.value)} />
        <Button type="submit" disabled={code.trim().length < 4 || action.busy(`invite.accept:${code.trim()}`)}>
          Join
        </Button>
      </form>
      <ErrorLine text={action.error} onClose={action.clearError} />
    </div>
  )
}

function Coworkers() {
  const contacts = useQuery('contact.list', {})
  const peers = useQuery('peer.list', { direction: 'in', limit: 100 })
  const action = useAction()
  const [confirm, setConfirm] = useState<string | null>(null)
  useEvents((e) => {
    if (!e || e.body.type === 'peer.updated' || e.body.type.startsWith('approval.')) peers.reload()
    if (!e || e.body.type === 'peer.updated') contacts.reload()
  })
  const byId = useMemo(() => new Map((contacts.data?.items ?? []).map((c) => [c.id, c])), [contacts.data])
  const unavailable = contacts.errorCode === 'unavailable'
  const pending = (peers.data?.items ?? []).filter((m) => m.status === 'pending' && m.payload.kind === 'request')
  const list = contacts.data?.items ?? []
  const revoke = async (c: Contact) => {
    const r = await action.run(`contact.revoke:${c.id}`, 'contact.revoke', { contactId: c.id })
    if (r) {
      setConfirm(null)
      contacts.reload()
    }
  }
  return (
    <section aria-labelledby="k-coworkers">
      <Kicker id="k-coworkers" text="Coworkers" />
      {unavailable ? (
        <p className="muted">Coworkers are not available here (People is not installed).</p>
      ) : (
        <>
          <p className="muted small">Other people’s Principias whose agents may ask yours for help. Each request waits for your approval.</p>
          <ErrorLine text={contacts.error ?? (peers.errorCode === 'unavailable' ? null : peers.error) ?? action.error} onClose={action.error ? action.clearError : undefined} />
          {pending.length ? (
            <div className="stack" aria-label="Coworker requests">
              {pending.map((m) => (
                <PeerRequest key={m.id} message={m} contact={byId.get(m.contactId)} onDecided={peers.reload} />
              ))}
            </div>
          ) : null}
          {contacts.data && list.length === 0 ? <Empty>No coworkers yet. Send an invite.</Empty> : null}
          <ul className="rows">
            {list.map((c) => (
              <li key={c.id} className="row" aria-label={c.name}>
                <Tile color={c.revokedAt ? colors.fail : colors.ok} />
                <div className="row-text">
                  <h3 className="row-title">{c.name}</h3>
                  <span className="row-sub small clip">
                    added {ago(c.addedAt)} ago · {c.lastMessageAt ? `last message ${ago(c.lastMessageAt)} ago` : 'no messages yet'}
                  </span>
                  <span className="row-sub small faint clip">
                    may ask: {c.policy.agents.length ? c.policy.agents.join(', ') : 'no agents'} · {c.policy.maxRequestsPerHour}/h · <span className="mono">{c.identity.serverId}</span>
                  </span>
                </div>
                {c.revokedAt ? (
                  <span className="muted small">Revoked</span>
                ) : confirm === c.id ? (
                  <div className="actions tight" role="group" aria-label={`Revoke ${c.name}?`}>
                    <Button small kind="danger" disabled={action.busy(`contact.revoke:${c.id}`)} onClick={() => void revoke(c)}>
                      Yes, revoke
                    </Button>
                    <Button small onClick={() => setConfirm(null)}>
                      Keep
                    </Button>
                  </div>
                ) : (
                  <Button small aria-label={`Revoke ${c.name}`} onClick={() => setConfirm(c.id)}>
                    Revoke
                  </Button>
                )}
              </li>
            ))}
          </ul>
          <Invites onAccepted={contacts.reload} />
        </>
      )}
    </section>
  )
}

// ---- d. this server -------------------------------------------------------------------------------------------

/** Pick another size for the VM. Not shown when the relay cannot change this VM. */
function VmSize({ zone }: { zone: string | null }) {
  const action = useAction()
  const q = useQuery('server.size', {})
  const { reload } = q
  const [open, setOpen] = useState(false)
  const [picked, setPicked] = useState<string | null>(null)
  /** asked from here: the VM is about to go off, so nothing answers until it is back */
  const [asked, setAsked] = useState<{ type: string; before: unknown } | null>(null)
  const vm = q.data?.vm
  const changing = vm?.changingTo ?? null
  useEffect(() => {
    if (!asked && !changing) return
    const t = setInterval(reload, 5000)
    return () => clearInterval(t)
  }, [asked, changing, reload])
  useEffect(() => {
    // `before` is what was known when it was asked: an old error in it says nothing about this change
    if (asked && vm && vm !== asked.before && !vm.changingTo && (vm.type === asked.type || vm.error)) setAsked(null)
  }, [asked, vm])
  if (!vm) return null
  if (asked || changing) {
    return (
      <p className="small" role="status">
        {RESIZING}
      </p>
    )
  }
  const sizes = sizeChoices(vm.type, zone)
  const choice = sizes.find((s) => s.type === picked)
  const change = async () => {
    if (!choice) return
    const r = await action.run('server.resize', 'server.resize', { type: choice.type as (typeof VM_SIZES)[number]['type'] })
    if (r?.status !== 'ok') return
    setAsked({ type: choice.type, before: vm })
    setOpen(false)
    setPicked(null)
  }
  return (
    <div className="vm-size">
      <ErrorLine text={vm.error} />
      {!open ? (
        <Button small kind="secondary" onClick={() => setOpen(true)}>
          Change size
        </Button>
      ) : (
        <>
          <div className="size-list" role="radiogroup" aria-label="VM size">
            {sizes.map((s) => (
              <button key={s.type} type="button" role="radio" aria-checked={picked === s.type} disabled={s.current} className="size-row" onClick={() => setPicked(s.type)}>
                <span>{s.label}</span>
                <span className="muted small">{[s.current ? 'now' : null, s.usd === null ? null : `about $${s.usd} a month`].filter(Boolean).join(' · ')}</span>
              </button>
            ))}
          </div>
          <p className="muted small">{RESIZE_NOTE}</p>
          <ErrorLine text={action.error} />
          <div className="form-row">
            <Button small kind="primary" disabled={!choice} busy={action.busy('server.resize')} onClick={() => void change()}>
              {choice ? `Change to ${choice.label}` : 'Pick a size'}
            </Button>
            <Button small kind="secondary" onClick={() => (setOpen(false), setPicked(null))}>
              Cancel
            </Button>
          </div>
        </>
      )}
    </div>
  )
}

/** How big the server is and how full, read again every few seconds while on screen. */
function Machine() {
  const where = useWhere()
  const q = useQuery('server.machine', {})
  const { reload } = q
  useEffect(() => {
    const t = setInterval(() => globalThis.document.visibilityState === 'visible' && reload(), 5000)
    return () => clearInterval(t)
  }, [reload])
  const m = q.data
  return (
    <section aria-labelledby="k-machine">
      <Kicker id="k-machine" text={where === 'this Mac' ? 'This Mac' : 'Your VM'} />
      {q.errorCode === 'unknown_command' ? <p className="muted small">Update Principia there to see its size.</p> : m ? null : <ErrorLine text={q.error} />}
      {m ? (
        <>
          <div className="meters">
            {meters(m).map((x) => (
              <div key={x.label} className="meter">
                <span className="muted small">{x.label}</span>
                <span className="meter-size">{x.size}</span>
                {x.pct !== null ? (
                  <div className={`bar${x.pct >= 90 ? ' bar-full' : ''}`} role="meter" aria-label={`${x.label} in use`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(x.pct)}>
                    <span style={{ width: `${Math.max(1, x.pct)}%` }} />
                  </div>
                ) : null}
                {x.detail ? <span className="muted small">{x.detail}</span> : null}
              </div>
            ))}
          </div>
          {where === 'this Mac' ? null : <VmSize zone={m.cloud?.zone ?? null} />}
          <dl className="facts">
            {[...machineFacts(m), ['Running since', relative(m.bootedAt)] as [string, string]].map(([k, v]) => (
              <div className="fact" key={k}>
                <dt>{k}</dt>
                <dd>{v}</dd>
              </div>
            ))}
          </dl>
        </>
      ) : null}
    </section>
  )
}

function ThisServer({ info }: { info: ServerInfo }) {
  const where = useWhere()
  const status = useQuery('status', {})
  const conn = useConnection()
  const s = status.data
  const connText = conn === 'open' ? 'Online · live updates' : conn === 'connecting' ? 'Connecting…' : 'Offline · reconnecting'
  const rows: Array<[string, ReactNode]> = [
    ['Name', info.serverName ?? '—'],
    ['Id', <span className="mono">{s?.serverId ?? info.serverId ?? '—'}</span>],
    ['Version', s ? `${s.version} · protocol ${s.protocol}${s.daemon.version ? ` · daemon ${s.daemon.version}` : ''}` : '—'],
    ['Relay', info.relayUrl ? <span className="mono">{info.relayUrl}</span> : 'none'],
    ['Tailscale', info.tailnetUrl ? <span className="mono">{info.tailnetUrl}</span> : 'none'],
    ['Up since', s ? `${new Date(s.startedAt).toLocaleString()} (${relative(s.startedAt)})` : '—'],
  ]
  return (
    <section aria-labelledby="k-server">
      <Kicker id="k-server" text={`About ${where}`} />
      <ErrorLine text={status.error} />
      <dl className="facts">
        <div className="fact">
          <dt>Connection</dt>
          <dd>
            <Tile color={conn === 'open' ? colors.ok : conn === 'connecting' ? colors.run : colors.fail} running={conn === 'connecting'} /> <span aria-live="polite">{connText}</span>
          </dd>
        </div>
        {rows.map(([k, v]) => (
          <div className="fact" key={k}>
            <dt>{k}</dt>
            <dd>{v}</dd>
          </div>
        ))}
      </dl>
      {!info.serverName ? <p className="muted small">Name and addresses show after this browser pairs or starts pairing a device.</p> : null}
    </section>
  )
}

/** How a running chat opens on this device. */
function ChatViewSection() {
  const [view, setView] = useChatView()
  return (
    <section aria-labelledby="k-view">
      <Kicker id="k-view" text="Chats open as" />
      <div className="chips" role="radiogroup" aria-labelledby="k-view">
        {(['chat', 'terminal'] as const).map((v) => (
          <button key={v} type="button" role="radio" aria-checked={view === v} className={`chip${view === v ? ' chip-strong' : ''}`} onClick={() => setView(v)}>
            {v === 'terminal' ? 'Terminal' : 'Chat'}
          </button>
        ))}
      </div>
      <p className="muted small">For this device. The button at the top of a chat switches just that one.</p>
    </section>
  )
}

export function Connections() {
  const where = useWhere()
  const [info, setInfo] = useState<ServerInfo>(() => loadServerInfo())
  return (
    <div className="page">
      <Title sub={`Apps, logins, devices and coworkers: what ${where} is connected to, and where to add more.`}>Connections</Title>
      <Apps />
      <ServersSection />
      <ChatViewSection />
      <Machine />
      <Logins />
      <Devices info={info} onInfo={setInfo} />
      <Coworkers />
      <ThisServer info={info} />
    </div>
  )
}
