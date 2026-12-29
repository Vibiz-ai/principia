/** First run's "Get a VM": one command makes one on the user's own Google Cloud and prints the pairing link, which goes in the form (`children`) of the last step. */
import { useState, type ReactNode } from 'react'
import { Button } from './kit.tsx'

// prices: Google's us-central1 list prices for the machine, disk and address, rounded up
const SIZES = [
  { id: 'small', label: 'Small · 2 CPUs, 8 GB', price: '$60' },
  { id: 'medium', label: 'Medium · 4 CPUs, 16 GB', price: '$115' },
  { id: 'large', label: 'Large · 8 CPUs, 32 GB', price: '$225' },
] as const
const PLACES = [
  { zone: 'us-central1-a', label: 'United States' },
  { zone: 'europe-west1-b', label: 'Europe' },
  { zone: 'southamerica-east1-b', label: 'South America' },
  { zone: 'asia-southeast1-b', label: 'Asia' },
] as const

export const vmCommand = (relayUrl: string, size: string, zone: string) =>
  `bash <(curl -fsSL https://raw.githubusercontent.com/Vibiz-ai/principia/main/scripts/vm.sh) --relay ${relayUrl} --size ${size} --zone ${zone}`

export function GetVm({ relayUrl, children }: { relayUrl: string; children: ReactNode }) {
  const [size, setSize] = useState<string>('small')
  const [zone, setZone] = useState<string>(PLACES[0].zone)
  const [copied, setCopied] = useState(false)
  const command = vmCommand(relayUrl, size, zone)
  return (
    <>
      <p className="soft">It runs on your own Google Cloud account. You need a project there with billing on.</p>
      <ol className="vm-steps">
        <li>
          <h2 className="vm-step">Choose a size and a place</h2>
          <div className="vm-picks">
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
          <p className="muted small">Google bills you about {SIZES.find((s) => s.id === size)!.price} a month in the US, more elsewhere.</p>
        </li>
        <li>
          <h2 className="vm-step">Choose your project in Google Cloud Shell</h2>
          <pre className="code">gcloud config set project PROJECT_ID</pre>
          <div className="vm-run">
            <a className="btn btn-small btn-secondary" href="https://shell.cloud.google.com/?show=terminal" target="_blank" rel="noreferrer">
              Open Cloud Shell
            </a>
          </div>
          <p className="muted small">
            Type this there with your project's ID and press Enter. Don't know the ID? Run <code>gcloud projects list</code>. No project yet?{' '}
            <a className="link" href="https://console.cloud.google.com/projectcreate" target="_blank" rel="noreferrer">
              Make one
            </a>
            .
          </p>
        </li>
        <li>
          <h2 className="vm-step">Run this command in the same Cloud Shell</h2>
          <pre className="code">{command}</pre>
          <div className="vm-run">
            <Button small kind={copied ? 'secondary' : 'primary'} onClick={() => void navigator.clipboard.writeText(command).then(() => setCopied(true), () => setCopied(false))}>
              {copied ? 'Copied' : 'Copy command'}
            </Button>
          </div>
          <p className="muted small">Paste it and press Enter. It takes about 5 minutes.</p>
        </li>
        <li>
          <h2 className="vm-step">Paste the pairing link it prints</h2>
          {children}
        </li>
      </ol>
    </>
  )
}
