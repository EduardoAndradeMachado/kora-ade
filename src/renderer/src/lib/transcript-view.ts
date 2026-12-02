import { marked } from 'marked'
import DOMPurify from 'dompurify'
import type { TranscriptItem } from '../../../shared/transcript'
import { ALLOWED_URI } from './markdown-links'

// O que o modo texto do celular e o chat do PC leem igual do transcript do agente.

export type TranscriptResult = Extract<TranscriptItem, { kind: 'result' }>
export type TranscriptTool = Extract<TranscriptItem, { kind: 'tool' }>

export function duration(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000))
  if (seconds < 60) return `${seconds}s`
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `${minutes}m ${seconds % 60}s`
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`
}

const OPEN_TURN_FRESH_MS = 15 * 60_000

// Início do turno em andamento pelo arquivo: a última mensagem do usuário, se nenhum fim de turno veio depois dela e o
// arquivo mexeu há pouco. Turno que ficou aberto (agente fechado no meio) não vira um contador de dias.
export function openTurnStart(items: TranscriptItem[], now = Date.now()): number | null {
  const lastUser = items.findLastIndex((item) => item.kind === 'user')
  if (lastUser === -1 || items.slice(lastUser).some((item) => item.kind === 'turn')) return null
  const lastAt = Date.parse(items.at(-1)!.at)
  if (!(now - lastAt < OPEN_TURN_FRESH_MS)) return null
  const start = Date.parse(items[lastUser]!.at)
  return Number.isFinite(start) ? start : null
}

export function markdownMessage(text: string): string {
  const html = DOMPurify.sanitize(marked.parse(text, { async: false, gfm: true, breaks: true }), { ALLOWED_URI_REGEXP: ALLOWED_URI })
  const doc = new DOMParser().parseFromString(html, 'text/html')
  // Bloco de código com uma faixa em cima (linguagem e Copiar): o botão fica sempre à vista, inclusive no celular, que
  // não tem "passar o mouse", e não cobre o código nem rola junto com ele.
  for (const pre of doc.querySelectorAll('pre')) {
    const block = doc.createElement('div')
    block.className = 'code-block'
    const head = doc.createElement('div')
    head.className = 'code-head'
    const language = doc.createElement('span')
    language.textContent = /language-(\S+)/.exec(pre.querySelector('code')?.className ?? '')?.[1] ?? ''
    const button = doc.createElement('button')
    button.type = 'button'
    button.className = 'code-copy'
    button.textContent = 'Copiar'
    head.append(language, button)
    pre.replaceWith(block)
    block.append(head, pre)
  }
  return doc.body.innerHTML
}

// O código do bloco cujo botão Copiar foi tocado.
export const codeOfCopyButton = (button: Element): string => button.closest('.code-block')?.querySelector('pre code')?.textContent ?? ''

// "Copiado" no próprio botão por um instante, para a pessoa saber que foi.
export function markCopied(button: Element): void {
  button.textContent = 'Copiado'
  setTimeout(() => { button.textContent = 'Copiar' }, 1200)
}

export function toolResults(items: TranscriptItem[]): Map<string, TranscriptResult> {
  const map = new Map<string, TranscriptResult>()
  for (const item of items) if (item.kind === 'result') map.set(item.toolId, item)
  return map
}

// O que o agente está pedindo no terminal (permissão, pergunta, plano) não vai para o arquivo até ser respondido.
// Sinal disso: a última ferramenta chamada ainda sem resultado, com o agente parado.
export function pendingTool(items: TranscriptItem[], results: Map<string, TranscriptResult>): TranscriptTool | null {
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i]!
    if (item.kind === 'result') continue
    return item.kind === 'tool' && !results.has(item.toolId) ? item : null
  }
  return null
}

// Agente parado com uma ferramenta sem resultado no arquivo: pedido de permissão, pergunta ou plano aberto no terminal.
// Digitar agora cairia nesse pedido e o Enter escolheria a opção destacada (aprovar o comando).
export const answerPendingInTerminal = (items: TranscriptItem[], results: Map<string, TranscriptResult>, working: boolean): boolean =>
  !working && pendingTool(items, results) !== null
