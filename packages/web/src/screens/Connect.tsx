/**
 * First run. The Mac app asks first where agents should run: in the cloud (a VM; the one we recommend, so first and
 * largest) or on this Mac (no VM). Only the cloud goes on to the VM: get a new one, or pair with the one you have. A
 * browser cannot run agents, so it starts at the cloud part; a page served by principiad itself (no relay) goes
 * straight to pairing with it.
 */
import { useEffect, useRef, useState, type ReactNode } from 'react'
import type { PrincipiaClient } from '../lib/client.ts'
import { desktop } from '../lib/desktop.ts'
import { errorText } from '../lib/hooks.tsx'
import { pairBrowser, parsePairingUri } from '../lib/pairing.ts'
import { useServers } from '../lib/servers.tsx'
import { GetVm } from './GetVm.tsx'
import { ArchMark, BackIcon, Button, CheckIcon, ChevronIcon, ErrorLine } from './kit.tsx'
import { fromQr, saveServerInfo } from './serverInfo.ts'

/** VMs we run for people. A separate, paid service; everything here works without it */
const CLOUD_URL = 'https://principia-cloud-928701332899.us-east4.run.app'

type Step = 'where' | 'cloud' | 'new' | 'pair'

export function Connect({ relayUrl, client, onToken }: { client: PrincipiaClient; relayUrl?: string; onToken: (token: string) => void }) {
  const servers = useServers()
  const canRunHere = !!servers?.setLocalEnabled
  const localOn = servers?.local?.enabled === true
  const [uri, setUri] = useState(() => desktop?.clipboardPairLink() ?? '')
  const [step, setStep] = useState<Step>(() => {
    // the Mac app: with a pairing link already on the clipboard, the VM is there and only pairing is left
    if (uri || !relayUrl) return 'pair'
    // This Mac already runs agents: whoever comes here picked the VM in the switcher
    return canRunHere && !localOn ? 'where' : 'cloud'
  })
  const uriNow = useRef(uri)
  uriNow.current = uri
  useEffect(() => {
    if (!desktop) return
    const pick = (instead: boolean) => {
      const link = uriNow.current && !instead ? null : desktop?.clipboardPairLink()
      if (!link) return
      setUri(link)
      // the steps for a new VM end with their own pairing form
      setStep((s) => (s === 'new' ? s : 'pair'))
    }
    const onFocus = () => pick(false)
    window.addEventListener('focus', onFocus)
    // a pairing link opened in the browser brings the app here (desktop main.ts)
    const off = desktop.onNavigate(() => pick(true))
    return () => {
      window.removeEventListener('focus', onFocus)
      off()
    }
  }, [])

  // a new step starts at its heading, for the keyboard and screen readers
  const heading = useRef<HTMLHeadingElement>(null)
  const shown = useRef(step)
  useEffect(() => {
    if (shown.current === step) return
    shown.current = step
    window.scrollTo?.(0, 0)
    heading.current?.focus()
  }, [step])

  const back: Step | null = step === 'cloud' ? (canRunHere ? 'where' : null) : step === 'where' || !relayUrl ? null : 'cloud'
  const title = { where: 'Where should your agents run?', cloud: canRunHere ? 'In the cloud' : 'Connect to your VM', new: 'Get a VM', pair: 'Pair with your VM' }[step]
  const form = <PairForm client={client} uri={uri} setUri={setUri} onToken={onToken} />
  return (
    <main className="connect">
      {back ? (
        <button type="button" className="connect-back" onClick={() => setStep(back)}>
          <BackIcon size={18} /> Back
        </button>
      ) : (
        <div className="connect-brand">
          <ArchMark size={40} />
          Principia
        </div>
      )}
      <h1 className="display" ref={heading} tabIndex={-1}>
        {title}
      </h1>
      {step === 'where' ? <Where localOn={localOn} onCloud={() => setStep('cloud')} /> : null}
      {step === 'cloud' ? (
        <>
          <p className="soft">
            Your agents run on a VM: a computer in the cloud that is always on.
            {canRunHere ? '' : ' To run agents on your own Mac, without a VM, use the Mac app.'}
          </p>
          <div className="choices">
            <Choice title="Principia Cloud" tag="Invite only" onClick={() => window.open(CLOUD_URL, '_blank', 'noopener')}>
              We run the VM for you. Sign in, pick a size, and open it here.
            </Choice>
            <Choice title="Your own Google Cloud" onClick={() => setStep('new')}>
              Make a VM on your account, in about 5 minutes. Google bills you.
            </Choice>
            <Choice title="I already have a VM" onClick={() => setStep('pair')}>
              Pair {desktop ? 'this Mac' : 'this browser'} with it, using a pairing link.
            </Choice>
          </div>
        </>
      ) : null}
      {step === 'new' && relayUrl ? <GetVm relayUrl={relayUrl}>{form}</GetVm> : null}
      {step === 'pair' ? (
        <>
          <p className="soft">Paste a pairing link from your VM. You can get one in two ways:</p>
          <ul className="pair-ways">
            <li>On your phone or another paired device, open Connections → Pair a new device.</li>
            <li>
              On the VM, run <code>principia device pair start</code>.
            </li>
          </ul>
          {form}
          <TokenForm onToken={onToken} />
        </>
      ) : null}
    </main>
  )
}

