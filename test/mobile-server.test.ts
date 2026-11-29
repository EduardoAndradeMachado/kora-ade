import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, statSync, utimesSync, writeFileSync, readFileSync } from 'node:fs'
import { hostname, tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { createServer, request, type Server } from 'node:http'
import { execFileSync } from 'node:child_process'
import { brotliDecompressSync, gunzipSync } from 'node:zlib'
import { afterEach, describe, expect, it } from 'vitest'
import { MobileServer } from '../src/main/mobile-server'
import { MobileRuntime } from '../src/main/mobile-runtime'
import { ProjectWatchers } from '../src/main/project-watcher'
import { Terminals } from '../src/main/terminals'
import { DESKTOP, type SizeChange } from '../src/main/terminal-sizes'
import { emptyState, type KoraState } from '../src/shared/state'
import type { MobileStatus } from '../src/shared/mobile'
import type { Launch } from '../src/shared/ipc'
import { mergeTabs } from '../src/main/projects'
import { dayMetrics, sessionMetrics } from '../src/main/metrics'
import { claudeProjectDir } from '../src/main/sessions'
import type { AgentSession } from '../src/shared/agent'
import type { DayPoint, SessionMetrics } from '../src/shared/metrics'
import { createTranscriber, type Transcribe } from '../src/main/transcriber'
import { agentTranscript } from '../src/main/transcript'
import type { TranscriptPage } from '../src/shared/transcript'
import transcritor from './fixtures/transcritor-api.json'

const servers: MobileServer[] = []
const processes: Terminals[] = []
const streams: AbortController[] = []
const projectWatchers: ProjectWatchers[] = []
afterEach(async () => {
  for (const stream of streams.splice(0)) stream.abort()
  for (const watchers of projectWatchers.splice(0)) watchers.closeAll()
  for (const server of servers.splice(0)) await server.stop()
  for (const terminals of processes.splice(0)) terminals.killAll()
})

interface Setup {
  server: MobileServer
  launches: { tabId: string; how: Launch }[]
  runtime: MobileRuntime
  terminals: Terminals
  url: string
  cookie: string
  device: string
  config: string
  dir: string
  // O que o PC recebe do pty, como o main repassa para a janela.
  desktop: () => string
  sizes: { id: string; change: SizeChange }[]
  addTab(id: string, agent?: AgentSession): void
  // Onde a métrica da conversa procura os transcripts do Claude.
  claudeRoot: string
  // Contas trocadas pelo celular, na ordem.
  switched: string[]
  // O que a tela de Configurações do PC recebeu, na ordem.
  statuses: MobileStatus[]
  // O que foi para a Lixeira (o caminho original) e onde ficou; a Lixeira do teste é uma pasta fora do projeto.
  trashed: { from: string; to: string }[]
  // Projetos que o PC parou de observar por terem saído da lista.
  unwatched: string[]
}

// O shell.trashItem só existe no Electron: aqui a Lixeira é uma pasta à parte, e o item vai para lá inteiro.
let trashCount = 0
const trashBin = mkdtempSync(join(tmpdir(), 'kora-lixeira-'))

async function setup(transcribe?: Transcribe, initial: (dir: string) => Partial<KoraState> = () => ({})): Promise<Setup> {
  const dir = mkdtempSync(join(tmpdir(), 'kora-mobile-'))
  const claudeRoot = join(dir, 'claude-home')
  const metricSources = { claudeRoot, codexSessions: join(dir, 'sem-codex'), codexRollout: () => null, opencodeDb: join(dir, 'sem-opencode.db'), agyRoot: join(dir, 'sem-agy') }
  const config = join(dir, 'mobile.json')
  writeFileSync(join(dir, 'mobile.html'), '<html>Kora mobile</html>')
  mkdirSync(join(dir, 'android'))
  writeFileSync(join(dir, 'android', 'android.json'), '{"versionCode":7,"versionName":"0.7.0"}')
  writeFileSync(join(dir, 'android', 'kora-celular.apk'), 'PK-apk-de-teste')
  let state: KoraState = { ...emptyState(), projects: [{ id: 'p', name: 'Projeto', path: dir }], ...initial(dir) }
  let desktop = ''
  const sizes: { id: string; change: SizeChange }[] = []
  const switched: string[] = []
  const launches: { tabId: string; how: Launch }[] = []
  const statuses: MobileStatus[] = []
  const trashed: { from: string; to: string }[] = []
  const unwatched: string[] = []
  const watchers = new ProjectWatchers((projectId, change) => server?.publishFiles({ projectId, dirs: change.dirs, git: change.git, rescan: change.rescan }), 50, 200)
  projectWatchers.push(watchers)
  let active = 'a1'
  let server: MobileServer | null = null
  const terminals = new Terminals({
    onData: (id, data, sequence) => {
      desktop += data
      server?.publishData(id, data, sequence)
    },
    onExit: () => server?.publishState()
  })
  processes.push(terminals)
  const runtime: MobileRuntime = new MobileRuntime({
    state: () => state,
    commit: (next) => { state = next },
    terminals,
    activities: new Map(),
    launch: (tab, cols, rows, how) => {
      launches.push({ tabId: tab.id, how })
      terminals.spawn(tab.id, dir, cols, rows)
    },
    changed: () => server?.publishState(),
    sized: (id, change) => sizes.push({ id, change }),
    usage: async () => [
      { agent: 'claude', windows: [{ label: '5 h', usedPercent: 42, resetsAt: Date.now() + 3_600_000, windowMinutes: 300 }], updatedAt: Date.now(), source: 'api' },
      { agent: 'codex', windows: [], updatedAt: Date.now(), source: 'disco', account: 'codex@exemplo.com' }
    ],
    accounts: async () => ({ activeUnknown: false, login: null, accounts: ['a1', 'a2'].map((id) => ({ id, email: `${id}@exemplo.com`, organizationName: null, subscriptionType: 'max', refreshTokenExpiresAt: null, weekly: null, fiveHour: null, active: id === active })) }),
    switchAccount: async (id) => { switched.push(id); active = id },
    metrics: (agent, path) => sessionMetrics(metricSources, agent, path),
    dayMetrics: (since) => dayMetrics(metricSources, since),
    transcript: (agent, path, cursor) => agentTranscript(metricSources, agent, path, cursor),
    // Registra o pedido antes de mover: pedido para o que não existe também conta.
    trash: async (abs) => {
      const to = join(trashBin, `${++trashCount}-${basename(abs)}`)
      trashed.push({ from: abs, to })
      renameSync(abs, to)
    },
    removed: (id) => { unwatched.push(id); watchers.unwatch(id) },
    watch: (id, root) => watchers.watch(id, root)
  })
  server = new MobileServer({ configFile: config, rendererDir: dir, androidDir: join(dir, 'android'), imageDir: join(dir, 'imagens'), fileDir: join(dir, 'anexos'), audioDir: join(dir, 'audio'), transcribe, pdfjsDir: resolve('node_modules', 'pdfjs-dist'), runtime, changed: () => {}, statusChanged: (status) => statuses.push(status), port: 0 })
  servers.push(server)
  await server.start()
  const url = `http://127.0.0.1:${(server as unknown as { port: number }).port}`
  const { code } = server.pairing.invite()
  const paired = await fetch(`${url}/api/pair`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code, name: 'Celular de teste' }) })
  const cookie = paired.headers.get('set-cookie')!.split(';')[0]!
  const { deviceId: device } = await (await fetch(`${url}/api/state`, { headers: { cookie } })).json()
  const addTab = (id: string, agent?: AgentSession): void => {
    const merged = mergeTabs(state, [...state.tabs, { id, projectId: 'p', title: 'PC' }])
    // mergeTabs só guarda o agente de aba que já existia; o PC grava o agente depois, quando a sessão começa.
    state = { ...merged, tabs: merged.tabs.map((tab) => tab.id === id && agent ? { ...tab, agent } : tab) }
  }
  return { server, launches, runtime, terminals, url, cookie, device, config, dir, desktop: () => desktop, sizes, addTab, claudeRoot, switched, statuses, trashed, unwatched }
}

async function action(url: string, cookie: string, command: unknown): Promise<Response> {
  return fetch(`${url}/api/action`, { method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify(command) })
}

async function events(url: string, cookie: string): Promise<{ text(): string; close(): void }> {
  const controller = new AbortController()
  streams.push(controller)
  const response = await fetch(`${url}/api/events`, { headers: { cookie }, signal: controller.signal })
  const reader = response.body!.getReader()
  const decoder = new TextDecoder()
  let text = ''
  void (async () => {
    try {
      for (;;) {
        const { value, done } = await reader.read()
        if (done) return
        text += decoder.decode(value, { stream: true })
      }
    } catch {
      // Conexão encerrada pelo teste.
    }
  })()
  return { text: () => text, close: () => controller.abort() }
}

// Aba aberta pelo PC, como o handler terminal:spawn faz.
function desktopTab(s: Setup, id: string, cols: number, rows: number): void {
  s.addTab(id)
  s.terminals.spawn(id, s.dir, cols, rows)
  s.runtime.launched(id, DESKTOP, { cols, rows })
}

const width = (tag: string): string => `Write-Output ('${tag}=' + $Host.UI.RawUI.WindowSize.Width)\r`

