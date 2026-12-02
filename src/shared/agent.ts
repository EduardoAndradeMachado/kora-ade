import { z } from 'zod'

// Claude e agy usam UUID v4 e o Codex UUID v7; todos cabem no formato canônico.
export const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
// O OpenCode usa IDs próprios (ses_...). A CLI aceita retomar ou criar uma conversa com o ID informado;
// restringimos ao alfabeto seguro porque ele vai direto na linha de comando.
export const OPENCODE_SESSION_ID = /^ses[0-9a-z_-]{1,128}$/i

export const AgentKindSchema = z.enum(['claude', 'codex', 'opencode', 'antigravity'])
export type AgentKind = z.infer<typeof AgentKindSchema>

export function validSessionId(kind: AgentKind, sessionId: string): boolean {
  return kind === 'opencode' ? OPENCODE_SESSION_ID.test(sessionId) : SESSION_ID.test(sessionId)
}

const agentFields = {
  kind: AgentKindSchema,
  sessionId: z.string().min(1).max(160)
}

function checkSessionId(value: { kind: AgentKind; sessionId: string }, ctx: z.RefinementCtx): void {
  if (!validSessionId(value.kind, value.sessionId)) {
    ctx.addIssue({ code: 'custom', path: ['sessionId'], message: `ID de sessão inválido para ${value.kind}` })
  }
}

export const AgentRefSchema = z.object(agentFields).superRefine(checkSessionId)
export type AgentRef = z.infer<typeof AgentRefSchema>

// name é o nome atual da sessão no Claude; derivedName, o que ele deu ao abrir, quando ela foi renomeada depois.
export const AgentSessionSchema = z
  .object({ ...agentFields, name: z.string().optional(), derivedName: z.string().optional() })
  .superRefine(checkSessionId)
export type AgentSession = z.infer<typeof AgentSessionSchema>

// Estado do agente rodando na aba: trabalhando (respondendo) ou esperando você (parado no prompt ou pedindo permissão).
export type AgentActivity = 'working' | 'waiting'

// Modelo, esforço e modo que o chat do PC usava, para o TUI retomar igual: o Claude retoma com o modelo da sessão,
// mas com o esforço padrão da máquina. Vão na linha de comando, então só o alfabeto de ids.
// mode é o modo do Claude; bypass é o do agy (--dangerously-skip-permissions) e do OpenCode (--auto).
const FLAG = z.string().regex(/^[\w.:[\]-]{1,80}$/)
export const HandoffFlagsSchema = z.object({
  model: FLAG.optional(),
  effort: FLAG.optional(),
  mode: z.enum(['default', 'acceptEdits', 'plan', 'auto', 'bypassPermissions']).optional(),
  bypass: z.boolean().optional()
})
export type HandoffFlags = z.infer<typeof HandoffFlagsSchema>

export type Startup =
  | { kind: 'claude'; mode: 'new'; sessionId: string }
  | { kind: 'claude' | 'antigravity'; mode: 'resume'; sessionId: string; flags?: HandoffFlags }
  | { kind: 'codex'; mode: 'resume'; sessionId: string }
  // Codex e agy não aceitam criar a conversa com um ID escolhido: o vínculo vem da detecção, pelo lock da conversa.
  | { kind: 'codex' | 'antigravity'; mode: 'new' }
  | { kind: 'opencode'; mode: 'new'; sessionId: string }
  | { kind: 'opencode'; mode: 'resume'; sessionId: string; flags?: HandoffFlags }

// Retorna o comando que o PowerShell roda ao abrir a aba. O ID vai direto na linha de comando,
// então só passa se tiver o formato do agente.
export function startupCommand(startup: Startup): string {
  if ('sessionId' in startup && !validSessionId(startup.kind, startup.sessionId)) {
    throw new Error(`ID de sessão inválido: ${startup.sessionId}`)
  }
  if (startup.kind === 'claude') {
    if (startup.mode === 'new') return `claude --session-id ${startup.sessionId}`
    const flags = startup.flags ? HandoffFlagsSchema.parse(startup.flags) : {}
    return [
      `claude --resume ${startup.sessionId}`,
      ...(flags.model ? [`--model ${flags.model}`] : []),
      ...(flags.effort ? [`--effort ${flags.effort}`] : []),
      ...(flags.mode === 'bypassPermissions' ? ['--dangerously-skip-permissions'] : flags.mode ? [`--permission-mode ${flags.mode}`] : [])
    ].join(' ')
  }
  if (startup.kind === 'antigravity') {
    if (startup.mode === 'new') return 'agy'
    const flags = startup.flags ? HandoffFlagsSchema.parse(startup.flags) : {}
    return `agy --conversation ${startup.sessionId}${flags.bypass ? ' --dangerously-skip-permissions' : ''}`
  }
  if (startup.kind === 'opencode') {
    // --standalone: o servidor do OpenCode fica dentro da árvore da aba (e do Job Object do Kora),
    // em vez de compartilhar o serviço de segundo plano com o OpenCode aberto fora dele.
    const flags = startup.mode === 'resume' && startup.flags ? HandoffFlagsSchema.parse(startup.flags) : {}
    return `opencode --standalone --session ${startup.sessionId}${flags.bypass ? ' --auto' : ''}`
  }
  // Desde o 0.157 o Codex sobe um servidor em segundo plano e é ele quem grava a conversa e segura o lock dela;
  // o Kora liga a aba à conversa pelo processo dono do lock, que precisa ser descendente da aba.
  if (startup.mode === 'new') return 'codex --no-daemon'
  return `codex resume ${startup.sessionId} --no-daemon`
}
