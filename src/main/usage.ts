import { open, readdir, readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import { formatResetAt, windowLabel } from '../shared/usage-format'
import type { AgentUsage, UsageWindow } from '../shared/usage-types'
import { readOpencodeTable } from './opencode'

const MINUTE = 60_000
const WEEK_MS = 7 * 24 * 60 * MINUTE
// A API de uso do Codex (a do /status dele) aguenta consulta frequente; a do Claude devolve 429 se consultada demais.
export const CODEX_MIN_INTERVAL_MS = MINUTE
export const CLAUDE_MIN_INTERVAL_MS = 5 * MINUTE
// Sem histórico de 429 do opencode.ai: um meio-termo até ele mostrar o limite dele.
export const OPENCODE_MIN_INTERVAL_MS = 2 * MINUTE
// O próprio agy recarrega a cota a cada poucos minutos; consultar mais que ele não traz dado novo.
export const ANTIGRAVITY_MIN_INTERVAL_MS = 2 * MINUTE
export const BACKOFF_START_MS = 10 * MINUTE
export const BACKOFF_MAX_MS = 60 * MINUTE

// Janela passada: o limite já zerou e a próxima só começa no próximo uso, então não há hora de reset a mostrar.
function normalizeWindow(
  label: string,
  usedPercent: number,
  resetsAt: number | null,
  windowMinutes: number | null,
  now: number
): UsageWindow {
  const expired = resetsAt !== null && resetsAt <= now
  return {
    label,
    usedPercent: expired ? 0 : Math.min(100, Math.max(0, usedPercent)),
    resetsAt: expired ? null : resetsAt,
    windowMinutes
  }
}

// ───────────────────────────── Codex ─────────────────────────────

const CodexWindowSchema = z.object({
  used_percent: z.number(),
  window_minutes: z.number().int().positive().nullish(),
  resets_at: z.number().nullish(),
  resets_in_seconds: z.number().nullish()
})

const CodexRateLimitsSchema = z.object({
  limit_id: z.string().nullish(),
  limit_name: z.string().nullish(),
  primary: CodexWindowSchema.nullish(),
  secondary: CodexWindowSchema.nullish()
})

const TokenCountEventSchema = z.object({
  timestamp: z.string().refine((t) => Number.isFinite(Date.parse(t))),
  payload: z.object({ type: z.literal('token_count'), rate_limits: CodexRateLimitsSchema.nullish() })
})

type CodexWindow = z.infer<typeof CodexWindowSchema>

export interface CodexSnapshot {
  at: number
  limitId: string
  limitName: string | null
  primary: CodexWindow | null
  secondary: CodexWindow | null
}

export interface CodexParse {
  snapshots: CodexSnapshot[]
  unrecognized: number
}

/** Extrai os eventos token_count com rate_limits de um trecho de rollout-*.jsonl (linhas cortadas são ignoradas). */
export function parseCodexRateLimits(text: string): CodexParse {
  const snapshots: CodexSnapshot[] = []
  let unrecognized = 0
  for (const line of text.split('\n')) {
    if (!line.includes('"token_count"')) continue
    let raw: unknown
    try {
      raw = JSON.parse(line)
    } catch {
      continue
    }
    const payloadType = (raw as { payload?: { type?: unknown } } | null)?.payload?.type
    if (payloadType !== 'token_count') continue
    const parsed = TokenCountEventSchema.safeParse(raw)
    if (!parsed.success) {
      unrecognized++
      continue
    }
    const limits = parsed.data.payload.rate_limits
    if (!limits) continue
    snapshots.push({
      at: Date.parse(parsed.data.timestamp),
      limitId: limits.limit_id ?? 'codex',
      limitName: limits.limit_name ?? null,
      primary: limits.primary ?? null,
      secondary: limits.secondary ?? null
    })
  }
  return { snapshots, unrecognized }
}

/** Cada token_count traz um único limit_id (o geral ou o de um modelo); guarda o mais recente de cada. */
export function latestByLimit(snapshots: CodexSnapshot[]): CodexSnapshot[] {
  const latest = new Map<string, CodexSnapshot>()
  for (const s of snapshots) {
    const current = latest.get(s.limitId)
    if (!current || s.at > current.at) latest.set(s.limitId, s)
  }
  return [...latest.values()]
}

export function codexWindows(snapshots: CodexSnapshot[], now: number): UsageWindow[] {
  // O limite geral (sem nome) vem primeiro; os de modelo depois, em ordem alfabética.
  const ordered = latestByLimit(snapshots).sort((a, b) => (a.limitName ?? '').localeCompare(b.limitName ?? ''))
  const windows: UsageWindow[] = []
  for (const s of ordered) {
    for (const w of [s.primary, s.secondary]) {
      if (!w) continue
      const minutes = w.window_minutes ?? null
      const resetsAt =
        w.resets_at != null ? w.resets_at * 1000 : w.resets_in_seconds != null ? s.at + w.resets_in_seconds * 1000 : null
      const base = windowLabel(minutes)
      windows.push(normalizeWindow(s.limitName ? `${base} · ${s.limitName}` : base, w.used_percent, resetsAt, minutes, now))
    }
  }
  return windows
}

const CODEX_TAIL_BYTES = 256 * 1024
const CODEX_TAIL_MAX_BYTES = 4 * 1024 * 1024
const CODEX_MAX_DAY_DIRS = 30
const CODEX_MAX_FILES = 50

async function readTail(file: string, bytes: number): Promise<{ text: string; whole: boolean }> {
  const handle = await open(file, 'r')
  try {
    const { size } = await handle.stat()
    const length = Math.min(bytes, size)
    const buffer = Buffer.alloc(length)
    await handle.read(buffer, 0, length, size - length)
    return { text: buffer.toString('utf8'), whole: length === size }
  } finally {
    await handle.close()
  }
}

// O fim do arquivo quase sempre tem um token_count; só cresce a janela se um bloco grande (saída de ferramenta) o empurrou.
async function codexFileSnapshots(file: string): Promise<CodexParse> {
  for (let bytes = CODEX_TAIL_BYTES; ; bytes *= 4) {
    const { text, whole } = await readTail(file, bytes)
    const parsed = parseCodexRateLimits(text)
    if (parsed.snapshots.length > 0 || parsed.unrecognized > 0 || whole || bytes >= CODEX_TAIL_MAX_BYTES) {
      return { snapshots: latestByLimit(parsed.snapshots), unrecognized: parsed.unrecognized }
    }
  }
}

const descendingDirs = async (dir: string): Promise<string[]> => {
  try {
    const entries = await readdir(dir, { withFileTypes: true })
    return entries
      .filter((e) => e.isDirectory())
      .map((e) => e.name)
      .sort()
      .reverse()
  } catch {
    return []
  }
}

// A pasta YYYY/MM/DD é o dia em que a sessão começou; uma sessão longa segue escrevendo dias depois, por isso a
// ordem final é pelo mtime e não pelo nome.
async function recentRollouts(codexRoot: string, now: number): Promise<{ path: string; mtimeMs: number; size: number }[]> {
  const sessions = join(codexRoot, 'sessions')
  const dayDirs: string[] = []
  outer: for (const year of await descendingDirs(sessions)) {
    for (const month of await descendingDirs(join(sessions, year))) {
      for (const day of await descendingDirs(join(sessions, year, month))) {
        dayDirs.push(join(sessions, year, month, day))
        if (dayDirs.length >= CODEX_MAX_DAY_DIRS) break outer
      }
    }
  }
  const files: { path: string; mtimeMs: number; size: number }[] = []
  for (const dir of dayDirs) {
    let names: string[]
    try {
      names = await readdir(dir)
    } catch {
      continue
    }
    for (const name of names) {
      if (!name.startsWith('rollout-') || !name.endsWith('.jsonl')) continue
      try {
        const s = await stat(join(dir, name))
        files.push({ path: join(dir, name), mtimeMs: s.mtimeMs, size: s.size })
      } catch {
        // arquivo removido entre o readdir e o stat
      }
    }
  }
  files.sort((a, b) => b.mtimeMs - a.mtimeMs)
  // Nenhuma janela do Codex passa de uma semana: arquivo parado há mais que isso não tem limite vigente.
  const active = files.filter((f) => now - f.mtimeMs <= WEEK_MS)
  return (active.length > 0 ? active : files.slice(0, 1)).slice(0, CODEX_MAX_FILES)
}

const codexFileCache = new Map<string, { mtimeMs: number; size: number; parse: CodexParse }>()

// Reserva quando a API não responde ou não há login do ChatGPT: o último token_count que o próprio Codex gravou.
// Só muda quando o Codex é usado.
export async function readCodexLocalUsage(codexRoot: string, now = Date.now()): Promise<AgentUsage | null> {
  const files = await recentRollouts(codexRoot, now)
  if (files.length === 0) return null
  const snapshots: CodexSnapshot[] = []
  let unrecognized = 0
  for (const f of files) {
    let cached = codexFileCache.get(f.path)
    if (!cached || cached.mtimeMs !== f.mtimeMs || cached.size !== f.size) {
      try {
        cached = { mtimeMs: f.mtimeMs, size: f.size, parse: await codexFileSnapshots(f.path) }
        codexFileCache.set(f.path, cached)
      } catch {
        continue
      }
    }
    snapshots.push(...cached.parse.snapshots)
    unrecognized += cached.parse.unrecognized
  }
  const source = 'Codex local (~/.codex/sessions)'
  if (snapshots.length === 0) {
    if (unrecognized === 0) return null
    return {
      agent: 'codex',
      windows: [],
      updatedAt: now,
      source,
      error: `Formato de rate_limits do Codex não reconhecido (${unrecognized} evento${unrecognized > 1 ? 's' : ''})`
    }
  }
  return {
    agent: 'codex',
    windows: codexWindows(snapshots, now),
    updatedAt: Math.max(...snapshots.map((s) => s.at)),
    source
  }
}

// Único destino do token do login do ChatGPT que o Codex guarda. Mesmo endpoint que o Codex consulta no /status.
export const CODEX_USAGE_URL = 'https://chatgpt.com/backend-api/wham/usage'
const CODEX_API_SOURCE = 'chatgpt.com/backend-api/wham/usage'
const USAGE_TIMEOUT_MS = 10_000

const CodexAuthSchema = z.object({
  auth_mode: z.string().nullish(),
  tokens: z
    .object({ access_token: z.string().min(1), account_id: z.string().min(1).nullish(), id_token: z.string().nullish() })
    .nullish()
})

// O e-mail vem do id_token (JWT) que o próprio agente guardou; só para mostrar, então a assinatura não é conferida.
function jwtEmail(idToken: string | null | undefined): string | null {
  const payload = idToken?.split('.')[1]
  if (!payload) return null
  try {
    const email: unknown = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'))?.email
    return typeof email === 'string' && email.includes('@') ? email : null
  } catch {
    return null
  }
}

const CodexApiWindowSchema = z.object({
  used_percent: z.number(),
  limit_window_seconds: z.number().positive().nullish(),
  reset_after_seconds: z.number().nullish(),
  reset_at: z.number().nullish()
})

const CodexApiLimitSchema = z.object({
  primary_window: CodexApiWindowSchema.nullish(),
  secondary_window: CodexApiWindowSchema.nullish()
})

const CodexApiUsageSchema = z.object({
  rate_limit: CodexApiLimitSchema.nullish(),
  additional_rate_limits: z.array(z.unknown()).nullish()
})

const CodexApiAdditionalSchema = z.object({ limit_name: z.string().nullish(), rate_limit: CodexApiLimitSchema.nullish() })

/** Converte a resposta de /wham/usage; lança UsageFormatError se ela não tiver o formato esperado. */
export function parseCodexApiUsage(json: unknown, now: number): UsageWindow[] {
  const parsed = CodexApiUsageSchema.safeParse(json)
  if (!parsed.success) throw new UsageFormatError('Resposta de uso do Codex em formato desconhecido')
  const windows: UsageWindow[] = []
  const add = (limit: z.infer<typeof CodexApiLimitSchema> | null | undefined, name: string | null): void => {
    for (const w of [limit?.primary_window, limit?.secondary_window]) {
      if (!w) continue
      const minutes = w.limit_window_seconds != null ? Math.round(w.limit_window_seconds / 60) : null
      const resetsAt =
        w.reset_at != null ? w.reset_at * 1000 : w.reset_after_seconds != null ? now + w.reset_after_seconds * 1000 : null
      const base = windowLabel(minutes)
      windows.push(normalizeWindow(name ? `${base} · ${name}` : base, w.used_percent, resetsAt, minutes, now))
    }
  }
  add(parsed.data.rate_limit, null)
  // O limite geral vem primeiro; os de modelo depois, em ordem alfabética, como no rollout.
  const extras = (parsed.data.additional_rate_limits ?? [])
    .map((item) => CodexApiAdditionalSchema.safeParse(item))
    .flatMap((r) => (r.success ? [r.data] : []))
    .sort((a, b) => (a.limit_name ?? '').localeCompare(b.limit_name ?? ''))
  for (const extra of extras) add(extra.rate_limit, extra.limit_name?.trim() || null)
  return windows
}

/**
 * Única função que envia o token do Codex para a rede: GET em CODEX_USAGE_URL com `Authorization: Bearer`.
 * `redirect: 'error'` impede que um redirecionamento leve o token a outro host.
 */
export async function fetchCodexUsageJson(
  accessToken: string,
  accountId: string | null,
  fetchImpl: typeof fetch = fetch
): Promise<unknown> {
  const headers: Record<string, string> = { Authorization: `Bearer ${accessToken}`, Accept: 'application/json' }
  if (accountId) headers['ChatGPT-Account-Id'] = accountId
  const res = await fetchImpl(CODEX_USAGE_URL, {
    method: 'GET',
    headers,
    redirect: 'error',
    signal: AbortSignal.timeout(USAGE_TIMEOUT_MS)
  })
  if (!res.ok) throw new UsageHttpError(res.status, parseRetryAfter(res.headers.get('retry-after'), Date.now()))
  return await res.json()
}

function codexErrorMessage(err: unknown): string {
  if (err instanceof UsageFormatError) return err.message
  if (err instanceof UsageHttpError) {
    if (err.status === 401 || err.status === 403) return `Login do Codex recusado (HTTP ${err.status}); abra o Codex para renovar`
    if (err.status === 429) return 'chatgpt.com limitou as consultas de uso (HTTP 429)'
    return `chatgpt.com respondeu HTTP ${err.status}`
  }
  // Só o nome do erro: a mensagem de falhas de rede não é nossa e não vale arriscar que carregue cabeçalhos.
  const name = err instanceof Error ? err.name : 'erro'
  return `Sem resposta de chatgpt.com (${name})`
}

// Login por chave de API não tem limite de plano para consultar: fica só o que os rollouts mostram.
async function readCodexAuth(
  codexRoot: string
): Promise<{ accessToken: string; accountId: string | null; email: string | null } | null> {
  let raw: string
  try {
    raw = await readFile(join(codexRoot, 'auth.json'), 'utf8')
  } catch {
    return null
  }
  try {
    const parsed = CodexAuthSchema.safeParse(JSON.parse(raw))
    if (!parsed.success || !parsed.data.tokens) return null
    if (parsed.data.auth_mode && parsed.data.auth_mode !== 'chatgpt') return null
    return {
      accessToken: parsed.data.tokens.access_token,
      accountId: parsed.data.tokens.account_id ?? null,
      email: jwtEmail(parsed.data.tokens.id_token)
    }
  } catch {
    return null
  }
}

/**
 * Uso atual do Codex pela mesma API do /status dele, sem depender de o Codex ter sido usado. Sem login do ChatGPT
 * ou com a API falhando, mostra o último uso gravado nos rollouts, com o motivo. Não renovamos o token: o refresh
 * trocaria o refresh_token e deixaria o Codex com um login revogado.
 */
export async function readCodexUsage(
  codexRoot: string,
  now = Date.now(),
  deps: { fetch?: typeof fetch } = {}
): Promise<UsageRead | null> {
  const auth = await readCodexAuth(codexRoot)
  if (!auth) return readCodexLocalUsage(codexRoot, now)
  try {
    const json = await fetchCodexUsageJson(auth.accessToken, auth.accountId, deps.fetch)
    const account = auth.email ? { account: auth.email } : {}
    return { agent: 'codex', windows: parseCodexApiUsage(json, now), updatedAt: now, source: CODEX_API_SOURCE, ...account }
  } catch (err) {
    const reason = codexErrorMessage(err)
    const local = await readCodexLocalUsage(codexRoot, now)
    const failed: UsageRead =
      local && local.windows.length > 0
        ? { ...local, error: `${reason}; mostrando o último uso gravado pelo Codex` }
        : { agent: 'codex', windows: [], updatedAt: now, source: CODEX_API_SOURCE, error: reason }
    if (auth.email) failed.account = auth.email
    if (err instanceof UsageHttpError && err.status === 429) failed.rateLimited = { retryAfterMs: err.retryAfterMs }
    return failed
  }
}

// ───────────────────────────── Claude ─────────────────────────────

// Único destino do token OAuth do usuário. Mesmo endpoint que o Claude Code consulta para o /usage.
export const CLAUDE_USAGE_URL = 'https://api.anthropic.com/api/oauth/usage'

const CredentialsSchema = z.object({
  claudeAiOauth: z.object({ accessToken: z.string().min(1), expiresAt: z.number().nullish() })
})

const ResetSchema = z.union([z.string(), z.number()]).nullish()

const ClaudeLimitSchema = z.object({
  kind: z.string(),
  percent: z.number(),
  resets_at: ResetSchema,
  scope: z.object({ model: z.object({ display_name: z.string().nullish() }).nullish() }).nullish()
})

const ClaudeLegacyWindowSchema = z.object({ utilization: z.number(), resets_at: ResetSchema })

const ClaudeUsageSchema = z.object({
  limits: z.array(z.unknown()).nullish(),
  five_hour: ClaudeLegacyWindowSchema.nullish(),
  seven_day: ClaudeLegacyWindowSchema.nullish(),
  seven_day_opus: ClaudeLegacyWindowSchema.nullish(),
  seven_day_sonnet: ClaudeLegacyWindowSchema.nullish()
})

function epochMs(value: string | number | null | undefined): number | null {
  if (value == null) return null
  if (typeof value === 'number') return Number.isFinite(value) ? (value < 1e11 ? value * 1000 : value) : null
  const ms = Date.parse(value)
  return Number.isFinite(ms) ? ms : null
}

export class UsageFormatError extends Error {}

/** Converte a resposta de /api/oauth/usage; lança UsageFormatError se nada nela for reconhecível. */
export function parseClaudeUsage(json: unknown, now: number): UsageWindow[] {
  const parsed = ClaudeUsageSchema.safeParse(json)
  if (!parsed.success) throw new UsageFormatError('Resposta de uso do Claude em formato desconhecido')
  const data = parsed.data

  const windows: UsageWindow[] = []
  for (const item of data.limits ?? []) {
    const limit = ClaudeLimitSchema.safeParse(item)
    if (!limit.success) {
      // Sem a janela de 5 h lida, a conta seria marcada como plano sem 5 h; melhor recusar a resposta inteira.
      if (typeof item === 'object' && item !== null && (item as { kind?: unknown }).kind === 'session') {
        throw new UsageFormatError('Janela de 5 h da resposta de uso do Claude em formato desconhecido')
      }
      continue
    }
    const { kind, percent, resets_at, scope } = limit.data
    const resetsAt = epochMs(resets_at)
    if (kind === 'session') windows.push(normalizeWindow('5 h', percent, resetsAt, 300, now))
    else if (kind === 'weekly_all') windows.push(normalizeWindow('Semanal', percent, resetsAt, 10080, now))
    else if (kind === 'weekly_scoped') {
      const model = scope?.model?.display_name?.trim()
      windows.push(normalizeWindow(model ? `Semanal · ${model}` : 'Semanal (escopo)', percent, resetsAt, 10080, now))
    } else windows.push(normalizeWindow(kind, percent, resetsAt, null, now))
  }
  if (windows.length > 0) return windows

  // Formato anterior ao array `limits`, que a API ainda devolve em paralelo.
  const legacy: [string, number, z.infer<typeof ClaudeLegacyWindowSchema> | null | undefined][] = [
    ['5 h', 300, data.five_hour],
    ['Semanal', 10080, data.seven_day],
    ['Semanal · Opus', 10080, data.seven_day_opus],
    ['Semanal · Sonnet', 10080, data.seven_day_sonnet]
  ]
  for (const [label, minutes, w] of legacy) {
    if (w) windows.push(normalizeWindow(label, w.utilization, epochMs(w.resets_at), minutes, now))
  }
  if (windows.length === 0) throw new UsageFormatError('Resposta de uso do Claude sem nenhuma janela reconhecível')
  return windows
}

export class UsageHttpError extends Error {
  constructor(
    readonly status: number,
    readonly retryAfterMs: number | null = null
  ) {
    super(`HTTP ${status}`)
  }
}

/** Retry-After em segundos ou como data HTTP; null se ausente ou ilegível. */
export function parseRetryAfter(header: string | null, now: number): number | null {
  if (!header) return null
  const seconds = Number(header)
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000)
  const at = Date.parse(header)
  return Number.isFinite(at) ? Math.max(0, at - now) : null
}

