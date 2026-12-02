// O TUI do agente põe no título da janela o próprio nome ("✳ Claude Code", "claude") até ter um resumo da conversa.
// Esse título genérico não diz qual conversa é e deixava várias abas com o mesmo nome: só o título com conteúdo
// ("✳ Leitura de arquivo…") substitui o nome da aba.
const GENERIC = new Set(['claude', 'claude code', 'opencode', 'codex', 'antigravity', 'agy', 'gemini'])

export function usefulTabTitle(title: string): boolean {
  const bare = title.replace(/^[^\p{L}\p{N}]+/u, '').trim().toLowerCase()
  return bare !== '' && !GENERIC.has(bare)
}
