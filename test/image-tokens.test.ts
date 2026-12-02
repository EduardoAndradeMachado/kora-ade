import { describe, expect, it } from 'vitest'
import { interleaveImages, numberImages, repairTokenEdit, shiftImageTokens } from '../src/shared/image-tokens'

describe('etiqueta [Imagem N] no texto do chat', () => {
  it('cada imagem vai no ponto da etiqueta dela; imagem sem etiqueta vai no fim', () => {
    expect(interleaveImages('compare a [Imagem 2] com a [Imagem 1]', ['a.png', 'b.png'])).toEqual(['compare a ', 'b.png', ' com a ', 'a.png'])
    expect(interleaveImages('olha', ['a.png'])).toEqual(['olha', 'a.png'])
    expect(interleaveImages('[Imagem 1]', ['a.png'])).toEqual(['a.png'])
  })

  it('etiqueta sem imagem, ou repetida, fica como texto', () => {
    expect(interleaveImages('[Imagem 3] e [Imagem 1] [Imagem 1]', ['a.png'])).toEqual(['[Imagem 3] e ', 'a.png', ' [Imagem 1]'])
  })

  it('ao enviar, as etiquetas passam a contar na ordem do texto e a imagem apagada não vai', () => {
    const attached = [{ path: 'a.png', n: 1 }, { path: 'b.png', n: 2 }, { path: 'c.png', n: 3 }]
    expect(numberImages('veja [Imagem 3] e [Imagem 1]', attached)).toEqual({ text: 'veja [Imagem 1] e [Imagem 2]', images: ['c.png', 'a.png'] })
  })

  it('juntar a fila desloca as etiquetas das mensagens seguintes', () => {
    expect(shiftImageTokens('e [Imagem 1]', 2)).toEqual('e [Imagem 3]')
  })

  it('apagar um caractere da etiqueta apaga a etiqueta toda, com o espaço que ela trouxe', () => {
    expect(repairTokenEdit('oi [Imagem 1] x', 'oi [Imagem 1 x')).toEqual({ value: 'oi x', caret: 3 })
    expect(repairTokenEdit('oi [Imagem 1] x', 'oi Imagem 1] x')).toEqual({ value: 'oi x', caret: 3 })
    expect(repairTokenEdit('[Imagem 1] oi', 'Imagem 1] oi')).toEqual({ value: 'oi', caret: 0 })
  })

  it('apagar fora da etiqueta, ou ela inteira, não mexe em nada', () => {
    expect(repairTokenEdit('oi [Imagem 1] x', 'o [Imagem 1] x')).toBeNull()
    expect(repairTokenEdit('oi [Imagem 1] x', 'oi  x')).toBeNull()
    expect(repairTokenEdit('oi', 'oi!')).toBeNull()
  })
})
