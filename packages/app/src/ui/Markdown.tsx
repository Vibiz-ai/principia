/** An agent's text, drawn from the shared Markdown parser. */
import { inlineText, parseMarkdown, type Block, type Inline } from '@principia/link/markdown'
import * as Clipboard from 'expo-clipboard'
import { memo, useMemo, useState, type ReactNode } from 'react'
import { Linking, Pressable, ScrollView, Text, View, type TextStyle } from 'react-native'
import { colors, fonts } from './theme.ts'

const body: TextStyle = { fontSize: 16, lineHeight: 24, color: colors.ink }

function inline(nodes: Inline[]): ReactNode {
  return nodes.map((n, i) => {
    switch (n.t) {
      case 'text':
        return n.text
      case 'code':
        return (
          <Text key={i} style={{ fontFamily: fonts.mono, fontSize: 14, color: colors.ok }}>
            {n.text}
          </Text>
        )
      case 'link':
        return (
          <Text key={i} accessibilityRole="link" onPress={() => void Linking.openURL(n.href).catch(() => undefined)} style={{ textDecorationLine: 'underline' }}>
            {inline(n.children)}
          </Text>
        )
      default:
        return (
          <Text key={i} style={n.t === 'bold' ? { fontWeight: '700' } : n.t === 'italic' ? { fontStyle: 'italic' } : { textDecorationLine: 'line-through' }}>
            {inline(n.children)}
          </Text>
        )
    }
  })
}

function Code({ lang, text }: { lang: string; text: string }) {
  const [copied, setCopied] = useState(false)
  const copy = () => {
    void Clipboard.setStringAsync(text).then(() => {
      setCopied(true)
      setTimeout(() => setCopied(false), 1500)
    })
  }
  return (
    <View style={{ borderWidth: 1, borderColor: colors.glassLine, borderRadius: 14, backgroundColor: colors.terminalBg, overflow: 'hidden' }}>
      <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingLeft: 14, borderBottomWidth: 1, borderColor: colors.line }}>
        <Text style={{ fontSize: 12, color: colors.muted }}>{lang || 'text'}</Text>
        <Pressable accessibilityRole="button" accessibilityLabel="Copy the code" onPress={copy} hitSlop={6} style={{ paddingHorizontal: 14, paddingVertical: 9 }}>
          <Text style={{ fontSize: 12, fontWeight: '600', color: colors.soft }}>{copied ? 'Copied' : 'Copy'}</Text>
        </Pressable>
      </View>
      <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ paddingHorizontal: 14, paddingVertical: 12 }}>
        <Text selectable style={{ fontFamily: fonts.mono, fontSize: 13, lineHeight: 20, color: colors.soft }}>
          {text}
        </Text>
      </ScrollView>
    </View>
  )
}

function Table({ head, rows }: { head: Inline[][]; rows: Inline[][][] }) {
  // columns as wide as their longest text, within reason; the table scrolls sideways when it does not fit
  const widths = head.map((h, k) => Math.min(230, Math.max(72, Math.max(inlineText(h).length, ...rows.map((r) => inlineText(r[k]!).length)) * 8.2 + 26)))
  const row = (cells: Inline[][], key: string, header: boolean) => (
    <View key={key} style={{ flexDirection: 'row', borderTopWidth: header ? 0 : 1, borderColor: colors.line }}>
      {cells.map((c, k) => (
        <Text key={k} selectable style={{ width: widths[k], paddingHorizontal: 12, paddingVertical: 9, fontSize: 14, lineHeight: 20, color: header ? colors.soft : colors.ink, fontWeight: header ? '600' : '400' }}>
          {inline(c)}
        </Text>
      ))}
    </View>
  )
  return (
    <ScrollView horizontal showsHorizontalScrollIndicator={false} style={{ flexGrow: 0 }}>
      <View style={{ borderWidth: 1, borderColor: colors.glassLine, borderRadius: 14, overflow: 'hidden' }}>
        {row(head, 'head', true)}
        {rows.map((r, i) => row(r, String(i), false))}
      </View>
    </ScrollView>
  )
}

function block(b: Block, i: number): ReactNode {
  switch (b.t) {
    case 'p':
      return (
        <Text key={i} style={body} selectable>
          {inline(b.children)}
        </Text>
      )
    case 'heading':
      return (
        <Text key={i} accessibilityRole="header" selectable style={{ fontSize: b.level <= 2 ? 19 : 16.5, lineHeight: b.level <= 2 ? 26 : 24, fontWeight: '700', color: colors.ink, marginTop: i ? 10 : 0 }}>
          {inline(b.children)}
        </Text>
      )
    case 'quote':
      return (
        <View key={i} style={{ borderLeftWidth: 2, borderColor: 'rgba(255,255,255,0.2)', paddingLeft: 12 }}>
          <Text style={[body, { color: colors.soft }]} selectable>
            {inline(b.children)}
          </Text>
        </View>
      )
    case 'hr':
      return <View key={i} style={{ height: 1, backgroundColor: colors.glassLine, marginVertical: 4 }} />
    case 'list':
      return (
        <View key={i} style={{ gap: 6 }}>
          {b.items.map((it, k) => (
            <View key={k} style={{ flexDirection: 'row', gap: 9, marginLeft: it.depth * 18 }}>
              <Text style={[body, { color: colors.muted, minWidth: 10 }]}>{it.marker}</Text>
              <Text style={[body, { flex: 1 }]} selectable>
                {inline(it.children)}
              </Text>
            </View>
          ))}
        </View>
      )
    case 'code':
      return <Code key={i} lang={b.lang} text={b.text} />
    case 'table':
      return <Table key={i} head={b.head} rows={b.rows} />
  }
}

export const Markdown = memo(function Markdown({ text }: { text: string }) {
  const blocks = useMemo(() => parseMarkdown(text), [text])
  return <View style={{ gap: 11 }}>{blocks.map(block)}</View>
})
