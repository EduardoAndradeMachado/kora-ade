import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AgentActivity, AgentKind } from '../src/shared/agent'
import { SessionCommandSchema, type SessionEvent } from '../src/shared/agent-session'
import { OPTIMISTIC_WORKING_MS, TerminalLens, type LensDeps } from '../src/main/agent-session/harness/lens'

// A lente fala com o terminal e com o detector de atividade pelas dependências; aqui elas registram o que receberam.
function lens(kind: AgentKind = 'claude', options: { running?: boolean; activity?: AgentActivity | null; alive?: boolean } = {}): {
  lens: TerminalLens
  launched: number
  typed: { text: string; images: string[] }[]
  keys: string[]
  setActivity(activity: AgentActivity | null): void
  setAlive(alive: boolean): void
  events: SessionEvent[]
} {
  let running = options.running ?? true
  let activity = options.activity ?? null
  let alive = options.alive ?? true
  const listeners = new Set<(activity: AgentActivity | null) => void>()
  const result = { launched: 0, typed: [] as { text: string; images: string[] }[], keys: [] as string[], events: [] as SessionEvent[] }
  const deps: LensDeps = {
    ensureTerminal: async () => {
      if (!running) {
        running = true
        result.launched++
      }
    },
    agentAlive: () => alive,
    submit: (text, images) => result.typed.push({ text, images }),
    keys: (data) => result.keys.push(data),
    activity: () => activity,
    onActivity: (listener) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    }
  }
  const adapter = new TerminalLens({ kind, sessionId: 'sess-1' }, deps, (event) => result.events.push(event))
  return {
    lens: adapter,
    get launched() { return result.launched },
    typed: result.typed,
    keys: result.keys,
    events: result.events,
    // Como o detector real: só avisa quando a atividade muda.
    setActivity: (next) => {
      if (next === activity) return
      activity = next
      for (const listener of listeners) listener(next)
    },
    setAlive: (next) => { alive = next }
  }
}

afterEach(() => { vi.useRealTimers() })

describe('chat como lente do terminal', () => {
  it('abrir com a aba suspensa sobe o terminal; com ele rodando, não sobe outro', async () => {
    const parado = lens('claude', { running: false })
    await parado.lens.start()
    expect(parado.launched).toBe(1)
    const rodando = lens('claude', { running: true })
    await rodando.lens.start()
    expect(rodando.launched).toBe(0)
  })

  it('a mensagem vai digitada no terminal, com as imagens, e a conversa passa a "trabalhando"', async () => {
    const t = lens()
    await t.lens.start()
    await t.lens.command({ type: 'prompt', text: 'olha isso', images: ['C:/x.png'] })
    expect(t.typed).toEqual([{ text: 'olha isso', images: ['C:/x.png'] }])
    expect(t.lens.snapshot().status).toBe('working')
  })

  it('comando de barra é digitado, mas não põe a conversa em "trabalhando"', async () => {
    const t = lens()
    await t.lens.start()
    await t.lens.command({ type: 'prompt', text: '/model haiku', images: [] })
    expect(t.typed).toEqual([{ text: '/model haiku', images: [] }])
    expect(t.lens.snapshot().status).toBe('idle')
  })

  it('parar manda Esc; segundo plano manda Ctrl+B só no Claude', async () => {
    const claude = lens('claude')
    await claude.lens.start()
    await claude.lens.command({ type: 'interrupt' })
    await claude.lens.command({ type: 'background' })
    expect(claude.keys).toEqual(['\x1b', '\x02'])
    expect(claude.lens.snapshot().capabilities.background).toBe(true)
    const agy = lens('antigravity')
    await agy.lens.start()
    await agy.lens.command({ type: 'background' })
    expect(agy.keys).toEqual([])
    expect(agy.lens.snapshot().capabilities.background).toBe(false)
  })

  it('o estado acompanha a atividade da aba (do arquivo da conversa), e fechar para de acompanhar', async () => {
    const t = lens('opencode', { activity: 'working' })
    await t.lens.start()
    expect(t.lens.snapshot().status).toBe('working')
    // "esperando você" do detector: parado no prompt ou pedindo algo; a conversa fica livre para mandar.
    t.setActivity('waiting')
    expect(t.lens.snapshot().status).toBe('idle')
    t.setActivity('working')
    expect(t.lens.snapshot().status).toBe('working')
    t.setActivity(null)
    expect(t.lens.snapshot().status).toBe('idle')
    await t.lens.stop()
    t.setActivity('working')
    expect(t.lens.snapshot().status).toBe('idle')
  })

  it('agente que saiu do terminal (sobrou o PowerShell): a mensagem não é digitada', async () => {
    const t = lens('claude', { alive: false })
    await t.lens.start()
    await expect(t.lens.command({ type: 'prompt', text: 'dir', images: [] })).rejects.toThrow(/saiu/)
    expect(t.typed).toEqual([])
  })

  it('"trabalhando" de quem mandou volta sozinho se o detector não confirmar (turno curto ou mensagem engolida)', async () => {
    vi.useFakeTimers()
    const t = lens('claude', { activity: null })
    await t.lens.start()
    await t.lens.command({ type: 'prompt', text: 'oi', images: [] })
    expect(t.lens.snapshot().status).toBe('working')
    await vi.advanceTimersByTimeAsync(OPTIMISTIC_WORKING_MS + 10)
    expect(t.lens.snapshot().status).toBe('idle')
  })

  it('com o detector confirmando o trabalho, o prazo não derruba o "trabalhando"', async () => {
    vi.useFakeTimers()
    const t = lens('claude', { activity: null })
    await t.lens.start()
    await t.lens.command({ type: 'prompt', text: 'oi', images: [] })
    t.setActivity('working')
    await vi.advanceTimersByTimeAsync(OPTIMISTIC_WORKING_MS + 10)
    expect(t.lens.snapshot().status).toBe('working')
  })

  it('pedido do agente e troca de modelo não passam pelo chat: o main recusa o comando antes da lente', () => {
    expect(SessionCommandSchema.safeParse({ type: 'answer', requestId: 'r1', optionId: 'allow' }).success).toBe(false)
    expect(SessionCommandSchema.safeParse({ type: 'set-model', model: 'haiku' }).success).toBe(false)
    expect(SessionCommandSchema.safeParse({ type: 'interrupt' }).success).toBe(true)
  })
})
