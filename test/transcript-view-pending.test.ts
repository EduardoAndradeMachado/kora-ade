import { expect, it } from 'vitest'
import type { TranscriptItem } from '../src/shared/transcript'
import { answerPendingInTerminal, toolResults } from '../src/renderer/src/lib/transcript-view'

const tool = (toolId: string, name: string): TranscriptItem => ({ kind: 'tool', id: `t-${toolId}`, at: '2026-12-01T12:00:00Z', toolId, name, summary: '' })
const result = (toolId: string): TranscriptItem => ({ kind: 'result', id: `r-${toolId}`, at: '2026-12-01T12:00:01Z', toolId, text: 'ok', error: false, truncated: false })
const pending = (items: TranscriptItem[], working: boolean): boolean => answerPendingInTerminal(items, toolResults(items), working)

// O chat digita no terminal: com um pedido aberto lá, o texto cairia nele e o Enter aprovaria a opção destacada.
it('permissão de comando, pergunta ou plano sem resposta com o agente parado seguram o envio', () => {
  expect(pending([tool('1', 'Bash')], false)).toBe(true)
  expect(pending([tool('1', 'AskUserQuestion')], false)).toBe(true)
  expect(pending([tool('1', 'ExitPlanMode')], false)).toBe(true)
})

it('ferramenta respondida, ou rodando com o agente trabalhando, não seguram', () => {
  expect(pending([tool('1', 'Bash'), result('1')], false)).toBe(false)
  expect(pending([tool('1', 'Bash')], true)).toBe(false)
  expect(pending([], false)).toBe(false)
})