describe('terminal compartilhado entre o PC e o celular', () => {
  it('o código da página vai comprimido e fica em cache no celular; a página em si nunca fica em cache', async () => {
    const s = await setup()
    // Pedido cru: o fetch do Node descomprime sozinho e esconderia a compressão.
    const raw = (path: string, encoding: string): Promise<{ headers: Record<string, unknown>; body: Buffer }> => new Promise((done, fail) => {
      request(`${s.url}${path}`, { headers: { 'accept-encoding': encoding } }, (res) => {
        const chunks: Buffer[] = []
        res.on('data', (chunk: Buffer) => chunks.push(chunk))
        res.on('end', () => done({ headers: res.headers, body: Buffer.concat(chunks) }))
      }).on('error', fail).end()
    })
    mkdirSync(join(s.dir, 'assets'))
    const code = 'export const kora = "celular";\n'.repeat(4000)
    writeFileSync(join(s.dir, 'assets', 'mobile-Ab12Cd.js'), code)
    writeFileSync(join(s.dir, 'assets', 'foto-Ab12Cd.png'), Buffer.alloc(2000, 7))

    const br = await raw('/assets/mobile-Ab12Cd.js', 'gzip, deflate, br')
    expect(br.headers['content-encoding']).toBe('br')
    expect(br.headers['cache-control']).toBe('public, max-age=31536000, immutable')
    expect(brotliDecompressSync(br.body).toString()).toBe(code)
    expect(br.body.length).toBeLessThan(code.length / 10)
    const gz = await raw('/assets/mobile-Ab12Cd.js', 'gzip')
    expect(gz.headers['content-encoding']).toBe('gzip')
    expect(gunzipSync(gz.body).toString()).toBe(code)
    const plain = await raw('/assets/mobile-Ab12Cd.js', '')
    expect(plain.headers['content-encoding']).toBeUndefined()
    expect(plain.body.toString()).toBe(code)
    // Imagem já vem comprimida: vai como está, mas também fica em cache.
    const image = await raw('/assets/foto-Ab12Cd.png', 'br')
    expect(image.headers['content-encoding']).toBeUndefined()
    expect(image.headers['cache-control']).toBe('public, max-age=31536000, immutable')
    const page = await raw('/', 'br')
    expect(page.headers['cache-control']).toBe('no-store')
    expect(brotliDecompressSync(page.body).toString()).toBe('<html>Kora mobile</html>')
  })

  it('o que o PC e o celular digitam vai para o mesmo shell e a saída chega aos dois', async () => {
    const s = await setup()
    desktopTab(s, 't', 100, 30)
    const phone = await events(s.url, s.cookie)
    expect((await action(s.url, s.cookie, { type: 'attach', tabId: 't', cols: 60, rows: 20 })).status).toBe(200)
    const pid = s.terminals.pids().get('t')
    s.terminals.write('t', "Write-Output ('DESK' + 'TOP_OK')\r")
    expect((await action(s.url, s.cookie, { type: 'send', tabId: 't', text: "Write-Output ('CELU' + 'LAR_OK')" })).status).toBe(200)
    await expect.poll(() => s.desktop(), { timeout: 15000 }).toContain('CELULAR_OK')
    expect(s.desktop()).toContain('DESKTOP_OK')
    await expect.poll(() => phone.text(), { timeout: 5000 }).toContain('CELULAR_OK')
    expect(phone.text()).toContain('DESKTOP_OK')
    expect(s.terminals.pids().get('t')).toBe(pid)
  })

  it('celular que não está olhando a aba não recebe a saída dela', async () => {
    const s = await setup()
    desktopTab(s, 't', 100, 30)
    const phone = await events(s.url, s.cookie)
    s.terminals.write('t', "Write-Output ('SEM_' + 'ESPIAR')\r")
    await expect.poll(() => s.desktop(), { timeout: 15000 }).toContain('SEM_ESPIAR')
    expect(phone.text()).not.toContain('SEM_ESPIAR')
  })

  it('a largura do shell segue quem interagiu por último e volta ao PC quando o celular sai', async () => {
    const s = await setup()
    desktopTab(s, 't', 100, 30)
    await action(s.url, s.cookie, { type: 'attach', tabId: 't', cols: 50, rows: 20 })
    s.terminals.write('t', width('A'))
    await expect.poll(() => s.desktop(), { timeout: 15000 }).toContain('A=50')
    expect(s.sizes.at(-1)).toEqual({ id: 't', change: { cols: 50, rows: 20, holder: s.device } })
    // Digitar no PC (o renderer chama terminal:take) devolve a largura da janela.
    s.runtime.desktopTake('t')
    s.terminals.write('t', width('B'))
    await expect.poll(() => s.desktop(), { timeout: 15000 }).toContain('B=100')
    // Tecla vinda do celular puxa o tamanho de novo.
    expect((await action(s.url, s.cookie, { type: 'keys', tabId: 't', data: width('C') })).status).toBe(200)
    await expect.poll(() => s.desktop(), { timeout: 15000 }).toContain('C=50')
    expect((await action(s.url, s.cookie, { type: 'detach', tabId: 't' })).status).toBe(200)
    s.terminals.write('t', width('D'))
    await expect.poll(() => s.desktop(), { timeout: 15000 }).toContain('D=100')
    expect((await s.terminals.snapshot('t'))?.cols).toBe(100)
  })

  it('o celular que cai da rede devolve o tamanho ao PC', async () => {
    const s = await setup()
    desktopTab(s, 't', 100, 30)
    const phone = await events(s.url, s.cookie)
    await action(s.url, s.cookie, { type: 'attach', tabId: 't', cols: 50, rows: 20 })
    expect(s.runtime.sizes.holder('t')).toBe(s.device)
    phone.close()
    await expect.poll(() => s.runtime.sizes.holder('t'), { timeout: 6000 }).toBe(DESKTOP)
    expect((await s.terminals.snapshot('t'))?.cols).toBe(100)
  })

  it('a foto da tela traz o que já foi impresso, com a sequência para não repetir', async () => {
    const s = await setup()
    desktopTab(s, 't', 100, 30)
    s.terminals.write('t', "Write-Output ('ANTES_' + 'DA_FOTO')\r")
    await expect.poll(() => s.desktop(), { timeout: 15000 }).toContain('ANTES_DA_FOTO')
    const response = await fetch(`${s.url}/api/snapshot?tab=t`, { headers: { cookie: s.cookie } })
    const snapshot = await response.json()
    expect(snapshot.data).toContain('ANTES_DA_FOTO')
    expect(snapshot.sequence).toBeGreaterThan(0)
  })

  it('celular cria aba do agy, que o PC abre como Antigravity', async () => {
    const s = await setup()
    const response = await action(s.url, s.cookie, { type: 'create', projectId: 'p', kind: 'antigravity', cols: 80, rows: 24 })
    expect(response.status).toBe(200)
    const { tabId } = await response.json()
    expect(s.launches).toEqual([{ tabId, how: { type: 'antigravity' } }])
    expect(s.runtime.snapshot().tabs.find((t) => t.id === tabId)?.title).toBe('Antigravity')
  })

  it('celular abre, suspende, retoma e fecha uma aba sem trocar o processo à toa', async () => {
    const s = await setup()
    const { tabId } = await (await action(s.url, s.cookie, { type: 'create', projectId: 'p', kind: 'shell', cols: 80, rows: 24 })).json()
    expect(s.runtime.sizes.holder(tabId)).toBe(s.device)
    const pid = s.terminals.pids().get(tabId)
    expect(pid).toBeDefined()
    expect((await action(s.url, s.cookie, { type: 'resume', tabId, cols: 80, rows: 24 })).status).toBe(200)
    expect(s.terminals.pids().get(tabId)).toBe(pid)
    expect((await action(s.url, s.cookie, { type: 'suspend', tabId })).status).toBe(200)
    expect(s.terminals.pids().has(tabId)).toBe(false)
    expect((await action(s.url, s.cookie, { type: 'keys', tabId, data: 'x' })).status).toBe(400)
    expect((await action(s.url, s.cookie, { type: 'resume', tabId, cols: 80, rows: 24 })).status).toBe(200)
    expect(s.terminals.pids().get(tabId)).not.toBe(pid)
    expect((await action(s.url, s.cookie, { type: 'close', tabId })).status).toBe(200)
    expect(s.runtime.snapshot().tabs).toHaveLength(0)
    expect(s.runtime.sizes.holder(tabId)).toBeNull()
  })

  it('suspender enquanto a foto está sendo tirada não deixa a reconexão pendurada', async () => {
    const s = await setup()
    const { tabId } = await (await action(s.url, s.cookie, { type: 'create', projectId: 'p', kind: 'shell', cols: 80, rows: 24 })).json()
    const pending = s.terminals.snapshot(tabId)
    s.terminals.kill(tabId)
    await expect(pending).resolves.toBeNull()
  })
})

