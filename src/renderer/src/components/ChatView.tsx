import { FILE_MIME } from '@/lib/drag'
import { PATHS_MIME, terminalDropText, treeDragPaths } from '@/lib/terminal-drop'
import { Fragment, memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { AgentSession } from '@shared/agent'
import type { SessionCommand, SessionSnapshot } from '@shared/agent-session'
import type { ToolTone, TranscriptItem, TranscriptPage } from '@shared/transcript'
import { Icon } from '@/brand/icons'
import { cn } from '@/lib/utils'
import { answerPendingInTerminal, codeOfCopyButton, duration, markCopied, markdownMessage, pendingTool, toolResults, type TranscriptResult, type TranscriptTool } from '@/lib/transcript-view'
import { mergeItems, newMessageId } from '@/lib/chat-items'
import { agentCommands } from '@shared/agent-commands'
import { imageToken, numberImages, repairTokenEdit, shiftImageTokens, type TaggedImage } from '@shared/image-tokens'
import { EVENTS_REOPENED, type ChatBridge } from './chat-bridge'
import { colorCodeBlocks } from '@/mobile/code-colors'
import { linkPaths } from '@/mobile/path-links'
import { cachedResolver, type ResolvePath } from '@/mobile/path-cache'
import './chat.css'

// O chat só desenha o contrato (shared/agent-session): o que é de cada agente chega pronto do harness dele no main.

const PAGE = 40
const STICK_PX = 120
// Folga entre a mensagem recém-enviada e o topo da lista; com o botão Terminal flutuando ali, ela para abaixo dele.
const TO_TOP_MARGIN_PX = 16
const TO_TOP_UNDER_BUTTON_PX = 48
// Arquivo que o agente mantém aberto nem sempre avisa a pasta no Windows: com ele trabalhando, confere sozinho.
const WORKING_POLL_MS = 3000

const AGENT_NAMES: Record<string, string> = { claude: 'Claude', antigravity: 'agy', opencode: 'OpenCode', codex: 'Codex' }

function relative(summary: string, projectPath: string): string {
  const norm = (p: string): string => p.replace(/\\/g, '/')
  const root = norm(projectPath).replace(/\/$/, '') + '/'
  const text = norm(summary)
  return text.toLowerCase().startsWith(root.toLowerCase()) ? text.slice(root.length) : summary
}

type Block =
  | { kind: 'item'; item: Exclude<TranscriptItem, { kind: 'tool' } | { kind: 'result' }> }
  | { kind: 'steps'; id: string; tools: TranscriptTool[] }

// Ferramentas seguidas viram um bloco só, com o trilho à esquerda; resultado vive dentro da ferramenta.
function blocks(items: TranscriptItem[]): Block[] {
  const out: Block[] = []
  for (const item of items) {
    if (item.kind === 'result') continue
    if (item.kind === 'tool') {
      const last = out.at(-1)
      if (last?.kind === 'steps') last.tools.push(item)
      else out.push({ kind: 'steps', id: item.id, tools: [item] })
    } else out.push({ kind: 'item', item })
  }
  return out
}

function useNow(active: boolean): number {
  const [now, setNow] = useState(Date.now())
  useEffect(() => {
    if (!active) return
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [active])
  return now
}

const Assistant = memo(function Assistant({ text, truncated, resolvePath }: { text: string; truncated: boolean; resolvePath: ResolvePath }): React.JSX.Element {
  const html = useMemo(() => markdownMessage(text), [text])
  const article = useRef<HTMLElement>(null)
  useEffect(() => {
    if (!article.current) return
    void colorCodeBlocks(article.current)
    void linkPaths(article.current, resolvePath)
  }, [html, resolvePath])
  return (
    <div className="kchat-ai">
      <article ref={article} className="markdown kchat-md" dangerouslySetInnerHTML={{ __html: html }} />
      {truncated && <p className="kchat-cut">Mensagem longa: o resto está no terminal.</p>}
      <button type="button" className="kchat-copy-msg" aria-label="Copiar a resposta" data-tip="Copiar a resposta" data-text={text}><Icon name="copiar" /></button>
    </div>
  )
})

// Respostas que o Claude recebe da pergunta, no formato "pergunta"="resposta".
function askedAnswers(text: string): { question: string; answer: string }[] {
  return [...text.matchAll(/"([^"]+)"="([^"]*)"/g)].map((m) => ({ question: m[1]!, answer: m[2]! }))
}

function Step({ tool, result, projectPath }: { tool: TranscriptTool; result: TranscriptResult | undefined; projectPath: string }): React.JSX.Element {
  const [open, setOpen] = useState(false)
  const state = !result ? 'pending' : result.error ? 'error' : 'ok'
  // Pergunta do agente: enquanto espera, é a pessoa que precisa agir; respondida, mostra o que ela escolheu em vez do
  // texto técnico que o Claude recebe ("User has answered your questions…").
  const asking = tool.name === 'AskUserQuestion'
  const answers = asking && result && !result.error ? askedAnswers(result.text) : []
  const arg = answers.length ? `você respondeu ${answers.map((a) => a.answer).join(', ')}` : relative(tool.summary, projectPath)
  // Caminho ou palavra solta vai em mono; a descrição que o agente escreveu ("Consultar a API…") fica na fonte do texto,
  // mesmo citando uma pasta no meio.
  const code = !answers.length && (/^([a-z]:[\\/]|[\\/~.])/i.test(arg) || !/\s/.test(arg))
  const took = result ? Date.parse(result.at) - Date.parse(tool.at) : NaN
  return (
    <div className={cn('kchat-step', open && 'open', state)}>
      <button type="button" className="kchat-row" onClick={() => setOpen((v) => !v)}>
        <span className="kchat-chev"><Icon name="expandir" /></span>
        <span className="kchat-verb">{tool.label ?? tool.name}</span>
        <span className={cn('kchat-arg', code && 'code')}>{arg}</span>
        {state === 'pending' && <span className="kchat-meta pending"><span className="kchat-pulse" />{asking ? 'esperando você' : 'rodando'}</span>}
        {state === 'error' && <span className="kchat-meta bad">falhou</span>}
        {state === 'ok' && Number.isFinite(took) && took >= 0 && <span className="kchat-meta">{stepTime(took)}</span>}
      </button>
      {open && (
        <div className="kchat-detail">
          {answers.length ? <ul className="kchat-answers">{answers.map((a, i) => <li key={i}><span>{a.question}</span><b>{a.answer}</b></li>)}</ul>
            : result ? <pre className={cn(result.error && 'bad')}>{result.text || '(sem saída)'}{result.truncated ? '\n…' : ''}</pre> : <p className="kchat-cut">Sem resultado ainda.</p>}
        </div>
      )}
    </div>
  )
}

// Tempo de uma ferramenta: abaixo de 1 s com uma casa ("0,2s"), como no mock de referência.
const stepTime = (ms: number): string => (ms < 1000 ? `${(Math.max(ms, 100) / 1000).toFixed(1).replace('.', ',')}s` : duration(ms))

const TONE_SUMMARY: Record<ToolTone, [string, string, string]> = {
  read: ['leu', 'arquivo', 'arquivos'], edit: ['editou', 'arquivo', 'arquivos'], create: ['criou', 'arquivo', 'arquivos'],
  run: ['rodou', 'comando', 'comandos'], search: ['fez', 'busca', 'buscas'], web: ['abriu', 'página', 'páginas'],
  agent: ['chamou', 'subagente', 'subagentes'], task: ['atualizou', 'tarefa', 'tarefas'], other: ['usou', 'ferramenta', 'ferramentas']
}

// "Leu 2 arquivos e rodou 1 comando": o bloco fechado diz o que aconteceu sem precisar abrir.
function stepsSummary(tools: TranscriptTool[]): string {
  const counts = new Map<ToolTone, number>()
  for (const tool of tools) counts.set(tool.tone ?? 'other', (counts.get(tool.tone ?? 'other') ?? 0) + 1)
  const parts = [...counts].map(([tone, n]) => { const [verb, one, many] = TONE_SUMMARY[tone]; return `${verb} ${n} ${n === 1 ? one : many}` })
  const text = parts.length > 1 ? `${parts.slice(0, -1).join(', ')} e ${parts.at(-1)}` : parts[0] ?? ''
  return text.charAt(0).toUpperCase() + text.slice(1)
}

// Passos entre duas mensagens numa linha só, fechada por padrão. A pergunta do agente ainda sem resposta sai daqui: o
// aviso logo abaixo já diz que ele espera a pessoa no terminal.
// live: o bloco é a última coisa da conversa e o agente segue trabalhando. Ele faz as vezes da linha "Trabalhando"
// (símbolo girando, tempo e o segundo plano), que some para não repetir o mesmo estado logo embaixo.
function StepsGroup({ tools: all, results, projectPath, live }: {
  tools: TranscriptTool[]
  results: Map<string, TranscriptResult>
  projectPath: string
  live?: { elapsed: string | null; action: React.ReactNode }
}): React.JSX.Element | null {
  const [open, setOpen] = useState(false)
  const tools = all.filter((tool) => tool.name !== 'AskUserQuestion' || results.has(tool.toolId))
  if (tools.length === 0) return null
  const running = tools.find((tool) => !results.get(tool.toolId))
  const failed = tools.filter((tool) => results.get(tool.toolId)?.error).length
  const doing = running ? `${TOOL_DOING[running.name] ?? (running.label ?? running.name).toLowerCase()} ${relative(running.summary, projectPath)}`.trim() : ''
  const label = running ? doing.charAt(0).toUpperCase() + doing.slice(1) : stepsSummary(tools)
  return (
    <div className={cn('kchat-work', open && 'open', (running || live) && 'running')}>
      <div className="kchat-wrow" role={live ? 'status' : undefined}>
        <button type="button" className="kchat-whead" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
          <span className="kchat-chev"><Icon name="expandir" /></span>
          <svg viewBox="14.5 -3.5 71 97" className="kchat-wmark" aria-hidden="true"><circle cx="50" cy="58" r="27" fill="none" stroke="var(--brand-body)" strokeWidth="15" /><g className={running || live ? 'kora-orbit' : undefined}><line x1="50" y1="5" x2="50" y2="61.25" stroke="var(--brand-amber)" strokeWidth="13" strokeLinecap="round" /></g></svg>
          <span className="kchat-wlabel">{label}</span>
          <span className="kchat-wcount">{tools.length === 1 ? '1 passo' : `${tools.length} passos`}</span>
          {failed > 0 && <span className="kchat-wbad">{failed === 1 ? '1 falhou' : `${failed} falharam`}</span>}
          {live?.elapsed && <span className="kchat-wcount">{live.elapsed}</span>}
        </button>
        {live?.action}
      </div>
      {open && <div className="kchat-wbody">{tools.map((tool) => <Step key={tool.id} tool={tool} result={results.get(tool.toolId)} projectPath={projectPath} />)}</div>}
    </div>
  )
}

const WAVE_BARS = 28
// No PC a onda ocupa a largura da caixa.
const WAVE_BARS_WIDE = 90

// Só a onda redesenha a cada leitura do microfone.
function Waveform({ listen, bars: count = WAVE_BARS }: { listen(handler: ((level: number) => void) | null): void; bars?: number }): React.JSX.Element {
  const [bars, setBars] = useState<number[]>(() => Array<number>(count).fill(0))
  useEffect(() => {
    listen((level) => setBars((cur) => [...cur.slice(1), level]))
    return () => listen(null)
  }, [listen])
  return <span className="kchat-wave">{bars.map((v, i) => <i key={i} style={{ height: `${Math.max(12, Math.round(v * 100))}%` }} />)}</span>
}

const ipcMessage = (error: unknown): string => (error instanceof Error ? error.message : String(error)).replace(/^Error invoking remote method '[^']+': (Error: )?/, '')

// Lente do chat sobre o terminal da aba: abre quando o chat aparece. Suspender é com o App, que encerra o terminal (e
// fecha a lente) e mostra a tela de adormecido.
// Último estado de cada aba: trocar de conversa (no celular o chat é montado de novo a cada troca) mostra o anexo e os
// comandos "/" na hora; o envio espera a sessão responder.
const lastSnapshots = new Map<string, SessionSnapshot>()

function useSession(bridge: ChatBridge, tabId: string, visible: boolean): {
  snapshot: SessionSnapshot | null
  // O estado mostrado é o guardado da última vez; a sessão ainda não confirmou.
  stale: boolean
  opening: boolean
  error: string | null
  setError(message: string | null): void
  run(command: SessionCommand): Promise<void>
  retry(): void
} {
  const [fresh, setSnapshot] = useState<SessionSnapshot | null>(null)
  useEffect(() => { if (fresh) lastSnapshots.set(tabId, fresh) }, [fresh, tabId])
  const cached = fresh ? null : lastSnapshots.get(tabId) ?? null
  const snapshot = fresh ?? cached
  const [opening, setOpening] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [attempt, setAttempt] = useState(0)
  const opened = useRef(false)

  useEffect(() => bridge.onEvent((id, event) => {
    if (id !== tabId) return
    if (event.type === 'snapshot') setSnapshot(event.snapshot)
    else setSnapshot((cur) => (cur ? { ...cur, ...event.patch } : cur))
  }), [bridge, tabId])

  useEffect(() => {
    if (!visible || opened.current) return
    opened.current = true
    setOpening(true)
    setError(null)
    bridge.open(tabId)
      .then((s) => setSnapshot(s))
      .catch((e: unknown) => {
        opened.current = false
        setError(ipcMessage(e))
      })
      .finally(() => setOpening(false))
  }, [bridge, visible, tabId, attempt])

  // Voltando à tela (celular bloqueado, app em segundo plano) ou com a conexão de eventos reaberta, a troca de estado pode
  // ter caído no meio: pede o estado de novo, senão o chat fica em "trabalhando" com a fila parada.
  useEffect(() => {
    const refresh = (): void => {
      if (document.visibilityState !== 'visible' || !opened.current) return
      bridge.open(tabId).then((s) => setSnapshot(s)).catch(() => {})
    }
    document.addEventListener('visibilitychange', refresh)
    window.addEventListener(EVENTS_REOPENED, refresh)
    return () => {
      document.removeEventListener('visibilitychange', refresh)
      window.removeEventListener(EVENTS_REOPENED, refresh)
    }
  }, [bridge, tabId])

  const run = useCallback(async (command: SessionCommand): Promise<void> => {
    try {
      await bridge.command(tabId, command)
    } catch (e) {
      setError(ipcMessage(e))
      throw e
    }
  }, [bridge, tabId])

  const retry = useCallback(() => {
    opened.current = false
    setAttempt((n) => n + 1)
  }, [])
  return { snapshot, stale: cached !== null, opening, error, setError, run, retry }
}

// A conversa já lida fica guardada por aba: voltar do terminal para o texto mostra na hora, sem o esqueleto, e só
// busca o que chegou depois.
// Distância do fim (px) a partir da qual aparece a seta para descer.
const AWAY_PX = 600

// Ferramentas que o Claude consegue mandar para o segundo plano, e depois de quanto tempo rodando o botão aparece.
const BACKGROUNDABLE = new Set(['Bash', 'PowerShell', 'Agent', 'Task'])
const BACKGROUND_AFTER_MS = 2000

// Verbo no presente para a ferramenta em andamento (o rótulo da linha é no passado: "Leu").
const TOOL_DOING: Record<string, string> = {
  Read: 'lendo', Write: 'escrevendo', Edit: 'editando', MultiEdit: 'editando', NotebookEdit: 'editando',
  Bash: 'rodando', PowerShell: 'rodando', Grep: 'procurando', Glob: 'procurando', WebFetch: 'abrindo', WebSearch: 'pesquisando',
  Agent: 'com o subagente', Task: 'com o subagente', AskUserQuestion: 'esperando a sua resposta', TodoWrite: 'atualizando o plano'
}

// Tempo para o Ctrl+S completar o Ctrl+X.
const CHORD_MS = 1500

const conversations = new Map<string, { items: TranscriptItem[]; start: number; end: number; older: 'idle' | 'done' }>()

// queued: saiu com o agente trabalhando, e espera na fila dele.
type Pending = { id: number; uuid: string; text: string; queued: boolean }
type Queued = { id: number; text: string; images: string[] }
const PENDING_TIMEOUT_MS = 30_000

// A imagem no texto da mensagem: [Imagem N] do chat, [Image #N] do Claude. No balão vira caixinha no ponto em que foi
// colada, com o número que o agente deu: é por ele que a resposta e o terminal se referem a ela.
const IMAGE_MARK = /\[(?:Imagem \d+|Image #\d+)\]/
function WithImageChips({ text }: { text: string }): React.JSX.Element {
  const parts = text.split(new RegExp(`(${IMAGE_MARK.source})`))
  return <>{parts.map((part, i) => (i % 2 === 1 ? <span key={i} className="kchat-img-chip">Imagem {/\d+/.exec(part)![0]}</span> : part))}</>
}

// Textarea não desenha caixinha no meio do texto: com etiqueta [Imagem N] no campo, o texto dele fica transparente e uma
// cópia logo atrás, com a mesma fonte, quebra e rolagem, desenha o texto e a etiqueta como caixinha. A caixa tem a largura
// do texto da etiqueta, invisível, para o cursor do campo continuar casando com a cópia; por cima, só "Imagem", sem o
// número (o agente numera as imagens do jeito dele, e o balão mostra o número dele). A posição e as medidas vêm
// do próprio campo, que muda de padding e de lugar conforme a tela.
const MIRRORED = ['fontFamily', 'fontSize', 'fontWeight', 'lineHeight', 'letterSpacing', 'paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft', 'borderTopWidth', 'borderLeftWidth', 'boxSizing', 'textIndent'] as const
const MIRROR_SLACK = 3
function TokenBackdrop({ input, text, tokens }: { input: React.RefObject<HTMLTextAreaElement | null>; text: string; tokens: string[] }): React.JSX.Element | null {
  const mirror = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const field = input.current
    const el = mirror.current
    if (!field || !el) return
    const sync = (): void => {
      const style = getComputedStyle(field)
      for (const key of MIRRORED) el.style[key] = style[key]
      // Folga dos lados: a caixa avança sobre os espaços vizinhos e, no começo ou no fim da linha, seria cortada.
      el.style.paddingLeft = `${parseFloat(style.paddingLeft) + MIRROR_SLACK}px`
      el.style.paddingRight = `${parseFloat(style.paddingRight) + MIRROR_SLACK}px`
      el.style.left = `${field.offsetLeft - MIRROR_SLACK}px`
      el.style.top = `${field.offsetTop}px`
      el.style.width = `${field.offsetWidth + 2 * MIRROR_SLACK}px`
      el.style.height = `${field.offsetHeight}px`
      el.scrollTop = field.scrollTop
    }
    sync()
    const resize = new ResizeObserver(sync)
    resize.observe(field)
    field.addEventListener('scroll', sync)
    return () => {
      resize.disconnect()
      field.removeEventListener('scroll', sync)
    }
  })
  if (tokens.length === 0) return null
  const pattern = new RegExp(`(${tokens.map((t) => t.replace(/[[\]]/g, '\\$&')).join('|')})`)
  return (
    <div ref={mirror} className="kchat-token-mirror" aria-hidden="true">
      {text.split(pattern).map((part, i) => (i % 2 === 1 ? <mark key={i}><i>{part}</i><b>Imagem</b></mark> : part))}
      {'​'}
    </div>
  )
}
// Fila de cada aba, fora do componente: trocar de conversa no celular (que monta o chat de novo) não a perde.
const queues = new Map<string, Queued[]>()
// A fila também fica no aparelho: fechar o app (ou o Android recarregar a página) não pode sumir com ela. Guardada há
// muito tempo (aba esquecida), ela não sai sozinha dias depois: fica para trás.
const QUEUE_KEY = (tabId: string): string => `kchat-fila:${tabId}`
const QUEUE_MAX_AGE_MS = 12 * 60 * 60_000
function savedQueue(tabId: string): Queued[] {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(QUEUE_KEY(tabId)) ?? 'null')
    if (!value || typeof value !== 'object' || !('at' in value) || !('items' in value)) return []
    const { at, items } = value as { at: unknown; items: unknown }
    if (typeof at !== 'number' || Date.now() - at > QUEUE_MAX_AGE_MS || !Array.isArray(items)) {
      localStorage.removeItem(QUEUE_KEY(tabId))
      return []
    }
    return items.flatMap((item: Partial<Queued>): Queued[] => (typeof item?.text === 'string' && Array.isArray(item.images) ? [{ id: nextMessage++, text: item.text, images: item.images.filter((i): i is string => typeof i === 'string') }] : []))
  } catch { return [] }
}
function saveQueue(tabId: string, queue: Queued[]): void {
  try {
    if (queue.length === 0) localStorage.removeItem(QUEUE_KEY(tabId))
    else localStorage.setItem(QUEUE_KEY(tabId), JSON.stringify({ at: Date.now(), items: queue.map(({ text, images }) => ({ text, images })) }))
  } catch { /* sem armazenamento, a fila vale até fechar o app */ }
}
// Rascunho de cada aba (texto, imagens e a numeração delas): trocar para o terminal ou para outra conversa desmonta o
// chat, e voltar não pode apagar o que estava escrito.
const drafts = new Map<string, { text: string; attachments: Attachment[]; count: number }>()
// Ids da fila e dos balões, únicos na página: a fila guardada de uma aba sobrevive ao chat montado de novo, e um contador
// que recomeçasse em 1 repetiria ids (tirar um item da fila levaria o outro junto).
let nextMessage = 1
type Attachment = TaggedImage

