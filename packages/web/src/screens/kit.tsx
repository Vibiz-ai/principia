/**
 * The web client's look: the phone's kit (packages/app/src/ui/kit.tsx + theme.ts) as DOM + CSS. Principia v1's
 * stone: near-black, cool greys, white as the only highlight. Only the chat statuses are coloured.
 */
import { chatStatus, STATUS_COLOR, STATUS_LABEL, type ChatStatus } from '@principia/link/status'
import { useState, type ButtonHTMLAttributes, type HTMLAttributes, type ReactNode } from 'react'

export const colors = {
  bg: '#0A0C0D',
  panel: '#161A1C',
  raised: '#1D2225',
  ink: '#EDF1F2',
  soft: '#CDD4D6',
  muted: '#98A2A6',
  faint: '#6C777B',
  ok: '#A7C1B0',
  fail: '#E3868F',
  run: '#C3CBCE',
}

/** "4m", "2h", "3d" (no suffix, like the phone). */
export function ago(iso: string | null | undefined, now: number = Date.now()): string {
  if (!iso) return '—'
  const s = Math.max(0, Math.round((now - Date.parse(iso)) / 1000))
  if (s < 60) return `${s}s`
  if (s < 3600) return `${Math.floor(s / 60)}m`
  if (s < 86400) return `${Math.floor(s / 3600)}h`
  return `${Math.floor(s / 86400)}d`
}

/** "in 3h" / "4m ago" */
export function relative(iso: string | null | undefined, now: number = Date.now()): string {
  if (!iso) return '—'
  const ms = Date.parse(iso) - now
  const a = ago(new Date(now - Math.abs(ms)).toISOString(), now)
  return ms > 0 ? `in ${a}` : `${a} ago`
}