describe('acesso ao servidor do celular', () => {
  it('nega estado e comandos sem pareamento, origem externa e hostname de DNS rebinding', async () => {
    const { url, cookie } = await setup()
    expect((await fetch(`${url}/api/state`)).status).toBe(401)
    expect((await action(url, '', { type: 'keys', tabId: 't', data: 'x' })).status).toBe(401)
    expect((await fetch(`${url}/api/state`, { headers: { cookie, origin: 'https://evil.example' } })).status).toBe(403)
    const rebinding = await new Promise<number | undefined>((resolve) => {
      const req = request(`${url}/api/state`, { headers: { cookie, host: 'evil.example' } }, (response) => { response.resume(); resolve(response.statusCode) })
      req.end()
    })
    expect(rebinding).toBe(403)
    expect((await action(url, cookie, { type: 'create', projectId: 'not-registered', kind: 'shell', cols: 80, rows: 24 })).status).toBe(400)
  })

  it('QR só funciona uma vez, o vínculo sobrevive ao reinício e revogação invalida a credencial', async () => {
    const { server, url, cookie, device, config } = await setup()
    const invitation = server.pairing.invite()
    const payload = { code: invitation.code, name: 'Outro celular' }
    const pair = (): Promise<Response> => fetch(`${url}/api/pair`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) })
    expect((await pair()).status).toBe(200)
    expect((await pair()).status).toBe(400)
    const { MobilePairingStore } = await import('../src/main/mobile-pairing')
    const token = cookie.slice(cookie.indexOf('=') + 1)
    expect(new MobilePairingStore(config).authenticate(token)).toBe(device)
    expect(readFileSync(config, 'utf8')).not.toContain(token.split('.')[1])
    server.revoke(device)
    expect((await fetch(`${url}/api/state`, { headers: { cookie } })).status).toBe(401)
  })

  it('o PC fica sabendo na hora do pareamento e de quando o celular abre e fecha o Kora', async () => {
    const s = await setup()
    const paired = s.statuses.at(-1)!.devices.find((device) => device.id === s.device)
    expect(paired).toMatchObject({ name: 'Celular de teste', online: false })
    const phone = await events(s.url, s.cookie)
    await expect.poll(() => s.statuses.at(-1)?.devices.find((device) => device.id === s.device)?.online).toBe(true)
    expect(s.server.status().devices.find((device) => device.id === s.device)?.online).toBe(true)
    phone.close()
    await expect.poll(() => s.statuses.at(-1)?.devices.find((device) => device.id === s.device)?.online, { timeout: 6000 }).toBe(false)
    // O IP de onde o celular conecta não aparece na tela do PC; o endereço do próprio PC, sim (para achá-lo).
    expect(JSON.stringify(s.server.status().devices)).not.toMatch(/\d+\.\d+\.\d+\.\d+/)
  })

  it('o celular pode ser renomeado pelo PC e por ele mesmo, e o nome persiste', async () => {
    const s = await setup()
    const name = async (): Promise<string> => (await (await fetch(`${s.url}/api/device`, { headers: { cookie: s.cookie } })).json()).name
    expect(await name()).toBe('Celular de teste')
    s.server.rename(s.device, '  Galaxy do PC  ')
    expect(await name()).toBe('Galaxy do PC')
    expect(s.statuses.at(-1)!.devices.find((device) => device.id === s.device)?.name).toBe('Galaxy do PC')
    const renamed = await fetch(`${s.url}/api/device`, { method: 'POST', headers: { cookie: s.cookie, 'content-type': 'application/json' }, body: JSON.stringify({ name: 'Galaxy do celular' }) })
    expect(renamed.status).toBe(200)
    expect(s.server.status().devices.find((device) => device.id === s.device)?.name).toBe('Galaxy do celular')
    expect(s.statuses.at(-1)!.devices.find((device) => device.id === s.device)?.name).toBe('Galaxy do celular')
    const { MobilePairingStore } = await import('../src/main/mobile-pairing')
    expect(new MobilePairingStore(s.config).devices.find((device) => device.id === s.device)?.name).toBe('Galaxy do celular')
    expect((await fetch(`${s.url}/api/device`, { method: 'POST', headers: { cookie: s.cookie, 'content-type': 'application/json' }, body: JSON.stringify({ name: '   ' }) })).status).toBe(400)
    expect((await fetch(`${s.url}/api/device`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'Intruso' }) })).status).toBe(401)
    expect(() => s.server.rename(s.device, '')).toThrow()
  })

  it('a nova conexão gera o QR com o endereço da rede local, sem pedir endereço ao PC', async () => {
    const s = await setup()
    const pairing = await s.server.invite()
    const link = new URL(pairing.url)
    expect(link.hostname).toMatch(/^(10|172|192|169)\./)
    expect(link.hash).toMatch(/^#pair=.+/)
    expect(pairing.qr).toMatch(/^data:image\/png;base64,/)
  })

  // O servidor só escuta em 0.0.0.0, então o teste troca o IP de origem de cada conexão nova como o socket o veria vindo
  // de outro aparelho; o resto do caminho (Host, cabeçalhos, rotas) é o de verdade.
  it('só aceita conexão da rede local: a faixa 100.64.0.0/10 é recusada como qualquer IP de fora', async () => {
    const s = await setup()
    let remote = ''
    ;(s.server as unknown as { server: Server }).server.prependListener('connection', (socket) => {
      Object.defineProperty(socket, 'remoteAddress', { value: remote })
    })
    const from = (address: string): Promise<{ status?: number; body: string }> => new Promise((resolve, reject) => {
      remote = address
      const req = request(`${s.url}/health`, { agent: false }, (response) => {
        let body = ''
        response.setEncoding('utf8').on('data', (chunk: string) => { body += chunk }).on('end', () => resolve({ status: response.statusCode, body }))
      })
      req.on('error', reject).end()
    })
    const lan = await from('192.168.1.50')
    expect(lan.status).toBe(200)
    expect(JSON.parse(lan.body)).not.toHaveProperty('tailscale')
    for (const address of ['100.74.20.52', '::ffff:100.100.1.1', '8.8.8.8']) {
      const denied = await from(address)
      expect(denied.status, address).toBe(403)
      expect(JSON.parse(denied.body).error).toBe('Conexão permitida somente pela rede local.')
    }
  })

  it('entrega ao app a versão e o APK que vieram no instalador do PC, mesmo sem pareamento', async () => {
    const s = await setup()
    const version = await fetch(`${s.url}/app/android.json`)
    expect(version.status).toBe(200)
    expect(await version.json()).toEqual({ versionCode: 7, versionName: '0.7.0' })
    const apk = await fetch(`${s.url}/app/kora-celular.apk`)
    expect(apk.status).toBe(200)
    expect(apk.headers.get('content-type')).toBe('application/vnd.android.package-archive')
    expect(await apk.text()).toBe('PK-apk-de-teste')
    expect((await fetch(`${s.url}/app/mobile.json`)).status).not.toBe(200)
    expect((await fetch(`${s.url}/app/..%2Fmobile.json`)).status).not.toBe(200)
  })

  it('recebe o print do celular como arquivo no PC, só de celular pareado e só imagem', async () => {
    const s = await setup()
    const png = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex')
    const post = (headers: Record<string, string>, body: Buffer): Promise<Response> => fetch(`${s.url}/api/image`, { method: 'POST', headers, body: new Uint8Array(body) })
    expect((await post({ 'content-type': 'image/png' }, png)).status).toBe(401)
    expect((await post({ cookie: s.cookie, 'content-type': 'text/plain' }, png)).status).toBe(415)
    // Um PDF com nome de .jpg (o app Android antigo copia assim) não entra como imagem: travaria a conversa no agente.
    expect((await post({ cookie: s.cookie, 'content-type': 'image/jpeg' }, Buffer.from('%PDF-1.4 contrato'))).status).toBe(415)
    const sent = await post({ cookie: s.cookie, 'content-type': 'image/png' }, png)
    expect(sent.status).toBe(200)
    const { path } = await sent.json()
    expect(dirname(path)).toBe(join(s.dir, 'imagens'))
    expect(path).toMatch(/\.png$/)
    expect(readFileSync(path)).toEqual(png)
    const huge = await post({ cookie: s.cookie, 'content-type': 'image/jpeg' }, Buffer.alloc(21 * 1024 * 1024))
    expect(huge.status).toBe(413)
    expect(existsSync(join(s.dir, 'imagens'))).toBe(true)
    // Só o caminho que o PC devolveu vai junto da mensagem: outro arquivo do PC não é anexado à conversa.
    writeFileSync(join(s.dir, 'segredo.txt'), 'CHAVE')
    for (const images of [[join(s.dir, 'segredo.txt')], [join(s.dir, 'imagens', '..', 'segredo.txt')], [join(s.dir, 'imagens', 'nao-existe.png')]]) {
      const refused = await action(s.url, s.cookie, { type: 'send', tabId: 't', text: 'veja', images })
      expect(refused.status).toBe(400)
      expect((await refused.json()).error).toContain('Imagem desconhecida')
    }
    const accepted = await action(s.url, s.cookie, { type: 'send', tabId: 't', text: 'veja', images: [path] })
    expect((await accepted.json()).error ?? '').not.toContain('Imagem desconhecida')
  })

  it('recebe arquivo qualquer do celular com o nome original e só anexa o que ele mesmo gravou', async () => {
    const s = await setup()
    const pdf = Buffer.from('%PDF-1.4 conteúdo')
    const post = (headers: Record<string, string>, body: Buffer): Promise<Response> => fetch(`${s.url}/api/attachment`, { method: 'POST', headers, body: new Uint8Array(body) })
    const named = { 'content-type': 'application/octet-stream', 'x-kora-filename': encodeURIComponent('Relatório final.pdf') }
    expect((await post(named, pdf)).status).toBe(401)
    const sent = await post({ cookie: s.cookie, ...named }, pdf)
    expect(sent.status).toBe(200)
    const { path } = await sent.json()
    expect(basename(path)).toBe('Relatório final.pdf')
    expect(dirname(dirname(path))).toBe(join(s.dir, 'anexos'))
    expect(readFileSync(path)).toEqual(pdf)
    // Nome com caminho não escapa da pasta do envio.
    const escaped = await (await post({ cookie: s.cookie, 'x-kora-filename': encodeURIComponent('..\\..\\fora.txt') }, pdf)).json()
    expect(dirname(dirname(escaped.path))).toBe(join(s.dir, 'anexos'))
    expect((await post({ cookie: s.cookie, ...named }, Buffer.alloc(0))).status).toBe(400)
    expect((await post({ cookie: s.cookie, ...named }, Buffer.alloc(21 * 1024 * 1024))).status).toBe(413)
    writeFileSync(join(s.dir, 'segredo.txt'), 'CHAVE')
    writeFileSync(join(s.dir, 'anexos', 'raso.txt'), 'raso')
    for (const files of [[join(s.dir, 'segredo.txt')], [join(s.dir, 'anexos', 'raso.txt')], [join(dirname(path), '..', '..', 'segredo.txt')], [join(s.dir, 'anexos', 'x', 'nao-existe.pdf')]]) {
      const refused = await action(s.url, s.cookie, { type: 'send', tabId: 't', text: '', files })
      expect(refused.status).toBe(400)
      expect((await refused.json()).error).toContain('Arquivo desconhecido')
    }
    const accepted = await action(s.url, s.cookie, { type: 'send', tabId: 't', text: '', files: [path] })
    expect((await accepted.json()).error ?? '').not.toMatch(/Arquivo desconhecido|Escreva uma mensagem/)
  })

  it('transcreve o áudio do celular pelo Transcritor do PC e não deixa o arquivo para trás', async () => {
    // Transcritor de mentira com as respostas gravadas do de verdade; lê o arquivo na hora, como o de verdade.
    const job = JSON.parse(transcritor.post.body).id as string
    const received: { path: string; bytes: Buffer }[] = []
    const fake: Server = createServer(async (req, res) => {
      let body = ''
      for await (const chunk of req) body += String(chunk)
      const reply = req.method === 'POST' ? transcritor.post : req.method === 'DELETE' ? transcritor.delete
        : req.url === `/trabalhos/${job}` ? transcritor.job : transcritor.result
      if (req.method === 'POST') {
        const path = JSON.parse(body).arquivo as string
        received.push({ path, bytes: readFileSync(path) })
      }
      res.writeHead(reply.status, { 'content-type': reply.contentType })
      res.end(reply.body)
    })
    await new Promise<void>((done) => fake.listen(0, '127.0.0.1', done))
    const fakeUrl = `http://127.0.0.1:${(fake.address() as { port: number }).port}`
    try {
      const s = await setup(createTranscriber({ url: fakeUrl, token: async () => 'token', pollMs: 5 }))
      const ogg = Buffer.from('OggS-audio-de-teste')
      const post = (headers: Record<string, string>, body: Buffer): Promise<Response> => fetch(`${s.url}/api/audio`, { method: 'POST', headers, body: new Uint8Array(body) })
      expect((await post({ 'content-type': 'audio/ogg' }, ogg)).status).toBe(401)
      expect((await post({ cookie: s.cookie, 'content-type': 'text/plain' }, ogg)).status).toBe(415)
      expect((await post({ cookie: s.cookie, 'content-type': 'audio/ogg' }, Buffer.alloc(0))).status).toBe(400)
      const sent = await post({ cookie: s.cookie, 'content-type': 'audio/ogg; codecs=opus' }, ogg)
      expect(sent.status).toBe(200)
      expect(await sent.json()).toEqual({ text: transcritor.result.body.trim() })
      expect(received).toHaveLength(1)
      expect(received[0]!.bytes).toEqual(ogg)
      expect(received[0]!.path).toMatch(/\.ogg$/)
      expect(dirname(received[0]!.path)).toBe(join(s.dir, 'audio'))
      expect(readdirSync(join(s.dir, 'audio'))).toEqual([])

      await new Promise((done) => fake.close(done))
      const closed = await post({ cookie: s.cookie, 'content-type': 'audio/ogg' }, ogg)
      expect(closed.status).toBe(503)
      expect((await closed.json()).error).toContain('não está aberto')
      expect(readdirSync(join(s.dir, 'audio'))).toEqual([])
    } finally {
      fake.close()
    }
  })

  it('celular que desiste no meio da transcrição para o Transcritor e não deixa o arquivo', async () => {
    let started!: () => void
    const reached = new Promise<void>((resolve) => { started = resolve })
    let stopped!: () => void
    const cancelled = new Promise<void>((resolve) => { stopped = resolve })
    const s = await setup(async (_file, signal) => {
      started()
      await new Promise((resolve) => signal.addEventListener('abort', resolve))
      stopped()
      throw signal.reason
    })
    const gaveUp = new AbortController()
    const sent = fetch(`${s.url}/api/audio`, { method: 'POST', headers: { cookie: s.cookie, 'content-type': 'audio/ogg' }, body: new Uint8Array([1, 2, 3]), signal: gaveUp.signal }).catch(() => null)
    await reached
    gaveUp.abort()
    await cancelled
    await sent
    await expect.poll(() => readdirSync(join(s.dir, 'audio'))).toEqual([])
  })

  it('ao ligar, apaga o áudio esquecido há mais de uma hora e deixa o recente', async () => {
    const s = await setup(async () => '')
    await s.server.stop()
    const dir = join(s.dir, 'audio')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'velho.ogg'), 'a')
    writeFileSync(join(dir, 'recente.ogg'), 'b')
    const twoHoursAgo = new Date(Date.now() - 2 * 3_600_000)
    utimesSync(join(dir, 'velho.ogg'), twoHoursAgo, twoHoursAgo)
    await s.server.start()
    expect(readdirSync(dir)).toEqual(['recente.ogg'])
  })

  it('Kora sem Transcritor configurado não aceita áudio', async () => {
    const s = await setup()
    const sent = await fetch(`${s.url}/api/audio`, { method: 'POST', headers: { cookie: s.cookie, 'content-type': 'audio/ogg' }, body: new Uint8Array([1]) })
    expect(sent.status).toBe(404)
  })

  it('dois Kora no mesmo PC ficam pareados juntos: cada um lê o cookie dele, e o cookie antigo ainda vale', async () => {
    const a = await setup()
    const b = await setup()
    const idA = (await (await fetch(`${a.url}/health`)).json()).id
    const idB = (await (await fetch(`${b.url}/health`)).json()).id
    expect(idA).not.toBe(idB)
    expect(a.cookie.startsWith(`kora-device-${idA}=`)).toBe(true)
    // O navegador manda os dois cookies para os dois (cookie não separa por porta): cada um acha o seu.
    const both = `${a.cookie}; ${b.cookie}`
    expect(await (await fetch(`${a.url}/api/state`, { headers: { cookie: both } })).json()).toMatchObject({ deviceId: a.device })
    expect(await (await fetch(`${b.url}/api/state`, { headers: { cookie: both } })).json()).toMatchObject({ deviceId: b.device })
    // Pareamento de antes do id no nome do cookie continua valendo.
    const legacy = `kora-device=${a.cookie.slice(a.cookie.indexOf('=') + 1)}`
    expect((await fetch(`${a.url}/api/state`, { headers: { cookie: legacy } })).status).toBe(200)
    // O id fica guardado: o mesmo Kora reaberto continua com o mesmo id e reconhece o cookie.
    const { MobilePairingStore } = await import('../src/main/mobile-pairing')
    expect(new MobilePairingStore(a.config).serverId).toBe(idA)
  })

  it('o celular que esquece o PC sai do pareamento: o cookie dele para de valer e o outro celular continua', async () => {
    const s = await setup()
    const { code } = s.server.pairing.invite()
    const other = (await fetch(`${s.url}/api/pair`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code, name: 'Outro' }) })).headers.get('set-cookie')!.split(';')[0]!
    const left = await fetch(`${s.url}/api/device`, { method: 'DELETE', headers: { cookie: s.cookie } })
    expect(left.status).toBe(200)
    expect(left.headers.get('set-cookie')).toMatch(/Max-Age=0/)
    expect((await fetch(`${s.url}/api/state`, { headers: { cookie: s.cookie } })).status).toBe(401)
    expect(s.server.pairing.devices.map((d) => d.name)).toEqual(['Outro'])
    expect((await fetch(`${s.url}/api/state`, { headers: { cookie: other } })).status).toBe(200)
  })

  it('health informa início congelado e desabilita cache', async () => {
    const { url } = await setup()
    const first = await fetch(`${url}/health`)
    const data = await first.json()
    expect(first.headers.get('cache-control')).toBe('no-store')
    expect((await (await fetch(`${url}/health`)).json()).started_at).toBe(data.started_at)
    expect(data.uptime_seconds).toBeGreaterThanOrEqual(0)
    expect(data.app).toBe('kora')
    expect(data.name).toBe(hostname())
  })

  it('cria pasta vazia no PC pelo seletor e recusa nome que sairia da pasta escolhida', async () => {
    const { url, cookie } = await setup()
    const root = mkdtempSync(join(tmpdir(), 'kora-mobile-new-folder-'))
    const create = (parent: string, name: string, headers: Record<string, string> = { cookie }): Promise<Response> =>
      fetch(`${url}/api/folders`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify({ parent, name }) })
    expect((await create(root, 'Sem login', {})).status).toBe(401)
    expect(existsSync(join(root, 'Sem login'))).toBe(false)
    const created = await create(root, '  Projeto novo ')
    expect(created.status).toBe(200)
    const listing = await created.json()
    expect(listing.path).toBe(join(root, 'Projeto novo'))
    expect(listing.folders).toEqual([])
    expect(statSync(join(root, 'Projeto novo')).isDirectory()).toBe(true)
    const again = await create(root, 'Projeto novo')
    expect(again.status).toBe(400)
    expect((await again.json()).error).toBe('Já existe "Projeto novo" nessa pasta.')
    for (const name of ['..\\Fora', '../Fora', 'a\\b', '..', '', 'nome.', 'CON']) {
      expect((await create(join(root, 'Projeto novo'), name)).status).toBe(400)
    }
    expect(readdirSync(root)).toEqual(['Projeto novo'])
    expect(readdirSync(join(root, 'Projeto novo'))).toEqual([])
    expect((await create(join(root, 'não existe'), 'X')).status).toBe(400)
    expect(existsSync(join(root, 'não existe'))).toBe(false)
  })

  it('cadastra uma pasta real, detecta quando ela some e revincula preservando as abas', async () => {
    const { url, cookie, runtime } = await setup()
    const root = mkdtempSync(join(tmpdir(), 'kora-mobile-project-'))
    const original = join(root, 'Original')
    mkdirSync(original)
    writeFileSync(join(original, 'arquivo.txt'), 'conteúdo real')
    const folders = await fetch(`${url}/api/folders?path=${encodeURIComponent(root)}`, { headers: { cookie } })
    expect(folders.status).toBe(200)
    expect((await folders.json()).folders).toEqual([{ name: 'Original', path: original }])
    expect((await fetch(`${url}/api/folders?path=${encodeURIComponent(root)}`)).status).toBe(401)
    expect((await action(url, cookie, { type: 'add-project', path: join(root, 'arquivo-inexistente') })).status).toBe(400)
    expect((await action(url, cookie, { type: 'add-project', path: join(original, 'arquivo.txt') })).status).toBe(400)
    expect((await action(url, cookie, { type: 'add-project', path: '.' })).status).toBe(400)
    const added = await action(url, cookie, { type: 'add-project', path: original })
    expect(added.status).toBe(200)
    const { projectId } = await added.json()
    expect((await (await action(url, cookie, { type: 'add-project', path: original })).json()).projectId).toBe(projectId)
    expect(runtime.snapshot().projects).toHaveLength(2)
    const { tabId } = await (await action(url, cookie, { type: 'create', projectId, kind: 'shell', cols: 80, rows: 24 })).json()
    expect((await action(url, cookie, { type: 'suspend', tabId })).status).toBe(200)
    const moved = join(root, 'Corrigida')
    renameSync(original, moved)
    expect(runtime.snapshot().missingProjectIds).toEqual([projectId])
    expect((await action(url, cookie, { type: 'create', projectId, kind: 'shell', cols: 80, rows: 24 })).status).toBe(400)
    expect((await action(url, cookie, { type: 'resume', tabId, cols: 80, rows: 24 })).status).toBe(400)
    expect((await action(url, cookie, { type: 'relocate-project', projectId, path: runtime.snapshot().projects[0]!.path })).status).toBe(400)
    expect((await action(url, cookie, { type: 'relocate-project', projectId, path: moved })).status).toBe(200)
    const snapshot = runtime.snapshot()
    expect(snapshot.missingProjectIds).toEqual([])
    expect(snapshot.projects.find((project) => project.id === projectId)?.path).toBe(moved)
    expect(snapshot.tabs.find((tab) => tab.id === tabId)?.projectId).toBe(projectId)
  })

})

