import type { AgentKind } from '../../../shared/agent'
import type { TranscriptItem } from '../../../shared/transcript'
import { agyHarness } from './agy'
import { claudeHarness } from './claude'
import { opencodeHarness } from './opencode'
import type { Harness } from './types'

const HARNESSES: Partial<Record<AgentKind, Harness>> = {
  claude: claudeHarness,
  antigravity: agyHarness,
  opencode: opencodeHarness
}

// Itens da conversa como o chat mostra: verbo e ícone de cada ferramenta e avisos no idioma do Kora, pelo harness do
// agente. O celular recebe os itens crus.
export function presentItems(kind: AgentKind, items: TranscriptItem[]): TranscriptItem[] {
  const harness = HARNESSES[kind]
  if (!harness) return items
  return items.flatMap((item): TranscriptItem[] => {
    if (item.kind === 'tool') return [{ ...item, ...harness.tool(item.name) }]
    if (item.kind === 'note' && harness.note) {
      const text = harness.note(item.text)
      return text === null ? [] : [{ ...item, text }]
    }
    return [item]
  })
}