export function clock(iso: string): string {
  const d = new Date(iso)
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

/** v1's square status tile; running ones pulse (not with prefers-reduced-motion). */
export function Tile({ color, running, size = 8, label }: { color: string; running?: boolean; size?: number; label?: string }) {
  return (
    <span
      className={`tile${running ? ' tile-run' : ''}`}
      style={{ width: size, height: size, background: color }}
      {...(label ? { role: 'img', 'aria-label': label } : { 'aria-hidden': true })}
    />
  )
}

type StatusOf = Parameters<typeof chatStatus>[0]

/** A chat's status: a turning ring while it works, a question bubble when it needs you, a check when it is done. */
export function StatusIcon({ status, size = 16 }: { status: ChatStatus; size?: number }) {
  return (
    <svg className={`status${status === 'working' ? ' status-run' : ''}`} data-status={status} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke={STATUS_COLOR[status]} strokeWidth={2.4} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {status === 'working' ? (
        <>
          <circle cx="12" cy="12" r="9" opacity="0.25" />
          <path d="M12 3a9 9 0 0 1 9 9" />
        </>
      ) : status === 'reply' ? (
        <path d="M7.9 20A9 9 0 1 0 4 16.1L2.5 21.5zM9.2 9.2a2.9 2.9 0 0 1 5.6 1c0 1.9-2.8 2.6-2.8 2.6M12 16.4h.01" />
      ) : (
        <>
          <circle cx="12" cy="12" r="9" />
          <path d={status === 'done' ? 'M8.3 12.3l2.6 2.6 4.8-5.2' : status === 'failed' ? 'M12 7.5v5M12 16.2h.01' : 'M8.5 12h7'} />
        </>
      )}
    </svg>
  )
}

/** `status`: when the caller knows better than the state alone (a chat whose subagents still work) */
export function StateText({ agent, status }: { agent: StatusOf; status?: ChatStatus }) {
  const st = status ?? chatStatus(agent)
  return <span style={{ color: STATUS_COLOR[st] }}>{STATUS_LABEL[st]}</span>
}

/** Round monogram (or the picture) with the status in its corner. */
export function Avatar({ name, status, size = 44, image }: { name: string; status?: ChatStatus | undefined; size?: number; image?: string | null | undefined }) {
  const letter = (name.trim()[0] ?? '?').toUpperCase()
  return (
    <span className="avatar" style={{ width: size, height: size }} aria-hidden="true">
      {image ? <img src={image} alt="" width={size - 2} height={size - 2} /> : <span className="avatar-letter" style={{ fontSize: Math.round(size * 0.38) }}>{letter}</span>}
      {status ? (
        <span className="avatar-tile">
          <StatusIcon status={status} />
        </span>
      ) : null}
    </span>
  )
}

/** Cinzel small-caps label with a rule that fades out. */
export function Kicker({ text, as: As = 'h2', id }: { text: string; as?: 'h2' | 'h3'; id?: string }) {
  return (
    <div className="kicker">
      <As className="kicker-text" id={id}>
        {text}
      </As>
      <span className="kicker-rule" aria-hidden="true" />
    </div>
  )
}

export function Title({ children, sub }: { children: ReactNode; sub?: ReactNode }) {
  return (
    <header className="page-head">
      <h1 className="display">{children}</h1>
      {sub ? <p className="muted page-sub">{sub}</p> : null}
    </header>
  )
}

type BtnProps = ButtonHTMLAttributes<HTMLButtonElement> & { kind?: 'primary' | 'secondary' | 'danger'; small?: boolean; busy?: boolean }

/** primary: white pill with black text; secondary: glass pill; danger: rose text on glass. */
export function Button({ kind = 'secondary', small, busy, className, children, disabled, ...rest }: BtnProps) {
  return (
    <button
      type="button"
      {...rest}
      disabled={disabled || busy}
      aria-busy={busy || undefined}
      className={`btn btn-${kind}${small ? ' btn-small' : ''}${className ? ` ${className}` : ''}`}
    >
      {children}
    </button>
  )
}

/** Round glass button for icons (44px target); always labelled. */
export function IconButton({ label, filled, size = 44, children, className, ...rest }: ButtonHTMLAttributes<HTMLButtonElement> & { label: string; filled?: boolean; size?: number }) {
  return (
    <button type="button" {...rest} aria-label={label} title={label} className={`icon-btn${filled ? ' icon-btn-filled' : ''}${className ? ` ${className}` : ''}`} style={{ width: size, height: size }}>
      {children}
    </button>
  )
}

export function Card({ children, className, ...rest }: { children: ReactNode; className?: string } & HTMLAttributes<HTMLElement>) {
  return (
    <article {...rest} className={`card${className ? ` ${className}` : ''}`}>
      {children}
    </article>
  )
}

export function Empty({ children }: { children: ReactNode }) {
  return <p className="empty">{children}</p>
}

export function ErrorLine({ text, onClose }: { text: string | null | undefined; onClose?: () => void }) {
  if (!text) return null
  return (
    <div className="error" role="alert">
      <span>{text}</span>
      {onClose ? (
        <button type="button" className="link" onClick={onClose} aria-label="Dismiss">
          ×
        </button>
      ) : null}
    </div>
  )
}

/** A switch (checkbox with role switch). */
export function Switch({ checked, onChange, label, disabled }: { checked: boolean; onChange: (v: boolean) => void; label: string; disabled?: boolean }) {
  return (
    <label className="switch">
      <input type="checkbox" role="switch" aria-label={label} checked={checked} disabled={disabled} onChange={(e) => onChange(e.target.checked)} />
      <span aria-hidden="true" />
    </label>
  )
}

/** Copies text; says "Copied" for a moment. */
export function CopyButton({ text, label = 'Copy', small = true, kind = 'secondary' }: { text: string; label?: string; small?: boolean; kind?: 'primary' | 'secondary' }) {
  const [done, setDone] = useState(false)
  return (
    <Button
      kind={kind}
      small={small}
      onClick={() => {
        void globalThis.navigator?.clipboard?.writeText(text).then(
          () => {
            setDone(true)
            setTimeout(() => setDone(false), 1500)
          },
          () => undefined,
        )
      }}
    >
      {done ? 'Copied' : label}
    </Button>
  )
}

// ---- icons (the phone's set, 24×24 strokes) ---------------------------------------------------------------------

type P = { size?: number; color?: string; width?: number }

function Icon({ size = 18, color = 'currentColor', width = 1.9, children }: P & { children: ReactNode }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke={color} strokeWidth={width} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
      {children}
    </svg>
  )
}