/** `main`: the one we recommend, large and white like a primary button. */
function Choice({ title, tag, main, badge, children, ...rest }: { title: string; tag?: string; main?: boolean; badge?: string; children: ReactNode; disabled?: boolean; onClick: () => void }) {
  return (
    <button type="button" className={main ? 'choice choice-main' : 'choice'} {...rest}>
      <span className="choice-text">
        {badge ? <span className="choice-badge">{badge}</span> : null}
        <span className="choice-title">
          {title}
          {tag ? <span className="choice-tag">{tag}</span> : null}
        </span>
        <span className="choice-body">{children}</span>
      </span>
      <ChevronIcon size={main ? 24 : 18} />
    </button>
  )
}

/** The Mac app only: with or without a VM. */
function Where({ localOn, onCloud }: { localOn: boolean; onCloud: () => void }) {
  const servers = useServers()
  const [busy, setBusy] = useState(false)
  const useMac = () => {
    setBusy(true)
    // if it does not start, This Mac's own page says why
    void (localOn ? Promise.resolve() : servers!.setLocalEnabled!(true))
      .catch(() => {})
      .finally(() => {
        setBusy(false)
        servers!.switchTo('local')
      })
  }
  return (
    <>
      <div className="choices">
        <Choice main badge="Recommended" title="In the cloud" tag="Uses a VM" disabled={busy} onClick={onCloud}>
          <span className="choice-lead">An always-on home for your agents.</span>
          {['They keep working when this Mac is off', 'Follow them and reply from your phone', 'Your Mac stays free for your own work'].map((t) => (
            <span key={t} className="choice-perk">
              <CheckIcon size={18} /> {t}
            </span>
          ))}
        </Choice>
        <Choice title="On this Mac" tag="No VM" disabled={busy} onClick={useMac}>
          Agents work only while this Mac is on.
        </Choice>
      </div>
      <p className="muted small">You can use both. Add the other one later in Connections.</p>
    </>
  )
}

function PairForm({ client, uri, setUri, onToken }: { client: PrincipiaClient; uri: string; setUri: (v: string) => void; onToken: (token: string) => void }) {
  const [name, setName] = useState(desktop ? 'Mac' : 'Browser')
  const [naming, setNaming] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const pair = async () => {
    setBusy(true)
    setError(null)
    try {
      const r = await pairBrowser(client, uri, name.trim() || 'Browser')
      saveServerInfo({ ...fromQr(parsePairingUri(uri)), deviceId: r.device.id })
      onToken(r.token)
    } catch (e) {
      setError(errorText(e))
    } finally {
      setBusy(false)
    }
  }
  return (
    <form
      className="form"
      onSubmit={(e) => {
        e.preventDefault()
        void pair()
      }}
    >
      <input className="input" aria-label="Pairing link" placeholder="principia://pair?d=…" value={uri} onChange={(e) => setUri(e.target.value)} />
      {naming ? (
        <input className="input" aria-label="Device name" autoFocus value={name} onChange={(e) => setName(e.target.value)} />
      ) : (
        <p className="muted small">
          Your VM will list this device as “{name}”.{' '}
          <button type="button" className="link" onClick={() => setNaming(true)}>
            Change name
          </button>
        </p>
      )}
      <Button kind="primary" type="submit" disabled={busy || !uri.trim()}>
        Pair
      </Button>
      <ErrorLine text={error} />
    </form>
  )
}

function TokenForm({ onToken }: { onToken: (token: string) => void }) {
  const [token, setToken] = useState('')
  return (
    <details className="details">
      <summary className="muted small">Use a device token instead</summary>
      <form
        className="form-row"
        onSubmit={(e) => {
          e.preventDefault()
          if (token.trim()) onToken(token.trim())
        }}
      >
        <input className="input" aria-label="Device token" type="password" value={token} onChange={(e) => setToken(e.target.value)} />
        <Button type="submit" disabled={!token.trim()}>
          Use token
        </Button>
      </form>
    </details>
  )
}
