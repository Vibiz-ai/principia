/**
 * Add a project from the phone without typing a URL: the repos the server's GitHub login can see (tap one, the server
 * clones it), a typed owner/repo for anything else, or an empty project with the typed name (no GitHub at all).
 */
import type { GitHubRepo, Project } from '@principia/protocol'
import { router } from 'expo-router'
import { useEffect, useState } from 'react'
import { ActivityIndicator, Pressable, Text, TextInput, View } from 'react-native'
import { type Offer, offers, repoName } from '../lib/newProject.ts'
import { useReady } from '../state/session.tsx'
import { ErrorLine, s } from './kit.tsx'
import { ago, colors } from './theme.ts'

export function NewProject({ onAdded, initialText = '' }: { onAdded: (p: Project) => void; initialText?: string }) {
  const { client } = useReady()
  const [text, setText] = useState(initialText)
  const [repos, setRepos] = useState<GitHubRepo[] | null>(null)
  const [loggedIn, setLoggedIn] = useState(true)
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let live = true
    client
      .cmd('github.repos', { limit: 100 })
      .then((r) => {
        if (!live) return
        setRepos(r.items)
        setLoggedIn(r.loggedIn)
      })
      .catch((e: unknown) => {
        if (!live) return
        setRepos([])
        setError(e instanceof Error ? e.message : String(e))
      })
    return () => {
      live = false
    }
  }, [client])

  const keyOf = (o: Offer) => (o.kind === 'repo' ? o.repo.url : o.kind === 'clone' ? `clone:${o.url}` : `empty:${o.name}`)

  const pick = async (o: Offer) => {
    if (busy) return
    setBusy(keyOf(o))
    setError(null)
    try {
      let p: Project
      if (o.kind === 'repo' && o.repo.projectId) p = await client.cmd('project.get', { projectId: o.repo.projectId })
      else if (o.kind === 'repo') p = await client.cmd('project.add', { name: repoName(o.repo.fullName), repoUrl: o.repo.url })
      else if (o.kind === 'clone') p = await client.cmd('project.add', { name: o.name, repoUrl: o.url })
      else p = await client.cmd('project.add', { name: o.name, empty: true })
      onAdded(p)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(null)
    }
  }

  const list = offers(repos ?? [], text)
  return (
    <View style={{ gap: 8, padding: 14, borderRadius: 18, borderWidth: 1, borderColor: colors.glassLine, backgroundColor: colors.glass }}>
      <TextInput
        value={text}
        onChangeText={setText}
        autoCapitalize="none"
        autoCorrect={false}
        placeholder={loggedIn ? 'Search your repos, or name a new project' : 'Name a new project, or owner/repo'}
        placeholderTextColor={colors.faint}
        accessibilityLabel="Search repos or name a project"
        style={{ height: 44, paddingHorizontal: 14, borderRadius: 12, borderWidth: 1, borderColor: 'rgba(255,255,255,0.12)', backgroundColor: colors.bg, color: colors.ink, fontSize: 15 }}
      />
      {repos === null ? <ActivityIndicator color={colors.muted} style={{ paddingVertical: 8 }} /> : null}
      {!loggedIn ? (
        <Pressable accessibilityRole="button" onPress={() => router.push('/connections')} style={{ paddingVertical: 6 }}>
          <Text style={[s.muted, { fontSize: 13 }]}>
            Sign in to GitHub on the server to pick from your repos: <Text style={{ color: colors.ink, textDecorationLine: 'underline' }}>Connections</Text>
          </Text>
        </Pressable>
      ) : null}
      {repos !== null && list.length === 0 && loggedIn ? <Text style={[s.muted, { fontSize: 13 }]}>No repos found. Type a name to start an empty project.</Text> : null}
      {list.map((o) => {
        const k = keyOf(o)
        const title = o.kind === 'repo' ? o.repo.fullName : o.kind === 'clone' ? `Clone ${o.name}` : `Start “${o.name}” empty`
        const sub =
          o.kind === 'repo'
            ? [o.repo.projectId ? 'Already a project' : null, o.repo.private ? 'private' : null, o.repo.description, o.repo.pushedAt ? ago(o.repo.pushedAt) : null].filter(Boolean).join(' · ')
            : o.kind === 'clone'
              ? o.url
              : 'A new folder on the server, no GitHub needed'
        return (
          <Pressable
            key={k}
            accessibilityRole="button"
            accessibilityLabel={title}
            onPress={() => void pick(o)}
            disabled={busy !== null}
            style={({ pressed }) => ({ minHeight: 52, paddingVertical: 8, paddingHorizontal: 12, borderRadius: 12, justifyContent: 'center', backgroundColor: pressed ? 'rgba(255,255,255,0.08)' : o.kind === 'repo' ? 'transparent' : colors.glass, borderWidth: o.kind === 'repo' ? 0 : 1, borderStyle: 'dashed', borderColor: colors.glassLine, opacity: busy && busy !== k ? 0.5 : 1 })}
          >
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
              <View style={{ flex: 1, minWidth: 0 }}>
                <Text style={{ fontSize: 15, fontWeight: '600', color: colors.ink }} numberOfLines={1}>
                  {title}
                </Text>
                {sub ? (
                  <Text style={[s.muted, { fontSize: 12 }]} numberOfLines={1}>
                    {sub}
                  </Text>
                ) : null}
              </View>
              {busy === k ? <Text style={[s.muted, { fontSize: 12 }]}>{o.kind === 'empty' ? 'Creating…' : 'Cloning…'}</Text> : null}
            </View>
          </Pressable>
        )
      })}
      <ErrorLine text={error} />
    </View>
  )
}