/**
 * Única função que envia o token OAuth para a rede: GET em CLAUDE_USAGE_URL com `Authorization: Bearer`.
 * `redirect: 'error'` impede que um redirecionamento leve o token a outro host.
 */
export async function fetchClaudeUsageJson(accessToken: string, fetchImpl: typeof fetch = fetch): Promise<unknown> {
  const res = await fetchImpl(CLAUDE_USAGE_URL, {
    method: 'GET',
    headers: { Authorization: `Bearer ${accessToken}`, 'anthropic-beta': 'oauth-2025-04-20', Accept: 'application/json' },
    redirect: 'error',
    signal: AbortSignal.timeout(USAGE_TIMEOUT_MS)
  })
  if (!res.ok) throw new UsageHttpError(res.status, parseRetryAfter(res.headers.get('retry-after'), Date.now()))
  return await res.json()
}

function claudeErrorMessage(err: unknown): string {
  if (err instanceof UsageFormatError) return err.message
  if (err instanceof UsageHttpError) {
    if (err.status === 401)
      return 'Consulta de uso do Claude não autorizada (HTTP 401); o Claude Code precisa renovar o token'
    if (err.status === 403) return 'Consulta de uso do Claude recusada (HTTP 403)'
    if (err.status === 429) return 'Consultas de uso do Claude temporariamente limitadas (HTTP 429)'
    return `api.anthropic.com respondeu HTTP ${err.status}`
  }
  // Só o nome do erro: a mensagem de falhas de rede não é nossa e não vale arriscar que carregue cabeçalhos.
  const name = err instanceof Error ? err.name : 'erro'
  return `Sem resposta de api.anthropic.com (${name})`
}