describe('arquivos do projeto pelo celular', () => {
  it('lista, lê e salva só dentro do projeto e não salva por cima do que mudou no disco', async () => {
    const s = await setup()
    mkdirSync(join(s.dir, 'docs'))
    writeFileSync(join(s.dir, 'docs', 'nota.md'), '# Título\r\nlinha do PC\r\n')
    writeFileSync(join(s.dir, 'fora.txt'), 'segredo')
    const get = (path: string, cookie = s.cookie): Promise<Response> => fetch(`${s.url}${path}`, { headers: { cookie } })
    const save = (body: unknown): Promise<Response> => fetch(`${s.url}/api/file`, { method: 'POST', headers: { cookie: s.cookie, 'content-type': 'application/json' }, body: JSON.stringify(body) })
    expect((await get('/api/files?project=p&path=', '')).status).toBe(401)
    expect((await get('/api/file?project=p&path=docs%2Fnota.md', '')).status).toBe(401)

    const root = await (await get('/api/files?project=p&path=')).json()
    expect(root.entries.find((entry: { name: string }) => entry.name === 'docs')).toMatchObject({ isDir: true })
    const docs = await (await get(`/api/files?project=p&path=docs`)).json()
    expect(docs.entries.map((entry: { name: string }) => entry.name)).toEqual(['nota.md'])
    expect((await get(`/api/files?project=p&path=${encodeURIComponent('..')}`)).status).toBe(400)
    expect((await get(`/api/file?project=p&path=${encodeURIComponent('..\\mobile.json')}`)).status).toBe(400)

    const file = await (await get('/api/file?project=p&path=docs%2Fnota.md')).json()
    expect(file.content).toBe('# Título\r\nlinha do PC\r\n')
    const edited = '# Título\r\nlinha do celular\r\n'
    const saved = await save({ projectId: 'p', path: join('docs', 'nota.md'), content: edited, mtimeMs: file.mtimeMs })
    expect(saved.status).toBe(200)
    expect(readFileSync(join(s.dir, 'docs', 'nota.md'), 'utf8')).toBe(edited)

    // O agente mudou o arquivo enquanto ele estava aberto no celular: salvar com a versão antiga é recusado.
    writeFileSync(join(s.dir, 'docs', 'nota.md'), 'o agente escreveu isto')
    const stale = await save({ projectId: 'p', path: join('docs', 'nota.md'), content: 'por cima', mtimeMs: (await saved.json()).mtimeMs - 1000 })
    expect(stale.status).toBe(409)
    expect((await stale.json()).conflict).toBe(true)
    expect(readFileSync(join(s.dir, 'docs', 'nota.md'), 'utf8')).toBe('o agente escreveu isto')
    expect((await save({ projectId: 'p', path: '..\\fora.md', content: 'x', mtimeMs: 0 })).status).toBe(400)
    // Apagado pelo agente com o arquivo aberto: aviso claro, sem o erro do Node com o caminho do PC.
    const gone = await save({ projectId: 'p', path: join('docs', 'sumiu.md'), content: 'x', mtimeMs: 0 })
    expect(gone.status).toBe(404)
    expect((await gone.json()).error).toMatch(/não existe mais no PC/)
    const goneDir = await get('/api/files?project=p&path=pasta-que-sumiu')
    expect(goneDir.status).toBe(404)
    expect(JSON.stringify(await goneDir.json())).not.toContain(s.dir)
  })

  it('diz a versão do arquivo aberto sem mandar o conteúdo, avisa quando ele some e passa a observar o projeto', async () => {
    const s = await setup()
    mkdirSync(join(s.dir, 'docs'))
    writeFileSync(join(s.dir, 'docs', 'nota.md'), 'versão do PC')
    const stat = (path: string, cookie = s.cookie): Promise<Response> => fetch(`${s.url}/api/file-stat?project=p&path=${encodeURIComponent(path)}`, { headers: { cookie } })
    expect((await stat(join('docs', 'nota.md'), '')).status).toBe(401)
    expect((await stat('..\\mobile.json')).status).toBe(400)

    const stream = await events(s.url, s.cookie)
    const first = await (await stat(join('docs', 'nota.md'))).json()
    expect(first).toEqual({ exists: true, mtimeMs: statSync(join(s.dir, 'docs', 'nota.md')).mtimeMs, size: Buffer.byteLength('versão do PC') })
    // Aberto por um link do terminal, sem listar a pasta: a gravação do agente chega ao celular mesmo assim.
    writeFileSync(join(s.dir, 'docs', 'nota.md'), 'o agente mudou')
    await expect.poll(() => stream.text(), { timeout: 5000 }).toMatch(/event: files\n/)
    expect((await (await stat(join('docs', 'nota.md'))).json()).mtimeMs).not.toBe(first.mtimeMs)

    rmSync(join(s.dir, 'docs', 'nota.md'))
    expect(await (await stat(join('docs', 'nota.md'))).json()).toEqual({ exists: false })
    expect(await (await stat('docs')).json(), 'pasta não é arquivo aberto').toEqual({ exists: false })
  })

  it('entrega o status do git à parte da pasta, e projeto sem git volta sem status', async () => {
    const s = await setup()
    const status = async (): Promise<{ files: { path: string; status: string }[] }> => (await fetch(`${s.url}/api/git?project=p`, { headers: { cookie: s.cookie } })).json()
    expect((await fetch(`${s.url}/api/git?project=p`)).status).toBe(401)
    expect(await status()).toEqual({ files: [] })
    execFileSync('git', ['init', '-q'], { cwd: s.dir })
    writeFileSync(join(s.dir, 'novo.txt'), 'oi')
    expect((await status()).files).toContainEqual(expect.objectContaining({ path: 'novo.txt', status: 'untracked' }))
    // A pasta não traz o status: ela não espera o git status do projeto inteiro.
    expect(Object.keys(await (await fetch(`${s.url}/api/files?project=p&path=`, { headers: { cookie: s.cookie } })).json())).toEqual(['path', 'entries'])
  })

  it('serve ao pdf.js do celular os decodificadores e fontes dele, e nada além dessas pastas', async () => {
    const s = await setup()
    const wasm = await fetch(`${s.url}/pdfjs/wasm/openjpeg.wasm`)
    expect(wasm.status).toBe(200)
    expect(wasm.headers.get('content-type')).toBe('application/wasm')
    expect((await fetch(`${s.url}/pdfjs/standard_fonts/FoxitFixed.pfb`)).status).toBe(200)
    expect((await fetch(`${s.url}/pdfjs/build/pdf.mjs`)).status).toBe(404)
    expect((await fetch(`${s.url}/pdfjs/wasm/..%2F..%2Fpackage.json`)).status).toBe(404)
    expect((await fetch(`${s.url}/pdfjs/wasm/%2E%2E/package.json`)).status).toBe(404)
  })

  it('abre o arquivo cru por um link temporário, isolado e preso ao projeto', async () => {
    const s = await setup()
    mkdirSync(join(s.dir, 'site'))
    writeFileSync(join(s.dir, 'site', 'index.html'), '<link rel="stylesheet" href="estilo.css"><h1>Oi</h1>')
    writeFileSync(join(s.dir, 'site', 'estilo.css'), 'h1 { color: red }')
    const { raw } = await (await fetch(`${s.url}/api/file-link?project=p&path=${encodeURIComponent(join('site', 'index.html'))}`, { headers: { cookie: s.cookie } })).json()
    const page = await fetch(`${s.url}${raw}`)
    expect(page.status).toBe(200)
    expect(page.headers.get('content-type')).toContain('text/html')
    expect(page.headers.get('content-security-policy')).toMatch(/^sandbox /)
    expect(await page.text()).toContain('<h1>Oi</h1>')
    // O tamanho vai junto (é a porcentagem do download no app) e o player pede pedaços para avançar no áudio.
    const size = statSync(join(s.dir, 'site', 'index.html')).size
    expect(page.headers.get('content-length')).toBe(String(size))
    const part = await fetch(`${s.url}${raw}`, { headers: { range: 'bytes=6-9' } })
    expect(part.status).toBe(206)
    expect(part.headers.get('content-range')).toBe(`bytes 6-9/${size}`)
    expect(await part.text()).toBe('rel=')
    const tail = await fetch(`${s.url}${raw}`, { headers: { range: 'bytes=-6' } })
    expect([tail.status, await tail.text()]).toEqual([206, '>Oi</h1>'.slice(-6)])
    const past = await fetch(`${s.url}${raw}`, { headers: { range: `bytes=${size}-` } })
    expect([past.status, past.headers.get('content-range')]).toEqual([416, `bytes */${size}`])
    const inverted = await fetch(`${s.url}${raw}`, { headers: { range: 'bytes=9-6' } })
    expect([inverted.status, (await inverted.text()).length]).toEqual([200, size])
    writeFileSync(join(s.dir, 'site', 'vazio.txt'), '')
    const empty = await fetch(`${s.url}${raw.replace(/index\.html$/, 'vazio.txt')}`)
    expect([empty.status, empty.headers.get('content-length'), await empty.text()]).toEqual([200, '0', ''])
    // O CSS da página vem pelo mesmo link, por caminho relativo, sem o cookie e de origem isolada (sandbox).
    const css = await fetch(`${s.url}${raw.replace(/index\.html$/, 'estilo.css')}`, { headers: { 'sec-fetch-site': 'cross-site' } })
    expect(css.status).toBe(200)
    expect(css.headers.get('content-type')).toContain('text/css')
    expect((await fetch(`${s.url}${raw.replace(/site\/index\.html$/, '..%5Cmobile.json')}`)).status).not.toBe(200)
    // O HTML roda com scripts: o link não lê fora da pasta dele nem arquivo oculto do projeto.
    writeFileSync(join(s.dir, 'segredo.txt'), 'fora da pasta')
    writeFileSync(join(s.dir, 'site', '.env'), 'TOKEN=123')
    expect((await fetch(`${s.url}${raw.replace(/site\/index\.html$/, 'segredo.txt')}`)).status).toBe(403)
    expect((await fetch(`${s.url}${raw.replace(/index\.html$/, '.env')}`)).status).toBe(403)
    // O arquivo aberto numa pasta oculta (os temporários do agente em .kora/temp) abre; o oculto ao lado dele, não.
    mkdirSync(join(s.dir, '.kora', 'temp', 'sub'), { recursive: true })
    writeFileSync(join(s.dir, '.kora', 'temp', 'relatorio.pdf'), '%PDF-1.4')
    writeFileSync(join(s.dir, '.kora', 'temp', '.env'), 'TOKEN=123')
    writeFileSync(join(s.dir, '.kora', 'temp', 'sub', '.segredo'), 'x')
    const hidden = (await (await fetch(`${s.url}/api/file-link?project=p&path=${encodeURIComponent(join('.kora', 'temp', 'relatorio.pdf'))}`, { headers: { cookie: s.cookie } })).json()).raw as string
    const pdf = await fetch(`${s.url}${hidden}`)
    expect(pdf.status).toBe(200)
    expect(await pdf.text()).toBe('%PDF-1.4')
    expect((await fetch(`${s.url}${hidden.replace(/relatorio\.pdf$/, '.env')}`)).status).toBe(403)
    expect((await fetch(`${s.url}${hidden.replace(/relatorio\.pdf$/, 'sub/.segredo')}`)).status).toBe(403)
    // HTML na raiz do projeto: o .env da raiz segue fora do alcance.
    writeFileSync(join(s.dir, 'raiz.html'), '<h1>raiz</h1>')
    writeFileSync(join(s.dir, '.env'), 'TOKEN=123')
    const root = (await (await fetch(`${s.url}/api/file-link?project=p&path=raiz.html`, { headers: { cookie: s.cookie } })).json()).raw as string
    expect((await fetch(`${s.url}${root}`)).status).toBe(200)
    expect((await fetch(`${s.url}${root.replace(/raiz\.html$/, '.env')}`)).status).toBe(403)
    // Desvincular o celular derruba os links que ele abriu.
    s.server.revoke(s.device)
    expect((await fetch(`${s.url}${raw}`)).status).toBe(403)
    expect((await fetch(`${s.url}${raw.replace(/^\/raw\/[^/]+/, '/raw/inventado')}`)).status).toBe(403)
  })
})

