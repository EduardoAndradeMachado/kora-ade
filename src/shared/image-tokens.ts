// Etiqueta da imagem no texto do chat, como o [Image #1] do terminal: marca o ponto da mensagem em que a imagem entra.
export const imageToken = (n: number): string => `[Imagem ${n}]`

const TOKEN = /\[Imagem (\d+)\]/g

export type TaggedImage = { path: string; n: number }

// Na ordem em que vão para o agente: trechos de texto e, no lugar da etiqueta k, a k-ésima imagem. Etiqueta sem imagem
// (ou repetida) fica como texto; imagem sem etiqueta vai no fim.
export function interleaveImages(text: string, images: string[]): string[] {
  const parts: string[] = []
  const used = new Set<number>()
  let last = 0
  for (const match of text.matchAll(TOKEN)) {
    const index = Number(match[1]) - 1
    if (!(index >= 0 && index < images.length) || used.has(index)) continue
    used.add(index)
    parts.push(text.slice(last, match.index), images[index]!)
    last = match.index + match[0].length
  }
  parts.push(text.slice(last))
  parts.push(...images.filter((_, index) => !used.has(index)))
  return parts.filter((part) => part.trim() !== '')
}

// Mensagem pronta para mandar: as etiquetas passam a contar 1, 2, 3 na ordem em que aparecem, e as imagens seguem essa
// ordem. Imagem cuja etiqueta sumiu do texto não vai.
export function numberImages(text: string, attached: TaggedImage[]): { text: string; images: string[] } {
  const images: string[] = []
  const renumbered = text.replace(TOKEN, (token, n: string) => {
    const image = attached.find((a) => a.n === Number(n))
    if (!image || images.includes(image.path)) return token
    images.push(image.path)
    return imageToken(images.length)
  })
  return { text: renumbered, images }
}

// Etiquetas de uma mensagem que vai depois de outras com imagens: "Imagem 1" dela passa a ser "Imagem 1 + offset".
export const shiftImageTokens = (text: string, offset: number): string =>
  offset === 0 ? text : text.replace(TOKEN, (_token, n: string) => imageToken(Number(n) + offset))

// Apagar um pedaço de dentro de uma etiqueta apaga a etiqueta toda, em vez de sobrar "[Imagem 1". Pela troca do texto e
// não pela tecla: no teclado do Android o Backspace muitas vezes não chega como tecla.
export function repairTokenEdit(prev: string, next: string): { value: string; caret: number } | null {
  if (next.length >= prev.length) return null
  const removed = prev.length - next.length
  let start = 0
  while (start < next.length && prev[start] === next[start]) start++
  // Onde a remoção começou e acabou no texto anterior (o que sobrou depois casa com o fim dele).
  const end = Math.max(start + removed, start)
  if (prev.slice(end) !== next.slice(start)) return null
  for (const match of prev.matchAll(TOKEN)) {
    const tokenStart = match.index
    const tokenEnd = tokenStart + match[0].length
    const overlaps = start < tokenEnd && end > tokenStart
    const whole = start <= tokenStart && end >= tokenEnd
    if (overlaps && !whole) {
      const cutStart = Math.min(start, tokenStart)
      let cutEnd = Math.max(end, tokenEnd)
      // O espaço que a etiqueta trouxe vai junto: sobraria espaço duplo no meio do texto.
      if (prev[cutEnd] === ' ' && (cutStart === 0 || prev[cutStart - 1] === ' ')) cutEnd++
      return { value: prev.slice(0, cutStart) + prev.slice(cutEnd), caret: cutStart }
    }
  }
  return null
}