export interface ClaudeDeps {
  fetch?: typeof fetch
  now?: number
  // O token vai junto só para o main saber de qual conta é a leitura; nunca sai do processo.
  onUsage?(accessToken: string, windows: UsageWindow[]): void
}

// Só circula no main: o leitor usa para decidir quando tentar de novo e tira antes de mandar à interface.
export interface UsageRead extends AgentUsage {
  rateLimited?: { retryAfterMs: number | null }
  credentialsExpired?: true
  // A fonte local não respondeu agora (banco travado): fica o que já estava na tela, sem gastar o intervalo.
  unreadable?: true
}

/** null quando não há login OAuth do Claude Code nesta máquina (sem .credentials.json). */
export async function readClaudeUsage(claudeRoot: string, deps: ClaudeDeps = {}): Promise<UsageRead | null> {
  const now = deps.now ?? Date.now()
  const source = 'api.anthropic.com/api/oauth/usage'
  const fail = (error: string): AgentUsage => ({ agent: 'claude', windows: [], updatedAt: now, source, error })

  let rawCredentials: string
  try {
    rawCredentials = await readFile(join(claudeRoot, '.credentials.json'), 'utf8')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null
    return fail('Não foi possível ler as credenciais do Claude Code')
  }
  let credentials: z.infer<typeof CredentialsSchema>['claudeAiOauth']
  try {
    const parsed = CredentialsSchema.safeParse(JSON.parse(rawCredentials))
    if (!parsed.success) return null
    credentials = parsed.data.claudeAiOauth
  } catch {
    return fail('Credenciais do Claude Code em formato desconhecido')
  }
  // Não renovamos o token: o refresh troca o refresh_token e deixaria o Claude Code com um token revogado.
  if (credentials.expiresAt != null && credentials.expiresAt <= now) {
    return {
      ...fail('Uso indisponível: o token de consulta venceu; aguardando renovação pelo Claude Code'),
      credentialsExpired: true
    }
  }

  try {
    const json = await fetchClaudeUsageJson(credentials.accessToken, deps.fetch)
    const windows = parseClaudeUsage(json, now)
    deps.onUsage?.(credentials.accessToken, windows)
    return { agent: 'claude', windows, updatedAt: now, source }
  } catch (err) {
    const failed: UsageRead = fail(claudeErrorMessage(err))
    if (err instanceof UsageHttpError && err.status === 429) failed.rateLimited = { retryAfterMs: err.retryAfterMs }
    return failed
  }
}

