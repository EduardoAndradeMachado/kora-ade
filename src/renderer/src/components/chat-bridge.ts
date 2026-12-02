import type { SessionCommand, SessionEvent, SessionSnapshot } from '@shared/agent-session'
import type { TranscriptPage } from '@shared/transcript'
import { useDictation, type DictationPhase } from '@/lib/dictation'

// Tudo o que o chat pede ao Kora, pelo transporte de quem o mostra: IPC no PC, HTTP e eventos no celular. O chat é o
// mesmo nos dois; só a ponte muda.
export interface ChatDictation {
  available: boolean
  phase: DictationPhase
  // O nível do microfone vai direto para quem desenha a onda: chega dezenas de vezes por segundo e não deve redesenhar
  // o chat inteiro.
  listenLevel(handler: ((level: number) => void) | null): void
  startedAt: number
  start(): void
  stop(send: boolean): void
  cancelTranscription(): void
  // Áudio guardado (o app do celular guarda a gravação interrompida ao sair) para transcrever ou descartar depois.
  saved?: boolean
  transcribeSaved?(): void
  discardSaved?(): void
}

// Evento da janela: a conexão de eventos do celular reabriu (o chat aberto pede o estado de novo).
export const EVENTS_REOPENED = 'kora-eventos-reabertos'

export interface ChatBridge {
  transcript(tabId: string, cursor: { before?: number; after?: number; limit?: number }): Promise<TranscriptPage>
  onTranscriptChanged(listener: (sessionId: string) => void): () => void
  open(tabId: string): Promise<SessionSnapshot>
  command(tabId: string, command: SessionCommand): Promise<void>
  onEvent(listener: (tabId: string, event: SessionEvent) => void): () => void
  resolvePath(projectId: string, text: string, tabId: string): Promise<{ rel: string; line: number | null } | null>
  saveImage(file: File): Promise<string>
  // Caminho no disco de um arquivo solto do Explorer (só no PC; no celular não há o que soltar).
  pathForFile?(file: File): string
  // Mensagem de erro que quer dizer "sem conexão": a tela de fora já avisa, o chat não repete.
  connectionMessage?: string
  // Hook: cada ponte grava do seu jeito (o PC pela janela; o celular pelo app Android).
  useDictation(projectId: string, tabId: string, onText: (text: string) => void, onError: (message: string) => void): ChatDictation
  openUrl(url: string): void
  copy(text: string): Promise<void>
}

export const desktopBridge: ChatBridge = {
  transcript: (tabId, cursor) => window.kora.tabTranscript(tabId, cursor),
  onTranscriptChanged: (listener) => window.kora.onTranscriptChanged(listener),
  open: (tabId) => window.kora.sessionOpen(tabId),
  command: (tabId, command) => window.kora.sessionCommand(tabId, command),
  onEvent: (listener) => window.kora.onSessionEvent(listener),
  resolvePath: (projectId, text, tabId) => window.kora.resolveTerminalLink(projectId, text, tabId),
  saveImage: async (file) => window.kora.savePastedImage(new Uint8Array(await file.arrayBuffer()), file.type),
  pathForFile: (file) => window.kora.pathForFile(file),
  useDictation: (_projectId, _tabId, onText, onError) => useDictation(onText, onError),
  openUrl: (url) => void window.open(url),
  copy: (text) => navigator.clipboard.writeText(text)
}