describe('uso, conta e avisos do PC pelo celular', () => {
  it('mostra limites e contas, troca a conta e muda os avisos do PC', async () => {
    const s = await setup()
    expect((await fetch(`${s.url}/api/usage`)).status).toBe(401)
    const read = async (): Promise<{ usage: { agent: string }[]; accounts: { email: string; active: boolean }[] }> => (await fetch(`${s.url}/api/usage`, { headers: { cookie: s.cookie } })).json()
    const before = await read()
    expect(before.usage.map((usage) => usage.agent)).toEqual(['claude', 'codex'])
    expect(before.accounts.map((account) => [account.email, account.active])).toEqual([['a1@exemplo.com', true], ['a2@exemplo.com', false]])
    expect((await action(s.url, s.cookie, { type: 'switch-account', accountId: 'a2' })).status).toBe(200)
    expect(s.switched).toEqual(['a2'])
    expect((await read()).accounts.find((account) => account.active)?.email).toBe('a2@exemplo.com')

    const stream = await events(s.url, s.cookie)
    expect(s.runtime.snapshot().alerts).toEqual({ sound: true, windowsNotification: true })
    expect((await action(s.url, s.cookie, { type: 'alerts', alerts: { sound: false, windowsNotification: true } })).status).toBe(200)
    expect(s.runtime.snapshot().alerts).toEqual({ sound: false, windowsNotification: true })
    await expect.poll(() => stream.text()).toContain('"alerts":{"sound":false,"windowsNotification":true}')
    expect((await action(s.url, s.cookie, { type: 'alerts', alerts: { sound: 'não' } })).status).toBe(400)
  })
})

