import { agentCommands } from '../../../shared/agent-commands'
import type { AgentKind } from '../../../shared/agent'
import type { SlashCommand } from '../../../shared/agent-session'
import type { ToolTone } from '../../../shared/transcript'

// Um harness é o plugin de um agente: traduz o que ele grava na conversa para o que o chat mostra. O chat e o host não
// conhecem nada específico de agente além disto.
export interface Harness {
  tool(name: string): { label: string; tone: ToolTone }
  // Aviso que o agente grava na conversa no idioma dele; null some da conversa.
  note?(text: string): string | null
}

// Vocabulário das ferramentas: cada harness diz como o nome do agente vira verbo e ícone.
export function vocabulary(map: Record<string, [string, ToolTone]>): Harness['tool'] {
  return (name) => {
    const found = map[name]
    if (found) return { label: found[0], tone: found[1] }
    // Ferramenta de MCP: mcp__servidor__ferramenta vira só a ferramenta.
    return { label: name.replace(/^mcp__[^_]+__/, ''), tone: 'other' }
  }
}

// Os comandos que o agente anuncia pelo protocolo, completados com os do menu "/" do TUI dele (shared/agent-commands):
// o protocolo não lista todos (o OpenCode anuncia 5 pelo ACP). Os que só existem no TUI vêm marcados terminalOnly.
export function withTerminalCommands(kind: AgentKind, announced: SlashCommand[], announcedRun: 'all' | 'announced-only'): SlashCommand[] {
  const known = new Set(announced.map((c) => c.name))
  const extra = agentCommands(kind).flatMap((c): SlashCommand[] => {
    const name = c.name.replace(/^\//, '')
    if (known.has(name)) return []
    const terminalOnly = c.interactive === true || announcedRun === 'announced-only'
    return [{ name, description: c.description, ...(terminalOnly ? { terminalOnly: true } : {}) }]
  })
  return [...announced, ...extra]
}
