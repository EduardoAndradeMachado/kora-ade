import type { AgentActivity, AgentKind, AgentSession } from '../../../shared/agent'
import type { AgentCapabilities, SessionCommand, SessionEvent, SessionSnapshot, SessionStatus } from '../../../shared/agent-session'
import { SessionState, type SessionAdapter } from '../state'
import { withTerminalCommands } from './types'

// O chat como lente do terminal: o TUI do agente é o dono da conversa e fica sempre vivo; o chat lê a conversa do
// arquivo que o agente grava (nunca da tela, que muda a cada versão do agente) e escreve no terminal como quem digita.
// Trocar entre chat e terminal não encerra nada nem espera o turno.
export interface LensDeps {
  // Sobe o TUI da aba se ele não estiver rodando, e espera o agente ficar pronto para receber.
  ensureTerminal(): Promise<void>
  // O agente ainda roda no terminal da aba. Saiu (/exit, Ctrl+C), sobra o PowerShell: digitar ali executaria a
  // mensagem como comando.
  agentAlive(): boolean
  // Digita no terminal: o texto colado e cada imagem numa colagem própria, e o Enter.
  submit(text: string, images: string[]): void
  keys(data: string): void
  // Teclas depois que o envio em andamento terminar de colar: o atalho de "enviar já" no meio da colagem a estragaria.
  keysAfterSubmit(data: string): void
  // "Trabalhando" e "esperando você" vêm do arquivo da conversa, pelo mesmo detector das abas.
  activity(): AgentActivity | null
  onActivity(listener: (activity: AgentActivity | null) => void): () => void
}

const CAPABILITIES: AgentCapabilities = {
  images: true,
  background: false,
  sendNow: false
}

// Atalho de "enviar já" de cada TUI: manda o que está na fila dele, interrompendo o turno. Codex e OpenCode não têm.
const SEND_NOW: Partial<Record<AgentKind, string>> = {
  claude: '\x18\x13',
  antigravity: '\x1bm'
}

const ESC = '\x1b'
// Ctrl+B: o Claude manda para o segundo plano o comando ou subagente que está rodando.
const CTRL_B = '\x02'

// "waiting" do detector é "esperando você": parado no prompt ou pedindo algo. Pelo arquivo não dá para separar os dois;
// a conversa fica livre, e o chat segura o envio quando o arquivo mostra uma pergunta do agente sem resposta.
const statusOf = (activity: AgentActivity | null): SessionStatus => (activity === 'working' ? 'working' : 'idle')
// Depois de mandar, a conversa fica "trabalhando" até o detector confirmar. Se ele não confirmar nesse tempo (turno curto
// que terminou entre duas detecções, mensagem engolida), volta ao que o detector diz, para o "trabalhando" não ficar preso.
export const OPTIMISTIC_WORKING_MS = 15_000

export class TerminalLens implements SessionAdapter {
  private readonly state: SessionState
  private off: () => void = () => {}
  private optimistic: ReturnType<typeof setTimeout> | undefined

  constructor(private readonly agent: AgentSession, private readonly deps: LensDeps, emit: (event: SessionEvent) => void) {
    this.state = new SessionState(agent.kind, agent.sessionId, { ...CAPABILITIES, background: agent.kind === 'claude', sendNow: SEND_NOW[agent.kind] !== undefined }, emit)
  }

  async start(): Promise<void> {
    await this.deps.ensureTerminal()
    this.off = this.deps.onActivity((activity) => {
      clearTimeout(this.optimistic)
      const status = statusOf(activity)
      if (status !== this.state.current.status) this.state.patch({ status })
    })
    this.state.patch({ status: statusOf(this.deps.activity()), commands: withTerminalCommands(this.agent.kind, [], 'all') })
    this.state.publish()
  }

  async command(command: SessionCommand): Promise<void> {
    switch (command.type) {
      case 'prompt':
        if (!this.deps.agentAlive()) throw new Error('O agente saiu deste terminal. Suspenda e continue a sessão para abri-lo de novo.')
        // O TUI põe na fila dele o que chega com o agente trabalhando, como quem digita lá; "enviar já" força a saída.
        this.deps.submit(command.text, command.images)
        if (command.now) this.sendNow()
        // Comando de barra (/model, /clear) quase nunca vira turno: o "trabalhando" fica com o detector, se vier.
        if (command.text.trimStart().startsWith('/')) return
        if (this.state.current.status !== 'working') this.state.patch({ status: 'working' })
        clearTimeout(this.optimistic)
        this.optimistic = setTimeout(() => {
          const status = statusOf(this.deps.activity())
          if (this.state.current.status === 'working' && status !== 'working') this.state.patch({ status })
        }, OPTIMISTIC_WORKING_MS)
        return
      case 'send-now':
        // Com o agente fora, o atalho iria para o PowerShell que sobrou.
        if (this.deps.agentAlive()) this.sendNow()
        return
      case 'interrupt':
        this.deps.keys(ESC)
        return
      case 'background':
        if (this.agent.kind === 'claude') this.deps.keys(CTRL_B)
        return
    }
  }

  private sendNow(): void {
    const keys = SEND_NOW[this.agent.kind]
    if (keys) this.deps.keysAfterSubmit(keys)
  }

  async stop(): Promise<void> {
    this.off()
    clearTimeout(this.optimistic)
  }

  snapshot(): SessionSnapshot {
    return this.state.current
  }
}
