/** The projects on the server, with what runs in each. */
import { TERMINAL_AGENT_STATES } from '@principia/protocol'
import { RefreshControl, ScrollView, Text, View } from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { useReady } from '../src/state/session.tsx'
import { useQuery } from '../src/state/useQuery.ts'
import { useDrawer } from '../src/ui/Drawer.tsx'
import { MenuIcon } from '../src/ui/icons.tsx'
import { Avatar, Empty, ErrorLine, IconButton, Kicker, s } from '../src/ui/kit.tsx'
import { paired } from '../src/ui/Paired.tsx'
import { colors, fonts } from '../src/ui/theme.ts'

function Projects() {
  const { client } = useReady()
  const insets = useSafeAreaInsets()
  const drawer = useDrawer()
  const q = useQuery(
    async () => {
      const [projects, agents, routines] = await Promise.all([client.cmd('project.list', {}), client.cmd('agent.list', { limit: 200 }), client.cmd('routine.list', {})])
      return projects.items.map((p) => ({
        p,
        live: agents.items.filter((a) => a.projectId === p.id && !TERMINAL_AGENT_STATES.includes(a.state) && a.state !== 'idle').length,
        routines: routines.items.filter((r) => r.projectId === p.id && r.enabled).length,
      }))
    },
    ['project', 'agent', 'routine'],
  )
  return (
    <View style={[s.screen, { paddingTop: insets.top }]}>
      <View style={{ flexDirection: 'row', paddingHorizontal: 14, paddingTop: 8, paddingBottom: 4 }}>
        <IconButton label="Open menu" onPress={drawer.open}>
          <MenuIcon size={20} />
        </IconButton>
      </View>
      <ScrollView contentContainerStyle={{ paddingHorizontal: 16, paddingBottom: insets.bottom + 24 }} refreshControl={<RefreshControl refreshing={q.loading && !!q.data} onRefresh={() => void q.reload()} tintColor={colors.ink} />}>
        <Text accessibilityRole="header" style={s.display}>
          Projects
        </Text>
        <ErrorLine text={q.error} />
        <Kicker text={`${q.data?.length ?? 0} on this server`} />
        {q.data?.length === 0 ? <Empty text="No projects yet. Add one with principia project add." /> : null}
        {q.data?.map(({ p, live, routines }) => (
          <View key={p.id} style={{ flexDirection: 'row', alignItems: 'center', gap: 12, paddingVertical: 12, borderBottomWidth: 1, borderColor: 'rgba(255,255,255,0.06)' }}>
            <Avatar name={p.name} />
            <View style={{ flex: 1, minWidth: 0, gap: 3 }}>
              <Text style={s.title} numberOfLines={1}>
                {p.name}
              </Text>
              <Text style={{ fontFamily: fonts.mono, fontSize: 12, color: colors.muted }} numberOfLines={1}>
                {(p.repoUrl ?? p.repoPath).replace(/^https:\/\/github\.com\//, '').replace(/\.git$/, '')} · {p.defaultBranch}
              </Text>
              <Text style={[s.muted, { fontSize: 12 }]}>
                {live} working · {routines} routine{routines === 1 ? '' : 's'}
              </Text>
            </View>
          </View>
        ))}
      </ScrollView>
    </View>
  )
}

export default paired(Projects)
