import type { AgentSession } from '../../shared/agent'
import type { SessionCommand, SessionEvent, SessionSnapshot } from '../../shared/agent-session'
import { TerminalLens, type LensDeps } from './harness/lens'
import type { SessionAdapter } from './state'

// Chat das abas de agente (PC e celular): uma lente por aba sobre o TUI, que é o dono da conversa e fica sempre vivo.
// Abrir ou fechar o chat não encerra o terminal; a conversa vem do arquivo do agente e as mensagens vão digitadas no
// terminal (ver TerminalLens).
export interface SessionHostDeps {
  tab(tabId: string): { agent: AgentSession | null; projectId: string } | undefined
  // O que a lente da aba usa do terminal e do detector de atividade.
  lens(tabId: string, agent: AgentSession): LensDeps
  send(tabId: string, event: SessionEvent): void
  // A sessão da aba abriu ou fechou: o PC e o celular mostram o mesmo modo.
  changed(tabId: string, open: boolean): void
}

export class SessionHost {
  private readonly sessions = new Map<string, { adapter: SessionAdapter; ready: Promise<void> }>()

  constructor(private readonly deps: SessionHostDeps) {}

  openTabs(): string[] {
    return [...this.sessions.keys()]
  }

  has(tabId: string): boolean {
    return this.sessions.has(tabId)
  }

  snapshot(tabId: string): SessionSnapshot | null {
    return this.sessions.get(tabId)?.adapter.snapshot() ?? null
  }

  async open(tabId: string): Promise<SessionSnapshot> {
    const existing = this.sessions.get(tabId)
    if (existing) {
      await existing.ready
      return existing.adapter.snapshot()
    }
    const tab = this.deps.tab(tabId)
    const agent = tab?.agent
    if (!tab || !agent) throw new Error('Esta aba não tem conversa de agente.')
    const adapter = new TerminalLens(agent, this.deps.lens(tabId, agent), (event) => this.deps.send(tabId, event))
    const ready = adapter.start()
    this.sessions.set(tabId, { adapter, ready })
    try {
      await ready
    } catch (error) {
      this.sessions.delete(tabId)
      await adapter.stop().catch(() => {})
      throw error
    }
    this.deps.changed(tabId, true)
    return adapter.snapshot()
  }

  async close(tabId: string): Promise<void> {
    const entry = this.sessions.get(tabId)
    if (!entry) return
    this.sessions.delete(tabId)
    await entry.ready.catch(() => {})
    await entry.adapter.stop()
    this.deps.changed(tabId, false)
  }

  async command(tabId: string, command: SessionCommand): Promise<void> {
    const entry = this.sessions.get(tabId)
    if (!entry) throw new Error('O chat desta aba não está aberto.')
    await entry.ready
    await entry.adapter.command(command)
  }

  async closeAll(): Promise<void> {
    await Promise.all([...this.sessions.keys()].map((tabId) => this.close(tabId).catch(() => {})))
  }
}
