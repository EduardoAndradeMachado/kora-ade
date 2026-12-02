import { describe, expect, it } from 'vitest'
import { mergeItems, newMessageId } from '../src/renderer/src/lib/chat-items'
import type { TranscriptItem } from '../src/shared/transcript'

const user = (id: string, text: string): TranscriptItem => ({ kind: 'user', id, at: 't', text, truncated: false, images: 0 }) as TranscriptItem

describe('mergeItems', () => {
  it('o que chegou ao vivo e volta pelo arquivo (mesmo id) não repete; o novo entra no fim, na ordem', () => {
    const cur = [user('a', '1'), user('b', '2')]
    expect(mergeItems(cur, [user('b', '2'), user('c', '3'), user('c', '3')]).map((i) => i.id)).toEqual(['a', 'b', 'c'])
  })
  it('sem nada novo devolve a mesma lista (a tela não redesenha)', () => {
    const cur = [user('a', '1')]
    expect(mergeItems(cur, [user('a', '1')])).toBe(cur)
    expect(mergeItems(cur, [])).toBe(cur)
  })
})

describe('newMessageId', () => {
  it('gera UUID v4 válido (o contrato do prompt valida o formato) e diferente a cada chamada', () => {
    const a = newMessageId()
    expect(a).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
    expect(newMessageId()).not.toBe(a)
  })
})
