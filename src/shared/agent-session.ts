import { z } from 'zod'
import type { AgentKind } from './agent'

// Contrato do chat das abas de agente: o que a lente (src/main/agent-session/harness/lens.ts) publica sobre o terminal
// da aba e o que a interface manda de volta. A conversa em si vem do arquivo do agente (shared/transcript).

export interface SlashCommand {
  name: string
  description?: string
  // Comando que abre painel ou seletor e só funciona no TUI do agente.
  terminalOnly?: boolean
}

// O que a lente sabe fazer; a interface esconde o controle que o agente não aceita.
export interface AgentCapabilities {
  images: boolean
  // Mandar para o segundo plano o que roda em primeiro plano (o Ctrl+B do terminal).
  background: boolean
  // Forçar a saída do que está na fila do agente, interrompendo o turno (o atalho de "enviar já" do TUI dele).
  sendNow: boolean
}

export type SessionStatus = 'starting' | 'idle' | 'working'

export interface SessionSnapshot {
  agent: AgentKind
  sessionId: string
  status: SessionStatus
  capabilities: AgentCapabilities
  commands: SlashCommand[]
}

// Da lente para a interface: o snapshot inteiro na abertura, depois só o que mudou.
export type SessionEvent =
  | { type: 'snapshot'; snapshot: SessionSnapshot }
  | { type: 'patch'; patch: Partial<Omit<SessionSnapshot, 'agent' | 'sessionId'>> }

const text = z.string().max(32768)

// Da interface para a lente, conferido no main.
export const SessionCommandSchema = z.discriminatedUnion('type', [
  // now: a mensagem entra na fila do agente e já sai, interrompendo o turno. uuid: id da mensagem escolhido pela tela.
  z.object({ type: z.literal('prompt'), text, images: z.array(z.string().min(1).max(4096)).max(10).default([]), now: z.boolean().optional(), uuid: z.string().uuid().optional() }),
  // O que já está na fila do agente sai agora.
  z.object({ type: z.literal('send-now') }),
  z.object({ type: z.literal('interrupt') }),
  z.object({ type: z.literal('background') })
])
export type SessionCommand = z.infer<typeof SessionCommandSchema>
