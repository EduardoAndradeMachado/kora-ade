import { useEffect, useRef, useState } from 'react'
import type { SessionEvent, SessionSnapshot } from '@shared/agent-session'
import type { TranscriptPage } from '@shared/transcript'
import type { ChatBridge, ChatDictation } from '@/components/chat-bridge'
import type { DictationPhase } from '@/lib/dictation'
import { api, koraApp, offline, NO_CONNECTION } from './api'
import { copyText } from './CopyActions'
import { uploadImage } from './images'
import { canRecord, discardAudio, onNativeAudio, recoverAudio, startRecording, stopRecording, transcribeAudio } from './voice'

// Ponte do chat nativo no celular: HTTP para os pedidos, e os eventos do PC (SSE) chegam pelo MobileApp, que repassa
// aqui. O chat é o mesmo do PC (components/ChatView); só o transporte muda.
const sessionListeners = new Set<(tabId: string, event: SessionEvent) => void>()
const transcriptListeners = new Set<(sessionId: string) => void>()

export const mobileChatFeed = {
  session(tabId: string, event: SessionEvent): void {
    for (const listener of sessionListeners) listener(tabId, event)
  },
  transcript(sessionId: string): void {
    for (const listener of transcriptListeners) listener(sessionId)
  }
}

const subscribe = <T>(set: Set<T>, listener: T): (() => void) => {
  set.add(listener)
  return () => { set.delete(listener) }
}

async function openChat(tabId: string): Promise<SessionSnapshot> {
  const response = await fetch('/api/chat/open', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ tab: tabId }) }).catch(offline)
  const result = await response.json().catch(() => ({})) as { error?: string }
  if (!response.ok) throw new Error(result.error ?? 'Não deu para abrir o chat.')
  return result as SessionSnapshot
}

