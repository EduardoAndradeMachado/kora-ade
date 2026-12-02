import { useEffect, useMemo, useState } from 'react'
import type { MobileCommand, MobileTab } from '@shared/mobile'
import { Icon } from '@/brand/icons'
import { ChatView } from '@/components/ChatView'
import { mobileBridge } from './chat-bridge-mobile'

// Chat no celular: o mesmo chat do PC, lente sobre o terminal da conversa no PC (que segue vivo). Com a sessão
// suspensa, a pessoa escolhe continuar no texto ou no terminal; continuar sobe o terminal no PC.
export function MobileChat({ tab, projectPath, dictation, connected, startSize, command, onTerminal, onTerminalView, onOpenFile, onError }: {
  tab: MobileTab
  projectPath: string
  dictation: boolean
  connected: boolean
  startSize: { cols: number; rows: number }
  command(command: MobileCommand): Promise<unknown>
  onTerminal(): void
  onTerminalView(): void
  onOpenFile(path: string, line?: number): void
  onError(message: string): void
}): React.JSX.Element {
  const bridge = useMemo(() => mobileBridge(dictation), [dictation])
  const [active, setActive] = useState(tab.live)
  // Suspensa em outro lugar: aqui volta para a tela de continuar.
  useEffect(() => {
    if (tab.live) setActive(true)
    else setActive(false)
  }, [tab.live])

  if (!tab.agent) return <></>
  if (active) {
    return (
      <div className="mobile-chat">
        <ChatView
          bridge={bridge}
          compact
          modeButton={false}
          tabId={tab.id}
          agent={tab.agent}
          projectId={tab.projectId}
          projectPath={projectPath}
          visible
          onTerminal={onTerminal}
          onOpenPath={(rel, line) => onOpenFile(rel, line ?? undefined)}
        />
      </div>
    )
  }
  return (
    <main className="session-message page-enter">
      <div className="message-symbol"><Icon name="pausar" active /></div>
      <h1>Sessão suspensa</h1>
      <p className="muted">Continue para abrir o agente de novo.</p>
      <button className="primary" disabled={!connected} onClick={() => setActive(true)}><Icon name="retomar" active />Continuar conversa</button>
      <button disabled={!connected} onClick={() => void command({ type: 'resume', tabId: tab.id, ...startSize }).then(onTerminalView, (error: Error) => onError(error.message))}><Icon name="terminal" />Abrir no terminal</button>
    </main>
  )
}
