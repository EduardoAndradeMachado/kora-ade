import { mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { chromium, expect as browserExpect } from '@playwright/test'
import { createServer } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import { it, expect } from 'vitest'
import { MobileServer } from '../src/main/mobile-server'
import { MobileRuntime } from '../src/main/mobile-runtime'
import { Terminals } from '../src/main/terminals'
import { DESKTOP } from '../src/main/terminal-sizes'
import { emptyState } from '../src/shared/state'
import { findProjectIcon } from '../src/main/project-icon'
import { TranscriberUnavailableError } from '../src/main/transcriber'

const SIZES = [[350, 700], [768, 1024], [1280, 800]] as const

it('pareia no navegador, usa o mesmo PowerShell que o PC e funciona em celular, tablet e desktop', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'kora-mobile-ui-'))
  // Mesmas dependências preparadas de antemão do electron.vite.config: descobertas no meio, o Vite recarregaria a página.
  const optimizeDeps = { include: ['react', 'react-dom', 'react-dom/client', 'marked', 'dompurify', '@xterm/xterm', '@xterm/addon-fit', '@xterm/addon-unicode11', 'codemirror', '@codemirror/state', '@codemirror/view', '@codemirror/language', '@codemirror/language-data', '@codemirror/theme-one-dark', 'pdfjs-dist'] }
  const vite = await createServer({ configFile: false, root: resolve('src/renderer'), cacheDir: join(dir, 'vite-cache'), optimizeDeps, plugins: [react(), tailwindcss()], server: { host: '127.0.0.1', port: 0, hmr: false }, resolve: { alias: { '@': resolve('src/renderer/src'), '@shared': resolve('src/shared') } } })
  await vite.listen()
  const devUrl = vite.resolvedUrls!.local[0]!
  let state = { ...emptyState(), projects: [{ id: 'p', name: 'Projeto de validação', path: dir }] }
  let desktop = ''
  let activeAccount = 'pessoal'
  // Codex falso: abre a tela cheia com mouse ligado e fica parado, como o Codex de verdade antes da primeira mensagem.
  const fakeCodex = join(dir, 'codex-falso.cjs')
  writeFileSync(fakeCodex, "process.stdout.write('\\x1b[?1049h\\x1b[?1003h\\x1b[?1006hTELA_CHEIA'); setInterval(() => {}, 1000)", 'utf8')
  writeFileSync(join(dir, 'codex.cmd'), `@"${process.execPath}" "${fakeCodex}"\r\n`, 'utf8')
  const originalPath = process.env['PATH']
  process.env['PATH'] = `${dir};${originalPath}`
  const written: { id: string; data: string }[] = []
  const terminals = new Terminals({
    onData: (id, data, sequence) => { desktop += data; mobile.publishData(id, data, sequence) },
    onExit: () => mobile.publishState()
  })
  const write = terminals.write.bind(terminals)
  terminals.write = (id, data) => { written.push({ id, data }); write(id, data) }
  const submitted: { text: string; images: string[]; files: string[] }[] = []
  const submit = terminals.submit.bind(terminals)
  terminals.submit = (id, text, agent, images = [], files = []) => { submitted.push({ text, images, files }); submit(id, text, agent, images, files) }
  let transcriberInstalled = false
  const runtime: MobileRuntime = new MobileRuntime({
    state: () => state, commit: (next) => { state = next }, terminals, activities: new Map(),
    launch: (tab, cols, rows, how) => terminals.spawn(tab.id, dir, cols, rows, how.type === 'codex' ? { kind: 'codex', mode: 'new' } : undefined),
    changed: () => mobile.publishState(),
    sized: (id, change) => mobile.publishSize({ id, ...change }),
    icon: async (_id, path) => (await findProjectIcon(path))?.dataUrl ?? null,
    usage: async () => [{ agent: 'claude', windows: [{ label: '5 h', usedPercent: 91, resetsAt: Date.now() + 5_400_000, windowMinutes: 300 }, { label: 'Semanal', usedPercent: 30, resetsAt: Date.now() + 86_400_000, windowMinutes: 10080 }], updatedAt: Date.now(), source: 'api' }],
    accounts: async () => ({ activeUnknown: false, login: null, accounts: ['pessoal', 'trabalho'].map((id) => ({ id, email: `${id}@exemplo.com`, organizationName: null, subscriptionType: 'max', refreshTokenExpiresAt: null, weekly: null, fiveHour: null, active: id === activeAccount })) }),
    switchAccount: async (id) => { activeAccount = id },
    dictation: () => transcriberInstalled
  })
  // Transcritor: o primeiro áudio vira texto, o segundo encontra o app fechado no PC e o terceiro só termina se o
  // celular desistir, como uma fila parada.
  const heard: string[] = []
  let gaveUp = false
  const transcribe = async (file: string, signal: AbortSignal): Promise<string> => {
    heard.push(readFileSync(file, 'utf8'))
    if (heard.length === 2) throw new TranscriberUnavailableError('O Transcritor não está aberto no PC. Abra o app e tente de novo.')
    if (heard.length === 3) {
      await new Promise((resolve) => signal.addEventListener('abort', resolve))
      gaveUp = true
      throw signal.reason
    }
    return 'os testes do servidor do celular'
  }
  const mobile: MobileServer = new MobileServer({ configFile: join(dir, 'mobile.json'), rendererDir: resolve('src/renderer'), imageDir: join(dir, 'imagens'), fileDir: join(dir, 'anexos'), audioDir: join(dir, 'audio'), transcribe, devUrl, devAssetRoots: [resolve('node_modules'), resolve('src/shared'), join(dir, 'vite-cache')], runtime, changed: () => {}, port: 0 })
  const browser = await chromium.launch({ headless: true })
  try {
    await mobile.start()
    const port = (mobile as unknown as { port: number }).port
    const invitation = mobile.pairing.invite()
    const context = await browser.newContext({ viewport: { width: 350, height: 700 }, isMobile: true, hasTouch: true, colorScheme: 'dark' })
    const page = await context.newPage()
    const errors: string[] = []
    page.on('pageerror', (error) => errors.push(error.message))
    // Primeira carga: o cache do Vite é novo a cada execução e ele prepara as dependências (CodeMirror, pdf.js) antes
    // de servir a página; isso passa de 30 s numa máquina ocupada. O goto só espera a resposta chegar e a espera de
    // verdade fica no botão.
    await page.goto(`http://127.0.0.1:${port}/#pair=${invitation.code}`, { waitUntil: 'commit', timeout: 120_000 })
    await browserExpect(page.getByRole('button', { name: 'Vincular celular' })).toBeVisible({ timeout: 120_000 })
    await page.getByRole('button', { name: 'Vincular celular' }).click()
    await browserExpect(page.getByRole('heading', { name: 'Seus projetos' })).toBeVisible()
    const { deviceId: device } = await page.evaluate(async () => (await fetch('/api/state')).json())
    await page.getByRole('button', { name: 'Projeto de validação', exact: true }).click()
    await browserExpect(page.getByRole('button', { name: 'Nova aba', exact: true })).toBeEnabled()
    await page.getByRole('button', { name: 'Nova aba', exact: true }).click()
    const options = page.getByRole('dialog').locator('.new-tab-option')
    await browserExpect(options).toHaveText([/^Claude/, /^Codex/, /^OpenCode/, /^Antigravity/, /^Terminal/])
    await browserExpect(options.first().getByLabel('Claude', { exact: true })).toBeVisible()
    await page.screenshot({ path: join(resolve('e2e/.results/mobile-validation'), 'nova-aba-350.png') })
    await options.filter({ hasText: /^Terminal/ }).click()
    await browserExpect(page.locator('.xterm-screen')).toBeVisible()
    const tab = runtime.snapshot().tabs[0]!
    const pid = terminals.pids().get(tab.id)
    await expect.poll(() => runtime.sizes.holder(tab.id)).toBe(device)
    const artifacts = resolve('e2e/.results/mobile-validation')
    mkdirSync(artifacts, { recursive: true })

    // Mensagem do celular e comando digitado no PC vão para o mesmo shell; o celular vê os dois.
    await page.getByRole('textbox', { name: 'Mensagem para a sessão' }).fill("Write-Output ('UI_MOBILE_' + 'WORKS')")
    await page.getByRole('button', { name: 'Enviar', exact: true }).click()
    await expect.poll(() => desktop, { timeout: 15000 }).toContain('UI_MOBILE_WORKS')
    terminals.write(tab.id, "Write-Output ('DIGITADO_' + 'NO_PC')\r")
    await browserExpect(page.locator('.xterm-rows')).toContainText('DIGITADO_NO_PC', { timeout: 15000 })
    await browserExpect(page.locator('.xterm-rows')).toContainText('UI_MOBILE_WORKS')

    // A barra de teclas manda as teclas que o teclado do celular não tem.
    await page.getByRole('textbox', { name: 'Mensagem para a sessão' }).fill("Write-Output ('DORMINDO_' + 'AGORA'); Start-Sleep 30; Write-Output ('NAO_' + 'TERMINOU')")
    await page.getByRole('button', { name: 'Enviar', exact: true }).click()
    // Com o PowerShell ainda lendo a linha, o ^C vira tecla e não interrompe; espera o comando rodar.
    await expect.poll(() => desktop, { timeout: 15000 }).toContain('DORMINDO_AGORA')
    // Ctrl+C fica no ⋯, que abre a segunda linha de teclas.
    await page.getByRole('button', { name: 'Mais teclas', exact: true }).click()
    await page.getByRole('button', { name: 'Ctrl+C', exact: true }).click()
    // O Windows descarta a entrada pendente no ^C: o próximo comando só depois do prompt voltar.
    await expect.poll(() => desktop.split('DORMINDO_AGORA').at(-1), { timeout: 15000 }).toMatch(/PS [^\r\n]*>/)
    terminals.write(tab.id, "Write-Output ('DEPOIS_' + 'DO_CTRLC')\r")
    await expect.poll(() => desktop, { timeout: 15000 }).toContain('DEPOIS_DO_CTRLC')
    expect(desktop).not.toContain('NAO_TERMINOU')

    // Teclado com Ctrl: Enter sozinho só quebra a linha no campo; Ctrl+Enter envia.
    const message = page.getByRole('textbox', { name: 'Mensagem para a sessão' })
    await message.fill("Write-Output ('CTRL_' + 'ENTER')")
    await message.press('End')
    await message.press('Enter')
    await page.waitForTimeout(800)
    await browserExpect(message).toHaveValue("Write-Output ('CTRL_' + 'ENTER')\n")
    expect(desktop).not.toContain('CTRL_ENTER')
    await message.press('Control+Enter')
    await expect.poll(() => desktop, { timeout: 15000 }).toContain('CTRL_ENTER')
    await browserExpect(message).toHaveValue('')
    expect(terminals.pids().get(tab.id)).toBe(pid)

    // Print do celular: vira arquivo no PC e o caminho vai junto com a mensagem, como o Ctrl+V com imagem no PC.
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64')
    // Sem rede nenhuma, o aviso aparece no campo de mensagem, onde a pessoa agiu, e não no topo do app.
    await page.route('**/api/image', (route) => route.abort('connectionreset'))
    await page.getByLabel('Escolher arquivo').setInputFiles({ name: 'print.png', mimeType: 'image/png', buffer: png })
    await browserExpect(page.locator('.composer').getByRole('alert')).toContainText('Não deu para enviar a imagem ao PC (sem conexão com o PC).')
    await browserExpect(page.locator('.error-banner')).toHaveCount(0)
    await page.unroute('**/api/image')
    // A primeira tentativa cai na rede, como a conexão velha depois da tela apagada: o envio tenta de novo sozinho.
    let dropped = 0
    await page.route('**/api/image', (route) => (dropped++ === 0 ? route.abort('connectionreset') : route.continue()))
    await page.getByLabel('Escolher arquivo').setInputFiles({ name: 'print.png', mimeType: 'image/png', buffer: png })
    await browserExpect(page.getByRole('img', { name: 'Imagem anexada' })).toBeVisible()
    expect(dropped).toBe(2)
    await page.unroute('**/api/image')
    await page.getByRole('textbox', { name: 'Mensagem para a sessão' }).fill("Write-Output 'OLHA_O_PRINT'")
    await page.screenshot({ path: join(resolve('e2e/.results/mobile-validation'), 'campo-350.png') })
    // O campo esvazia no toque; se o PC não recebe, texto e imagem voltam para mandar de novo.
    await page.route('**/api/action', (route) => (route.request().postData()?.includes('"type":"send"') ? route.abort('connectionreset') : route.continue()))
    await page.getByRole('button', { name: 'Enviar', exact: true }).click()
    // Sem resposta nenhuma do PC, o aviso é em português, e não o "Failed to fetch" do navegador. Ele fica só na faixa
    // do topo: repetido dentro do campo, eram dois avisos iguais na mesma tela.
    await browserExpect(page.locator('.error-banner')).toContainText('Sem conexão com o PC.')
    await browserExpect(page.locator('.composer').getByRole('alert')).toHaveCount(0)
    await browserExpect(page.getByRole('textbox', { name: 'Mensagem para a sessão' })).toHaveValue("Write-Output 'OLHA_O_PRINT'")
    await browserExpect(page.getByRole('img', { name: 'Imagem anexada' })).toBeVisible()
    await page.unroute('**/api/action')
    // PC lento para confirmar: o campo já está vazio, e sair e voltar nesse meio não traz o texto para mandar de novo.
    await page.route('**/api/action', async (route) => {
      if (route.request().postData()?.includes('"type":"send"')) await new Promise((resolve) => setTimeout(resolve, 2000))
      await route.continue()
    })
    await page.getByRole('button', { name: 'Enviar', exact: true }).click()
    await browserExpect(page.getByRole('textbox', { name: 'Mensagem para a sessão' })).toHaveValue('', { timeout: 1000 })
    await browserExpect(page.getByRole('img', { name: 'Imagem anexada' })).toHaveCount(0, { timeout: 1000 })
    await expect.poll(() => submitted.at(-1)?.text ?? '', { timeout: 10000 }).toBe("Write-Output 'OLHA_O_PRINT'")
    // O PC voltou a responder: a faixa "Sem conexão" some sozinha, sem a pessoa dispensar.
    await browserExpect(page.locator('.error-banner')).toHaveCount(0)
    await page.unroute('**/api/action')
    const [attached] = submitted.at(-1)!.images
    expect(attached).toMatch(/\\imagens\\print-\S+\.png$/)
    expect(readFileSync(attached!)).toEqual(png)
    await browserExpect(page.getByRole('img', { name: 'Imagem anexada' })).toHaveCount(0)
    await page.screenshot({ path: join(resolve('e2e/.results/mobile-validation'), 'imagem-350.png') })

    // Arquivo que não é imagem vai com o nome original e o caminho segue no texto, para o agente ler.
    const pdf = Buffer.from('%PDF-1.4 relatório')
    // Resposta cortada depois do 200: o anexo não aparece como pronto para depois falhar no envio.
    await page.route('**/api/attachment', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: '{"pa' }))
    await page.getByLabel('Escolher arquivo').setInputFiles({ name: 'Relatório final.pdf', mimeType: 'application/pdf', buffer: pdf })
    await browserExpect(page.locator('.composer').getByRole('alert')).toContainText('resposta incompleta')
    await browserExpect(page.getByLabel('Arquivo anexado: Relatório final.pdf')).toHaveCount(0)
    await page.unroute('**/api/attachment')
    await page.getByRole('button', { name: 'Dispensar aviso' }).click()
    await page.getByLabel('Escolher arquivo').setInputFiles({ name: 'Relatório final.pdf', mimeType: 'application/pdf', buffer: pdf })
    await browserExpect(page.getByLabel('Arquivo anexado: Relatório final.pdf')).toBeVisible()
    await page.screenshot({ path: join(resolve('e2e/.results/mobile-validation'), 'arquivo-350.png') })
    await page.getByRole('button', { name: 'Enviar', exact: true }).click()
    await browserExpect(page.getByLabel('Arquivo anexado: Relatório final.pdf')).toHaveCount(0)
    await expect.poll(() => submitted.at(-1)?.files.length ?? 0, { timeout: 10000 }).toBe(1)
    const [sentFile] = submitted.at(-1)!.files
    expect(sentFile).toMatch(/\\anexos\\[^\\]+\\Relatório final\.pdf$/)
    expect(readFileSync(sentFile!)).toEqual(pdf)
    expect(submitted.at(-1)!.images).toEqual([])
    // App Android antigo: o PDF chega como "imagem-<n>.jpg". Não vira imagem; o aviso pede para atualizar o app.
    await page.getByLabel('Escolher arquivo').setInputFiles({ name: 'imagem-123456.jpg', mimeType: 'image/jpeg', buffer: pdf })
    await browserExpect(page.locator('.composer').getByRole('alert')).toContainText('Atualize o app Kora no celular')
    await browserExpect(page.getByRole('img', { name: 'Imagem anexada' })).toHaveCount(0)
    await page.getByRole('button', { name: 'Dispensar aviso' }).click()
    // Imagem que o celular não abre (TIFF) vai como arquivo, com o nome dela.
    await page.getByLabel('Escolher arquivo').setInputFiles({ name: 'scan.tiff', mimeType: 'image/tiff', buffer: Buffer.from('II*\0tiff') })
    await browserExpect(page.getByLabel('Arquivo anexado: scan.tiff')).toBeVisible()
    await page.getByRole('button', { name: 'Remover scan.tiff' }).click()
    const sentBeforeDictation = submitted.length

    // O microfone só existe dentro do app Android: o navegador não abre o microfone em HTTP.
    await browserExpect(page.getByRole('button', { name: 'Gravar áudio' })).toHaveCount(0)
    // A ponte simulada responde como a MainActivity: gravando no primeiro toque, o áudio em base64 no segundo.
    // Como no app, a ponte só obedece a quem tem a chave que ele põe na página, e numera cada gravação.
    await page.evaluate(() => {
      const page = window as unknown as { koraAudio(event: unknown): void; koraChaveAudio: string; atrasoDoAudio?: number }
      page.koraChaveAudio = 'chave-da-pagina'
      let numero = 0
      Object.assign(window, { KoraApp: {
        lerQr() {}, escolherPc() {}, pronto() {},
        gravarAudio(chave: string) {
          if (chave !== 'chave-da-pagina') return
          numero++
          page.koraAudio({ tipo: 'gravando', gravacao: numero })
        },
        pararAudio(enviar: boolean, chave: string) {
          if (chave !== 'chave-da-pagina') return
          const gravacao = numero
          if (!enviar) return page.koraAudio({ tipo: 'cancelado', gravacao })
          // O app lê e codifica o arquivo numa thread: o áudio chega depois do toque.
          setTimeout(() => page.koraAudio({ tipo: 'audio', gravacao, mime: 'audio/ogg', base64: btoa('OggS-fala') }), page.atrasoDoAudio ?? 0)
        }
      } })
    })
    await page.getByRole('button', { name: 'Voltar', exact: true }).click()
    await page.goForward()
    const field = page.getByRole('textbox', { name: 'Mensagem para a sessão' })
    // Dentro do app, mas sem o Transcritor no PC: o áudio não teria quem transcrevesse, então o microfone não aparece.
    await browserExpect(field).toBeVisible()
    await browserExpect(page.getByRole('button', { name: 'Gravar áudio' })).toHaveCount(0)
    transcriberInstalled = true
    mobile.publishState()
    await field.fill('Rode ')
    await page.getByRole('button', { name: 'Gravar áudio' }).click()
    // Ditando, anexar e enviar saem da linha: a mensagem não vai pela metade.
    await browserExpect(page.getByRole('button', { name: 'Enviar', exact: true })).toHaveCount(0)
    await browserExpect(page.getByRole('button', { name: 'Anexar arquivo' })).toHaveCount(0)
    // O app manda o nível do microfone enquanto grava; a barra mais nova, à direita, mostra a última leitura.
    const meter = page.getByRole('meter', { name: 'Nível do microfone' })
    await page.evaluate(() => { for (const valor of [0.2, 0.5, 0.9, 0.4, 0.75]) (window as unknown as { koraAudio(event: unknown): void }).koraAudio({ tipo: 'nivel', gravacao: 1, valor }) })
    await browserExpect(meter).toHaveAttribute('aria-valuenow', '0.75')
    expect(await meter.locator('span').evaluateAll((bars) => bars.slice(-5).map((bar) => (bar as HTMLElement).style.height))).toEqual(['20%', '50%', '90%', '40%', '75%'])
    await page.waitForTimeout(300)
    await page.screenshot({ path: join(artifacts, 'gravando-350.png') })
    await page.getByRole('button', { name: 'Parar e transcrever' }).click()
    await browserExpect(meter).toHaveCount(0)
    // O texto cai no campo, depois do que já estava escrito, e não vai sozinho para o terminal.
    await browserExpect(field).toHaveValue('Rode os testes do servidor do celular')
    expect(heard).toEqual(['OggS-fala'])
    expect(readdirSync(join(dir, 'audio'))).toEqual([])
    expect(submitted).toHaveLength(sentBeforeDictation)
    await page.getByRole('button', { name: 'Gravar áudio' }).click()
    await page.getByRole('button', { name: 'Parar e transcrever' }).click()
    await browserExpect(page.locator('.composer').getByRole('alert')).toContainText('não está aberto no PC')
    await browserExpect(field).toHaveValue('Rode os testes do servidor do celular')
    await browserExpect(page.getByRole('button', { name: 'Transcrever áudio guardado' })).toBeVisible()
    await browserExpect(page.getByRole('status').filter({ hasText: 'Áudio guardado neste chat' })).toBeVisible()
    await page.getByRole('button', { name: 'Descartar gravação' }).click()
    // Descartar a gravação não manda nada ao PC.
    await page.getByRole('button', { name: 'Gravar áudio' }).click()
    await page.getByRole('button', { name: 'Descartar gravação' }).click()
    await browserExpect(page.getByRole('button', { name: 'Enviar', exact: true })).toBeVisible()
    expect(heard).toHaveLength(2)
    // ✓ e logo ✕: o áudio que o app ainda preparava chega depois e não pode virar transcrição.
    await page.evaluate(() => Object.assign(window, { atrasoDoAudio: 400 }))
    await page.getByRole('button', { name: 'Gravar áudio' }).click()
    await page.getByRole('button', { name: 'Parar e transcrever' }).click()
    await page.getByRole('button', { name: 'Cancelar transcrição' }).click()
    await page.waitForTimeout(800)
    expect(heard).toHaveLength(2)
    await browserExpect(field).toHaveValue('Rode os testes do servidor do celular')
    await page.evaluate(() => Object.assign(window, { atrasoDoAudio: 0 }))
    // Cancelar no meio da transcrição chega ao Transcritor, que para de processar, e o campo fica como estava.
    await page.getByRole('button', { name: 'Gravar áudio' }).click()
    await page.getByRole('button', { name: 'Parar e transcrever' }).click()
    await browserExpect(page.getByRole('status').filter({ hasText: 'Transcrevendo no PC' })).toBeVisible()
    // A mensagem aparece assim que o áudio começa a subir; o cancelamento só chega ao Transcritor se o PC já tiver
    // começado a transcrever (numa máquina lenta, 300 ms fixos não bastavam).
    await expect.poll(() => heard.length).toBe(3)
    await page.screenshot({ path: join(artifacts, 'transcrevendo-350.png') })
    await page.getByRole('button', { name: 'Cancelar transcrição' }).click()
    await expect.poll(() => gaveUp).toBe(true)
    await browserExpect(page.getByRole('button', { name: 'Enviar', exact: true })).toBeVisible()
    await browserExpect(field).toHaveValue('Rode os testes do servidor do celular')
    await expect.poll(() => readdirSync(join(dir, 'audio'))).toEqual([])
    // O Android entrega o trecho guardado ao bloquear a tela; ele só sobe ao PC após confirmação.
    await page.getByRole('button', { name: 'Gravar áudio' }).click()
    await page.evaluate(() => (window as unknown as { koraAudio(event: unknown): void }).koraAudio({ tipo: 'audio', gravacao: 6, mime: 'audio/ogg', base64: btoa('OggS-guardado'), rascunho: true }))
    await browserExpect(page.getByRole('button', { name: 'Transcrever áudio guardado' })).toBeVisible()
    expect(heard).toHaveLength(3)
    await page.screenshot({ path: join(artifacts, 'audio-guardado-350.png') })
    await page.route('**/api/audio', (route) => route.abort('connectionreset'))
    await page.getByRole('button', { name: 'Transcrever áudio guardado' }).click()
    await browserExpect(page.locator('.composer').getByRole('alert')).toContainText('O áudio continua guardado neste chat.')
    expect(heard).toHaveLength(3)
    await page.unroute('**/api/audio')
    await page.getByRole('button', { name: 'Transcrever áudio guardado' }).click()
    await browserExpect(field).toHaveValue('Rode os testes do servidor do celular os testes do servidor do celular')
    expect(heard.at(-1)).toBe('OggS-guardado')
    await context.addInitScript(() => {
      if (window.top !== window) return
      const saved = sessionStorage.getItem('teste-audio-recuperado')
      if (!saved) return
      const pending = JSON.parse(saved) as { projectId: string; tabId: string }
      const target = window as unknown as { koraAudio?(event: unknown): void }
      Object.assign(window, {
        KoraApp: {
          lerQr() {}, escolherPc() {}, pronto() {}, gravarAudio() {}, pararAudio() {},
          recuperarAudio(projectId: string, tabId: string, key: string) {
            if (key === 'chave-recuperada' && projectId === pending.projectId && tabId === pending.tabId) {
              target.koraAudio?.({ tipo: 'audio', gravacao: 99, mime: 'audio/ogg', base64: btoa('OggS-recuperado'), rascunho: true, recuperado: true, tabId })
            }
          },
          descartarAudio() { sessionStorage.removeItem('teste-audio-recuperado') }
        }
      })
      window.addEventListener('load', () => {
        Object.assign(window, { koraChaveAudio: 'chave-recuperada', koraAudioPendente: pending })
        window.dispatchEvent(new Event('kora-audio-pendente'))
      }, { once: true })
    })
    await page.evaluate((pending) => {
      sessionStorage.setItem('teste-audio-recuperado', JSON.stringify(pending))
      history.replaceState(null, '', '/')
    }, { projectId: tab.projectId, tabId: tab.id })
    await page.reload()
    await browserExpect(page.getByRole('button', { name: 'Transcrever áudio guardado' })).toBeVisible()
    await page.getByRole('button', { name: 'Transcrever áudio guardado' }).click()
    // O texto escrito antes da página ser recriada continua no campo; a transcrição recuperada entra depois dele.
    await browserExpect(field).toHaveValue('Rode os testes do servidor do celular os testes do servidor do celular os testes do servidor do celular')
    expect(heard.at(-1)).toBe('OggS-recuperado')
    expect(await page.evaluate(() => sessionStorage.getItem('teste-audio-recuperado'))).toBeNull()
    await page.evaluate((tabId) => (window as unknown as { koraAudio(event: unknown): void }).koraAudio({ tipo: 'audio', gravacao: 99, mime: 'audio/ogg', base64: btoa('OggS-recuperado'), rascunho: true, recuperado: true, tabId }), tab.id)
    await browserExpect(page.getByRole('button', { name: 'Transcrever áudio guardado' })).toHaveCount(0)
    await field.fill('')
    await page.evaluate(() => { delete (window as { KoraApp?: unknown }).KoraApp })

    // PC digita: o tamanho vai para a janela e o celular mostra o aviso; tocar nele traz de volta.
    runtime.desktopSize(tab.id, { cols: 140, rows: 40 })
    runtime.desktopTake(tab.id)
    await browserExpect(page.getByRole('button', { name: /Em uso no PC/ })).toBeVisible()
    expect(runtime.sizes.holder(tab.id)).toBe(DESKTOP)
    await page.screenshot({ path: join(artifacts, 'sessao-no-pc-350.png') })
    await page.getByRole('button', { name: /Em uso no PC/ }).click()
    await expect.poll(() => runtime.sizes.holder(tab.id)).toBe(device)
    await browserExpect(page.getByRole('button', { name: /Em uso no PC/ })).toHaveCount(0)

    // Teclado e a fileira do ⋯ são passageiros: o terminal compartilhado (e a janela do PC) fica do mesmo tamanho, e
    // o celular esconde as linhas de cima, não a de baixo, onde está o cursor.
    const steady = runtime.sizes.current(tab.id)
    // A linha do prompt, onde fica o cursor (a última com texto), continua dentro da área; quantas linhas vazias sobram
    // embaixo dela depende da altura do terminal.
    const lastRowVisible = (): Promise<boolean> => page.evaluate(() => {
      const area = document.querySelector('.terminal-area')!.getBoundingClientRect()
      const filled = [...document.querySelectorAll('.xterm-rows > div')].filter((r) => (r.textContent ?? '').trim() !== '')
      const row = filled[filled.length - 1]!.getBoundingClientRect()
      return row.top >= area.top && row.bottom <= area.bottom + 1
    })
    await page.setViewportSize({ width: 350, height: 420 })
    await page.getByRole('button', { name: 'Mais teclas', exact: true }).click()
    await page.waitForTimeout(600)
    expect(runtime.sizes.current(tab.id)).toEqual(steady)
    expect(await lastRowVisible()).toBe(true)
    await page.getByRole('button', { name: 'Mais teclas', exact: true }).click()
    await page.setViewportSize({ width: 350, height: 700 })
    await page.waitForTimeout(600)
    expect(runtime.sizes.current(tab.id)).toEqual(steady)
    // Girar o celular muda a largura: aí o terminal acompanha.
    await page.setViewportSize({ width: 700, height: 350 })
    await expect.poll(() => runtime.sizes.current(tab.id)?.cols).toBeGreaterThan(steady!.cols)
    await page.setViewportSize({ width: 350, height: 700 })

    for (const [width, height] of SIZES) {
      await page.setViewportSize({ width, height })
      await page.waitForTimeout(250)
      const dimensions = await page.evaluate(() => ({ width: document.documentElement.clientWidth, scroll: document.documentElement.scrollWidth }))
      expect(dimensions.scroll).toBeLessThanOrEqual(dimensions.width)
      await browserExpect(page.getByRole('button', { name: 'Enviar', exact: true })).toBeVisible()
      await browserExpect(page.getByRole('button', { name: 'Mais teclas', exact: true })).toBeVisible()
      await page.screenshot({ path: join(artifacts, `sessao-${width}.png`) })
    }

    // Sair da tela da sessão devolve o tamanho ao PC.
    runtime.desktopSize(tab.id, { cols: 140, rows: 40 })
    await page.getByRole('button', { name: 'Voltar', exact: true }).click()
    await expect.poll(() => runtime.sizes.holder(tab.id)).toBe(DESKTOP)
    await page.goForward()
    await browserExpect(page.locator('.xterm-screen')).toBeVisible()

    await page.setViewportSize({ width: 350, height: 700 })
    // Suspender e fechar ficam no toque longo da lista (o clique direito, no navegador); a conversa só renomeia.
    await page.getByRole('button', { name: 'Voltar', exact: true }).click()
    await page.locator('.session-row').first().click({ button: 'right' })
    // Aba de terminal comum (sem agente): encerrar e abrir de novo, não suspender/continuar conversa.
    await page.getByRole('button', { name: 'Encerrar terminal', exact: true }).click()
    await expect.poll(() => terminals.pids().has(tab.id)).toBe(false)
    await page.locator('.session-row').first().click()
    await browserExpect(page.getByRole('heading', { name: 'Terminal encerrado' })).toBeVisible()
    await page.getByRole('button', { name: 'Abrir terminal', exact: true }).click()
    await browserExpect(page.locator('.xterm-screen')).toBeVisible()
    await page.locator('.session-name').click()
    await browserExpect(page.getByRole('dialog').getByRole('button', { name: 'Encerrar terminal', exact: true })).toHaveCount(0)
    await page.getByRole('textbox', { name: 'Nome da aba', exact: true }).fill('Sessão do celular')
    await page.getByRole('button', { name: 'Salvar nome', exact: true }).click()
    await browserExpect(page.locator('.session-name')).toHaveText('Sessão do celular')
    await browserExpect(page.getByRole('dialog')).toHaveCount(0)
    await page.reload()
    await browserExpect(page.getByRole('textbox', { name: 'Mensagem para a sessão' })).toBeVisible()
    // O Android pode recriar a página com o seletor de imagem na frente: sem histórico, ela volta à mesma conversa e
    // com o texto que estava no campo.
    await page.getByRole('textbox', { name: 'Mensagem para a sessão' }).fill('Texto antes da recarga')
    await page.evaluate(() => history.replaceState(null, '', '/'))
    await page.reload()
    await browserExpect(page.getByRole('textbox', { name: 'Mensagem para a sessão' })).toHaveValue('Texto antes da recarga')
    await page.getByRole('textbox', { name: 'Mensagem para a sessão' }).fill('')
    await page.locator('.session-name').click()
    await browserExpect(page.getByRole('dialog')).toBeVisible()
    await page.goBack()
    await browserExpect(page.getByRole('dialog')).toHaveCount(0)
    await page.goBack()
    await browserExpect(page.getByRole('heading', { name: 'Projeto de validação', exact: true })).toBeVisible()
    await page.goBack()
    await browserExpect(page.getByRole('heading', { name: 'Seus projetos' })).toBeVisible()
    await browserExpect(page.locator('.tree-tabs').getByRole('button', { name: /Sessão do celular/ })).toBeVisible()
    // Quem saiu para a lista continua na lista depois de uma recarga.
    await page.evaluate(() => history.replaceState(null, '', '/'))
    await page.reload()
    await browserExpect(page.getByRole('heading', { name: 'Seus projetos' })).toBeVisible()

    await page.evaluate(() => Object.assign(window, {
      koraChaveAudio: 'chave-menu', __copiado: [] as string[],
      KoraApp: { copiar(text: string, key: string) { Object.assign(window, { __copiado: [text, key] }) } }
    }))
    await page.locator('.tree-project-name').filter({ hasText: 'Projeto de validação' }).click({ button: 'right' })
    await page.getByRole('button', { name: 'Copiar caminho', exact: true }).click()
    expect(await page.evaluate(() => (window as unknown as { __copiado: string[] }).__copiado)).toEqual([dir, 'chave-menu'])
    // Copiar fecha a folha sozinho.
    await browserExpect(page.getByRole('dialog')).toHaveCount(0)
    await page.evaluate(() => { delete (window as { KoraApp?: unknown }).KoraApp })

    // Segurar a aba na lista abre as opções dela sem abrir a sessão.
    const treeTab = page.locator('.tree-tab').filter({ hasText: 'Sessão do celular' })
    // Toque de verdade (não mouse): no celular o dedo solta em cima da folha que acabou de abrir.
    const touch = await context.newCDPSession(page)
    const hold = async (): Promise<void> => {
      const box = (await treeTab.boundingBox())!
      const point = { x: box.x + box.width / 2, y: box.y + box.height / 2 }
      await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point] })
      await page.waitForTimeout(700)
      await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
      await page.waitForTimeout(300)
    }
    await hold()
    await browserExpect(page.getByRole('dialog').getByRole('heading', { name: 'Sessão do celular' })).toBeVisible()
    await page.getByRole('button', { name: 'Encerrar terminal', exact: true }).click()
    await browserExpect(page.getByRole('dialog')).toHaveCount(0)
    await browserExpect(page.getByRole('heading', { name: 'Seus projetos' })).toBeVisible()
    await browserExpect(treeTab).toContainText('Encerrado')
    expect(terminals.pids().has(tab.id)).toBe(false)
    await hold()
    await page.getByRole('button', { name: 'Abrir terminal', exact: true }).click()
    await browserExpect(treeTab).toContainText('Aberta')
    expect(terminals.pids().has(tab.id)).toBe(true)
    // Recolher no celular vale só para ele e continua assim depois de reabrir o app.
    await page.getByRole('button', { name: 'Recolher Projeto de validação', exact: true }).click()
    await page.reload()
    await browserExpect(page.getByRole('button', { name: 'Expandir Projeto de validação', exact: true })).toBeVisible()
    await browserExpect(treeTab).toHaveCount(0)
    await page.getByRole('button', { name: 'Expandir Projeto de validação', exact: true }).click()
    await browserExpect(treeTab).toBeVisible()

    const newFolder = join(dir, 'Novo projeto real')
    mkdirSync(newFolder)
    writeFileSync(join(newFolder, 'favicon.svg'), '<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20"><rect width="20" height="20" fill="#d98e3a"/></svg>')
    await page.getByRole('button', { name: 'Novo projeto', exact: true }).first().click()
    await browserExpect(page.getByRole('dialog')).toBeVisible()
    // A listagem inicial (pasta pessoal) sobrescreve o campo quando termina: só digitar depois dela.
    await browserExpect(page.locator('.folder-entries')).toHaveAttribute('aria-busy', 'false')
    // O caminho digitado fica atrás do ícone; a trilha leva às pastas de cima por toque.
    await browserExpect(page.getByRole('textbox', { name: 'Caminho no PC', exact: true })).toHaveCount(0)
    await page.getByRole('button', { name: 'Digitar caminho', exact: true }).click()
    await page.getByRole('textbox', { name: 'Caminho no PC', exact: true }).fill(newFolder)
    await page.getByRole('button', { name: 'Abrir caminho', exact: true }).click()
    const trail = page.getByRole('navigation', { name: 'Pasta atual' })
    await browserExpect(trail.locator('[aria-current="location"]')).toHaveText('Novo projeto real')
    await trail.getByRole('button', { name: basename(dir), exact: true }).click()
    await browserExpect(trail.locator('[aria-current="location"]')).toHaveText(basename(dir))
    // Pasta criada pelo celular: nasce vazia no PC, dentro da pasta aberta, e já fica escolhida.
    await page.getByRole('button', { name: 'Nova pasta', exact: true }).click()
    await page.getByRole('textbox', { name: /^Nova pasta em/ }).fill('Criada pelo celular')
    await page.getByRole('button', { name: 'Criar pasta', exact: true }).click()
    await browserExpect(trail.locator('[aria-current="location"]')).toHaveText('Criada pelo celular')
    await browserExpect(page.locator('.folder-selected')).toHaveText('Criada pelo celular')
    expect(readdirSync(join(dir, 'Criada pelo celular'))).toEqual([])
    await page.screenshot({ path: join(artifacts, 'nova-pasta-350.png') })
    await page.getByRole('button', { name: 'Pasta acima', exact: true }).click()
    await browserExpect(trail.locator('[aria-current="location"]')).toHaveText(basename(dir))
    await page.locator('.folder-entries').getByRole('button', { name: 'Novo projeto real' }).click()
    await browserExpect(page.locator('.folder-selected')).toHaveText('Novo projeto real')
    await page.screenshot({ path: join(artifacts, 'novo-projeto-350.png') })
    await page.getByRole('button', { name: 'Adicionar projeto', exact: true }).click()
    await browserExpect(page.getByRole('heading', { name: 'Novo projeto real', exact: true })).toBeVisible()
    expect(runtime.snapshot().projects).toHaveLength(2)
    await browserExpect(page.locator('.project-heading .project-avatar')).toBeVisible()
    await page.goBack()
    await browserExpect(page.getByRole('heading', { name: 'Seus projetos' })).toBeVisible()
    const relocated = join(dir, 'Pasta corrigida')
    await expect.poll(() => { try { renameSync(newFolder, relocated); return true } catch { return false } }, { timeout: 10000 }).toBe(true)
    mobile.publishState()
    await page.getByRole('button', { name: 'Revincular', exact: true }).click()
    await browserExpect(page.locator('.folder-entries')).toHaveAttribute('aria-busy', 'false')
    await page.getByRole('button', { name: 'Digitar caminho', exact: true }).click()
    await page.getByRole('textbox', { name: 'Caminho no PC', exact: true }).fill(relocated)
    await page.getByRole('button', { name: 'Abrir caminho', exact: true }).click()
    await browserExpect(page.locator('.folder-selected')).toHaveText('Pasta corrigida')
    await page.getByRole('button', { name: 'Revincular pasta', exact: true }).click()
    await browserExpect(page.getByRole('dialog')).toHaveCount(0)
    expect(runtime.snapshot().missingProjectIds).toEqual([])
    expect(runtime.snapshot().projects[1]!.path).toBe(relocated)
    for (const [width, height] of SIZES) {
      await page.setViewportSize({ width, height })
      const dimensions = await page.evaluate(() => ({ width: document.documentElement.clientWidth, scroll: document.documentElement.scrollWidth }))
      expect(dimensions.scroll).toBeLessThanOrEqual(dimensions.width)
      await page.screenshot({ path: join(artifacts, `home-${width}.png`) })
    }
    await page.setViewportSize({ width: 350, height: 700 })
    // Reabrir o app com o celular já vinculado vai direto da logo para os projetos, sem passar pela tela de parear.
    await page.addInitScript(() => {
      new MutationObserver(() => {
        if (document.querySelector('.pair-card')) Object.assign(window, { __sawPairCard: true })
      }).observe(document, { childList: true, subtree: true })
    })
    await page.reload()
    await browserExpect(page.getByRole('heading', { name: 'Seus projetos' })).toBeVisible()
    expect(await page.evaluate(() => '__sawPairCard' in window)).toBe(false)
    const footer = page.getByRole('button', { name: 'Limites de uso e conta', exact: true })
    await browserExpect(footer).toContainText('91%')
    await footer.click()
    const pc = page.getByRole('dialog')
    await browserExpect(pc.getByText('91% usado', { exact: true })).toBeVisible()
    await pc.getByRole('button', { name: /trabalho@exemplo.com/ }).click()
    await browserExpect(pc.getByRole('button', { name: /trabalho@exemplo.com/ })).toHaveAttribute('aria-pressed', 'true')
    expect(activeAccount).toBe('trabalho')
    await page.goBack()
    await browserExpect(page.getByRole('dialog')).toHaveCount(0)
    // Dentro do app Android a página ganha a ponte KoraApp; aqui ela é simulada com o mesmo contrato.
    await page.evaluate(() => Object.assign(window, { KoraApp: {
      lerQr() {}, escolherPc() { Object.assign(window, { __escolheuPc: true }) }, pronto() {}, versao: () => '0.2.2',
      buscarAtualizacao() { Object.assign(window, { __buscouAtualizacao: true }) }
    } }))
    await page.getByRole('button', { name: 'Configurações', exact: true }).click()
    await page.getByRole('dialog').getByRole('button', { name: /Buscar atualização/ }).click()
    await browserExpect(page.getByRole('dialog').getByRole('button', { name: /Buscar atualização/ })).toContainText('Versão 0.2.2')
    expect(await page.evaluate(() => '__buscouAtualizacao' in window)).toBe(true)
    await pc.getByRole('button', { name: 'Trocar de PC', exact: true }).click()
    expect(await page.evaluate(() => '__escolheuPc' in window)).toBe(true)
    await pc.getByRole('region', { name: 'Avisos no PC' }).getByRole('switch', { name: 'Som', exact: true }).click()
    await browserExpect(pc.getByRole('region', { name: 'Avisos no PC' }).getByRole('switch', { name: 'Som', exact: true })).toHaveAttribute('aria-checked', 'false')
    expect(state.settings.alerts).toEqual({ sound: false, windowsNotification: true })
    await pc.getByRole('button', { name: /Renomear$/ }).click()
    await pc.getByRole('textbox', { name: 'Nome deste celular', exact: true }).fill('Galaxy da validação')
    await pc.getByRole('button', { name: 'Salvar', exact: true }).click()
    await browserExpect(pc.getByRole('button', { name: /Galaxy da validação/ })).toBeVisible()
    expect(mobile.status().devices.find((d) => d.id === device)?.name).toBe('Galaxy da validação')
    // O tema do celular fica nas configurações, em Aparência.
    const themes = pc.getByRole('group', { name: 'Tema do celular' })
    await themes.getByRole('button', { name: 'Claro', exact: true }).click()
    await browserExpect(themes.getByRole('button', { name: 'Claro', exact: true })).toHaveAttribute('aria-pressed', 'true')
    expect(await page.evaluate(() => document.documentElement.classList.contains('dark'))).toBe(false)
    await themes.getByRole('button', { name: 'Escuro', exact: true }).click()
    // O celular de teste está no tema escuro: só o botão marcado distingue Escuro de Sistema.
    await browserExpect(themes.getByRole('button', { name: 'Escuro', exact: true })).toHaveAttribute('aria-pressed', 'true')
    expect(await page.evaluate(() => document.documentElement.classList.contains('dark'))).toBe(true)
    const pcSize = await page.evaluate(() => ({ width: document.documentElement.clientWidth, scroll: document.documentElement.scrollWidth }))
    expect(pcSize.scroll).toBeLessThanOrEqual(pcSize.width)
    await page.screenshot({ path: join(artifacts, 'pc-350.png') })
    await page.goBack()
    await page.screenshot({ path: join(artifacts, 'home-rodape-350.png') })
    await page.goBack()
    await browserExpect(page.getByRole('dialog')).toHaveCount(0)
    await page.locator('.tree-tab').filter({ hasText: 'Sessão do celular' }).click()
    await browserExpect(page.locator('.xterm-screen')).toBeVisible()
    await page.getByRole('button', { name: 'Voltar', exact: true }).click()
    await page.locator('.tree-tab').filter({ hasText: 'Sessão do celular' }).click({ button: 'right' })
    await page.getByRole('button', { name: 'Fechar aba', exact: true }).click()
    await browserExpect(page.getByText('Fechar este terminal? O que estiver rodando nele é encerrado.', { exact: true })).toBeVisible()
    await page.getByRole('button', { name: 'Fechar aba', exact: true }).click()
    await browserExpect(page.getByRole('dialog')).toHaveCount(0)
    await page.locator('.tree-project-name').filter({ hasText: 'Projeto de validação' }).click()
    await browserExpect(page.getByRole('heading', { name: 'Projeto de validação', exact: true })).toBeVisible()
    expect(runtime.snapshot().tabs).toHaveLength(0)
    expect(terminals.pids().has(tab.id)).toBe(false)

    // O Codex rola o histórico ele mesmo, na tela alternativa, pela roda do mouse: o dedo arrastado vira a roda.
    await page.getByRole('button', { name: 'Nova aba', exact: true }).click()
    await page.getByRole('dialog').locator('.new-tab-option').filter({ hasText: /^Codex/ }).click()
    await browserExpect(page.locator('.xterm-screen')).toBeVisible()
    await expect.poll(() => desktop, { timeout: 15000 }).toContain('TELA_CHEIA')
    const codexTab = runtime.snapshot().tabs.at(-1)!
    const finger = await context.newCDPSession(page)
    const area = (await page.locator('.terminal-mount').boundingBox())!
    const drag = async (from: number, to: number): Promise<void> => {
      const x = area.x + area.width / 2
      await finger.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y: from }] })
      for (let i = 1; i <= 8; i++) await finger.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y: from + ((to - from) * i) / 8 }] })
      await finger.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
    }
    const wheel = (button: number): boolean => written.some((w) => w.id === codexTab.id && w.data.includes(`\x1b[<${button};`))
    await drag(area.y + 40, area.y + 200)
    await expect.poll(() => wheel(64), { timeout: 10000 }).toBe(true)
    expect(wheel(65)).toBe(false)
    await drag(area.y + 200, area.y + 40)
    await expect.poll(() => wheel(65), { timeout: 10000 }).toBe(true)

    // Arquivos do projeto: ver e editar Markdown, ver HTML com o CSS dele, PDF e imagem, como no explorador do PC.
    mkdirSync(join(dir, 'docs'))
    const note = join(dir, 'docs', 'nota.md')
    writeFileSync(note, '# Título da nota\r\nlinha do PC\r\n')
    writeFileSync(join(dir, 'docs', 'pagina.html'), '<link rel="stylesheet" href="estilo.css"><h1>Página de teste</h1><a href="#fim">Ir ao fim</a> <a href="#topo">Ir ao topo</a><p id="fim">fim</p>')
    writeFileSync(join(dir, 'docs', 'estilo.css'), 'h1 { color: rgb(255, 0, 0) }')
    writeFileSync(join(dir, 'docs', 'foto.png'), png)
    writeFileSync(join(dir, 'docs', 'doc.pdf'), [
      '%PDF-1.4', '1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj', '2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj',
      '3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 200]/Contents 4 0 R/Resources<<>>>>endobj',
      '4 0 obj<</Length 11>>stream', '0 0 m 9 9 l', 'endstream endobj', 'trailer<</Root 1 0 R>>', '%%EOF'
    ].join('\n'))
    // O que estava escrito espera a volta dos arquivos: abrir um PDF para relembrar não apaga a mensagem.
    await page.getByRole('textbox', { name: 'Mensagem para a sessão' }).fill('Rascunho que não pode sumir')
    // Do chat, os arquivos do projeto estão na barra da sessão, ao lado dos ajustes da aba.
    await page.locator('.session-strip').getByRole('button', { name: 'Arquivos do projeto', exact: true }).click()
    await page.locator('.file-row').filter({ hasText: /^docs$/ }).click()
    await page.locator('.file-row').filter({ hasText: 'nota.md' }).click()
    await browserExpect(page.locator('.markdown-view h1')).toHaveText('Título da nota')
    await page.screenshot({ path: join(artifacts, 'arquivo-md-350.png') })
    await page.getByRole('button', { name: 'Editar', exact: true }).click()
    await page.locator('.cm-content').click()
    await page.keyboard.press('Control+End')
    await page.keyboard.type('linha do celular')
    await page.getByRole('button', { name: 'Salvar', exact: true }).click()
    await browserExpect(page.locator('.file-notice[role="status"]')).toContainText('Salvo no PC.')
    expect(readFileSync(note, 'utf8')).toBe('# Título da nota\r\nlinha do PC\r\nlinha do celular')
    // O agente muda o arquivo com ele aberto no celular: salvar avisa em vez de apagar o que o agente escreveu.
    writeFileSync(note, 'o agente escreveu isto')
    await page.locator('.cm-content').click()
    await page.keyboard.press('Control+End')
    await page.keyboard.type('!')
    await page.getByRole('button', { name: 'Salvar', exact: true }).click()
    await browserExpect(page.locator('.file-notice[role="alert"]')).toContainText('mudou no PC depois que você abriu')
    expect(readFileSync(note, 'utf8')).toBe('o agente escreveu isto')
    await page.screenshot({ path: join(artifacts, 'arquivo-conflito-350.png') })
    await page.getByRole('button', { name: 'Salvar por cima', exact: true }).click()
    // Gravar por cima do que o agente escreveu pede confirmação: até ela, o disco fica como está.
    expect(readFileSync(note, 'utf8')).toBe('o agente escreveu isto')
    await page.getByRole('button', { name: 'Confirmar e salvar', exact: true }).click()
    await browserExpect(page.locator('.file-notice[role="status"]')).toContainText('Salvo no PC.')
    expect(readFileSync(note, 'utf8')).toBe('# Título da nota\r\nlinha do PC\r\nlinha do celular!')
    // Sai sem salvar, o agente muda o arquivo, e ao voltar o rascunho volta avisando do conflito antes de salvar.
    await page.locator('.cm-content').click()
    await page.keyboard.press('Control+End')
    await page.keyboard.type(' rascunho')
    await page.goBack()
    writeFileSync(note, 'o agente mudou de novo')
    await page.locator('.file-row').filter({ hasText: 'nota.md' }).click()
    await browserExpect(page.locator('.file-notice[role="alert"]')).toContainText('mudou no PC depois delas')
    await page.getByRole('button', { name: 'Recarregar do PC', exact: true }).click()
    await page.getByRole('button', { name: 'Descartar e recarregar', exact: true }).click()
    await browserExpect(page.locator('.markdown-view, .cm-content').first()).toContainText('o agente mudou de novo')
    expect(readFileSync(note, 'utf8')).toBe('o agente mudou de novo')
    // Editar → Ver → Editar continua com o que foi digitado, em vez de voltar ao texto de quando abriu.
    await page.getByRole('button', { name: 'Editar', exact: true }).click()
    await page.locator('.cm-content').click()
    await page.keyboard.press('Control+End')
    await page.keyboard.type(' A')
    await page.getByRole('button', { name: 'Ver', exact: true }).click()
    await page.getByRole('button', { name: 'Editar', exact: true }).click()
    await browserExpect(page.locator('.cm-content')).toContainText('o agente mudou de novo A')
    // Digitar enquanto o PC responde ao salvar: o que veio depois continua sem salvar, e não some.
    await page.route('**/api/file', async (route) => {
      if (route.request().method() === 'POST') await new Promise((resolve) => setTimeout(resolve, 800))
      await route.continue()
    })
    await page.getByRole('button', { name: 'Salvar', exact: true }).click()
    await page.locator('.cm-content').click()
    await page.keyboard.press('Control+End')
    await page.keyboard.type(' B')
    await browserExpect(page.locator('.file-notice[role="status"]')).toContainText('Salvo no PC.')
    await page.unroute('**/api/file')
    expect(readFileSync(note, 'utf8')).toBe('o agente mudou de novo A')
    await browserExpect(page.getByRole('button', { name: 'Salvar', exact: true })).toBeVisible()
    await browserExpect(page.locator('.cm-content')).toContainText('o agente mudou de novo A B')
    await page.getByRole('button', { name: 'Salvar', exact: true }).click()
    await expect.poll(() => readFileSync(note, 'utf8')).toBe('o agente mudou de novo A B')
    // Sem rascunho, a versão que o agente gravou vem sozinha; quem digita enquanto ela está a caminho fica com o que
    // digitou e recebe o aviso de conflito, em vez de ver o texto trocado por baixo.
    const reloading: import('@playwright/test').Route[] = []
    await page.route(/\/api\/file\?/, (route) => (reloading.length === 0 ? void reloading.push(route) : route.continue()))
    writeFileSync(note, 'versão do agente durante a leitura')
    mobile.publishFiles({ projectId: 'p', dirs: ['docs'], git: false, rescan: false, files: [join('docs', 'nota.md')] })
    await expect.poll(() => reloading.length).toBe(1)
    await page.locator('.cm-content').click()
    await page.keyboard.press('Control+End')
    await page.keyboard.type(' C')
    await reloading[0]!.continue()
    await page.unroute(/\/api\/file\?/)
    await browserExpect(page.locator('.file-notice')).toContainText('mudou no PC enquanto você editava')
    await browserExpect(page.locator('.cm-content')).toContainText('o agente mudou de novo A B C')
    expect(readFileSync(note, 'utf8')).toBe('versão do agente durante a leitura')
    await page.getByRole('button', { name: 'Recarregar do PC', exact: true }).click()
    await page.getByRole('button', { name: 'Descartar e recarregar', exact: true }).click()
    await browserExpect(page.locator('.cm-content')).toContainText('versão do agente durante a leitura')
    await page.goBack()
    await page.locator('.file-row').filter({ hasText: 'pagina.html' }).click()
    const frame = page.frameLocator('iframe.html-view')
    await browserExpect(frame.locator('h1')).toHaveText('Página de teste')
    await browserExpect(frame.locator('h1')).toHaveCSS('color', 'rgb(255, 0, 0)')
    // Pinça amplia a página como uma tela: o app mantém a altura de antes e a prévia não é cortada embaixo.
    const fullHeight = await page.evaluate(() => document.documentElement.clientHeight)
    await touch.send('Input.synthesizePinchGesture', { x: 175, y: 400, scaleFactor: 2.5, gestureSourceType: 'mouse' })
    await expect.poll(() => page.evaluate(() => window.visualViewport!.scale)).toBeGreaterThan(2)
    await expect.poll(() => page.locator('.mobile-app').evaluate((app) => Math.round(app.getBoundingClientRect().height))).toBe(fullHeight)
    await touch.send('Emulation.setPageScaleFactor', { pageScaleFactor: 1 })
    await expect.poll(() => page.evaluate(() => window.visualViewport!.scale)).toBe(1)
    // App Android de antes da ponte de download não baixa nada: o botão não aparece.
    const downloadButton = page.getByRole('button', { name: 'Baixar para o celular', exact: true })
    await browserExpect(downloadButton).toHaveCount(0)
    // O app novo recebe um link de leitura novo, o nome e a chave da página, e responde quando salvou em Downloads.
    await page.evaluate(() => {
      const app = (window as unknown as { KoraApp: Record<string, unknown> }).KoraApp
      Object.assign(window, { koraChaveAudio: 'chave-da-pagina', __baixou: [] as string[][], __abriu: 0 })
      app['baixar'] = (url: string, name: string, key: string) => (window as unknown as { __baixou: string[][] }).__baixou.push([url, name, key])
      app['abrirBaixado'] = (key: string) => { if (key === 'chave-da-pagina') (window as unknown as { __abriu: number }).__abriu++ }
      Object.assign(window, { __acaoArquivo: '' })
      for (const action of ['compartilhar', 'salvarComo']) app[action] = (url: string, name: string, key: string) => {
        Object.assign(window, { __acaoArquivo: action })
        ;(app['baixar'] as (url: string, name: string, key: string) => void)(url, name, key)
      }
    })
    await page.goBack()
    await page.locator('.file-row').filter({ hasText: 'pagina.html' }).click()
    // O botão de baixar pergunta onde salvar (Salvar como) e mostra cada passo, sem ficar apagado.
    await downloadButton.click()
    await browserExpect(downloadButton).toBeDisabled()
    await browserExpect(downloadButton).toHaveCSS('opacity', '1')
    await expect.poll(() => page.evaluate(() => (window as unknown as { __baixou: string[][] }).__baixou.length)).toBe(1)
    expect(await page.evaluate(() => (window as unknown as { __acaoArquivo: string }).__acaoArquivo)).toBe('salvarComo')
    const progress = page.locator('.download-progress')
    await browserExpect(progress).toHaveText('Escolha onde salvar no celular…')
    await page.evaluate(() => (window as unknown as { koraBaixado(event: unknown): void }).koraBaixado({ tipo: 'progresso', recebidos: 1024 * 1024, total: 4 * 1024 * 1024 }))
    await browserExpect(progress).toHaveText('Baixando… 25% (1,0 de 4,0 MB)')
    await browserExpect(progress.locator('.download-bar span')).toHaveAttribute('style', /width: 25%/)
    await page.screenshot({ path: join(artifacts, 'arquivo-baixando-350.png') })
    // Progresso não encerra o download: um segundo toque segue barrado até o app dizer que salvou.
    await browserExpect(downloadButton).toBeDisabled()
    const [asked, askedName, askedKey] = await page.evaluate(() => (window as unknown as { __baixou: [string, string, string][] }).__baixou[0]!)
    expect([askedName, askedKey]).toEqual(['pagina.html', 'chave-da-pagina'])
    expect(asked.startsWith(`http://127.0.0.1:${port}/raw/`)).toBe(true)
    expect(asked).toMatch(/\/docs\/pagina\.html$/)
    expect(await (await fetch(asked)).text()).toContain('Página de teste')
    await page.evaluate(() => (window as unknown as { koraBaixado(event: unknown): void }).koraBaixado({ tipo: 'salvo', nome: 'pagina (1).html', destino: 'escolhido' }))
    await browserExpect(page.locator('.file-notice[role="status"]')).toContainText('Salvo no local escolhido como pagina (1).html.')
    await browserExpect(progress).toHaveCount(0)
    await browserExpect(downloadButton).toBeEnabled()
    await page.screenshot({ path: join(artifacts, 'arquivo-baixado-350.png') })
    await page.locator('.file-notice').getByRole('button', { name: 'Abrir', exact: true }).click()
    expect(await page.evaluate(() => (window as unknown as { __abriu: number }).__abriu)).toBe(1)
    for (const action of ['Compartilhar arquivo', 'Salvar como…']) {
      await page.getByRole('button', { name: 'Opções do arquivo', exact: true }).click()
      await browserExpect(page.getByRole('dialog')).toBeVisible()
      await page.goBack()
      await browserExpect(page.getByRole('dialog')).toHaveCount(0)
      await browserExpect(page.locator('iframe.html-view')).toBeVisible()
      await page.getByRole('button', { name: 'Opções do arquivo', exact: true }).click()
      for (const [width, height] of SIZES) {
        await page.setViewportSize({ width, height })
        expect(await page.getByRole('dialog').evaluate((sheet) => sheet.scrollWidth <= sheet.clientWidth)).toBe(true)
      }
      await page.setViewportSize({ width: 350, height: 700 })
      await page.screenshot({ path: join(artifacts, action === 'Compartilhar arquivo' ? 'arquivo-opcoes-350.png' : 'arquivo-salvar-como-350.png') })
      const previous = await page.evaluate(() => (window as unknown as { __baixou: string[][] }).__baixou.length)
      await page.getByRole('button', { name: action, exact: true }).click()
      await expect.poll(() => page.evaluate(() => (window as unknown as { __baixou: string[][] }).__baixou.length)).toBe(previous + 1)
      const args = await page.evaluate(() => (window as unknown as { __baixou: string[][] }).__baixou.at(-1)!)
      expect(args.slice(1)).toEqual(['pagina.html', 'chave-da-pagina'])
      expect(await page.evaluate(() => (window as unknown as { __acaoArquivo: string }).__acaoArquivo)).toBe(action === 'Compartilhar arquivo' ? 'compartilhar' : 'salvarComo')
      expect(await (await fetch(args[0]!)).text()).toContain('Página de teste')
      await page.evaluate(() => (window as unknown as { koraBaixado(event: unknown): void }).koraBaixado({ tipo: 'cancelado' }))
      await browserExpect(downloadButton).toBeEnabled()
    }
    // No navegador do celular, sem o app, é um download comum, com o nome e o conteúdo do arquivo do PC.
    await page.evaluate(() => { delete (window as { KoraApp?: unknown }).KoraApp })
    const [saved] = await Promise.all([page.waitForEvent('download'), downloadButton.click()])
    expect(saved.suggestedFilename()).toBe('pagina.html')
    expect(readFileSync(await saved.path(), 'utf8')).toContain('Página de teste')
    await page.goBack()
    // Fora de casa, a passagem do app responde 502 sem corpo quando não alcança o PC, com o motivo no cabeçalho: o aviso
    // diz isso em vez do erro do JSON, e o arquivo abre sozinho quando a ligação com o PC volta.
    await page.route(/\/api\/file\?/, (route) => route.fulfill({ status: 502, headers: { 'x-kora-erro': encodeURIComponent('O relay não respondeu a tempo.') }, body: '' }))
    await page.locator('.file-row').filter({ hasText: 'pagina.html' }).click()
    const notice = page.locator('.file-notice[role="alert"]')
    await browserExpect(notice).toContainText('Sem conexão com o PC.')
    // O Tentar de novo ao lado pede o arquivo de novo de fato.
    await page.unroute(/\/api\/file\?/)
    await notice.getByRole('button', { name: 'Tentar de novo', exact: true }).click()
    await browserExpect(page.frameLocator('iframe.html-view').locator('h1')).toHaveText('Página de teste', { timeout: 15000 })
    await browserExpect(page.locator('.file-notice')).toHaveCount(0)
    // A ligação volta enquanto o pedido do arquivo ainda espera o relay (até 15 s) e só depois falha: tenta de novo na
    // hora, em vez de esperar a próxima queda.
    await page.goBack()
    const held: import('@playwright/test').Route[] = []
    await page.route(/\/api\/file\?/, (route) => (held.length === 0 ? void held.push(route) : route.continue()))
    await page.locator('.file-row').filter({ hasText: 'pagina.html' }).click()
    await expect.poll(() => held.length).toBe(1)
    for (const client of (mobile as unknown as { clients: Set<{ response: { destroy(): void } }> }).clients) client.response.destroy()
    await browserExpect(page.getByRole('status', { name: 'Reconectando ao PC' })).toBeVisible()
    await browserExpect(page.getByRole('status', { name: 'PC conectado' })).toBeVisible({ timeout: 15000 })
    await held[0]!.fulfill({ status: 502, headers: { 'x-kora-erro': encodeURIComponent('O relay não respondeu a tempo.') }, body: '' })
    await browserExpect(page.frameLocator('iframe.html-view').locator('h1')).toHaveText('Página de teste')
    await browserExpect(page.locator('.file-notice')).toHaveCount(0)
    await page.unroute(/\/api\/file\?/)
    // Fluxo de eventos respondido com 502 (o relay não alcançou o PC): o navegador desiste de vez de reconectar, e a
    // tela tenta de novo sozinha.
    const dropEvents = (): void => { for (const client of (mobile as unknown as { clients: Set<{ response: { destroy(): void } }> }).clients) client.response.destroy() }
    let refused = 0
    const offline = (route: import('@playwright/test').Route): Promise<void> => { refused++; return route.fulfill({ status: 502, body: '' }) }
    await page.route('**/api/events', offline)
    dropEvents()
    await browserExpect(page.getByRole('status', { name: 'Reconectando ao PC' })).toBeVisible()
    await expect.poll(() => refused, { timeout: 15000 }).toBeGreaterThan(0)
    await page.unroute('**/api/events')
    await browserExpect(page.getByRole('status', { name: 'PC conectado' })).toBeVisible({ timeout: 20000 })
    // Sem o PC nem para o estado: o aviso do topo é curto, e o Tentar de novo religa na hora, sem esperar a tela sozinha.
    await page.route('**/api/events', offline)
    await page.route('**/api/state', offline)
    dropEvents()
    const banner = page.locator('.error-banner')
    await browserExpect(banner).toHaveText('Sem conexão com o PC.Tentar de novo')
    await page.screenshot({ path: join(artifacts, 'sem-conexao-350.png') })
    await page.unroute('**/api/events')
    await page.unroute('**/api/state')
    await banner.getByRole('button', { name: 'Tentar de novo', exact: true }).click()
    await browserExpect(page.getByRole('status', { name: 'PC conectado' })).toBeVisible({ timeout: 3000 })
    await browserExpect(banner).toHaveCount(0)
    await page.goBack()
    await page.locator('.file-row').filter({ hasText: 'doc.pdf' }).click()
    // A página é desenhada de verdade (o canvas ganha pixels) e o zoom dos botões muda o tamanho dela.
    const pdfPage = page.getByLabel('Página 1', { exact: true })
    await expect.poll(() => pdfPage.evaluate((canvas: HTMLCanvasElement) => canvas.width), { timeout: 15000 }).toBeGreaterThan(0)
    const fitWidth = (await pdfPage.boundingBox())!.width
    const percent = page.getByRole('button', { name: 'Ajustar à tela', exact: true })
    const fitPercent = await percent.textContent()
    await page.getByRole('button', { name: 'Ampliar', exact: true }).click()
    await expect.poll(async () => (await pdfPage.boundingBox())!.width).toBeGreaterThan(fitWidth * 1.2)
    await browserExpect(percent).not.toHaveText(fitPercent ?? '')
    await percent.click()
    await expect.poll(async () => Math.round((await pdfPage.boundingBox())!.width)).toBe(Math.round(fitWidth))
    await page.screenshot({ path: join(artifacts, 'arquivo-pdf-350.png') })
    await page.goBack()
    // Áudio toca no próprio app: o player carrega a duração e avança pelo meio (o PC entrega pedaços).
    const rate = 8000
    const samples = rate
    const wav = Buffer.alloc(44 + samples)
    wav.write('RIFF', 0); wav.writeUInt32LE(36 + samples, 4); wav.write('WAVEfmt ', 8); wav.writeUInt32LE(16, 16)
    wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22); wav.writeUInt32LE(rate, 24); wav.writeUInt32LE(rate, 28)
    wav.writeUInt16LE(1, 32); wav.writeUInt16LE(8, 34); wav.write('data', 36); wav.writeUInt32LE(samples, 40); wav.fill(128, 44)
    writeFileSync(join(dir, 'docs', 'recado.wav'), wav)
    await page.getByRole('button', { name: 'Atualizar arquivos', exact: true }).click()
    await page.locator('.file-row').filter({ hasText: 'recado.wav' }).click()
    const player = page.getByLabel('Tocar recado.wav')
    await expect.poll(() => player.evaluate((audio: HTMLAudioElement) => audio.duration), { timeout: 10000 }).toBeCloseTo(1, 1)
    await player.evaluate((audio: HTMLAudioElement) => { audio.currentTime = 0.6 })
    await expect.poll(() => player.evaluate((audio: HTMLAudioElement) => audio.seekable.length > 0 && audio.seekable.end(0) > 0.9)).toBe(true)
    await page.screenshot({ path: join(artifacts, 'arquivo-audio-350.png') })
    await page.goBack()
    // Link de um Markdown para outro arquivo do projeto abre o arquivo no Kora.
    writeFileSync(join(dir, 'docs', 'indice.md'), '# Índice\n\nVeja a [outra nota](outra.md).\n')
    writeFileSync(join(dir, 'docs', 'outra.md'), '# Outra nota\n')
    await page.getByRole('button', { name: 'Atualizar arquivos', exact: true }).click()
    await page.locator('.file-row').filter({ hasText: 'indice.md' }).click()
    await page.getByRole('link', { name: 'outra nota', exact: true }).click()
    await browserExpect(page.locator('.markdown-view h1')).toHaveText('Outra nota')
    await page.goBack()
    await page.goBack()
    // A imagem que não chegou (a rede caiu no meio do /raw/) volta sozinha quando a ligação com o PC volta.
    await page.route(/\/raw\/.*foto\.png/, (route) => route.abort('connectionreset'))
    await page.locator('.file-row').filter({ hasText: 'foto.png' }).click()
    await browserExpect(page.locator('.file-notice[role="alert"]')).toContainText('Não deu para trazer a imagem do PC.')
    await page.unroute(/\/raw\/.*foto\.png/)
    for (const client of (mobile as unknown as { clients: Set<{ response: { destroy(): void } }> }).clients) client.response.destroy()
    await expect.poll(() => page.locator('.image-view img').evaluate((image: HTMLImageElement) => image.naturalWidth), { timeout: 15000 }).toBe(1)
    await browserExpect(page.locator('.file-notice')).toHaveCount(0)
    const fileSize = await page.evaluate(() => ({ width: document.documentElement.clientWidth, scroll: document.documentElement.scrollWidth }))
    expect(fileSize.scroll).toBeLessThanOrEqual(fileSize.width)
    await page.screenshot({ path: join(artifacts, 'arquivo-voltar-conversa-350.png') })
    // Do arquivo à conversa num toque, pulando as pastas abertas; os arquivos reabrem na pasta em que estavam.
    await page.getByRole('button', { name: 'Voltar à conversa', exact: true }).click()
    await browserExpect(page.locator('.session-strip')).toBeVisible()
    const draftField = page.getByRole('textbox', { name: 'Mensagem para a sessão' })
    await browserExpect(draftField).toHaveValue('Rascunho que não pode sumir')
    // Mensagem longa no celular é chata de apagar: um toque limpa tudo, e o botão some com o campo vazio.
    await page.screenshot({ path: join(artifacts, 'rascunho-volta-350.png') })
    await page.getByRole('button', { name: 'Limpar mensagem', exact: true }).click()
    await browserExpect(draftField).toHaveValue('')
    await browserExpect(page.getByRole('button', { name: 'Limpar mensagem', exact: true })).toHaveCount(0)
    await page.locator('.session-strip').getByRole('button', { name: 'Arquivos do projeto', exact: true }).click()
    await browserExpect(page.locator('.file-row').filter({ hasText: 'nota.md' })).toBeVisible()
    await page.screenshot({ path: join(artifacts, 'arquivos-da-conversa-350.png') })
    // Links dentro da prévia HTML põem entradas no histórico do navegador que não são do Kora: a volta não conta com elas.
    await page.locator('.file-row').filter({ hasText: 'pagina.html' }).click()
    const preview = page.frameLocator('iframe.html-view')
    await preview.getByRole('link', { name: 'Ir ao fim', exact: true }).click()
    await preview.getByRole('link', { name: 'Ir ao topo', exact: true }).click()
    await page.getByRole('button', { name: 'Voltar à conversa', exact: true }).click()
    await browserExpect(page.locator('.session-strip')).toBeVisible()
    // Dentro da conversa o cabeçalho com o logo (e o Início) sai: a barra da sessão tem o voltar e a bolinha de conexão.
    await browserExpect(page.getByRole('button', { name: 'Início', exact: true })).toBeHidden()
    await browserExpect(page.locator('.session-strip').getByRole('status', { name: 'PC conectado' })).toBeVisible()
    await page.locator('.session-strip').getByRole('button', { name: 'Voltar', exact: true }).click()
    // Da lista inicial, os arquivos do projeto estão a um toque, sem passar pela página de conversas, na mesma pasta.
    await page.getByRole('button', { name: 'Início', exact: true }).click()
    await page.getByRole('button', { name: 'Arquivos de Projeto de validação', exact: true }).click()
    await browserExpect(page.locator('.file-row').filter({ hasText: 'nota.md' })).toBeVisible()
    await browserExpect(page.getByRole('button', { name: 'Voltar à conversa', exact: true })).toHaveCount(0)
    // A lista de projetos volta rolada onde estava, e não no topo, depois de entrar num projeto.
    // Baixa, mas em pé: deitado o cabeçalho com o Início some dentro do projeto.
    await page.setViewportSize({ width: 310, height: 330 })
    await page.getByRole('button', { name: 'Início', exact: true }).click()
    const projectList = page.locator('.project-list')
    const scrolled = await projectList.evaluate((list) => { list.scrollTop = list.scrollHeight; return list.scrollTop })
    expect(scrolled).toBeGreaterThan(0)
    await page.getByRole('button', { name: 'Arquivos de Projeto de validação', exact: true }).click()
    await browserExpect(projectList).toHaveCount(0)
    await page.goBack()
    await expect.poll(() => projectList.evaluate((list) => list.scrollTop)).toBe(scrolled)
    await page.setViewportSize({ width: 350, height: 700 })
    expect(errors).toEqual([])
  } finally {
    process.env['PATH'] = originalPath
    await browser.close()
    await mobile.stop()
    terminals.killAll()
    await vite.close()
  }
}, 300_000)
