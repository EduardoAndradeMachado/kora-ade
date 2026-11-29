// Último uso visto de uma janela da conta: pela leitura do Claude Code quando ela está ativa, ou pela consulta das guardadas.
export interface WindowUsage {
  usedPercent: number
  resetsAt: number | null
  recordedAt: number
}

export type WeeklyUsage = WindowUsage

// 'sem-janela': a última consulta da conta não trouxe a janela de 5 h, ou seja, o plano dela não tem. null: nunca lida.
export type FiveHourUsage = WindowUsage | 'sem-janela' | null

// O que a interface vê das contas do Claude: nenhum token sai do main.
export interface ClaudeAccount {
  id: string
  email: string
  organizationName: string | null
  subscriptionType: string | null
  // Depois disso o login da conta não renova mais e precisa de um /login novo.
  refreshTokenExpiresAt: number | null
  weekly: WeeklyUsage | null
  fiveHour: FiveHourUsage
  active: boolean
}

export type ClaudeLogin = { state: 'running'; url: string | null } | { state: 'failed'; message: string } | null

export interface ClaudeAccountsView {
  accounts: ClaudeAccount[]
  // Há login no Claude Code, mas não deu para saber de qual conta (sem rede ou login vencido que o Kora não conhece).
  activeUnknown: boolean
  login: ClaudeLogin
}