export interface StoredClaudeSource {
  accessTokens(): Promise<{ id: string; accessToken: string }[]>
  onUsage(accessToken: string, windows: UsageWindow[]): void
}

// Uma consulta por conta a cada CLAUDE_MIN_INTERVAL_MS. Um 429 para a rodada das guardadas; a seguinte começa pela
// conta tentada há mais tempo.
export function createStoredClaudeReader(
  source: StoredClaudeSource,
  deps: { fetch?: typeof fetch; now?: () => number } = {}
): { refresh(): Promise<void> } {
  const now = deps.now ?? Date.now
  const lastAttempt = new Map<string, number>()
  let blockedUntil = 0
  let failures = 0
  let running: Promise<void> | null = null

  const round = async (): Promise<void> => {
    if (now() < blockedUntil) return
    const accounts = (await source.accessTokens()).sort((x, y) => (lastAttempt.get(x.id) ?? 0) - (lastAttempt.get(y.id) ?? 0))
    for (const account of accounts) {
      const at = now()
      const last = lastAttempt.get(account.id)
      if (last !== undefined && at < last + CLAUDE_MIN_INTERVAL_MS) continue
      lastAttempt.set(account.id, at)
      try {
        const json = await fetchClaudeUsageJson(account.accessToken, deps.fetch)
        source.onUsage(account.accessToken, parseClaudeUsage(json, at))
        failures = 0
      } catch (err) {
        if (!(err instanceof UsageHttpError) || err.status !== 429) continue
        failures += 1
        blockedUntil = now() + backoffMs(failures, err.retryAfterMs)
        return
      }
    }
  }

  return {
    refresh() {
      running ??= round().finally(() => {
        running = null
      })
      return running
    }
  }
}

