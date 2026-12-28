import Svg, { Circle, Path, Rect } from 'react-native-svg'
import { colors } from './theme.ts'

type P = { size?: number; color?: string; width?: number }

function Icon({ size = 18, color = colors.soft, width = 1.9, children }: P & { children: React.ReactNode }) {
  return (
    <Svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke={color} strokeWidth={width} strokeLinecap="round" strokeLinejoin="round">
      {children}
    </Svg>
  )
}

export const MenuIcon = (p: P) => <Icon {...p}><Path d="M4 7h16M4 12h16M4 17h10" /></Icon>
export const PlusIcon = (p: P) => <Icon {...p}><Path d="M12 5v14M5 12h14" /></Icon>
export const BackIcon = (p: P) => <Icon {...p}><Path d="M15 18l-6-6 6-6" /></Icon>
export const ChevronIcon = (p: P) => <Icon {...p}><Path d="M9 6l6 6-6 6" /></Icon>
export const DownIcon = (p: P) => <Icon {...p}><Path d="M6 9l6 6 6-6" /></Icon>
export const SearchIcon = (p: P) => <Icon {...p}><Circle cx="11" cy="11" r="7" /><Path d="M20 20l-3.5-3.5" /></Icon>
export const TerminalIcon = (p: P) => <Icon {...p}><Path d="M5 8l4 4-4 4M12 16h7" /></Icon>
export const ChatIcon = (p: P) => <Icon {...p}><Path d="M4 5h16v11H9l-5 4z" /></Icon>
export const SendIcon = (p: P) => <Icon {...p}><Path d="M12 19V5M5 12l7-7 7 7" /></Icon>
export const HomeIcon = (p: P) => <Icon {...p}><Path d="M4 11l8-7 8 7v9H4z" /></Icon>
export const CalendarIcon = (p: P) => <Icon {...p}><Rect x="4" y="5" width="16" height="15" rx="2" /><Path d="M4 10h16M9 3v4M15 3v4" /></Icon>
export const FolderIcon = (p: P) => <Icon {...p}><Path d="M3 7l3-3h5l2 2h8v13H3z" /></Icon>
export const GearIcon = (p: P) => (
  <Icon {...p}>
    <Circle cx="12" cy="12" r="3" />
    <Path d="M12 2v3M12 19v3M4.2 4.2l2.1 2.1M17.7 17.7l2.1 2.1M2 12h3M19 12h3M4.2 19.8l2.1-2.1M17.7 6.3l2.1-2.1" />
  </Icon>
)
export const ListIcon = (p: P) => <Icon {...p}><Path d="M4 6h16M4 12h16M4 18h10" /></Icon>
export const KeyIcon = (p: P) => <Icon {...p}><Circle cx="8" cy="15" r="4" /><Path d="M11 12l9-9M17 6l3 3M15 8l2 2" /></Icon>
export const ClockIcon = (p: P) => <Icon {...p}><Circle cx="12" cy="12" r="8" /><Path d="M12 8v4l3 2" /></Icon>
export const HistoryIcon = (p: P) => <Icon {...p}><Path d="M4.5 12a7.5 7.5 0 1 0 2.2-5.3L4.5 9" /><Path d="M4.5 4.5V9H9" /><Path d="M12 8v4l3 2" /></Icon>
export const BookIcon = (p: P) => <Icon {...p}><Path d="M5 4h9a3 3 0 0 1 3 3v13H8a3 3 0 0 1-3-3z" /><Path d="M5 17a3 3 0 0 1 3-3h9" /></Icon>
export const PinIcon = (p: P) => <Icon {...p}><Path d="M9 4h6l-1 6 3 3H7l3-3zM12 13v7" /></Icon>
export const MicIcon = (p: P) => <Icon {...p}><Rect x="9" y="3" width="6" height="11" rx="3" /><Path d="M5 11a7 7 0 0 0 14 0M12 18v3" /></Icon>
export const ImageIcon = (p: P) => <Icon {...p}><Rect x="4" y="5" width="16" height="14" rx="2" /><Circle cx="9" cy="10" r="1.6" /><Path d="M5 18l5-5 3 3 3-3 4 4" /></Icon>
export const CheckIcon = (p: P) => <Icon {...p}><Path d="M5 12.5l4.5 4.5L19 7.5" /></Icon>
export const XIcon = (p: P) => <Icon {...p}><Path d="M6 6l12 12M18 6L6 18" /></Icon>

/** Principia's temple mark: the same drawing as the app icon. */
export function ArchMark({ size = 26 }: { size?: number }) {
  return (
    <Svg width={size} height={size} viewBox="0 0 64 64" fill="none" strokeLinecap="round" strokeLinejoin="round">
      <Path d="M13 26L32 14l19 12z" stroke="rgba(255,255,255,0.92)" strokeWidth={3} />
      <Path d="M19 32v15M27.7 32v15M36.3 32v15M45 32v15" stroke="rgba(255,255,255,0.92)" strokeWidth={3} />
      <Path d="M18 50.5h28" stroke="rgba(255,255,255,0.4)" strokeWidth={2} />
      <Path d="M13 55h38" stroke="rgba(255,255,255,0.92)" strokeWidth={3} />
    </Svg>
  )
}
