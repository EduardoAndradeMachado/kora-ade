import { describe, expect, it } from 'vitest'
import { bucketMedians, bucketSize, modelStats, sameMetrics } from '../src/renderer/src/lib/metrics-format'

const MIN = 60_000

describe('bucketMedians', () => {
  it('dá a mediana de cada faixa e null onde não houve resposta, para a linha se interromper', () => {
    const start = 0
    const points = [
      { at: 1 * MIN, value: 80 },
      { at: 2 * MIN, value: 100 },
      { at: 3 * MIN, value: 90 },
      // 10–20 min sem resposta
      { at: 25 * MIN, value: 120 }
    ]
    expect(bucketMedians(points, start, 30 * MIN, 10 * MIN)).toEqual([90, null, 120])
  })

  it('ignora resposta fora do período do gráfico', () => {
    expect(bucketMedians([{ at: -MIN, value: 50 }, { at: 40 * MIN, value: 50 }], 0, 20 * MIN, 10 * MIN)).toEqual([null, null])
  })
})

describe('bucketSize', () => {
  it('alarga a faixa conforme o período cresce', () => {
    expect(bucketSize(2 * 60 * MIN)).toBe(10 * MIN)
    expect(bucketSize(6 * 60 * MIN)).toBe(20 * MIN)
    expect(bucketSize(14 * 60 * MIN)).toBe(30 * MIN)
  })
})

describe('modelStats', () => {
  it('conta todas as respostas por modelo e tira a mediana só das que não são curtas', () => {
    const r = (model: string, tps: number | null, outputTokens = 400) => ({ model, tps, outputTokens })
    expect(modelStats([r('opus', 30), r('haiku', 90), r('opus', 50), r('opus', 10, 20), r('opus', null), r('opus', 40)])).toEqual([
      { model: 'opus', count: 5, median: 40 },
      { model: 'haiku', count: 1, median: 90 }
    ])
  })
})

describe('sameMetrics', () => {
  const base = {
    sessionId: 's',
    responses: [{ at: 1, outputTokens: 10, tps: 50 }, { at: 2, outputTokens: 20, tps: null }],
    subagentResponses: [{ at: 1, outputTokens: 5, tps: null }],
    turns: 2,
    interruptions: 0,
    subagents: 1,
    compactions: 0,
    contextWindow: 1_000_000
  }
  it('a mesma leitura de novo não muda a tela', () => {
    expect(sameMetrics(base, structuredClone(base))).toBe(true)
  })
  it('resposta nova, resposta em andamento que cresceu, subagente novo ou outra sessão mudam', () => {
    expect(sameMetrics(base, { ...base, responses: [...base.responses, { at: 3, outputTokens: 1, tps: null }] })).toBe(false)
    expect(sameMetrics(base, { ...base, responses: [base.responses[0]!, { at: 2, outputTokens: 99, tps: null }] })).toBe(false)
    expect(sameMetrics(base, { ...base, subagentResponses: [...base.subagentResponses, { at: 4, outputTokens: 1, tps: null }] })).toBe(false)
    expect(sameMetrics(base, { ...base, turns: 3 })).toBe(false)
    expect(sameMetrics(base, { ...base, sessionId: 't' })).toBe(false)
  })
  it('a velocidade de uma resposta antiga corrigida pelo registro de tempo dela muda', () => {
    expect(sameMetrics(base, { ...base, responses: [{ at: 1, outputTokens: 10, tps: 100 }, base.responses[1]!] })).toBe(false)
  })
})
