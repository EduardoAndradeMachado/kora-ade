import { expect, it } from 'vitest'
import type { AgentActivity } from '../src/shared/agent'
import type { SessionSnapshot } from '../src/shared/agent-session'
import { MobileRuntime } from '../src/main/mobile-runtime'
import type { Terminals } from '../src/main/terminals'
import { emptyState, type KoraState } from '../src/shared/state'

// Aba de agente com o chat aberto: o celular toca o aviso de turno terminado na passagem "trabalhando" → "esperando
// você", então a lista precisa ver as duas.
function runtime(lensStatus: SessionSnapshot['status'], detected: AgentActivity | null): MobileRuntime {
  const state: KoraState = {
    ...emptyState(),
    projects: [{ id: 'p', name: 'Projeto', path: 'C:/projeto' }],
    tabs: [{ id: 't', projectId: 'p', title: 'Claude', agent: { kind: 'claude', sessionId: 's' } } as KoraState['tabs'][number]]
  }
  const activities = new Map<string, AgentActivity>()
  if (detected) activities.set('t', detected)
  return new MobileRuntime({
    state: () => state,
    commit: () => {},
    terminals: { pids: () => new Map([['t', 1]]) } as unknown as Terminals,
    activities,
    launch: () => {},
    changed: () => {},
    sized: () => {},
    chat: {
      isOpen: () => true,
      open: async () => { throw new Error('não usado') },
      close: async () => {},
      command: async () => {},
      snapshot: () => ({ status: lensStatus }) as SessionSnapshot,
      present: (_kind, items) => items
    }
  })
}

it('com o chat aberto, a aba mostra "trabalhando" pela lente e "esperando você" pelo detector', () => {
  expect(runtime('working', null).snapshot().tabs[0]!.activity).toBe('working')
  expect(runtime('idle', 'waiting').snapshot().tabs[0]!.activity).toBe('waiting')
  expect(runtime('idle', null).snapshot().tabs[0]!.activity).toBeNull()
})