// ───────────────────────────── OpenCode Go ─────────────────────────────

// Único destino da chave do OpenCode Go. É a rota que devolve as janelas da assinatura com a própria chave do plano;
// o console tem outra (/console/api/go/status), mas ela traz dados de cobrança que não precisamos.
export const OPENCODE_USAGE_URL = 'https://opencode.ai/zen/go/v1/usage'
const OPENCODE_SOURCE = 'opencode.ai/zen/go/v1/usage'
const OPENCODE_PROVIDER = 'opencode-go'

const OpencodeWindowSchema = z.object({ percent: z.number(), resetsAt: z.string().nullish() })

const OpencodeUsageSchema = z.object({
  usage: z.object({
    rolling: OpencodeWindowSchema.nullish(),
    weekly: OpencodeWindowSchema.nullish(),
    monthly: OpencodeWindowSchema.nullish()
  })
})

/** Converte a resposta de /zen/go/v1/usage; lança UsageFormatError se ela não tiver nenhuma janela reconhecível. */
export function parseOpencodeUsage(json: unknown, now: number): UsageWindow[] {
  const parsed = OpencodeUsageSchema.safeParse(json)
  if (!parsed.success) throw new UsageFormatError('Resposta de uso do OpenCode Go em formato desconhecido')
  const { rolling, weekly, monthly } = parsed.data.usage
  // O mês da assinatura conta da data da compra e muda de tamanho; sem duração fixa, fica sem windowMinutes.
  const known: [string, number | null, z.infer<typeof OpencodeWindowSchema> | null | undefined][] = [
    ['5 h', 300, rolling],
    ['Semanal', 10080, weekly],
    ['Mensal', null, monthly]
  ]
  const windows = known.flatMap(([label, minutes, w]) =>
    w ? [normalizeWindow(label, w.percent, epochMs(w.resetsAt), minutes, now)] : []
  )
  if (windows.length === 0) throw new UsageFormatError('Resposta de uso do OpenCode Go sem nenhuma janela reconhecível')
  return windows
}

const OpencodeKeySchema = z.object({ key: z.string().min(1) })

function opencodeKeyOf(raw: unknown): string | null {
  const parsed = OpencodeKeySchema.safeParse(raw)
  return parsed.success ? parsed.data.key : null
}

export interface OpencodeSource {
  dbFile: string
  dataDir: string
}

interface CredentialRow {
  value: string
  active?: number | null
  time_updated?: number | null
}

// A conectada por último ganha; sem as colunas (esquema mais antigo da tabela), vale a ordem do banco.
const byActiveThenRecent = (a: CredentialRow, b: CredentialRow): number =>
  (b.active === 1 ? 1 : 0) - (a.active === 1 ? 1 : 0) || (b.time_updated ?? 0) - (a.time_updated ?? 0)