export function ChatView({ bridge, compact = false, modeButton = true, fontSize, tabId, agent, projectId, projectPath, visible, onTerminal, onOpenPath }: {
  bridge: ChatBridge
  // Celular: campo e gravação mais curtos e sem foco automático, para sobrar tela para a conversa.
  compact?: boolean
  // O botão "Terminal" por cima da conversa; no celular ele fica na barra da sessão.
  modeButton?: boolean
  // Tamanho do texto do terminal (o "px" do rodapé, Ctrl+Shift+=): o chat ocupa o lugar do terminal e segue esse tamanho.
  fontSize?: number
  tabId: string
  agent: AgentSession
  projectId: string
  projectPath: string
  visible: boolean
  onTerminal(): void
  onOpenPath(rel: string, line: number | null): void
}): React.JSX.Element {
  const sessionId = agent.sessionId
  const agentName = AGENT_NAMES[agent.kind] ?? agent.kind
  const session = useSession(bridge, tabId, visible)
  const snap = session.snapshot
  // Com o estado guardado na tela, a sessão ainda está abrindo: nada de "Trabalhando" nem envio até ela responder.
  const status = session.stale ? 'starting' : snap?.status ?? 'starting'
  const working = status === 'working'
  const workingRef = useRef(working)
  workingRef.current = working
  const resolvePath = useMemo(() => cachedResolver(projectId, (text) => bridge.resolvePath(projectId, text, tabId)), [bridge, projectId, tabId])
  const cacheKey = `${tabId}:${agent.sessionId}`
  const cached = conversations.get(cacheKey)
  const [items, setItems] = useState<TranscriptItem[]>(cached?.items ?? [])
  const [loading, setLoading] = useState(!cached)
  const [older, setOlder] = useState<'idle' | 'loading' | 'done'>(cached?.older ?? 'idle')
  const [unseen, setUnseen] = useState(false)
  // Rolou para cima para reler: a seta leva de volta às mensagens mais recentes.
  const [away, setAway] = useState(false)
  const [pending, setPending] = useState<Pending[]>([])
  const [draft, setDraft] = useState(() => drafts.get(tabId)?.text ?? '')
  const draftRef = useRef(draft)
  draftRef.current = draft
  // Número da próxima etiqueta [Imagem N] do campo; volta a 1 quando a mensagem sai.
  const imageCount = useRef(drafts.get(tabId)?.count ?? 0)
  const [attachments, setAttachments] = useState<Attachment[]>(() => drafts.get(tabId)?.attachments ?? [])
  useEffect(() => { drafts.set(tabId, { text: draft, attachments, count: imageCount.current }) }, [tabId, draft, attachments])
  const attachmentsRef = useRef(attachments)
  attachmentsRef.current = attachments
  const [dragOver, setDragOver] = useState(false)
  const [queue, setQueueState] = useState<Queued[]>(() => queues.get(tabId) ?? savedQueue(tabId))
  const setQueue = (update: (cur: Queued[]) => Queued[]): void => setQueueState((cur) => {
    const next = update(cur)
    queues.set(tabId, next)
    saveQueue(tabId, next)
    return next
  })
  const [workingSince, setWorkingSince] = useState<number | null>(null)
  const [slashIndex, setSlashIndex] = useState(0)
  // Esc fecha o menu "/" até o texto mudar.
  const [slashClosed, setSlashClosed] = useState(false)
  const slashList = useRef<HTMLDivElement>(null)
  const cursor = useRef({ start: cached?.start ?? 0, end: cached?.end ?? 0 })
  const list = useRef<HTMLDivElement>(null)
  const input = useRef<HTMLTextAreaElement>(null)
  // Conversa que volta do cache (o celular monta o chat de novo a cada troca) abre nas mensagens mais recentes: sem a
  // âncora, a lista recém-montada está no topo e a regra de "descer só se já estava no fim" a deixava lá.
  const anchor = useRef<{ kind: 'bottom' } | { kind: 'keep'; height: number; top: number } | null>(cached ? { kind: 'bottom' } : null)
  // Depois de um envio desta tela: a última mensagem da pessoa fica perto do topo (fitSpacer).
  const toTop = useRef(false)
  const spacer = useRef<HTMLDivElement>(null)
  const generation = useRef(0)
  const following = useRef<Promise<void> | null>(null)
  const again = useRef(false)
  const loaded = useRef(cached !== undefined)
  const { setError } = session

  const dictation = bridge.useDictation(
    projectId,
    tabId,
    (text) => {
      setDraft((cur) => (cur.trim() ? `${cur.trimEnd()} ${text}` : text))
      requestAnimationFrame(() => input.current?.focus())
    },
    (message) => setError(message)
  )

  const nearBottom = (): boolean => {
    const el = list.current
    return !el || el.scrollHeight - el.scrollTop - el.clientHeight < STICK_PX
  }
  const fetchPage = useCallback((cur: { before?: number; after?: number; limit?: number }): Promise<TranscriptPage> => bridge.transcript(tabId, cur), [bridge, tabId])

  const loadLatest = useCallback(async (): Promise<void> => {
    const mine = ++generation.current
    loaded.current = false
    try {
      const page = await fetchPage({ limit: PAGE })
      if (mine !== generation.current) return
      cursor.current = { start: page.start, end: page.end }
      loaded.current = true
      anchor.current = { kind: 'bottom' }
      setItems(page.items)
      setOlder(page.atStart ? 'done' : 'idle')
    } catch {
      // A conversa nova ainda sem arquivo: fica vazia até o agente gravar.
    } finally {
      if (mine === generation.current) setLoading(false)
    }
  }, [fetchPage])

  // Um pedido de novidades por vez: dois "after" do mesmo cursor trariam as mesmas mensagens duas vezes.
  const follow = useCallback((): void => {
    if (!loaded.current) return void loadLatest()
    if (following.current) {
      again.current = true
      return
    }
    const mine = generation.current
    following.current = (async () => {
      let advanced: boolean
      do {
        again.current = false
        const page = await fetchPage({ after: cursor.current.end })
        if (mine !== generation.current) return
        if (page.reset) return void loadLatest()
        advanced = page.end !== cursor.current.end
        if (!advanced) continue
        cursor.current.end = page.end
        if (page.items.length === 0) continue
        if (nearBottom()) anchor.current = { kind: 'bottom' }
        else setUnseen(true)
        // O balão "enviando" sai quando o texto da mensagem aparece no arquivo.
        const arrived = page.items.filter((i) => i.kind === 'user').map((i) => (i as { text: string }).text.trim())
        if (arrived.length) setPending((cur) => {
          let left = cur.filter((p) => !arrived.includes(p.text.trim()))
          // O agente grava a mensagem do jeito dele (com imagem, o Claude põe [Image #1] no lugar do caminho): cada
          // mensagem que chegou sem par tira o balão mais antigo, senão ele ficaria preso na tela.
          const unmatched = arrived.filter((text) => !cur.some((p) => p.text.trim() === text)).length
          if (unmatched) left = left.slice(Math.min(unmatched, left.length))
          return left.length === cur.length ? cur : left
        })
        setItems((cur) => mergeItems(cur, page.items))
      } while (again.current || advanced)
    })().catch(() => {}).finally(() => { following.current = null })
  }, [fetchPage, loadLatest])

  const loadOlder = async (): Promise<void> => {
    if (older !== 'idle') return
    setOlder('loading')
    const mine = generation.current
    try {
      const page = await fetchPage({ before: cursor.current.start, limit: PAGE })
      if (mine !== generation.current) return
      if (page.reset) return void loadLatest()
      const el = list.current
      if (el) anchor.current = { kind: 'keep', height: el.scrollHeight, top: el.scrollTop }
      cursor.current.start = page.start
      setItems((cur) => [...page.items, ...cur])
      setOlder(page.atStart ? 'done' : 'idle')
    } catch {
      if (mine === generation.current) setOlder('idle')
    }
  }

  useEffect(() => {
    if (conversations.has(cacheKey)) return follow()
    setLoading(true)
    void loadLatest()
  }, [sessionId, cacheKey, loadLatest, follow])
  useEffect(() => {
    if (!loaded.current) return
    conversations.set(cacheKey, { items, start: cursor.current.start, end: cursor.current.end, older: older === 'done' ? 'done' : 'idle' })
  }, [items, older, cacheKey])
  useEffect(() => bridge.onTranscriptChanged((id) => { if (id === sessionId) follow() }), [bridge, sessionId, follow])
  useEffect(() => {
    if (loading) return
    follow()
    if (status === 'working') setWorkingSince((cur) => cur ?? Date.now())
    else setWorkingSince(null)
  }, [status, loading, follow])
  useEffect(() => {
    if (loading || !working) return
    const timer = setInterval(follow, WORKING_POLL_MS)
    return () => clearInterval(timer)
  }, [working, loading, follow])

  // Mensagem que a pessoa acabou de mandar sobe para perto do topo e a resposta aparece embaixo dela, como nos apps de
  // chat: um espaço no fim da lista completa a altura da tela. Ele encolhe conforme a resposta cresce e some quando ela
  // passa da tela; daí em diante a lista acompanha o fim, como sempre.
  const fitSpacer = useCallback((): void => {
    const el = list.current
    const gap = spacer.current
    if (!el || !gap) return
    const bubbles = el.querySelectorAll<HTMLElement>('.kchat-user')
    const last = bubbles[bubbles.length - 1]
    if (!toTop.current || !last) {
      gap.style.height = '0px'
      return
    }
    const top = last.getBoundingClientRect().top - el.getBoundingClientRect().top + el.scrollTop
    const below = el.scrollHeight - gap.offsetHeight - top
    gap.style.height = `${Math.max(0, el.clientHeight - below - (modeButton ? TO_TOP_UNDER_BUTTON_PX : TO_TOP_MARGIN_PX))}px`
  }, [modeButton])
  useEffect(() => {
    const el = list.current
    if (!el) return
    const observer = new ResizeObserver(fitSpacer)
    observer.observe(el)
    return () => observer.disconnect()
  }, [fitSpacer])

  useLayoutEffect(() => {
    const el = list.current
    if (!el) return
    fitSpacer()
    const want = anchor.current ?? (nearBottom() ? { kind: 'bottom' as const } : null)
    if (!want) return
    anchor.current = null
    if (want.kind === 'bottom') el.scrollTop = el.scrollHeight
    else el.scrollTop = want.top + el.scrollHeight - want.height
  }, [items, pending, working, fitSpacer])

  // Voltando a esta aba, a conversa abre nas mensagens mais recentes: no PC o chat fica montado enquanto escondido e
  // guardava a rolagem de quando a pessoa saiu.
  useLayoutEffect(() => {
    if (!visible) return
    const el = list.current
    if (el) el.scrollTop = el.scrollHeight
    setAway(false)
    setUnseen(false)
  }, [visible])

  // No celular o foco abriria o teclado por cima de metade da conversa a cada troca de aba.
  useEffect(() => {
    if (!visible || compact) return
    const frame = requestAnimationFrame(() => input.current?.focus())
    return () => cancelAnimationFrame(frame)
  }, [visible, compact])

  useEffect(() => {
    slashList.current?.querySelector<HTMLElement>(`[data-index="${slashIndex}"]`)?.scrollIntoView({ block: 'nearest' })
  }, [slashIndex])

  useLayoutEffect(() => {
    const el = input.current
    if (!el) return
    el.style.height = 'auto'
    el.style.height = `${Math.min(el.scrollHeight, Math.round(window.innerHeight * 0.4))}px`
  }, [draft])

  const results = useMemo(() => toolResults(items), [items])
  const shown = useMemo(() => blocks(items), [items])
  const now = useNow(working || dictation.phase === 'recording')
  // Como no Claude: "segundo plano" só aparece com um comando ou subagente rodando em primeiro plano, esperando, e depois
  // de um instante (comando rápido não faz o botão piscar).
  const currentTool = working ? pendingTool(items, results) : null
  // Pedido do agente aberto no terminal: o envio fica na fila até ele ser respondido lá.
  const askingInTerminal = snap !== null && answerPendingInTerminal(items, results, working)
  const waitingTool = snap?.capabilities.background ? currentTool : null
  const backgroundable = waitingTool !== null && BACKGROUNDABLE.has(waitingTool.name) && now - Date.parse(waitingTool.at) > BACKGROUND_AFTER_MS
  // O que o agente está fazendo agora, na linha "Trabalhando": "lendo busca-casas/airbnb.md".
  const doing = currentTool ? `${TOOL_DOING[currentTool.name] ?? (currentTool.label ?? currentTool.name).toLowerCase()} ${currentTool.summary}`.trim() : null

  const sendWhenReady = useRef<'queue' | 'now' | null>(null)
  const sendRef = useRef<(now?: boolean) => void>(() => {})
  useEffect(() => {
    if (session.stale || status === 'starting' || !sendWhenReady.current) return
    const now = sendWhenReady.current === 'now'
    sendWhenReady.current = null
    sendRef.current(now)
  }, [session.stale, status])
  const send = (now = false): void => {
    // Gravando ou transcrevendo, nada sai: um Enter sem querer mandaria o texto pela metade, sem o que está sendo ditado.
    if (dictation.phase !== 'idle') return
    const { text, images } = numberImages(draft.trim(), attachments)
    if (!text) return
    const command = /^\/(\S+)/.exec(text)?.[1]
    if (command && snap?.commands.some((c) => c.name === command && c.terminalOnly)) {
      setError(`/${command} só funciona no terminal do agente: use o botão Terminal, no canto de cima.`)
      return
    }
    // Com o chat abrindo (o terminal do agente ainda subindo) ou mostrando o estado guardado até o PC confirmar, o envio
    // espera e sai sozinho quando ele estiver pronto: o Enter não pode sumir sem efeito.
    if (session.stale || !snap || status === 'starting') {
      sendWhenReady.current = now ? 'now' : 'queue'
      return
    }
    // O agente espera uma resposta no terminal: forçar agora cairia no pedido e o Enter escolheria uma opção.
    if (now && askingInTerminal) {
      setError('O agente está esperando sua resposta no terminal: responda lá primeiro.')
      return
    }
    setDraft('')
    setAttachments([])
    imageCount.current = 0
    // Como no terminal: com o agente trabalhando, a mensagem vai na hora e entra na fila do próprio agente. Só fica aqui,
    // na fila do chat, enquanto um pedido dele estiver aberto no terminal; sai sozinha quando ele for respondido.
    if (askingInTerminal) {
      setQueue((cur) => [...cur, { id: nextMessage++, text, images }])
      return
    }
    dispatch(text, images, now && working)
  }
  sendRef.current = send
  // Mensagem que volta para o campo (editar da fila, envio que falhou): entra depois do que já está escrito, com as
  // imagens dela, sem apagar o que a pessoa digitou nesse meio.
  const backToDraft = (text: string, images: string[]): void => {
    const offset = imageCount.current
    imageCount.current += images.length
    const shifted = shiftImageTokens(text, offset)
    setDraft((cur) => (cur.trim() ? `${cur.trimEnd()}
${shifted}` : shifted))
    setAttachments((cur) => [...cur, ...images.map((path, i) => ({ path, n: offset + i + 1 }))])
  }
  const dispatch = (text: string, images: string[], now: boolean): void => {
    const id = nextMessage++
    const uuid = newMessageId()
    const drop = (): void => setPending((cur) => cur.filter((p) => p.id !== id))
    // Comando de barra (/compact, /clear) não vira mensagem na conversa: o balão dele nunca sairia.
    if (text && !text.startsWith('/')) {
      setPending((cur) => [...cur, { id, uuid, text, queued: workingRef.current }])
      // Com o agente trabalhando, a mensagem espera na fila dele e o balão fica. Parado e sem ela no arquivo (engolida por
      // um diálogo do terminal), o balão sai depois de um tempo.
      const settle = (): void => {
        if (workingRef.current) setTimeout(settle, PENDING_TIMEOUT_MS)
        else drop()
      }
      setTimeout(settle, PENDING_TIMEOUT_MS)
    }
    anchor.current = { kind: 'bottom' }
    toTop.current = true
    session.run({ type: 'prompt', text, images, uuid, ...(now ? { now: true } : {}) }).catch(() => {
      drop()
      backToDraft(text, images)
    })
  }
  const dispatchRef = useRef(dispatch)
  dispatchRef.current = dispatch
  // Pedido do terminal respondido: o que ficou na fila do chat vai para a fila do agente, na ordem. Só com a conversa
  // carregada: sem ela não dá para saber se ainda há um pedido aberto (a fila guardada volta antes da conversa).
  useEffect(() => {
    if (loading || askingInTerminal || session.stale || !snap || status === 'starting' || queue.length === 0) return
    const [first, ...rest] = queue
    setQueue(() => rest)
    dispatchRef.current(first!.text, first!.images, false)
  }, [loading, status, askingInTerminal, session.stale, snap, queue])
  const editQueued = (item: Queued): void => {
    setQueue((cur) => cur.filter((q) => q.id !== item.id))
    backToDraft(item.text, item.images)
    requestAnimationFrame(() => input.current?.focus())
  }

  const interrupt = (): void => void session.run({ type: 'interrupt' }).catch(() => {})
  const toBackground = (): void => void session.run({ type: 'background' }).catch(() => {})
  // Ctrl+X seguido de Ctrl+S (como no Claude): o primeiro só marca, o corte do Ctrl+X continua normal.
  const chordX = useRef(0)
  // Atalhos do terminal que valem no chat: Ctrl+Enter e Ctrl+X Ctrl+S enviam já (com o campo vazio, mandam o que está na
  // fila do agente); Ctrl+B manda para o segundo plano.
  const sendNowKey = (): void => {
    if (draft.trim() || !working) return send(true)
    if (snap?.capabilities.sendNow && !askingInTerminal) void session.run({ type: 'send-now' }).catch(() => {})
  }
  const shortcut = (e: React.KeyboardEvent): boolean => {
    const ctrl = e.ctrlKey || e.metaKey
    if (!ctrl) return false
    const key = e.key.toLowerCase()
    if (key === 'enter') {
      e.preventDefault()
      sendNowKey()
      return true
    }
    if (key === 'x') {
      chordX.current = Date.now()
      return false
    }
    if (key === 's' && Date.now() - chordX.current < CHORD_MS) {
      e.preventDefault()
      chordX.current = 0
      sendNowKey()
      return true
    }
    if (key === 'b' && working && snap?.capabilities.background) {
      e.preventDefault()
      toBackground()
      return true
    }
    return false
  }

  const paste = async (event: React.ClipboardEvent): Promise<void> => {
    if (!snap?.capabilities.images) return
    const files = [...event.clipboardData.files].filter((f) => f.type.startsWith('image/'))
    if (files.length === 0) return
    event.preventDefault()
    for (const file of files) attachImage(await bridge.saveImage(file))
  }

  // Texto no lugar do cursor (ou da seleção), com o cursor logo depois dele.
  // Lê o campo na hora: quem chama pode estar depois de um await (imagem salvando), com o texto já mudado.
  const insertText = (text: string): void => {
    const el = input.current
    const current = draftRef.current
    const start = Math.min(el?.selectionStart ?? current.length, current.length)
    const end = Math.min(el?.selectionEnd ?? start, current.length)
    const next = current.slice(0, start) + text + current.slice(end)
    draftRef.current = next
    setDraft(next)
    requestAnimationFrame(() => {
      // Digitou-se algo antes deste quadro (janela coberta atrasa o quadro): o cursor já está onde a pessoa deixou.
      if (!el || el.value !== next) return
      el.focus()
      el.setSelectionRange(start + text.length, start + text.length)
    })
  }

  // A imagem entra como etiqueta [Imagem N] no cursor, separada do texto em volta; a mesma imagem não entra duas vezes.
  const attachImage = (path: string): void => {
    if (attachmentsRef.current.some((a) => a.path === path)) return
    const image = { path, n: ++imageCount.current }
    attachmentsRef.current = [...attachmentsRef.current, image]
    setAttachments(attachmentsRef.current)
    const el = input.current
    const current = draftRef.current
    const start = Math.min(el?.selectionStart ?? current.length, current.length)
    const before = current.slice(0, start)
    const after = current.slice(Math.min(el?.selectionEnd ?? start, current.length))
    insertText(`${before && !/\s$/.test(before) ? ' ' : ''}${imageToken(image.n)}${/^\s/.test(after) ? '' : ' '}`)
  }

  // Como no terminal: arquivo solto vira o caminho no campo. Imagem do Explorer (ou do navegador, sem caminho) vira
  // anexo com miniatura, quando o agente aceita imagem.
  const dropping = (event: React.DragEvent): boolean => event.dataTransfer.types.includes(FILE_MIME) || event.dataTransfer.types.includes('Files')
  const drop = async (event: React.DragEvent): Promise<void> => {
    setDragOver(false)
    if (!dropping(event)) return
    event.preventDefault()
    if (event.dataTransfer.types.includes(FILE_MIME)) {
      insertText(terminalDropText(treeDragPaths(event.dataTransfer.getData(PATHS_MIME), event.dataTransfer.getData('text/plain'))))
      return
    }
    await addFiles([...event.dataTransfer.files])
  }

  // Soltos ou escolhidos pelo botão de anexar. No celular não existe caminho no PC: só imagem, que sobe para o PC.
  const addFiles = async (files: File[]): Promise<void> => {
    const paths: string[] = []
    try {
      for (const file of files) {
        const path = bridge.pathForFile?.(file) ?? ''
        if (snap?.capabilities.images && file.type.startsWith('image/')) {
          attachImage(path || (await bridge.saveImage(file)))
        } else if (path) paths.push(path)
      }
    } catch (error) {
      session.setError(ipcMessage(error))
    }
    if (paths.length > 0) insertText(terminalDropText(paths))
  }
  const filePicker = useRef<HTMLInputElement>(null)
  const anyFile = Boolean(bridge.pathForFile)
  const canAttach = anyFile || Boolean(snap?.capabilities.images)

  const click = (event: React.MouseEvent): void => {
    const target = event.target as HTMLElement
    const whole = target.closest<HTMLElement>('.kchat-copy-msg')
    if (whole) {
      void bridge.copy(whole.dataset['text'] ?? '').then(() => {
        whole.classList.add('done')
        setTimeout(() => whole.classList.remove('done'), 1200)
      })
      return
    }
    const copy = target.closest('.code-copy')
    if (copy) {
      void bridge.copy(codeOfCopyButton(copy)).then(() => markCopied(copy))
      return
    }
    const path = target.closest<HTMLElement>('.path-link')
    if (path) {
      if (window.getSelection()?.isCollapsed === false) return
      const line = Number(path.dataset['line'])
      return onOpenPath(path.dataset['rel'] ?? '', Number.isFinite(line) && line > 0 ? line : null)
    }
    const link = target.closest('a')
    if (link) {
      event.preventDefault()
      const href = link.getAttribute('href') ?? ''
      if (/^(https?:|mailto:)/i.test(href)) bridge.openUrl(href)
      else void resolvePath(href.replace(/^\.?\//, '')).then((found) => { if (found) onOpenPath(found.rel, found.line) })
    }
  }

  const slashQuery = /^\/\S*$/.test(draft) && !slashClosed ? draft.slice(1).toLowerCase() : null
  const slash = useMemo(() => {
    if (slashQuery === null) return []
    const all = snap?.commands ?? []
    // Começo do nome primeiro, depois o nome contendo, depois a descrição. No empate, os do catálogo antes dos outros.
    const rank = (c: { name: string; description?: string }): number => {
      const name = c.name.toLowerCase()
      if (name.startsWith(slashQuery)) return 0
      if (name.includes(slashQuery)) return 1
      return (c.description ?? '').toLowerCase().includes(slashQuery) ? 2 : -1
    }
    const catalog = agentCommands(agent.kind).map((c) => c.name.replace(/^\//, ''))
    const place = (name: string): number => { const i = catalog.indexOf(name); return i < 0 ? catalog.length : i }
    return all.map((c) => ({ c, r: rank(c) })).filter((x) => x.r >= 0)
      .sort((a, b) => a.r - b.r || place(a.c.name) - place(b.c.name) || a.c.name.localeCompare(b.c.name))
      .map((x) => x.c)
  }, [slashQuery, snap?.commands, agent.kind])
  const pickSlash = (name: string): void => {
    setDraft(`/${name} `)
    input.current?.focus()
  }
  const canSend = draft.trim() !== '' && status !== 'starting' && dictation.phase === 'idle'

  const backgroundButton = backgroundable && <button type="button" className="kchat-turn-action" data-tip="Mandar para o segundo plano" data-tip-detail="O comando ou subagente que está rodando segue em segundo plano, e a conversa fica livre." data-tip-shortcut="Ctrl+B" onClick={toBackground}>Segundo plano</button>
  // O bloco de passos no fim da conversa já mostra o trabalho: sem mensagem pendente depois dele, a linha "Trabalhando"
  // seria a mesma informação repetida.
  const liveSteps = working && shown.at(-1)?.kind === 'steps' && !pending.some((p) => p.text)

  // Gravando, a caixa vira a gravação: X, a onda na largura toda e o tempo, antes do microfone. O texto já escrito some só
  // enquanto grava e volta com a transcrição no fim.
  const recording = dictation.phase === 'recording' && (
    <span className="kchat-rec">
      <button type="button" className="kchat-icon-btn rec-cancel" aria-label="Descartar gravação" data-tip="Descartar gravação" onClick={() => dictation.stop(false)}><Icon name="fechar" /></button>
      <Waveform listen={dictation.listenLevel} bars={compact ? WAVE_BARS : WAVE_BARS_WIDE} />
      <span className="kchat-rec-time">{duration(now - dictation.startedAt)}</span>
    </span>
  )

  return (
    <div
      className={cn('kchat absolute inset-0 flex flex-col', !visible && 'invisible', compact && 'compact', !modeButton && 'no-mode')}
      // O chat inteiro (mensagens, campo, ferramentas, avisos) acompanha o tamanho de texto do terminal. Com o mesmo
      // número, o texto do chat parece maior que a fonte mono do terminal: ajustado no olho, terminal em 16 casa com o
      // texto do chat em 13,5 px (desenhado em 14,5).
      style={fontSize ? { zoom: (fontSize * 0.75 + 1.5) / 14.5 } : undefined}
      onDragOver={(e) => {
        if (!dropping(e)) return
        e.preventDefault()
        e.dataTransfer.dropEffect = 'copy'
        if (!dragOver) setDragOver(true)
      }}
      onDragLeave={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragOver(false) }}
      onDrop={(e) => void drop(e)}
    >
      {modeButton && <div className="kchat-mode">
        <button
          type="button"
          className="kchat-other"
          onClick={onTerminal}
          data-tip="Abrir no terminal"
          data-tip-detail="Mostra o terminal desta conversa, que segue rodando; nada é encerrado."
        >
          <Icon name="terminal" />Terminal
        </button>
      </div>}

      <div
        ref={list}
        className="kchat-list"
        onClick={click}
        onScroll={(e) => {
          const el = e.currentTarget
          if (el.scrollTop < 200) void loadOlder()
          if (unseen && nearBottom()) setUnseen(false)
          const far = el.scrollHeight - el.scrollTop - el.clientHeight > AWAY_PX
          if (far !== away) setAway(far)
        }}
      >
        <div className="kchat-col">
          {loading ? (
            <div className="kchat-skeleton" aria-label="Abrindo a conversa">
              <i className="u" /><i className="a1" /><i className="a2" /><i className="a3" /><i className="u short" /><i className="a1" /><i className="a2" />
            </div>
          ) : <>
            {older === 'done' ? <p className="kchat-edge">Início da conversa</p>
              : <button type="button" className="kchat-older" disabled={older === 'loading'} onClick={() => void loadOlder()}>{older === 'loading' ? 'Carregando…' : 'Mensagens anteriores'}</button>}
            {items.length === 0 && older === 'done' && pending.length === 0 && <p className="kchat-edge">Nada na conversa ainda. Escreva abaixo para começar.</p>}
            {shown.map((block, index) => {
              if (block.kind === 'steps') return <StepsGroup key={block.id} tools={block.tools} results={results} projectPath={projectPath} {...(liveSteps && index === shown.length - 1 ? { live: { elapsed: workingSince !== null ? duration(now - workingSince) : null, action: backgroundButton } } : {})} />
              const item = block.item
              if (item.kind === 'user') return (
                <div key={item.id} className="kchat-user">
                  <div className="kchat-bubble"><WithImageChips text={item.text} /></div>
                  {item.images > 0 && !IMAGE_MARK.test(item.text) && <span className="kchat-attach"><Icon name="imagem" />{item.images === 1 ? '1 imagem' : `${item.images} imagens`}</span>}
                </div>
              )
              if (item.kind === 'assistant') return <Assistant key={item.id} text={item.text} truncated={item.truncated} resolvePath={resolvePath} />
              if (item.kind === 'turn') return <p key={item.id} className="kchat-turn">{item.durationMs !== null ? `Terminou em ${duration(item.durationMs)}` : 'Turno concluído'}</p>
              return <p key={item.id} className="kchat-note"><Icon name="ok" />{item.text}</p>
            })}
            {pending.filter((p) => p.text).map((p) => (
              <div key={`p${p.id}`} className="kchat-user sending">
                <div className="kchat-bubble"><WithImageChips text={p.text} /></div>
                {working && p.queued && <span className="kchat-agent-queue">Na fila do {agentName}{snap?.capabilities.sendNow && <button type="button" className="kchat-queue-now" data-tip="Enviar já" data-tip-detail="Interrompe o que o agente está fazendo e manda o que está na fila dele agora, como o atalho do terminal." onClick={() => void session.run({ type: 'send-now' }).catch(() => {})}>Enviar já</button>}</span>}
              </div>
            ))}
            {working && !liveSteps && (
              <p className="kchat-turn live" role="status">
                <svg viewBox="14.5 -3.5 71 97" className="kchat-sym"><circle cx="50" cy="58" r="27" fill="none" stroke="var(--brand-body)" strokeWidth="15" /><g className="kora-orbit"><line x1="50" y1="5" x2="50" y2="61.25" stroke="var(--brand-amber)" strokeWidth="13" strokeLinecap="round" /></g></svg>
                <span className="kchat-doing">Trabalhando{doing && <> · <span className="kchat-doing-what">{doing}</span></>}</span>{workingSince !== null && <span className="kchat-doing-time"> · {duration(now - workingSince)}</span>}
                {backgroundButton}
              </p>
            )}
            {askingInTerminal && <p className="kchat-turn live" role="status"><Icon name="cadeado" active />Esperando sua resposta no terminal<button type="button" className="kchat-turn-action" onClick={onTerminal}>Abrir o terminal</button></p>}
            <div ref={spacer} className="kchat-spacer" aria-hidden="true" />
          </>}
        </div>
      </div>

      {unseen && (
        <button type="button" className="kchat-unseen" onClick={() => { const el = list.current; if (el) el.scrollTop = el.scrollHeight; setUnseen(false) }}>
          <Icon name="setaBaixo" />Novas mensagens
        </button>
      )}

      <div className="kchat-foot">
        <div className="kchat-col">
          {away && !unseen && (
            <button type="button" className="kchat-jump" aria-label="Ir para as mensagens mais recentes" data-tip="Ir para as mais recentes" onClick={() => { const el = list.current; if (el) el.scrollTop = el.scrollHeight; setAway(false) }}>
              <Icon name="setaBaixo" />
            </button>
          )}
          {session.error && session.error !== bridge.connectionMessage && (
            <div className="kchat-error">
              <Icon name="alerta" />
              <span>{session.error}</span>
              {(!snap || session.stale) && !session.opening && <button type="button" className="kchat-error-action" onClick={session.retry}>Tentar de novo</button>}
              <button type="button" onClick={() => setError(null)} aria-label="Fechar aviso"><Icon name="fechar" /></button>
            </div>
          )}

          <div className="kchat-composer-wrap">
            {queue.length > 0 && (
              <div className="kchat-queue" aria-label="Mensagens na fila">
                <span className="kchat-queue-label">Esperando você responder no terminal: depois vão para o {agentName}</span>
                {queue.map((item) => (
                  <div key={item.id} className="kchat-queue-item">
                    <button type="button" className="kchat-queue-text" data-tip="Editar" data-tip-detail="Volta para o campo e sai da fila." onClick={() => editQueued(item)}>
                      {item.text || `${item.images.length} ${item.images.length === 1 ? 'imagem' : 'imagens'}`}
                      {item.text && item.images.length > 0 && <span className="kchat-queue-extra"> · {item.images.length} {item.images.length === 1 ? 'imagem' : 'imagens'}</span>}
                    </button>
                    <button type="button" className="kchat-queue-remove" aria-label="Tirar da fila" data-tip="Tirar da fila" onClick={() => setQueue((cur) => cur.filter((q) => q.id !== item.id))}><Icon name="fechar" /></button>
                  </div>
                ))}
              </div>
            )}

            {slash.length > 0 && (
              <div ref={slashList} className="kchat-slash" role="listbox" aria-label="Comandos">
                {slash.map((c, i) => (
                  <Fragment key={c.name}>
                  {i === 0 && <div className="kchat-slash-group" role="presentation">Comandos do {agentName}</div>}
                  <button type="button" role="option" aria-selected={i === slashIndex} data-index={i} className={cn('kchat-slash-item', i === slashIndex && 'active', c.terminalOnly && 'terminal-only')} onMouseEnter={() => setSlashIndex(i)} onMouseDown={(e) => { e.preventDefault(); pickSlash(c.name) }}>
                    <strong>/{c.name}</strong><small>{c.description}</small>{c.terminalOnly && <span className="kchat-slash-tag">só no terminal</span>}
                  </button>
                  </Fragment>
                ))}
              </div>
            )}
            <div className={cn('kchat-composer', dictation.phase === 'recording' && 'recording', dragOver && 'drop')}>
              <div className="kchat-input-row">
                {canAttach && (
                  <div className="kchat-input-lead">
                    <button type="button" className="kchat-icon-btn kchat-attach-btn" aria-label="Anexar" data-tip={anyFile ? 'Anexar imagem ou arquivo' : 'Anexar imagem'} data-tip-detail={anyFile ? 'Imagem vai como anexo; outro arquivo entra como caminho no texto.' : undefined} onClick={() => filePicker.current?.click()}><Icon name="novaAba" /></button>
                    <input ref={filePicker} type="file" multiple hidden accept={anyFile ? undefined : 'image/*'} onChange={(e) => { const files = [...(e.target.files ?? [])]; e.target.value = ''; void addFiles(files) }} />
                  </div>
                )}
                <TokenBackdrop input={input} text={draft} tokens={attachments.map((a) => imageToken(a.n)).filter((token) => draft.includes(token))} />
                <textarea
                  ref={input}
                  className={cn(attachments.length > 0 && 'with-tokens')}
                  rows={1}
                  value={draft}
                  disabled={dictation.phase === 'transcribing'}
                  placeholder={dictation.phase === 'transcribing' ? 'Transcrevendo o áudio…' : status === 'starting' && !session.stale ? `Abrindo o ${agentName}…` : compact ? 'Mensagem…' : `Mensagem para o ${agentName}`}
                  onChange={(e) => {
                    const repaired = repairTokenEdit(draft, e.target.value)
                    const value = repaired?.value ?? e.target.value
                    setDraft(value)
                    if (repaired) {
                      const el = e.target
                      requestAnimationFrame(() => el.setSelectionRange(repaired.caret, repaired.caret))
                    }
                    // Etiqueta apagada (ou recortada) tira a imagem da mensagem.
                    if (attachments.some((a) => !value.includes(imageToken(a.n)))) {
                      const kept = attachments.filter((a) => value.includes(imageToken(a.n)))
                      setAttachments(kept)
                      // Sem imagem no campo, a próxima volta a ser a 1.
                      if (kept.length === 0) imageCount.current = 0
                    }
                    setSlashClosed(false)
                    setSlashIndex(0)
                  }}
                  onPaste={(e) => void paste(e)}
                  onKeyDown={(e) => {
                    if (slash.length > 0 && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
                      e.preventDefault()
                      setSlashIndex((i) => (e.key === 'ArrowDown' ? Math.min(slash.length - 1, i + 1) : Math.max(0, i - 1)))
                    } else if (slash.length > 0 && e.key === 'Escape') {
                      e.preventDefault()
                      setSlashClosed(true)
                    } else if (slash.length > 0 && (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey))) {
                      e.preventDefault()
                      pickSlash(slash[Math.min(slashIndex, slash.length - 1)]!.name)
                    } else if (shortcut(e)) {
                      return
                    } else if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                      e.preventDefault()
                      send()
                    } else if (e.key === 'Escape' && working) {
                      e.preventDefault()
                      interrupt()
                    }
                  }}
                />
                <div className="kchat-input-btns">
                  {recording}
                  {dictation.available && (
                    dictation.phase === 'transcribing'
                      ? <button type="button" className="kchat-icon-btn busy" aria-label="Cancelar transcrição" data-tip="Transcrevendo…" data-tip-detail="Clique para cancelar." onClick={dictation.cancelTranscription}><span className="kchat-spinner" /></button>
                      : dictation.phase === 'recording'
                        ? <button type="button" className="kchat-icon-btn mic-on" aria-label="Parar e transcrever" data-tip="Parar e transcrever" onClick={() => dictation.stop(true)}><Icon name="microfone" className="mic-idle" /><Icon name="ok" className="mic-done" /></button>
                        : dictation.saved
                          ? <span className="kchat-saved" role="status">Áudio guardado<button type="button" className="kchat-icon-btn rec-cancel" aria-label="Descartar o áudio guardado" data-tip="Descartar o áudio guardado" onClick={dictation.discardSaved}><Icon name="fechar" /></button><button type="button" className="kchat-icon-btn mic-on" aria-label="Transcrever o áudio guardado" data-tip="Transcrever o áudio guardado" onClick={dictation.transcribeSaved}><Icon name="ok" /></button></span>
                          : <button type="button" className="kchat-icon-btn" aria-label="Ditar" data-tip="Ditar" onClick={dictation.start}><Icon name="microfone" /></button>
                  )}
                  {working && !canSend && dictation.phase === 'idle'
                    ? <button type="button" className="kchat-send stop" aria-label="Interromper" data-tip="Interromper" data-tip-shortcut="Esc" onClick={interrupt}><Icon name="parar" /></button>
                    : <>
                      <button type="button" className="kchat-send" aria-label="Enviar" data-tip="Enviar" data-tip-detail={working ? 'Entra na fila do agente, como se você digitasse no terminal.' : undefined} data-tip-shortcut="Enter" disabled={!canSend} onClick={() => send()}><Icon name="setaCima" /></button>
                    </>}
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  )
}
