/** The sign-in screen's "Get a VM": one command makes one on the user's own Google Cloud and prints the pairing link. */
import { useState } from 'react'
import { Button } from './kit.tsx'

// prices: Google's us-central1 list prices for the machine, disk and address, rounded up
const SIZES = [
  { id: 'small', label: 'Small · 2 CPUs, 8 GB RAM', price: '$60' },
  { id: 'medium', label: 'Medium · 4 CPUs, 16 GB RAM', price: '$115' },
  { id: 'large', label: 'Large · 8 CPUs, 32 GB RAM', price: '$225' },
] as const
const PLACES = [
  { zone: 'us-central1-a', label: 'United States' },
  { zone: 'europe-west1-b', label: 'Europe' },
  { zone: 'southamerica-east1-b', label: 'South America' },
  { zone: 'asia-southeast1-b', label: 'Asia' },
] as const

export const vmCommand = (relayUrl: string, size: string, zone: string) =>
  `bash <(curl -fsSL https://raw.githubusercontent.com/Vibiz-ai/principia/main/scripts/vm.sh) --relay ${relayUrl} --size ${size} --zone ${zone}`

export function GetVm({ relayUrl }: { relayUrl: string }) {
  const [open, setOpen] = useState(false)
  const [size, setSize] = useState<string>('small')
  const [zone, setZone] = useState<string>(PLACES[0].zone)
  const [copied, setCopied] = useState(false)
  const command = vmCommand(relayUrl, size, zone)
  if (!open) {
    return (
      <div className="local-offer">
        <p className="muted small">No VM yet? Your agents need one to keep working while your computer is off.</p>
        <Button onClick={() => setOpen(true)}>Get a VM</Button>
      </div>
    )
  }
  return (
    <section className="get-vm" aria-labelledby="get-vm">
      <h2 id="get-vm" className="dialog-title">
        Get a VM
      </h2>
      <p className="muted small">
        It runs on your own Google Cloud account, and Google bills you: about {SIZES.find((s) => s.id === size)!.price} a month in the US, more elsewhere. You need a Google Cloud
        project with billing on.
      </p>
      <div className="form-row">
        <select className="input" aria-label="Size" value={size} onChange={(e) => (setSize(e.target.value), setCopied(false))}>
          {SIZES.map((s) => (
            <option key={s.id} value={s.id}>
              {s.label}
            </option>
          ))}
        </select>
        <select className="input" aria-label="Where" value={zone} onChange={(e) => (setZone(e.target.value), setCopied(false))}>
          {PLACES.map((p) => (
            <option key={p.zone} value={p.zone}>
              {p.label}
            </option>
          ))}
        </select>
      </div>
      <ol className="vm-steps">
        <li>
          Open{' '}
          <a className="link" href="https://shell.cloud.google.com/?show=terminal" target="_blank" rel="noreferrer">
            Google Cloud Shell
          </a>{' '}
          and choose the project the VM goes in: type this with your project's ID and press Enter.
          <pre className="code">gcloud config set project PROJECT_ID</pre>
          <span className="muted small">
            Don't know the ID? Run <code>gcloud projects list</code>. No project yet?{' '}
            <a className="link" href="https://console.cloud.google.com/projectcreate" target="_blank" rel="noreferrer">
              Make one
            </a>
            .
          </span>
        </li>
        <li>
          Copy this command.
          <pre className="code">{command}</pre>
          <Button small kind={copied ? 'secondary' : 'primary'} onClick={() => void navigator.clipboard.writeText(command).then(() => setCopied(true), () => setCopied(false))}>
            {copied ? 'Copied' : 'Copy command'}
          </Button>
        </li>
        <li>Paste it into Cloud Shell and press Enter. It takes about 5 minutes.</li>
        <li>It ends with a pairing link. Paste that link at the top of this page and press Pair.</li>
      </ol>
    </section>
  )
}
