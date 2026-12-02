import { describe, expect, it } from 'vitest'
import { usefulTabTitle } from '../src/renderer/src/lib/tab-title'

describe('usefulTabTitle', () => {
  it('o nome genérico do agente (com ou sem o símbolo animado) não renomeia a aba', () => {
    for (const t of ['✳ Claude Code', 'claude', '⠐ Claude Code', 'OpenCode', '  codex ', '']) expect(usefulTabTitle(t)).toBe(false)
  })
  it('o título com o resumo da conversa renomeia', () => {
    expect(usefulTabTitle('✳ Leitura de arquivo e markdown genérico')).toBe(true)
    expect(usefulTabTitle('Claude Code: revisar o PR')).toBe(true)
  })
})