describe('métricas da sessão pelo celular', () => {
  const jsonl = (lines: unknown[]): string => lines.map((l) => JSON.stringify(l)).join(String.fromCharCode(10)) + String.fromCharCode(10)
  const at = (ms: number): string => new Date(Date.now() - 60_000 + ms).toISOString()
  const answer = (ms: number, id: string, model: string, output: number, extra: Record<string, unknown> = {}) => [
    { type: 'api-request', id: `req-${id}`, timestamp: at(ms - 500), ...extra },
    { type: 'assistant', timestamp: at(ms), requestRef: `req-${id}`, message: { id, model, usage: { output_tokens: output }, content: [] }, ...extra }
  ]

  it('lê pela aba o transcript do Claude no projeto dela, com os subagentes, e o dia inteiro', async () => {
    const s = await setup()
    const sessionId = '6a1f3c2e-8b4d-4e5f-9a7b-1c2d3e4f5a6b'
    const folder = claudeProjectDir(s.claudeRoot, s.dir)
    mkdirSync(join(folder, sessionId, 'subagents'), { recursive: true })
    writeFileSync(join(folder, `${sessionId}.jsonl`), jsonl([...answer(1000, 'a', 'claude-opus-5-5', 1000), ...answer(5000, 'b', 'claude-opus-5-5', 400)]))
    writeFileSync(join(folder, sessionId, 'subagents', 'agent-x.jsonl'), jsonl(answer(3000, 's', 'claude-sonnet-5-5', 2000, { isSidechain: true })))
    // Conversa de dois dias atrás: fica fora do "Hoje".
    const old = join(folder, '0c0c0c0c-2222-4333-8444-555555555555.jsonl')
    writeFileSync(old, jsonl(answer(-2 * 86_400_000, 'v', 'claude-haiku-5-5', 300)))
    utimesSync(old, new Date(Date.now() - 2 * 86_400_000), new Date(Date.now() - 2 * 86_400_000))
    s.addTab('com-agente', { kind: 'claude', sessionId })
    s.addTab('terminal')

    const read = (path: string, cookie = s.cookie): Promise<Response> => fetch(`${s.url}/api/metrics/${path}`, { headers: { cookie } })
    expect((await read('session?tab=com-agente', '')).status).toBe(401)
    const response = await read('session?tab=com-agente')
    expect(response.status).toBe(200)
    const metrics: SessionMetrics = await response.json()
    expect(metrics.sessionId).toBe(sessionId)
    expect(metrics.responses.map((r) => [r.model, r.outputTokens])).toEqual([['claude-opus-5-5', 1000], ['claude-opus-5-5', 400]])
    expect(metrics.subagentResponses.map((r) => r.model)).toEqual(['claude-sonnet-5-5'])

    const terminal = await read('session?tab=terminal')
    expect(terminal.status).toBe(400)
    expect((await terminal.json()).error).toBe('Esta aba é um terminal, sem métricas de IA.')
    expect((await read('session?tab=nao-existe')).status).toBe(400)

    const day: DayPoint[] = await (await read(`day?since=${Date.now() - 3_600_000}`)).json()
    expect(day.filter((point) => point.agent === 'claude').map((point) => point.model).sort()).toEqual(['claude-opus-5-5', 'claude-opus-5-5', 'claude-sonnet-5-5'])
    expect((await read('day?since=amanhã')).status).toBe(400)
  })
})

describe('modo leitura do celular', () => {
  it('lê a conversa do Claude pela aba, página a página e o que chegou depois, sem mexer no tamanho do terminal do PC', async () => {
    const s = await setup()
    const sessionId = '7b2e4d6f-1a3c-4b5d-8e9f-0a1b2c3d4e5f'
    const folder = claudeProjectDir(s.claudeRoot, s.dir)
    mkdirSync(folder, { recursive: true })
    const file = join(folder, `${sessionId}.jsonl`)
    const line = (uuid: string, type: 'user' | 'assistant', text: string): string =>
      JSON.stringify({ type, uuid, timestamp: '2026-11-24T10:00:00.000Z', isSidechain: false, message: { role: type, content: type === 'user' ? text : [{ type: 'text', text }] } }) + '\n'
    writeFileSync(file, line('u1', 'user', 'primeira') + line('a1', 'assistant', 'resposta 1') + line('u2', 'user', 'segunda') + line('a2', 'assistant', 'resposta 2') + JSON.stringify({ type: 'api-request', querySource: 'repl_main_thread', params: { model: 'claude-opus-5-5', output_config: { effort: 'high' } } }) + '\n' + JSON.stringify({ type: 'permission-mode', permissionMode: 'plan' }) + '\n')
    s.addTab('c', { kind: 'claude', sessionId })
    s.terminals.spawn('c', s.dir, 100, 30)
    s.runtime.launched('c', DESKTOP, { cols: 100, rows: 30 })
    s.addTab('t')

    const read = (query: string, cookie = s.cookie): Promise<Response> => fetch(`${s.url}/api/transcript?${query}`, { headers: { cookie } })
    const texts = (page: TranscriptPage): string[] => page.items.map((item) => ('text' in item ? item.text : item.kind))
    expect((await read('tab=c', '')).status).toBe(401)
    const last: TranscriptPage = await (await read('tab=c&limit=2')).json()
    expect(texts(last)).toEqual(['segunda', 'resposta 2'])
    expect(last.atStart).toBe(false)
    expect(last.status).toEqual({ model: 'claude-opus-5-5', effort: 'high', mode: 'plan' })
    const first: TranscriptPage = await (await read(`tab=c&before=${last.start}&limit=2`)).json()
    expect(texts(first)).toEqual(['primeira', 'resposta 1'])
    expect(first.atStart).toBe(true)
    appendFileSync(file, line('u3', 'user', 'terceira'))
    const next: TranscriptPage = await (await read(`tab=c&after=${last.end}`)).json()
    expect(texts(next)).toEqual(['terceira'])

    const shell = await read('tab=t')
    expect(shell.status).toBe(400)
    expect((await shell.json()).error).toBe('Esta aba é um terminal, sem conversa para ler.')
    expect((await read('tab=c&limit=999')).status).toBe(400)
    expect((await read('tab=c&after=-1')).status).toBe(400)

    // O modo leitura nunca manda attach: a tecla do celular chega ao terminal e o PC continua com a largura dele.
    expect((await action(s.url, s.cookie, { type: 'keys', tabId: 'c', data: width('K') })).status).toBe(200)
    await expect.poll(() => s.desktop(), { timeout: 15000 }).toContain('K=100')
    expect(s.sizes).toEqual([])
    expect(s.runtime.sizes.holder('c')).toBe(DESKTOP)
  })
})