/**
 * A chave que o OpenCode guardou ao conectar o plano Go. O OpenCode v2 guarda na tabela `credential` do banco;
 * as versões anteriores, no auth.json da pasta de dados, que segue de reserva. 'unreadable' quando o banco existe
 * mas não deu para ler agora: não é o mesmo que não ter o plano.
 */
export async function readOpencodeKey(source: OpencodeSource): Promise<string | null | 'unreadable'> {
  const table = readOpencodeTable<CredentialRow>(
    source.dbFile,
    'credential',
    'select * from credential where integration_id = ?',
    [OPENCODE_PROVIDER]
  )
  if (table === 'unreadable') return 'unreadable'
  if (table !== 'absent') {
    for (const row of [...table.rows].sort(byActiveThenRecent)) {
      try {
        const key = opencodeKeyOf(JSON.parse(row.value))
        if (key) return key
      } catch {
        // credencial ilegível: tenta a próxima
      }
    }
  }
  try {
    const auth = JSON.parse(await readFile(join(source.dataDir, 'auth.json'), 'utf8')) as Record<string, unknown> | null
    return opencodeKeyOf(auth?.[OPENCODE_PROVIDER])
  } catch {
    return null
  }
}

/**
 * Única função que envia a chave do OpenCode Go para a rede: GET em OPENCODE_USAGE_URL com `Authorization: Bearer`.
 * `redirect: 'error'` impede que um redirecionamento leve a chave a outro host.
 */
export async function fetchOpencodeUsageJson(key: string, fetchImpl: typeof fetch = fetch): Promise<unknown> {
  const res = await fetchImpl(OPENCODE_USAGE_URL, {
    method: 'GET',
    headers: { Authorization: `Bearer ${key}`, Accept: 'application/json' },
    redirect: 'error',
    signal: AbortSignal.timeout(USAGE_TIMEOUT_MS)
  })
  if (!res.ok) throw new UsageHttpError(res.status, parseRetryAfter(res.headers.get('retry-after'), Date.now()))
  try {
    return await res.json()
  } catch {
    // Página de erro de CDN ou proxy chega com 200 e HTML.
    throw new UsageFormatError('Resposta de uso do OpenCode Go não veio em JSON')
  }
}

function opencodeErrorMessage(err: unknown): string {
  if (err instanceof UsageFormatError) return err.message
  if (err instanceof UsageHttpError) {
    if (err.status === 401 || err.status === 403)
      return `Chave do OpenCode Go recusada (HTTP ${err.status}); conecte o plano de novo no OpenCode`
    if (err.status === 429) return 'opencode.ai limitou as consultas de uso (HTTP 429)'
    return `opencode.ai respondeu HTTP ${err.status}`
  }
  // Só o nome do erro: a mensagem de falhas de rede não é nossa e não vale arriscar que carregue cabeçalhos.
  const name = err instanceof Error ? err.name : 'erro'
  return `Sem resposta de opencode.ai (${name})`
}

/** null quando o OpenCode não tem o plano Go conectado nesta máquina: sem chave, nenhuma consulta sai. */
export async function readOpencodeUsage(
  source: OpencodeSource,
  now = Date.now(),
  deps: { fetch?: typeof fetch } = {}
): Promise<UsageRead | null> {
  const key = await readOpencodeKey(source)
  if (!key) return null
  const base = { agent: 'opencode' as const, updatedAt: now, source: OPENCODE_SOURCE, plan: 'Plano Go' }
  if (key === 'unreadable') {
    return { ...base, windows: [], error: 'Banco do OpenCode indisponível agora; mostrando a última leitura', unreadable: true }
  }
  try {
    return { ...base, windows: parseOpencodeUsage(await fetchOpencodeUsageJson(key, deps.fetch), now) }
  } catch (err) {
    const failed: UsageRead = { ...base, windows: [], error: opencodeErrorMessage(err) }
    if (err instanceof UsageHttpError && err.status === 429) failed.rateLimited = { retryAfterMs: err.retryAfterMs }
    return failed
  }
}

// ───────────────────────────── Antigravity (agy) ─────────────────────────────

// Único destino do token do agy. Mesmo endpoint e mesmo host que o /usage do agy consulta.
export const ANTIGRAVITY_USAGE_URL = 'https://daily-cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary'
const ANTIGRAVITY_SOURCE = 'cloudcode-pa.googleapis.com (retrieveUserQuotaSummary)'

export interface AntigravitySource {
  readCredential(): string | null
  version(): Promise<string | null>
  // Contas do agy guardadas no Kora: sem login ativo o bloco continua no popup para escolher uma.
  hasSavedAccounts?(): boolean
}

// O agy 1.5.9 gravava o id_token inteiro; o 1.5.13 grava só o e-mail dele em id_token_email.
const AntigravityCredentialSchema = z.object({
  token: z.object({ access_token: z.string().min(1), expiry: z.string().nullish() }),
  id_token: z.string().nullish(),
  id_token_email: z.string().nullish()
})

/** E-mail da conta dona da credencial do agy; null quando ela não diz. */
export function antigravityCredentialEmail(credential: { id_token?: string | null; id_token_email?: string | null }): string | null {
  const email = credential.id_token_email?.trim()
  if (email && email.includes('@')) return email
  return jwtEmail(credential.id_token)
}

const AntigravityBucketSchema = z.object({
  window: z.string().nullish(),
  // Do oneof `remaining`: ausente quando o bucket é medido em quantidade, não em fração.
  remainingFraction: z.number().nullish(),
  resetTime: z.string().nullish(),
  disabled: z.boolean().nullish()
})

const AntigravityGroupSchema = z.object({ displayName: z.string().nullish(), buckets: z.array(z.unknown()).nullish() })

const AntigravityUsageSchema = z.object({ groups: z.array(z.unknown()) })

function antigravityWindowMinutes(window: string): number | null {
  if (window === 'weekly') return 10080
  if (window === 'daily') return 1440
  const hours = /^(\d+)h$/.exec(window)
  return hours ? Number(hours[1]) * 60 : null
}

const antigravityGroupName = (name: string): string => name.replace(/\s+models?$/i, '').replace(/\band\b/g, 'e').trim()

