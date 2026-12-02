import { useCallback, useEffect, useRef, useState } from 'react'

// Ditado do chat do PC: grava na janela e o main manda o arquivo ao Transcritor (o mesmo do celular).
// Menos que isto é toque acidental no botão: nem vai ao Transcritor.
const MIN_MS = 600
const MIME = 'audio/webm;codecs=opus'

export type DictationPhase = 'idle' | 'recording' | 'transcribing'

let nextJob = 0

export function useDictation(onText: (text: string) => void, onError: (message: string) => void): {
  available: boolean
  phase: DictationPhase
  listenLevel(handler: ((level: number) => void) | null): void
  startedAt: number
  start(): void
  stop(send: boolean): void
  cancelTranscription(): void
} {
  const [available, setAvailable] = useState(false)
  const [phase, setPhase] = useState<DictationPhase>('idle')
  const levelListener = useRef<((level: number) => void) | null>(null)
  const [startedAt, setStartedAt] = useState(0)
  const recorder = useRef<MediaRecorder | null>(null)
  const release = useRef<() => void>(() => {})
  const send = useRef(false)
  const job = useRef(0)
  // Entre o clique e o microfone liberado: um segundo clique nesse meio abriria outra gravação, que ficaria órfã.
  const starting = useRef(false)
  const mounted = useRef(true)
  const textRef = useRef(onText)
  const errorRef = useRef(onError)
  textRef.current = onText
  errorRef.current = onError

  useEffect(() => {
    let alive = true
    const check = (): void => void window.kora.dictationAvailable().then((ok) => { if (alive) setAvailable(ok) }, () => {})
    check()
    window.addEventListener('focus', check)
    return () => {
      alive = false
      window.removeEventListener('focus', check)
    }
  }, [])

  useEffect(() => () => {
    mounted.current = false
    send.current = false
    if (recorder.current?.state === 'recording') recorder.current.stop()
    release.current()
  }, [])

  const start = useCallback((): void => {
    if (recorder.current || starting.current) return
    starting.current = true
    void (async () => {
      let stream: MediaStream
      try {
        stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } })
      } catch (error) {
        errorRef.current(error instanceof DOMException && error.name === 'NotAllowedError' ? 'O Windows não liberou o microfone para o Kora.' : 'Nenhum microfone disponível.')
        return
      } finally {
        starting.current = false
      }
      // Saiu do chat enquanto o Windows liberava o microfone: a limpeza já passou, então não grava.
      if (!mounted.current) {
        for (const track of stream.getTracks()) track.stop()
        return
      }
      const context = new AudioContext()
      const analyser = context.createAnalyser()
      analyser.fftSize = 512
      context.createMediaStreamSource(stream).connect(analyser)
      const samples = new Uint8Array(analyser.fftSize)
      let frame = 0
      let loudest = 0
      let pushed = 0
      // Lê a cada quadro mas entrega o pico a cada 70 ms, o ritmo do celular: a onda anda calma em vez de correr.
      const meter = (time: number): void => {
        analyser.getByteTimeDomainData(samples)
        for (const s of samples) loudest = Math.max(loudest, Math.abs(s - 128))
        if (time - pushed >= 70) {
          levelListener.current?.(Math.min(1, loudest / 64))
          loudest = 0
          pushed = time
        }
        frame = requestAnimationFrame(meter)
      }
      frame = requestAnimationFrame(meter)
      release.current = () => {
        cancelAnimationFrame(frame)
        for (const track of stream.getTracks()) track.stop()
        void context.close()
        release.current = () => {}
      }
      const chunks: Blob[] = []
      const began = Date.now()
      const rec = new MediaRecorder(stream, MediaRecorder.isTypeSupported(MIME) ? { mimeType: MIME } : {})
      rec.ondataavailable = (event) => { if (event.data.size > 0) chunks.push(event.data) }
      rec.onstop = () => {
        release.current()
        recorder.current = null
        if (!send.current || Date.now() - began < MIN_MS) return setPhase('idle')
        setPhase('transcribing')
        // Número único entre as abas: o PC guarda as transcrições em andamento num lugar só, e cancelar uma não pode
        // derrubar a de outra aba.
        const id = ++nextJob
        job.current = id
        void new Blob(chunks, { type: rec.mimeType }).arrayBuffer()
          .then((buffer) => window.kora.transcribeDictation(id, new Uint8Array(buffer)))
          .then((text) => { if (id === job.current && text.trim()) textRef.current(text.trim()) })
          .catch((error: Error) => { if (id === job.current) errorRef.current(error.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '')) })
          .finally(() => { if (id === job.current) setPhase('idle') })
      }
      recorder.current = rec
      rec.start(250)
      setStartedAt(began)
      setPhase('recording')
    })()
  }, [])

  const stop = useCallback((deliver: boolean): void => {
    send.current = deliver
    if (recorder.current?.state === 'recording') recorder.current.stop()
  }, [])

  const cancelTranscription = useCallback((): void => {
    window.kora.cancelDictation(job.current)
    job.current++
    setPhase('idle')
  }, [])

  const listenLevel = useCallback((handler: ((level: number) => void) | null): void => { levelListener.current = handler }, [])

  return { available, phase, listenLevel, startedAt, start, stop, cancelTranscription }
}