// Ditado pelo app Android (no HTTP da rede de casa o microfone da página não abre): o app grava, devolve o áudio e o PC
// manda ao Transcritor, como no campo do celular.
function useNativeDictation(enabled: boolean, projectId: string, tabId: string, onText: (text: string) => void, onError: (message: string) => void): ChatDictation {
  const [phase, setPhase] = useState<DictationPhase>('idle')
  const levelListener = useRef<((level: number) => void) | null>(null)
  const [startedAt, setStartedAt] = useState(0)
  const abort = useRef<AbortController | null>(null)
  const handlers = useRef({ onText, onError })
  handlers.current = { onText, onError }
  // Gravação que ficou guardada (a pessoa saiu do chat ou do app no meio): espera aqui até transcrever ou descartar,
  // como no campo do terminal do celular.
  const draft = useRef<{ base64: string; mime: string } | null>(null)
  const [saved, setSaved] = useState(false)
  const transcribe = (audio: { base64: string; mime: string }): void => {
    setPhase('transcribing')
    const controller = new AbortController()
    abort.current = controller
    void transcribeAudio(audio.base64, audio.mime, controller.signal)
      .then((text) => {
        if (controller.signal.aborted) return
        if (!text.trim()) throw new Error('Não deu para entender o áudio.')
        handlers.current.onText(text.trim())
        // Transcrito, o áudio sai do celular, como no campo do terminal: o Android guarda toda gravação entregue até a
        // página descartar, e senão ela voltava como "áudio guardado" ao retomar o app (e prendia a tela na conversa).
        draft.current = null
        setSaved(false)
        discardAudio()
      })
      .catch((error: Error) => { if (!controller.signal.aborted) handlers.current.onError(draft.current === audio ? `${error.message} O áudio continua guardado neste chat.` : error.message) })
      .finally(() => { if (abort.current === controller) { abort.current = null; setPhase('idle') } })
  }
  useEffect(() => {
    const off = onNativeAudio((event) => {
      if (event.tipo === 'gravando') {
        setStartedAt(Date.now())
        setPhase('recording')
      } else if (event.tipo === 'nivel') levelListener.current?.(event.valor)
      else if (event.tipo === 'audio') {
        // O áudio é da aba onde foi gravado: trocar de conversa enquanto o Android termina de ler o arquivo não pode
        // transcrevê-lo no campo da outra. O rascunho recuperado de outra aba fica para quando ela abrir.
        if ((event.recuperado || event.tabId !== undefined) && event.tabId !== tabId) return
        const audio = { base64: event.base64, mime: event.mime }
        if (event.rascunho || event.recuperado) {
          // A gravação que está sendo transcrita agora volta como rascunho quando o app sai e retoma no meio.
          if (draft.current || abort.current) return
          draft.current = audio
          setSaved(true)
          setPhase('idle')
          return
        }
        transcribe(audio)
      } else if (event.tipo === 'curto' || event.tipo === 'cancelado') {
        setPhase('idle')
      } else if (event.tipo === 'erro') {
        setPhase('idle')
        handlers.current.onError(event.mensagem)
      }
    })
    // Ao abrir o chat (e quando o app avisa que tem áudio pendente), pede o rascunho desta aba.
    const recover = (): void => { if (!draft.current) recoverAudio(projectId, tabId) }
    window.addEventListener('kora-audio-pendente', recover)
    if (enabled && canRecord()) recover()
    return () => {
      window.removeEventListener('kora-audio-pendente', recover)
      off()
      // Sair do chat no meio da gravação (para o terminal, outra aba) para o microfone, como o campo do terminal faz;
      // sair do app no meio fica com o rascunho do app.
      stopRecording(false)
      // No meio da transcrição, ela é cancelada: o texto iria para um chat que já saiu da tela, e o áudio fica guardado
      // no celular para quando a conversa abrir de novo.
      abort.current?.abort()
      abort.current = null
    }
  }, [enabled, projectId, tabId])
  return {
    saved,
    transcribeSaved: () => { if (draft.current && !abort.current) transcribe(draft.current) },
    discardSaved: () => {
      draft.current = null
      setSaved(false)
      discardAudio()
    },
    available: enabled && canRecord(),
    phase,
    listenLevel: (handler) => { levelListener.current = handler },
    startedAt,
    start: () => startRecording(projectId, tabId),
    stop: (send) => stopRecording(send),
    cancelTranscription: () => {
      abort.current?.abort()
      abort.current = null
      setPhase('idle')
    }
  }
}

export function mobileBridge(dictation: boolean): ChatBridge {
  return {
    connectionMessage: NO_CONNECTION,
    transcript: (tabId, cursor) => {
      const query = new URLSearchParams({ tab: tabId, present: '1' })
      if (cursor.before !== undefined) query.set('before', String(cursor.before))
      if (cursor.after !== undefined) query.set('after', String(cursor.after))
      if (cursor.limit !== undefined) query.set('limit', String(cursor.limit))
      return api<TranscriptPage>(`transcript?${query}`)
    },
    onTranscriptChanged: (listener) => subscribe(transcriptListeners, listener),
    open: (tabId) => openChat(tabId),
    command: (tabId, command) => api<unknown>('chat/command', { tab: tabId, command }).then(() => {}),
    onEvent: (listener) => subscribe(sessionListeners, listener),
    resolvePath: (projectId, text) => api<{ rel: string; line: number | null } | null>(`resolve-link?project=${encodeURIComponent(projectId)}&text=${encodeURIComponent(text)}`),
    saveImage: async (file) => (await uploadImage(file)).path,
    useDictation: (projectId, tabId, onText, onError) => useNativeDictation(dictation, projectId, tabId, onText, onError),
    // No app, sair da página cai no shouldOverrideUrlLoading, que manda o endereço ao navegador do celular.
    openUrl: (url) => {
      if (koraApp()) location.assign(url)
      else window.open(url, '_blank')
    },
    copy: (text) => copyText(text)
  }
}