/** Converte a resposta de retrieveUserQuotaSummary; lança UsageFormatError se nada nela for reconhecível. */
export function parseAntigravityUsage(json: unknown, now: number): UsageWindow[] {
  const parsed = AntigravityUsageSchema.safeParse(json)
  if (!parsed.success) throw new UsageFormatError('Resposta de uso do Antigravity em formato desconhecido')
  const windows: UsageWindow[] = []
  for (const rawGroup of parsed.data.groups) {
    const group = AntigravityGroupSchema.safeParse(rawGroup)
    if (!group.success) continue
    const name = antigravityGroupName(group.data.displayName ?? '')
    const groupWindows: UsageWindow[] = []
    for (const rawBucket of group.data.buckets ?? []) {
      const bucket = AntigravityBucketSchema.safeParse(rawBucket)
      if (!bucket.success || bucket.data.disabled || bucket.data.remainingFraction == null || !bucket.data.window) continue
      const minutes = antigravityWindowMinutes(bucket.data.window)
      const base = minutes === null ? bucket.data.window : windowLabel(minutes)
      const used = (1 - bucket.data.remainingFraction) * 100
      groupWindows.push(normalizeWindow(name ? `${base} · ${name}` : base, used, epochMs(bucket.data.resetTime), minutes, now))
    }
    // Janela curta primeiro, como no Claude e no Codex; a ordem dos grupos é a do agy (Gemini primeiro).
    windows.push(...groupWindows.sort((a, b) => (a.windowMinutes ?? Infinity) - (b.windowMinutes ?? Infinity)))
  }
  if (windows.length === 0) throw new UsageFormatError('Resposta de uso do Antigravity sem nenhuma janela reconhecível')
  return windows
}

/**
 * Única função que envia o token do agy para a rede: POST em ANTIGRAVITY_USAGE_URL com `Authorization: Bearer`.
 * O User-Agent é o do CLI: sem ele o servidor recusa, e com uma versão antiga omite o grupo Gemini.
 * `redirect: 'error'` impede que um redirecionamento leve o token a outro host.
 */
export async function fetchAntigravityUsageJson(accessToken: string, version: string, fetchImpl: typeof fetch = fetch): Promise<unknown> {
  const res = await fetchImpl(ANTIGRAVITY_USAGE_URL, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
      Accept: 'application/json',
      'User-Agent': `antigravity/cli/${version} (aidev_client; os_type=windows; arch=amd64; auth_method=consumer)`
    },
    body: '{}',
    redirect: 'error',
    signal: AbortSignal.timeout(USAGE_TIMEOUT_MS)
  })
  if (!res.ok) throw new UsageHttpError(res.status, parseRetryAfter(res.headers.get('retry-after'), Date.now()))
  try {
    return await res.json()
  } catch {
    throw new UsageFormatError('Resposta de uso do Antigravity não veio em JSON')
  }
}

function antigravityErrorMessage(err: unknown): string {
  if (err instanceof UsageFormatError) return err.message
  if (err instanceof UsageHttpError) {
    if (err.status === 401) return 'Login do Antigravity recusado (HTTP 401); abra o agy para renovar'
    if (err.status === 403) return 'Consulta de uso do Antigravity recusada (HTTP 403)'
    if (err.status === 429) return 'Consultas de uso do Antigravity temporariamente limitadas (HTTP 429)'
    return `cloudcode-pa.googleapis.com respondeu HTTP ${err.status}`
  }
  // Só o nome do erro: a mensagem de falhas de rede não é nossa e não vale arriscar que carregue cabeçalhos.
  const name = err instanceof Error ? err.name : 'erro'
  return `Sem resposta de cloudcode-pa.googleapis.com (${name})`
}

/**
 * null quando o agy não tem login nesta máquina nem contas guardadas no Kora. Não renovamos o token (dura 1 h): só o agy aberto renova, e com ele
 * fechado há mais tempo fica a última leitura com o aviso.
 */
export async function readAntigravityUsage(
  source: AntigravitySource,
  now = Date.now(),
  deps: { fetch?: typeof fetch } = {}
): Promise<UsageRead | null> {
  const fail = (error: string): UsageRead => ({ agent: 'antigravity', windows: [], updatedAt: now, source: ANTIGRAVITY_SOURCE, error })
  const raw = source.readCredential()
  if (raw === null) {
    if (!source.hasSavedAccounts?.()) return null
    return { ...fail('Nenhuma conta ativa no agy; escolha uma das guardadas ou entre pelo agy'), credentialsExpired: true }
  }
  let credential: z.infer<typeof AntigravityCredentialSchema>
  try {
    const parsed = AntigravityCredentialSchema.safeParse(JSON.parse(raw))
    if (!parsed.success) return fail('Login do agy em formato desconhecido')
    credential = parsed.data
  } catch {
    return fail('Login do agy em formato desconhecido')
  }
  const email = antigravityCredentialEmail(credential)
  const account = email ? { account: email } : {}
  // Data zero do Go (ano 1) é token sem validade.
  const expiry = epochMs(credential.token.expiry)
  if (expiry !== null && expiry > 0 && expiry <= now) {
    return { ...fail('Uso indisponível: o login do agy venceu; abra o agy para renovar'), ...account, credentialsExpired: true }
  }
  const version = await source.version()
  if (!version) return { ...fail('Não foi possível saber a versão do agy instalada'), ...account }
  try {
    const windows = parseAntigravityUsage(await fetchAntigravityUsageJson(credential.token.access_token, version, deps.fetch), now)
    return { agent: 'antigravity', windows, updatedAt: now, source: ANTIGRAVITY_SOURCE, ...account }
  } catch (err) {
    const failed: UsageRead = { ...fail(antigravityErrorMessage(err)), ...account }
    if (err instanceof UsageHttpError && err.status === 429) failed.rateLimited = { retryAfterMs: err.retryAfterMs }
    return failed
  }
}

// ───────────────────────────── Leitor com throttle ─────────────────────────────

export interface CachedSlot {
  nextAt: number
  failures: number
  value: AgentUsage | null
}

// Guarda quando cada agente pode ser consultado de novo: reabrir o Kora não vira uma consulta nova.
export interface UsageCache {
  load(): Record<string, CachedSlot>
  save(slots: Record<string, CachedSlot>): void
}