describe('projeto renomeado pelo celular', () => {
  it('muda só o nome, avisa o PC, e nome vazio volta ao nome da pasta', async () => {
    const s = await setup()
    const name = (): string => s.runtime.snapshot().projects.find((project) => project.id === 'p')!.name
    const stream = await events(s.url, s.cookie)
    expect((await action(s.url, s.cookie, { type: 'rename-project', projectId: 'p', name: '  Meu app  ' })).status).toBe(200)
    expect(name()).toBe('Meu app')
    expect(s.runtime.snapshot().projects[0]!.path).toBe(s.dir)
    await expect.poll(() => stream.text()).toContain('"name":"Meu app"')
    expect((await action(s.url, s.cookie, { type: 'rename-project', projectId: 'p', name: '' })).status).toBe(200)
    expect(name()).toBe(basename(s.dir))
    expect((await action(s.url, s.cookie, { type: 'rename-project', projectId: 'inventado', name: 'x' })).status).toBe(400)
  })
})

describe('conversa salva retomada pelo celular', () => {
  it('a aba nasce com o nome da conversa e já ligada a ela, como no painel do PC', async () => {
    const s = await setup()
    const home = mkdtempSync(join(tmpdir(), 'kora-home-'))
    const previous = process.env['USERPROFILE']
    process.env['USERPROFILE'] = home
    try {
      const sessionId = '0d9c6a52-3c1e-4c55-9d0e-8f3b9a2e7c11'
      const folder = claudeProjectDir(join(home, '.claude'), s.dir)
      mkdirSync(folder, { recursive: true })
      writeFileSync(join(folder, `${sessionId}.jsonl`), [
        { type: 'user', message: { role: 'user', content: 'deixe a vitrine mais clara' } },
        { type: 'ai-title', aiTitle: 'Revisar estilos da vitrine' }
      ].map((line) => JSON.stringify(line)).join('\n') + '\n')
      const opened = await action(s.url, s.cookie, { type: 'open-session', projectId: 'p', agent: { kind: 'claude', sessionId }, cols: 80, rows: 24 })
      expect(opened.status).toBe(200)
      const { tabId } = await opened.json()
      expect(s.runtime.snapshot().tabs.find((tab) => tab.id === tabId)).toMatchObject({ title: 'Revisar estilos da vitrine', titleLocked: false, agent: { kind: 'claude', sessionId } })
      // Tocar de novo na mesma conversa vai para a aba que já existe.
      expect((await (await action(s.url, s.cookie, { type: 'open-session', projectId: 'p', agent: { kind: 'claude', sessionId }, cols: 80, rows: 24 })).json()).tabId).toBe(tabId)
    } finally {
      if (previous === undefined) delete process.env['USERPROFILE']
      else process.env['USERPROFILE'] = previous
    }
  })
})

describe('lateral organizada pelo celular', () => {
  // Três projetos de pastas reais e uma categoria, como o PC tem salvo.
  async function organized(): Promise<Setup & { folder(id: string): string }> {
    const root = mkdtempSync(join(tmpdir(), 'kora-lateral-'))
    for (const name of ['q', 'r']) mkdirSync(join(root, name))
    const s = await setup(undefined, (dir) => ({
      groups: [{ id: 'g', name: 'Empresa' }],
      projects: [{ id: 'p', name: 'Projeto', path: dir }, { id: 'q', name: 'Q', path: join(root, 'q') }, { id: 'r', name: 'R', path: join(root, 'r'), groupId: 'g' }]
    }))
    return { ...s, folder: (id) => s.runtime.snapshot().projects.find((p) => p.id === id)!.path }
  }
  const where = (state: Pick<KoraState, 'projects'>): string => state.projects.map((p) => `${p.id}:${p.hidden ? 'oculto' : p.groupId ?? '-'}`).join(' ')
  // O último estado que o celular recebeu pelo fluxo de eventos, que é o mesmo que a janela do PC recebe.
  const lastState = (text: string): Pick<KoraState, 'projects'> => JSON.parse([...text.matchAll(/event: state\ndata: (.*)\n\n/g)].at(-1)![1]!)

  it('move projeto para a categoria, sobe e desce dentro dela, oculta e devolve; o PC recebe cada mudança', async () => {
    const s = await organized()
    const state = (): Pick<KoraState, 'projects'> => s.runtime.snapshot()
    const stream = await events(s.url, s.cookie)
    expect((await action(s.url, s.cookie, { type: 'place-project', projectId: 'p', section: { hidden: false, groupId: 'g' } })).status).toBe(200)
    expect(where(state())).toBe('q:- r:g p:g')
    await expect.poll(() => where(lastState(stream.text()))).toBe('q:- r:g p:g')
    expect((await action(s.url, s.cookie, { type: 'move-project', projectId: 'p', delta: -1 })).status).toBe(200)
    expect(where(state())).toBe('q:- p:g r:g')
    // Na ponta não troca de categoria nem dá a volta.
    expect((await action(s.url, s.cookie, { type: 'move-project', projectId: 'p', delta: -1 })).status).toBe(200)
    expect(where(state())).toBe('q:- p:g r:g')
    expect((await action(s.url, s.cookie, { type: 'move-project', projectId: 'p', delta: 1 })).status).toBe(200)
    expect(where(state())).toBe('q:- r:g p:g')
    expect((await action(s.url, s.cookie, { type: 'place-project', projectId: 'r', section: { hidden: true } })).status).toBe(200)
    expect(where(state())).toBe('q:- p:g r:oculto')
    expect((await action(s.url, s.cookie, { type: 'place-project', projectId: 'p', section: { hidden: false, groupId: null } })).status).toBe(200)
    expect(where(state())).toBe('q:- p:- r:oculto')
    await expect.poll(() => where(lastState(stream.text()))).toBe('q:- p:- r:oculto')

    // Categoria que não existe e projeto desconhecido são recusados sem mexer em nada.
    const before = JSON.stringify(state())
    expect((await action(s.url, s.cookie, { type: 'place-project', projectId: 'q', section: { hidden: false, groupId: 'inventada' } })).status).toBe(400)
    expect((await action(s.url, s.cookie, { type: 'place-project', projectId: 'inventado', section: { hidden: true } })).status).toBe(400)
    expect((await action(s.url, s.cookie, { type: 'move-project', projectId: 'q', delta: 2 })).status).toBe(400)
    expect(JSON.stringify(state())).toBe(before)
    expect((await fetch(`${s.url}/api/action`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ type: 'move-project', projectId: 'q', delta: 1 }) })).status).toBe(401)
  })

  it('cria, renomeia, aninha, ordena, oculta e apaga categoria; apagar devolve os projetos sem tocar nas pastas', async () => {
    const s = await organized()
    const group = async (body: unknown): Promise<Response> => action(s.url, s.cookie, { type: 'group', action: body })
    const created = await group({ kind: 'create', name: '  Cliente  ', parentId: 'g' })
    expect(created.status).toBe(200)
    const { groupId } = await created.json()
    expect(s.runtime.snapshot().groups.find((g) => g.id === groupId)).toEqual({ id: groupId, name: 'Cliente', parentId: 'g' })
    expect((await action(s.url, s.cookie, { type: 'place-project', projectId: 'q', section: { hidden: false, groupId } })).status).toBe(200)
    expect((await group({ kind: 'rename', id: groupId, name: 'Cliente X' })).status).toBe(200)
    expect(s.runtime.snapshot().groups.find((g) => g.id === groupId)?.name).toBe('Cliente X')
    // Dentro de uma filha dela mesma, nome vazio e categoria desconhecida: recusados.
    expect((await group({ kind: 'nest', id: 'g', parentId: groupId })).status).toBe(400)
    expect((await group({ kind: 'rename', id: 'g', name: '   ' })).status).toBe(400)
    expect((await group({ kind: 'hide', id: 'inventada', hidden: true })).status).toBe(400)
    expect((await group({ kind: 'create', name: 'Órfã', parentId: 'inventada' })).status).toBe(400)
    expect(s.runtime.snapshot().groups.map((g) => g.id)).toEqual(['g', groupId])

    expect((await group({ kind: 'nest', id: groupId, parentId: null })).status).toBe(200)
    expect(s.runtime.snapshot().groups.find((g) => g.id === groupId)?.parentId).toBeUndefined()
    expect((await group({ kind: 'move', id: groupId, delta: -1 })).status).toBe(200)
    expect(s.runtime.snapshot().groups.map((g) => g.id)).toEqual([groupId, 'g'])
    expect((await group({ kind: 'hide', id: 'g', hidden: true })).status).toBe(200)
    expect(s.runtime.snapshot().groups.find((g) => g.id === 'g')?.hidden).toBe(true)

    expect((await group({ kind: 'remove', id: 'g' })).status).toBe(200)
    expect(s.runtime.snapshot().groups.map((g) => g.id)).toEqual([groupId])
    expect(s.runtime.snapshot().projects.map((p) => p.id).sort()).toEqual(['p', 'q', 'r'])
    expect(s.runtime.snapshot().projects.find((p) => p.id === 'r')?.groupId).toBeUndefined()
    expect(s.runtime.snapshot().projects.find((p) => p.id === 'q')?.groupId).toBe(groupId)
    expect(existsSync(s.folder('r'))).toBe(true)
  })

  it('remover da lista fecha os terminais do projeto e para de observá-lo, mas a pasta e os arquivos ficam', async () => {
    const s = await organized()
    writeFileSync(join(s.dir, 'importante.txt'), 'não apague')
    desktopTab(s, 't', 80, 24)
    expect(s.terminals.pids().has('t')).toBe(true)
    expect((await action(s.url, s.cookie, { type: 'remove-project', projectId: 'p' })).status).toBe(200)
    expect(s.runtime.snapshot().projects.map((p) => p.id)).toEqual(['q', 'r'])
    expect(s.runtime.snapshot().tabs).toEqual([])
    await expect.poll(() => s.terminals.pids().has('t')).toBe(false)
    expect(s.unwatched).toEqual(['p'])
    expect(readFileSync(join(s.dir, 'importante.txt'), 'utf8')).toBe('não apague')
    expect((await action(s.url, s.cookie, { type: 'remove-project', projectId: 'p' })).status).toBe(400)
  })
})

