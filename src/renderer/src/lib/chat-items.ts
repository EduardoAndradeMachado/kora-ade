import type { TranscriptItem } from '../../../shared/transcript'

// Junta itens novos à conversa sem repetir: o que chegou ao vivo do agente e depois vem de novo pelo arquivo tem o
// mesmo id. A ordem é a de chegada; devolve a mesma lista quando não há nada novo (a tela não redesenha).
export function mergeItems(current: TranscriptItem[], incoming: TranscriptItem[]): TranscriptItem[] {
  if (incoming.length === 0) return current
  const seen = new Set(current.map((item) => item.id))
  const fresh = incoming.filter((item) => !seen.has(item.id) && (seen.add(item.id), true))
  return fresh.length === 0 ? current : [...current, ...fresh]
}

// UUID v4 para o id de cada mensagem enviada. Não usa crypto.randomUUID: a página do celular abre por http na rede de
// casa, que o navegador não trata como seguro, e lá ela não existe; getRandomValues existe em qualquer página.
export function newMessageId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16))
  bytes[6] = (bytes[6]! & 0x0f) | 0x40
  bytes[8] = (bytes[8]! & 0x3f) | 0x80
  const hex = [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}