export interface UsageReaderDeps {
  claudeRoot: string
  codexRoot: string
  opencode?: OpencodeSource
  antigravity?: AntigravitySource
  fetch?: typeof fetch
  now?: () => number
  cache?: UsageCache
  timeZone?: string
  onClaudeUsage?: ClaudeDeps['onUsage']
}

interface Slot extends CachedSlot {
  inflight: Promise<AgentUsage | null> | null
}

const INTERVAL: Record<AgentUsage['agent'], number> = {
  claude: CLAUDE_MIN_INTERVAL_MS,
  codex: CODEX_MIN_INTERVAL_MS,
  opencode: OPENCODE_MIN_INTERVAL_MS,
  antigravity: ANTIGRAVITY_MIN_INTERVAL_MS
}

export function backoffMs(failures: number, retryAfterMs: number | null): number {
  const exponential = Math.min(BACKOFF_MAX_MS, BACKOFF_START_MS * 2 ** Math.max(0, failures - 1))
  return retryAfterMs === null ? exponential : Math.min(BACKOFF_MAX_MS, Math.max(retryAfterMs, CLAUDE_MIN_INTERVAL_MS))
}

/**
 * Cada agente é consultado no máximo 1x por intervalo (5 min o Claude, 1 min o Codex, 2 min o OpenCode Go e o Antigravity), por mais que a UI peça,
 * inclusive o botão de atualizar; chamadas simultâneas compartilham a mesma consulta. Depois de um 429 a próxima
 * consulta respeita o Retry-After ou recua de 10 min até 1 h. Token vencido não consome o intervalo de consulta.
 * Se uma consulta falhar, as janelas anteriores
 * continuam visíveis com o erro anexado.
 */
export function createUsageReader(deps: UsageReaderDeps): { read(): Promise<AgentUsage[]>; forget(agent: AgentUsage['agent']): void } {
  const now = deps.now ?? Date.now
  let slots: Map<string, Slot> | null = null
  // Consulta que estava no ar quando o login trocou é da conta anterior: chega, mas não vai para o cache.
  const epochs: Record<AgentUsage['agent'], number> = { claude: 0, codex: 0, opencode: 0, antigravity: 0 }
  const loaded = (): Map<string, Slot> => {
    if (slots) return slots
    slots = new Map()
    try {
      for (const [key, slot] of Object.entries(deps.cache?.load() ?? {})) slots.set(key, { ...slot, inflight: null })
    } catch {
      // Cache ilegível: começa do zero, o intervalo mínimo continua valendo daqui em diante.
    }
    return slots
  }
  const persist = (): void => {
    try {
      deps.cache?.save(Object.fromEntries([...loaded()].map(([k, { nextAt, failures, value }]) => [k, { nextAt, failures, value }])))
    } catch {
      // Sem cache em disco o limite vale só enquanto o processo roda.
    }
  }

  // O botão de atualizar não fura o intervalo: a interface mostra quando sai a próxima consulta de verdade.
  const withNextCheck = (value: AgentUsage | null, nextAt: number): AgentUsage | null =>
    value && { ...value, nextCheckAt: nextAt }

  const throttled = (key: AgentUsage['agent'], load: () => Promise<UsageRead | null>): Promise<AgentUsage | null> => {
    const map = loaded()
    const slot = map.get(key)
    if (slot?.inflight) return slot.inflight
    if (slot && now() < slot.nextAt) return Promise.resolve(withNextCheck(slot.value, slot.nextAt))
    const previous = slot?.value ?? null
    const epoch = epochs[key]
    const inflight = load()
      .catch((err: unknown): UsageRead | null => ({
        agent: key,
        windows: [],
        updatedAt: now(),
        source: key,
        error: `Falha ao ler o uso (${err instanceof Error ? err.name : 'erro'})`
      }))
      .then((result) => {
        const at = now()
        const { rateLimited, credentialsExpired, unreadable, ...next } = result ?? ({} as UsageRead)
        const failures = rateLimited ? (slot?.failures ?? 0) + 1 : 0
        const nextAt =
          credentialsExpired || unreadable ? at : at + (rateLimited ? backoffMs(failures, rateLimited.retryAfterMs) : INTERVAL[key])
        let value: AgentUsage | null = result === null ? null : next
        // Sem leitura anterior, nada aparece: quem não tem o plano não deve ver o OpenCode por causa de um banco travado.
        if (unreadable) value = previous && previous.windows.length > 0 ? { ...previous, error: next.error } : previous
        if (value && rateLimited) value = { ...value, error: `${value.error}; nova consulta ${formatResetAt(nextAt, at, deps.timeZone)}` }
        if (value?.error && value.windows.length === 0 && previous && previous.windows.length > 0) {
          value = { ...previous, error: value.error }
        }
        if (epoch !== epochs[key]) return withNextCheck(value, nextAt)
        map.set(key, { nextAt, failures, value, inflight: null })
        persist()
        return withNextCheck(value, nextAt)
      })
    map.set(key, { nextAt: slot?.nextAt ?? 0, failures: slot?.failures ?? 0, value: previous, inflight })
    return inflight
  }

  return {
    async read() {
      const results = await Promise.all([
        throttled('claude', () => readClaudeUsage(deps.claudeRoot, { fetch: deps.fetch, now: now(), onUsage: deps.onClaudeUsage })),
        throttled('codex', () => readCodexUsage(deps.codexRoot, now(), { fetch: deps.fetch })),
        throttled('opencode', async () => (deps.opencode ? readOpencodeUsage(deps.opencode, now(), { fetch: deps.fetch }) : null)),
        throttled('antigravity', async () =>
          deps.antigravity ? readAntigravityUsage(deps.antigravity, now(), { fetch: deps.fetch }) : null
        )
      ])
      return results.filter((r): r is AgentUsage => r !== null)
    },
    // O login trocou de conta: o intervalo mínimo e as janelas guardadas eram da conta anterior.
    forget(agent) {
      epochs[agent]++
      loaded().delete(agent)
      persist()
    }
  }
}