describe('arquivos criados, renomeados, movidos, duplicados e apagados pelo celular', () => {
  const entry = (s: Setup, body: Record<string, unknown>, cookie = s.cookie): Promise<Response> =>
    fetch(`${s.url}/api/entry`, { method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify({ projectId: 'p', ...body }) })
  const error = async (response: Response): Promise<string> => {
    expect(response.status).toBeGreaterThanOrEqual(400)
    return (await response.json()).error
  }

  it('cria arquivo e pasta com caminho aninhado e recusa nome reservado, item que já existe, .git e fora do projeto', async () => {
    const s = await setup()
    const outside = dirname(s.dir)
    const made = await entry(s, { op: 'create', parent: '', name: 'src/lib/novo.ts', kind: 'file' })
    expect(made.status).toBe(200)
    expect(await made.json()).toEqual({ path: join('src', 'lib', 'novo.ts') })
    expect(readFileSync(join(s.dir, 'src', 'lib', 'novo.ts'), 'utf8')).toBe('')
    expect(await (await entry(s, { op: 'create', parent: 'src', name: 'docs', kind: 'dir' })).json()).toEqual({ path: join('src', 'docs') })
    expect(statSync(join(s.dir, 'src', 'docs')).isDirectory()).toBe(true)

    expect(await error(await entry(s, { op: 'create', parent: 'src', name: 'lib/novo.ts', kind: 'file' }))).toBe('Já existe "novo.ts" em "lib".')
    expect(await error(await entry(s, { op: 'create', parent: '', name: 'con', kind: 'file' }))).toBe('"con" é um nome reservado do Windows.')
    expect(await error(await entry(s, { op: 'create', parent: '', name: 'a<b', kind: 'file' }))).toMatch(/^O nome não pode conter </)
    expect(await error(await entry(s, { op: 'create', parent: '', name: '../fora.txt', kind: 'file' }))).toBe('O caminho não pode ter "..".')
    expect(await error(await entry(s, { op: 'create', parent: '..', name: 'fora.txt', kind: 'file' }))).toMatch(/^Caminho fora do projeto/)
    expect(existsSync(join(outside, 'fora.txt'))).toBe(false)
    mkdirSync(join(s.dir, '.git'))
    expect(await error(await entry(s, { op: 'create', parent: '.git', name: 'hooks.txt', kind: 'file' }))).toBe('Não é possível criar no .git.')
    expect(existsSync(join(s.dir, '.git', 'hooks.txt'))).toBe(false)
    expect((await entry(s, { op: 'create', parent: '', name: 'x.txt', kind: 'file' }, '')).status).toBe(401)
    expect(existsSync(join(s.dir, 'x.txt'))).toBe(false)
  })

  it('renomeia, move para outra pasta e duplica sem sobrescrever nada', async () => {
    const s = await setup()
    mkdirSync(join(s.dir, 'docs'))
    writeFileSync(join(s.dir, 'nota.md'), 'texto da nota')
    writeFileSync(join(s.dir, 'outra.md'), 'outra')
    writeFileSync(join(s.dir, 'docs', 'nota-final.md'), 'já estava em docs')

    expect(await error(await entry(s, { op: 'rename', path: 'nota.md', name: 'outra.md' }))).toBe('Já existe "outra.md" nessa pasta.')
    expect(await error(await entry(s, { op: 'rename', path: 'nota.md', name: 'docs/x.md' }))).toMatch(/^O nome não pode conter \//)
    expect(await error(await entry(s, { op: 'rename', path: 'nota.md', name: '.git' }))).toBe('Não é possível renomear para ou dentro do .git.')
    expect(readFileSync(join(s.dir, 'outra.md'), 'utf8')).toBe('outra')
    expect(await (await entry(s, { op: 'rename', path: 'nota.md', name: 'nota-final.md' })).json()).toEqual({ path: 'nota-final.md' })

    expect(await error(await entry(s, { op: 'move', path: 'nota-final.md', to: 'docs' }))).toBe('Já existe "nota-final.md" na pasta de destino.')
    expect(readFileSync(join(s.dir, 'docs', 'nota-final.md'), 'utf8')).toBe('já estava em docs')
    expect(await error(await entry(s, { op: 'move', path: 'outra.md', to: '..' }))).toMatch(/^Caminho fora do projeto/)
    expect(await error(await entry(s, { op: 'move', path: 'docs', to: 'docs' }))).toBe('Não é possível mover a pasta "docs" para dentro dela mesma.')
    expect((await entry(s, { op: 'move', path: 'outra.md', to: 'sumiu' })).status).toBe(404)
    expect(await (await entry(s, { op: 'move', path: 'outra.md', to: 'docs' })).json()).toEqual({ path: join('docs', 'outra.md') })
    expect(existsSync(join(s.dir, 'outra.md'))).toBe(false)
    expect(readFileSync(join(s.dir, 'docs', 'outra.md'), 'utf8')).toBe('outra')

    expect(await (await entry(s, { op: 'duplicate', path: join('docs', 'outra.md') })).json()).toEqual({ path: join('docs', 'outra (2).md') })
    expect(readFileSync(join(s.dir, 'docs', 'outra (2).md'), 'utf8')).toBe('outra')
    expect(await (await entry(s, { op: 'duplicate', path: 'nota-final.md' })).json()).toEqual({ path: 'nota-final (2).md' })
    expect(await error(await entry(s, { op: 'duplicate', path: '..' }))).toMatch(/^Caminho fora do projeto|raiz do projeto/)
  })

  it('apaga mandando para a Lixeira e recusa a raiz do projeto, o .git e o que está fora dele', async () => {
    const s = await setup()
    mkdirSync(join(s.dir, 'pasta'))
    writeFileSync(join(s.dir, 'pasta', 'dentro.txt'), 'x')
    writeFileSync(join(dirname(s.dir), 'vizinho.txt'), 'de fora')
    mkdirSync(join(s.dir, '.git'))

    expect(await (await entry(s, { op: 'trash', path: 'pasta' })).json()).toEqual({ path: '' })
    expect(existsSync(join(s.dir, 'pasta'))).toBe(false)
    expect(s.trashed.map((t) => t.from)).toEqual([join(s.dir, 'pasta')])
    expect(readFileSync(join(s.trashed[0]!.to, 'dentro.txt'), 'utf8')).toBe('x')

    for (const path of ['.', 'pasta/..', join('src', '..')]) {
      expect(await error(await entry(s, { op: 'trash', path }))).toBe('A pasta do projeto não pode ser excluída por aqui.')
    }
    expect(await error(await entry(s, { op: 'trash', path: '.git' }))).toBe('Não é possível excluir o .git.')
    expect(await error(await entry(s, { op: 'trash', path: '../vizinho.txt' }))).toMatch(/^Caminho fora do projeto/)
    expect((await entry(s, { op: 'trash', path: 'sumiu.txt' })).status).toBe(404)
    expect((await entry(s, { op: 'trash', path: '' })).status).toBe(400)
    expect(s.trashed).toHaveLength(1)
    expect(existsSync(s.dir) && existsSync(join(s.dir, '.git')) && existsSync(join(dirname(s.dir), 'vizinho.txt'))).toBe(true)
  })

  it('a pasta listada pelo celular passa a ser observada: o que muda no disco chega ao celular pelo fluxo de eventos', async () => {
    const s = await setup()
    mkdirSync(join(s.dir, 'docs'))
    const stream = await events(s.url, s.cookie)
    expect((await fetch(`${s.url}/api/files?project=p&path=docs`, { headers: { cookie: s.cookie } })).status).toBe(200)
    writeFileSync(join(s.dir, 'docs', 'do-agente.md'), 'novo')
    await expect.poll(() => stream.text(), { timeout: 5000 }).toMatch(/event: files\ndata: \{"projectId":"p","dirs":\["docs"\]/)
  })
})

describe('link tocado no terminal do celular', () => {
  it('vira arquivo do projeto só quando existe dentro da pasta dele', async () => {
    const s = await setup()
    mkdirSync(join(s.dir, 'src'), { recursive: true })
    writeFileSync(join(s.dir, 'src', 'app.ts'), 'export {}')
    writeFileSync(join(dirname(s.dir), 'fora.ts'), 'export {}')
    const resolveLink = async (text: string, project = 'p'): Promise<Response> =>
      fetch(`${s.url}/api/resolve-link?project=${project}&text=${encodeURIComponent(text)}`, { headers: { cookie: s.cookie } })

    expect(await (await resolveLink('src/app.ts:12')).json()).toEqual({ rel: join('src', 'app.ts'), line: 12 })
    expect(await (await resolveLink(join(s.dir, 'src', 'app.ts'))).json()).toEqual({ rel: join('src', 'app.ts'), line: null })
    expect(await (await resolveLink('src/nao-existe.ts')).json()).toBeNull()
    expect(await (await resolveLink('../fora.ts')).json()).toBeNull()
    expect(await (await resolveLink('src')).json()).toBeNull()
    expect((await resolveLink('src/app.ts', 'inventado')).status).toBe(400)
    expect((await fetch(`${s.url}/api/resolve-link?project=p&text=src/app.ts`)).status).toBe(401)
  })
})

describe('abas alteradas por dois clientes', () => {
  it('salvamento atrasado do desktop preserva aba criada no celular', () => {
    const a = { id: 'a', projectId: 'p', title: 'A', titleLocked: false, agent: null }
    const b = { ...a, id: 'b', title: 'B' }
    const state = { ...emptyState(), projects: [{ id: 'p', name: 'P', path: tmpdir() }], tabs: [a, b] }
    expect(mergeTabs(state, [a], [a]).tabs.map((tab) => tab.id)).toEqual(['a', 'b'])
  })

  it('salvamento atrasado não recria aba fechada nem desfaz nome alterado no celular', () => {
    const a = { id: 'a', projectId: 'p', title: 'A', titleLocked: false, agent: null }
    const b = { ...a, id: 'b', title: 'B' }
    const state = { ...emptyState(), projects: [{ id: 'p', name: 'P', path: tmpdir() }], tabs: [{ ...a, title: 'Nome mobile', titleLocked: true }] }
    expect(mergeTabs(state, [a, b], [a, b]).tabs.map((tab) => tab.title)).toEqual(['Nome mobile'])
  })
})
