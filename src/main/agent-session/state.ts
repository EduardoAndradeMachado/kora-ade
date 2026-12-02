import type { AgentKind } from '../../shared/agent'
import type { AgentCapabilities, SessionCommand, SessionEvent, SessionSnapshot } from '../../shared/agent-session'

export interface SessionAdapter {
  start(): Promise<void>
  command(command: SessionCommand): Promise<void>
  stop(): Promise<void>
  snapshot(): SessionSnapshot
}

// Estado da sessão que o adaptador mantém e a interface recebe: o snapshot inteiro na abertura, depois só o que mudou.
export class SessionState {
  private value: SessionSnapshot

  constructor(agent: AgentKind, sessionId: string, capabilities: AgentCapabilities, readonly emit: (event: SessionEvent) => void) {
    this.value = { agent, sessionId, status: 'starting', capabilities, commands: [] }
  }

  get current(): SessionSnapshot {
    return this.value
  }

  patch(patch: Partial<Omit<SessionSnapshot, 'agent' | 'sessionId'>>): void {
    this.value = { ...this.value, ...patch }
    this.emit({ type: 'patch', patch })
  }

  publish(): void {
    this.emit({ type: 'snapshot', snapshot: this.value })
  }
}