export const MenuIcon = (p: P) => <Icon {...p}><path d="M4 7h16M4 12h16M4 17h10" /></Icon>
export const PlusIcon = (p: P) => <Icon {...p}><path d="M12 5v14M5 12h14" /></Icon>
export const BackIcon = (p: P) => <Icon {...p}><path d="M15 18l-6-6 6-6" /></Icon>
export const ChevronIcon = (p: P) => <Icon {...p}><path d="M9 6l6 6-6 6" /></Icon>
export const DownIcon = (p: P) => <Icon {...p}><path d="M6 9l6 6 6-6" /></Icon>
export const SearchIcon = (p: P) => <Icon {...p}><circle cx="11" cy="11" r="7" /><path d="M20 20l-3.5-3.5" /></Icon>
export const TerminalIcon = (p: P) => <Icon {...p}><path d="M5 8l4 4-4 4M12 16h7" /></Icon>
export const ChatIcon = (p: P) => <Icon {...p}><path d="M4 5h16v11H9l-5 4z" /></Icon>
export const SendIcon = (p: P) => <Icon {...p}><path d="M12 19V5M5 12l7-7 7 7" /></Icon>
export const HomeIcon = (p: P) => <Icon {...p}><path d="M4 11l8-7 8 7v9H4z" /></Icon>
export const CalendarIcon = (p: P) => <Icon {...p}><rect x="4" y="5" width="16" height="15" rx="2" /><path d="M4 10h16M9 3v4M15 3v4" /></Icon>
export const FolderIcon = (p: P) => <Icon {...p}><path d="M3 7l3-3h5l2 2h8v13H3z" /></Icon>
export const ListIcon = (p: P) => <Icon {...p}><path d="M4 6h16M4 12h16M4 18h10" /></Icon>
export const KeyIcon = (p: P) => <Icon {...p}><circle cx="8" cy="15" r="4" /><path d="M11 12l9-9M17 6l3 3M15 8l2 2" /></Icon>
export const ClockIcon = (p: P) => <Icon {...p}><circle cx="12" cy="12" r="8" /><path d="M12 8v4l3 2" /></Icon>
export const BookIcon = (p: P) => <Icon {...p}><path d="M5 4h9a3 3 0 0 1 3 3v13H8a3 3 0 0 1-3-3z" /><path d="M5 17a3 3 0 0 1 3-3h9" /></Icon>
export const ImageIcon = (p: P) => <Icon {...p}><rect x="4" y="5" width="16" height="14" rx="2" /><circle cx="9" cy="10" r="1.6" /><path d="M5 18l5-5 3 3 3-3 4 4" /></Icon>
export const PencilIcon = (p: P) => <Icon {...p}><path d="M12 5H5v14h14v-7M10 14l1-4 8-8 3 3-8 8z" /></Icon>
export const MicIcon = (p: P) => <Icon {...p}><rect x="9" y="3" width="6" height="11" rx="3" /><path d="M5 11a7 7 0 0 0 14 0M12 18v3" /></Icon>
export const CheckIcon = (p: P) => <Icon {...p}><path d="M5 12.5l4.5 4.5L19 7.5" /></Icon>
export const XIcon = (p: P) => <Icon {...p}><path d="M6 6l12 12M18 6L6 18" /></Icon>
export const LinkIcon = (p: P) => (
  <Icon {...p}>
    <path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1" />
    <path d="M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1" />
  </Icon>
)
export const MoreIcon = (p: P) => (
  <Icon {...p}>
    <circle cx="5" cy="12" r="1" />
    <circle cx="12" cy="12" r="1" />
    <circle cx="19" cy="12" r="1" />
  </Icon>
)
export const ExitIcon = (p: P) => <Icon {...p}><path d="M15 4h4v16h-4M10 8l-4 4 4 4M6 12h10" /></Icon>

/** Principia's temple mark: the same drawing as the app icon. */
export function ArchMark({ size = 26 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 64 64" fill="none" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
      <path d="M13 26L32 14l19 12z" stroke="rgba(255,255,255,0.92)" strokeWidth={3} />
      <path d="M19 32v15M27.7 32v15M36.3 32v15M45 32v15" stroke="rgba(255,255,255,0.92)" strokeWidth={3} />
      <path d="M18 50.5h28" stroke="rgba(255,255,255,0.4)" strokeWidth={2} />
      <path d="M13 55h38" stroke="rgba(255,255,255,0.92)" strokeWidth={3} />
    </svg>
  )
}
