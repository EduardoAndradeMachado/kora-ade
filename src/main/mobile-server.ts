import type { SessionEvent } from '../shared/agent-session'
import { createServer, type Server, type ServerResponse, type IncomingMessage } from 'node:http'
import { randomBytes } from 'node:crypto'
import { createReadStream, existsSync, mkdirSync, realpathSync, statSync } from 'node:fs'
import { createSocket } from 'node:dgram'
import { hostname, networkInterfaces } from 'node:os'
import { readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, extname, join, resolve, sep } from 'node:path'
import { promisify } from 'node:util'
import { brotliCompress, constants as zlibConstants, gzip } from 'node:zlib'
import QRCode from 'qrcode'
import { z } from 'zod'
import { ChatCommandSchema, ChatTabSchema, DeviceNameSchema, EntryActionSchema, FileSaveSchema, FolderCreateSchema, MobileCommandSchema, type MobileFilesEvent, type MobilePairing, type MobileStatus, type TerminalSizeEvent } from '../shared/mobile'
import { MobilePairingStore } from './mobile-pairing'
import { MAX_PASTED_IMAGE_BYTES, savePastedImage } from './pasted-image'
import { MAX_PASTED_FILE_BYTES, savePastedFile } from './pasted-file'
import { imageTypeOf } from '../shared/image-bytes'
import { ConflictError } from './files'
import type { MobileRuntime } from './mobile-runtime'
import { TRANSCRIPT_PAGE_MAX, type TranscriptEvent } from '../shared/transcript'
import type { TLSSocket } from 'node:tls'
import { RelayLink } from './remote/link'
import { TranscriberUnavailableError, type Transcribe } from './transcriber'

export function isLocalAddress(address: string): boolean {
  const ip = address.replace(/^::ffff:/, '')
  if (ip === '::1') return true
  const parts = ip.split('.').map(Number)
  if (parts.length !== 4 || parts.some((p) => !Number.isInteger(p) || p < 0 || p > 255)) return false
  return parts[0] === 127 || parts[0] === 10 || (parts[0] === 192 && parts[1] === 168) ||
    (parts[0] === 172 && parts[1]! >= 16 && parts[1]! <= 31) || (parts[0] === 169 && parts[1] === 254)
}

function interfaceAddresses(accept: (address: string) => boolean): string[] {
  return [...new Set(Object.values(networkInterfaces()).flatMap((interfaces) =>
    (interfaces ?? []).filter((i) => i.family === 'IPv4' && !i.internal && accept(i.address)).map((i) => i.address)
  ))]
}

export const localAddresses = (): string[] => interfaceAddresses(isLocalAddress)

// Adaptador de VM (VMware, Hyper-V, WSL) também tem endereço de rede local, mas o celular não o alcança. O endereço
// certo é o da rota padrão: connect em UDP não manda pacote, só pergunta ao sistema por qual interface sairia.
async function routedAddress(): Promise<string | null> {
  return new Promise((resolvePromise) => {
    const socket = createSocket('udp4')
    const finish = (address: string | null): void => { socket.close(); resolvePromise(address) }
    socket.once('error', () => finish(null))
    socket.connect(53, '1.1.1.1', () => finish(socket.address().address))
  })
}

export async function preferredAddress(): Promise<string | null> {
  const local = localAddresses()
  const routed = await routedAddress()
  return routed && local.includes(routed) ? routed : local[0] ?? null
}

const contentTypes: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.htm': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.woff': 'font/woff', '.ttf': 'font/ttf', '.png': 'image/png',
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.avif': 'image/avif', '.bmp': 'image/bmp', '.ico': 'image/x-icon',
  '.pdf': 'application/pdf', '.json': 'application/json; charset=utf-8', '.webmanifest': 'application/manifest+json', '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/plain; charset=utf-8', '.mp4': 'video/mp4', '.webm': 'video/webm', '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.ogg': 'audio/ogg', '.oga': 'audio/ogg', '.opus': 'audio/ogg',
  '.m4a': 'audio/mp4', '.aac': 'audio/aac', '.flac': 'audio/flac', '.weba': 'audio/webm', '.wasm': 'application/wasm'
}
// Um intervalo só ("bytes=0-", "bytes=100-199", "bytes=-500"), que é o que o player do navegador pede. Pedido que
// não se entende (vários intervalos, "bytes=9-6") recebe o arquivo inteiro, como manda a RFC 9110.
export function byteRange(header: string | undefined, size: number): { start: number; end: number } | 'invalid' | null {
  const match = /^bytes=(\d*)-(\d*)$/.exec(header?.trim() ?? '')
  if (!match || (match[1] === '' && match[2] === '')) return null
  if (match[1] !== '' && match[2] !== '' && Number(match[1]) > Number(match[2])) return null
  const start = match[1] === '' ? Math.max(0, size - Number(match[2])) : Number(match[1])
  const end = match[1] === '' || match[2] === '' ? size - 1 : Math.min(Number(match[2]), size - 1)
  return start > end || start >= size ? 'invalid' : { start, end }
}

const PDFJS_DIRS = new Set(['wasm', 'cmaps', 'standard_fonts', 'iccs'])
// Texto comprime bem (o JavaScript da página cai para menos de um terço); imagem e fonte já vêm comprimidas.
const COMPRESSIBLE = new Set(['.html', '.js', '.mjs', '.css', '.svg', '.json', '.webmanifest'])
const brotli = promisify(brotliCompress)
const gzipAsync = promisify(gzip)
const AUDIO_EXTENSIONS: Record<string, string> = { 'audio/ogg': 'ogg', 'audio/webm': 'webm', 'audio/mp4': 'm4a', 'audio/aac': 'aac', 'audio/mpeg': 'mp3', 'audio/wav': 'wav' }
// O app para de gravar em 15 minutos, uns 3 MB em Opus a 24 kbps. O corpo tem 60 s para chegar (requestTimeout):
// 8 MB ainda sobem num Wi-Fi de 1 Mbps.
const MAX_AUDIO_BYTES = 8 * 1024 * 1024
// Link de leitura dos arquivos de um projeto, para o HTML aberto no celular carregar o CSS e as imagens dele por
// caminho relativo. Vale por pouco tempo e só lê: a página roda isolada (sandbox) e não recebe o pareamento.
const RAW_LINK_MS = 30 * 60_000
// certificado: o app novo informa a impressão digital do certificado dele, para depois entrar pelo relay sem cookie.
const TranscriptQuerySchema = z.object({
  tab: z.string().min(1).max(200),
  before: z.coerce.number().int().min(0).optional(),
  after: z.coerce.number().int().min(0).optional(),
  limit: z.coerce.number().int().min(1).max(TRANSCRIPT_PAGE_MAX).default(40)
})
const PairSchema = z.object({ code: z.string().min(1).max(100), name: z.string().max(60), certificado: z.string().regex(/^[0-9a-f]{64}$/).optional() })
// Envelope que chegou pelo relay: o aperto de mãos já provou qual celular é (o certificado registrado no pareamento).
type TunnelSocket = TLSSocket & { koraCertificate?: string }
const tunnelCertificate = (request: IncomingMessage): string | undefined => (request.socket as TunnelSocket).koraCertificate
const json = (response: ServerResponse, status: number, body: unknown): void => {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
  response.end(JSON.stringify(body))
}
const sendEvent = (response: ServerResponse, event: string, body: unknown): void => {
  if (response.writableLength > 1_048_576) { response.destroy(); return }
  response.write(`event: ${event}\ndata: ${JSON.stringify(body)}\n\n`)
}

export class MobileServer {
  readonly pairing: MobilePairingStore
  private server: Server | null = null
  private port = 0
  private started = Date.now()
  private readonly clients = new Set<{ device: string; response: ServerResponse; tunnel: boolean }>()
  // Fora de casa: o link com o relay e o atendimento que recebe os envelopes (não escuta porta nenhuma).
  private link: RelayLink | null = null
  private relayHost: string | null = null
  // O endereço da rota padrão, achado ao ligar a rede local (o status é síncrono e não pode perguntar ao sistema).
  private lanAddress: string | null = null
  private tunnel: Server | null = null
  private readonly tunnels = new Set<TunnelSocket>()
  private heartbeat: ReturnType<typeof setInterval> | null = null
  private readonly disconnectTimers = new Map<string, ReturnType<typeof setTimeout>>()
  // base: a pasta do arquivo aberto. O link só lê dali para baixo, e de quem pediu (some ao desvincular o celular).
  private readonly rawLinks = new Map<string, { projectId: string; base: string; device: string; until: number }>()

  constructor(private readonly options: {
    configFile: string
    rendererDir: string
    devUrl?: string
    devAssetRoots?: string[]
    // Pasta com o APK do app Android e a versão dele (scripts/android-apk.ts), levados no instalador do PC.
    androidDir?: string
    // Onde o print mandado pelo celular vira arquivo: a mesma pasta do Ctrl+V com imagem no PC.
    imageDir?: string
    // Onde o arquivo qualquer (PDF, planilha, texto) mandado pelo celular vira arquivo, uma pasta por envio.
    fileDir?: string
    // O áudio gravado no celular fica aqui só enquanto o Transcritor lê.
    audioDir?: string
    transcribe?: Transcribe
    // Decodificadores, fontes e mapas que o pdf.js do celular busca por URL (scripts/pdfjs-assets.ts).
    pdfjsDir?: string
    // O app do celular mostra "(Dev)" no nome: os dois Kora do mesmo PC têm o mesmo nome de computador.
    edition?: 'dev' | 'prod'
    runtime: MobileRuntime
    changed(): void
    // Pareou, renomeou, desvinculou, abriu ou fechou o Kora no celular: a tela do PC atualiza na hora.
    statusChanged?(status: MobileStatus): void
    port?: number
  }) {
    this.pairing = new MobilePairingStore(options.configFile)
  }

  status(): MobileStatus {
    return {
      enabled: this.server !== null,
      network: this.server !== null && localAddresses().length > 0,
      remote: this.link ? this.link.status : null,
      address: this.server ? this.lanAddress : null,
      account: this.pairing.remote.email ? { email: this.pairing.remote.email, admin: this.admin } : null,
      devices: this.pairing.devices.map((device) => {
        const online = this.online(device.id)
        const relay = [...this.clients].some((client) => client.device === device.id && client.tunnel)
        return { ...device, online, via: online ? (relay ? 'relay' as const : 'local' as const) : null }
      })
    }
  }

  // Reconectar (trocar de rede, recarregar a página) leva um instante; o aviso de queda espera o prazo da saída.
  private online(device: string): boolean {
    return this.disconnectTimers.has(device) || [...this.clients].some((client) => client.device === device)
  }

  private notify(): void { this.options.statusChanged?.(this.status()) }

  // Cookie não separa por porta: o Kora instalado e o Dev no mesmo PC mandariam o mesmo cookie e um apagaria o
  // pareamento do outro. Com o id no nome, cada um lê o seu.
  private cookieName(): string { return `kora-device-${this.pairing.serverId}` }

  private deviceToken(header: string): string {
    const cookies = new Map(header.split(';').map((part) => part.trim()).filter(Boolean).map((part) => {
      const at = part.indexOf('=')
      return [at < 0 ? part : part.slice(0, at), at < 0 ? '' : part.slice(at + 1)] as const
    }))
    // kora-device: o nome de antes do id, para quem já tinha pareado não precisar parear de novo.
    return cookies.get(this.cookieName()) ?? cookies.get('kora-device') ?? ''
  }

  async start(): Promise<MobileStatus> {
    if (this.server) return this.status()
    const server = this.createHttp()
    await new Promise<void>((resolvePromise, reject) => {
      const failed = (error: NodeJS.ErrnoException): void => reject(error.code === 'EADDRINUSE'
        ? new Error('Outro Kora aberto neste PC já está com a conexão do celular ligada. Desligue nele para ligar aqui.')
        : error)
      server.once('error', failed)
      server.listen(this.options.port ?? 43127, '0.0.0.0', () => {
        server.off('error', failed)
        resolvePromise()
      })
    })
    this.server = server
    this.port = (server.address() as { port: number }).port
    this.lanAddress = await preferredAddress()
    this.started = Date.now()
    this.pairing.setEnabled(true)
    if (this.options.audioDir) await this.dropStaleAudio(this.options.audioDir)
    this.keepClientsAlive()
    this.options.changed()
    this.notify()
    return this.status()
  }

  async stop(): Promise<MobileStatus> {
    this.pairing.setEnabled(false)
    // Só a rede local desliga: quem está pelo relay (Fora de casa ligado) continua.
    this.endClients((client) => !client.tunnel)
    const server = this.server
    this.server = null
    if (server) {
      server.closeAllConnections()
      await new Promise<void>((resolvePromise) => server.close(() => resolvePromise()))
    }
    this.releaseClientsIfIdle()
    this.options.changed()
    this.notify()
    return this.status()
  }

  // Fora de casa: o PC fica ligado ao relay e cada celular que chega por ele cai no mesmo atendimento da rede local.
  startRemote(url: string, client: string): MobileStatus {
    this.link?.stop()
    this.relayHost = new URL(url).host
    let connected = false
    this.link = new RelayLink({
      url,
      client,
      identity: this.pairing.identity(),
      onConnected: () => {
        this.syncRelay()
        this.refreshAccount()
      },
      accepts: (fingerprint) => this.pairing.deviceByCertificate(fingerprint) !== null || this.pairing.pairingOpen,
      deliver: (socket, fingerprint) => this.acceptTunnel(socket, fingerprint),
      onStatus: (status) => {
        // Queda da ligação com o relay vai para o errors.log: é o rastro de quando o celular fora de casa perdeu o PC.
        // A volta da suspensão reconecta direto ('conectando'); desligar de propósito é 'parado' e não conta.
        if (connected && (status.state === 'reconectando' || status.state === 'conectando')) console.error(`[fora de casa] a conexão com o relay caiu${status.error ? `: ${status.error}` : ''}`)
        connected = status.state === 'conectado'
        this.notify()
      }
    })
    this.link.start()
    this.keepClientsAlive()
    if (this.options.audioDir) void this.dropStaleAudio(this.options.audioDir).catch(() => {})
    this.notify()
    return this.status()
  }

  stopRemote(): MobileStatus {
    this.link?.stop()
    this.link = null
    this.relayHost = null
    this.endClients((client) => client.tunnel)
    for (const socket of this.tunnels) socket.destroy()
    this.tunnels.clear()
    this.releaseClientsIfIdle()
    this.notify()
    return this.status()
  }

  // O PC voltou da suspensão ou trocou de rede: a conexão com o relay é refeita na hora.
  reconnectRemote(): void { this.link?.reconnectNow() }

  // Se a conta deste PC é a do dono do servidor: vem do relay a cada conexão, e só serve para a tela mostrar o painel
  // (cada pedido de admin é conferido no relay de novo).
  private admin = false

  // Pedido de admin ao relay (visão geral, bloquear, desbloquear).
  adminRequest(body: Record<string, unknown>): Promise<unknown> {
    if (!this.link) return Promise.reject(new Error('Ligue o Fora de casa antes.'))
    return this.link.request(body)
  }

  // Sair da conta: o relay esquece este PC (e os celulares que só ele tinha), e o Fora de casa desliga.
  // Sair da conta só aqui no PC, depois de o relay confirmar (signOutRemote): sair sem avisar deixaria o PC e os
  // celulares na conta lá.
  async signOut(signOutRemote: () => Promise<void>): Promise<MobileStatus> {
    await signOutRemote()
    this.pairing.setRemote(false, null)
    this.admin = false
    return this.stopRemote()
  }

  private refreshAccount(): void {
    void this.link?.request<{ admin: boolean }>({ op: 'conta' }).then((account) => {
      if (this.admin === account.admin) return
      this.admin = account.admin
      this.notify()
    }, () => {})
  }

  // O relay só deixa passar os celulares que este PC informa, e um celular novo só durante o QR aberto. Vai a lista
  // inteira a cada vez: o relay troca a dele por esta, então pareamento desfeito some de lá também.
  // Falhou (banco do relay fora, prazo): tenta de novo em 30 s, senão o celular recém-pareado ficaria de fora até a
  // conexão cair e voltar.
  private syncRelay(): void {
    if (this.syncRetry) clearTimeout(this.syncRetry)
    this.syncRetry = null
    if (this.link?.status.state !== 'conectado') return
    void this.link.request({ op: 'sincronizar', celulares: this.pairing.relayDevices, pareamentoAte: this.pairing.pairingUntil }).catch(() => {
      this.syncRetry = setTimeout(() => this.syncRelay(), 30_000)
      this.syncRetry.unref()
    })
  }
  private syncRetry: NodeJS.Timeout | null = null

  acceptTunnel(socket: TLSSocket, certificate: string): void {
    const tunnel = socket as TunnelSocket
    tunnel.koraCertificate = certificate
    this.tunnels.add(tunnel)
    tunnel.once('close', () => this.tunnels.delete(tunnel))
    this.tunnel ??= this.createHttp()
    this.tunnel.emit('connection', tunnel)
  }

  private createHttp(): Server {
    const server = createServer((req, res) => { void this.handle(req, res) })
    // Print grande num Wi-Fi fraco leva mais de 10 s para subir. Conexão parada fica aberta 30 s: com os 5 s
    // padrão, o celular reaproveitava uma conexão que o PC acabara de fechar e a imagem falhava na primeira vez.
    server.requestTimeout = 60_000
    server.keepAliveTimeout = 30_000
    server.headersTimeout = 31_000
    return server
  }

  private keepClientsAlive(): void {
    this.heartbeat ??= setInterval(() => {
      for (const client of this.clients) client.response.write(': heartbeat\n\n')
    }, 15_000)
  }

  private releaseClientsIfIdle(): void {
    if (this.server || this.link) return
    if (this.heartbeat) clearInterval(this.heartbeat)
    this.heartbeat = null
  }

  private endClients(which: (client: { tunnel: boolean }) => boolean): void {
    for (const client of this.clients) if (which(client)) {
      client.response.end()
      this.clients.delete(client)
    }
    for (const device of this.pairing.devices) if (![...this.clients].some((client) => client.device === device.id)) {
      clearTimeout(this.disconnectTimers.get(device.id))
      this.disconnectTimers.delete(device.id)
      this.options.runtime.leave(device.id)
    }
  }

  // O QR leva também a impressão digital do PC (o app confere o PC no aperto de mãos) e o relay, para o app entrar de
  // fora depois. Pela rede local é o endereço de sempre: o app antigo e a página no navegador ignoram o que está no meio.
  // Só com Fora de casa ligado, o QR aponta para o relay, que responde 404 a quem o abrir no navegador.
  async invite(): Promise<MobilePairing> {
    const address = this.server ? await preferredAddress() : null
    if (!address && !this.relayHost) throw new Error(this.server ? 'Conecte o PC ao Wi-Fi ou ao cabo de rede para conectar o celular.' : 'Ative a conexão antes.')
    const invitation = this.pairing.invite()
    this.syncRelay()
    const pc = this.pairing.identity().fingerprint
    const link = address
      ? `http://${address}:${this.port}/?pc=${pc}${this.relayHost ? `&relay=${this.relayHost}` : ''}#pair=${invitation.code}`
      : `https://${this.relayHost}/?pc=${pc}#pair=${invitation.code}`
    const qr = (text: string): Promise<string> => QRCode.toDataURL(text, { width: 256, margin: 2, errorCorrectionLevel: 'M' })
    const apk = address && this.options.androidDir && existsSync(join(this.options.androidDir, 'kora-celular.apk')) ? `http://${address}:${this.port}/app/kora-celular.apk` : null
    return { url: link, qr: await qr(link), expiresAt: new Date(invitation.until).toISOString(), ...(apk ? { app: { url: apk, qr: await qr(apk) } } : {}) }
  }

  revoke(id: string): MobileStatus {
    this.pairing.revoke(id)
    this.syncRelay()
    this.options.runtime.leave(id)
    for (const [token, link] of this.rawLinks) if (link.device === id) this.rawLinks.delete(token)
    clearTimeout(this.disconnectTimers.get(id))
    this.disconnectTimers.delete(id)
    for (const client of this.clients) if (client.device === id) {
      sendEvent(client.response, 'revoked', {})
      client.response.end()
    }
    for (const socket of this.tunnels) if (socket.koraCertificate && this.pairing.deviceByCertificate(socket.koraCertificate) === null) socket.destroy()
    this.options.changed()
    this.notify()
    return this.status()
  }

  rename(id: string, name: string): MobileStatus {
    this.pairing.rename(id, DeviceNameSchema.parse(name))
    this.syncRelay()
    this.notify()
    return this.status()
  }

  publishState(): void {
    for (const client of this.clients) sendEvent(client.response, 'state', this.options.runtime.snapshot())
  }

  publishData(id: string, data: string, sequence: number): void {
    for (const client of this.clients) if (this.options.runtime.viewing(client.device, id)) sendEvent(client.response, 'terminal', { id, data, sequence })
  }

  // Aviso do observador de pastas do PC (project-watcher): a lista de arquivos aberta no celular relê a pasta que mudou.
  publishFiles(event: MobileFilesEvent): void {
    for (const client of this.clients) sendEvent(client.response, 'files', event)
  }

  publishSession(tabId: string, event: SessionEvent): void {
    for (const client of this.clients) sendEvent(client.response, 'session', { tabId, event })
  }

  publishTranscript(event: TranscriptEvent): void {
    for (const client of this.clients) sendEvent(client.response, 'transcript', event)
  }

  publishSize(event: TerminalSizeEvent): void {
    for (const client of this.clients) sendEvent(client.response, 'size', event)
  }

  private rawLink(projectId: string, rel: string, device: string): string {
    const now = Date.now()
    for (const [token, link] of this.rawLinks) if (link.until < now) this.rawLinks.delete(token)
    const token = randomBytes(18).toString('base64url')
    const parts = rel.split(/[\\/]/).filter(Boolean)
    this.rawLinks.set(token, { projectId, base: parts.slice(0, -1).join('/'), device, until: now + RAW_LINK_MS })
    return `/raw/${token}/${parts.map(encodeURIComponent).join('/')}`
  }

  private raw(pathname: string, request: IncomingMessage, response: ServerResponse): void {
    const [, , token = '', ...encoded] = pathname.split('/')
    const link = this.rawLinks.get(token)
    if (!link || link.until < Date.now()) return json(response, 403, { error: 'Link vencido. Abra o arquivo de novo.' })
    let parts: string[]
    try {
      parts = encoded.map(decodeURIComponent).flatMap((part) => part.split(/[\\/]/)).filter(Boolean)
    } catch {
      return json(response, 400, { error: 'Endereço inválido.' })
    }
    // Um HTML do projeto roda com scripts: não lê nada fora da pasta dele nem arquivo oculto (.env, .git). Oculto conta
    // a partir da pasta do arquivo aberto: o que a pessoa abriu numa pasta oculta (.kora/temp) abre.
    const inside = link.base === '' || parts.join('/').startsWith(`${link.base}/`)
    const below = link.base === '' ? parts : parts.slice(link.base.split('/').length)
    if (!inside || below.some((part) => part.startsWith('.'))) return json(response, 403, { error: 'Fora da pasta deste arquivo.' })
    let file: string
    try {
      file = this.options.runtime.filePath(link.projectId, parts.join('/'))
    } catch {
      return json(response, 404, { error: 'Arquivo não encontrado.' })
    }
    // sandbox: o HTML do projeto roda sem a origem do Kora, então não alcança a API com o cookie do celular.
    response.setHeader('content-security-policy', "sandbox allow-scripts allow-popups allow-forms allow-modals; frame-ancestors 'self'")
    // Isolada, a página não tem origem: módulo de script, fonte e fetch dos arquivos dela só carregam com CORS aberto.
    // O link já é a chave; o CORS não dá acesso a mais nada.
    response.setHeader('access-control-allow-origin', '*')
    const type = contentTypes[extname(file).toLowerCase()] ?? 'application/octet-stream'
    const size = statSync(file).size
    // O player de áudio pede pedaços (Range) para avançar sem baixar tudo; o tamanho dá a porcentagem do download.
    const range = byteRange(request.headers.range, size)
    if (range === 'invalid') {
      response.writeHead(416, { 'content-range': `bytes */${size}` })
      return void response.end()
    }
    const headers = { 'content-type': type, 'accept-ranges': 'bytes' }
    if (range) response.writeHead(206, { ...headers, 'content-length': range.end - range.start + 1, 'content-range': `bytes ${range.start}-${range.end}/${size}` })
    else response.writeHead(200, { ...headers, 'content-length': size })
    if (size === 0) return void response.end()
    // Sem Range o fim também é fixo: o arquivo pode crescer depois do stat (um log que o agente escreve), e byte além do
    // content-length estraga a conexão.
    createReadStream(file, range ?? { start: 0, end: size - 1 }).on('error', () => response.destroy()).pipe(response)
  }

  // Arquivos da própria biblioteca, iguais para todos: sem pareamento, mas só um nome de arquivo dentro das pastas dela.
  private async pdfjs(pathname: string, response: ServerResponse): Promise<void> {
    const [, , dir = '', name = '', ...rest] = pathname.split('/')
    if (!this.options.pdfjsDir || !PDFJS_DIRS.has(dir) || rest.length > 0 || !/^[\w.-]+$/.test(name) || name.startsWith('.')) {
      return json(response, 404, { error: 'Arquivo não encontrado.' })
    }
    const content = await readFile(join(this.options.pdfjsDir, dir, name)).catch(() => null)
    if (!content) return json(response, 404, { error: 'Arquivo não encontrado.' })
    response.writeHead(200, { 'content-type': contentTypes[extname(name).toLowerCase()] ?? 'application/octet-stream' })
    response.end(content)
  }

  // Imagem chega crua (o corpo é o arquivo), sem passar pelo limite de 64 KB do JSON.
  private async image(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const mime = request.headers['content-type']?.split(';')[0]?.trim() ?? ''
    if (!this.options.imageDir) return json(response, 404, { error: 'Este Kora não recebe imagens.' })
    if (!/^image\/(png|jpeg|gif|webp)$/.test(mime)) return json(response, 415, { error: 'Envie a imagem como PNG, JPEG, GIF ou WebP.' })
    const chunks: Buffer[] = []
    let size = 0
    // Passou do limite, o resto é lido e descartado: responder no meio do envio derruba a conexão, e o celular
    // veria "falha de rede" em vez do aviso de tamanho.
    for await (const chunk of request) {
      size += (chunk as Buffer).length
      if (size <= MAX_PASTED_IMAGE_BYTES) chunks.push(chunk as Buffer)
    }
    console.info(`[kora] imagem do celular: ${size} bytes, ${mime}`)
    if (size > MAX_PASTED_IMAGE_BYTES) return json(response, 413, { error: 'Imagem grande demais: o limite é 20 MB.' })
    const bytes = Buffer.concat(chunks)
    if (imageTypeOf(bytes) !== mime) return json(response, 415, { error: 'O conteúdo não é a imagem que o nome diz: anexe como arquivo.' })
    json(response, 200, { path: savePastedImage(this.options.imageDir, bytes, mime) })
  }

  // Como a imagem, cru no corpo; o nome vem no cabeçalho, codificado, porque cabeçalho HTTP não leva acento.
  private async attachment(request: IncomingMessage, response: ServerResponse): Promise<void> {
    if (!this.options.fileDir) return json(response, 404, { error: 'Este Kora não recebe arquivos.' })
    let name: string
    try {
      name = decodeURIComponent(String(request.headers['x-kora-filename'] ?? ''))
    } catch {
      name = ''
    }
    const chunks: Buffer[] = []
    let size = 0
    for await (const chunk of request) {
      size += (chunk as Buffer).length
      if (size <= MAX_PASTED_FILE_BYTES) chunks.push(chunk as Buffer)
    }
    console.info(`[kora] arquivo do celular: ${size} bytes`)
    if (size > MAX_PASTED_FILE_BYTES) return json(response, 413, { error: 'Arquivo grande demais: o limite é 20 MB.' })
    if (size === 0) return json(response, 400, { error: 'O arquivo chegou vazio.' })
    json(response, 200, { path: savePastedFile(this.options.fileDir, Buffer.concat(chunks), name) })
  }

  // O arquivo fica em <fileDir>/<id do envio>/<nome>: só vale o que está exatamente dois níveis abaixo.
  private pastedFile(path: string): boolean {
    if (!this.options.fileDir || !existsSync(path)) return false
    try {
      const folder = realpathSync.native(this.options.fileDir)
      const file = realpathSync.native(path)
      return dirname(dirname(file)) === folder && statSync(file).isFile()
    } catch {
      return false
    }
  }

  // O caminho que vai colado no prompt do agente precisa ser de uma imagem que o próprio PC gravou (/api/image), pelo
  // caminho real: sem isso, o pedido poderia anexar qualquer arquivo do PC à conversa com o provedor.
  private pastedImage(path: string): boolean {
    if (!this.options.imageDir || !existsSync(path)) return false
    try {
      const folder = realpathSync.native(this.options.imageDir)
      const file = realpathSync.native(path)
      return dirname(file) === folder && statSync(file).isFile()
    } catch {
      return false
    }
  }

  // O Kora instalado e o Dev usam a mesma pasta temporária: só sai o que nenhuma transcrição em andamento usa.
  private async dropStaleAudio(dir: string): Promise<void> {
    for (const name of await readdir(dir).catch(() => [])) {
      const file = join(dir, name)
      const { mtimeMs } = await stat(file).catch(() => ({ mtimeMs: Date.now() }))
      if (Date.now() - mtimeMs > 3_600_000) await rm(file, { force: true }).catch(() => {})
    }
  }

  private async audio(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const { audioDir, transcribe } = this.options
    if (!audioDir || !transcribe) return json(response, 404, { error: 'Este Kora não transcreve áudio.' })
    const extension = AUDIO_EXTENSIONS[request.headers['content-type']?.split(';')[0]?.trim() ?? '']
    if (!extension) return json(response, 415, { error: 'Envie o áudio como OGG, WebM, M4A, AAC, MP3 ou WAV.' })
    // A resposta fecha antes do fim quando o celular desiste (tela apagada, rede caiu, cancelou): o Transcritor para
    // junto. Registrado antes de ler o corpo, para não perder a desistência que acontece durante o envio.
    const gone = new AbortController()
    response.once('close', () => gone.abort())
    const chunks: Buffer[] = []
    let size = 0
    // Como na imagem: o excesso é lido e descartado para o aviso de tamanho chegar ao celular.
    for await (const chunk of request) {
      size += (chunk as Buffer).length
      if (size <= MAX_AUDIO_BYTES) chunks.push(chunk as Buffer)
    }
    if (size > MAX_AUDIO_BYTES) return json(response, 413, { error: 'Áudio grande demais: o limite é 8 MB.' })
    if (size === 0) return json(response, 400, { error: 'O áudio chegou vazio.' })
    if (gone.signal.aborted) return
    mkdirSync(audioDir, { recursive: true })
    const file = join(audioDir, `fala-${Date.now()}-${randomBytes(4).toString('hex')}.${extension}`)
    // Escrita que falha no meio (disco cheio) também deixa arquivo: entra na mesma limpeza da transcrição.
    const result = await writeFile(file, Buffer.concat(chunks))
      .then(() => transcribe(file, gone.signal))
      .then((text) => ({ text }), (error: unknown) => ({ error }))
    // Cancelado no meio, o Transcritor ainda pode estar com o arquivo aberto até o próximo trecho: no Windows o rm
    // falha com EBUSY. Novas tentativas cobrem esse intervalo; o que sobrar sai na próxima vez que o Kora ligar.
    await rm(file, { force: true, maxRetries: 10, retryDelay: 300 }).catch((error: Error) => console.warn(`[kora] áudio não apagado: ${error.message}`))
    if (gone.signal.aborted) return
    if ('error' in result) {
      const { error } = result
      return json(response, error instanceof TranscriberUnavailableError ? 503 : 502, { error: error instanceof Error ? error.message : 'Falha ao transcrever.' })
    }
    console.info(`[kora] áudio do celular: ${size} bytes, ${result.text.length} caracteres`)
    json(response, 200, { text: result.text })
  }

  private async body(request: IncomingMessage, limit = 65536): Promise<unknown> {
    if (!request.headers['content-type']?.startsWith('application/json')) throw new Error('Envie JSON.')
    request.setEncoding('utf8')
    let body = ''
    for await (const chunk of request) {
      body += String(chunk)
      if (Buffer.byteLength(body) > limit) throw new Error('Pedido muito grande.')
    }
    return JSON.parse(body)
  }

  private async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    response.setHeader('cache-control', 'no-store')
    response.setHeader('x-content-type-options', 'nosniff')
    response.setHeader('referrer-policy', 'no-referrer')
    response.setHeader('content-security-policy', `default-src 'self'; script-src 'self' 'wasm-unsafe-eval'${this.options.devUrl ? " 'unsafe-inline'" : ''}; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self'${this.options.devUrl ? ' ws: http://localhost:* http://127.0.0.1:*' : ''}; frame-ancestors 'none'; base-uri 'none'; form-action 'self'`)
    try {
      const certificate = tunnelCertificate(request)
      const hosts = [...localAddresses(), '127.0.0.1', 'localhost'].map((host) => `${host}:${this.port}`)
      const host = request.headers.host ?? ''
      const remote = request.socket.remoteAddress ?? ''
      // Pelo relay não há IP da rede local para conferir: quem passou pelo aperto de mãos já é um certificado conhecido.
      if (!certificate && (!isLocalAddress(remote) || !hosts.includes(host))) return json(response, 403, { error: 'Conexão permitida somente pela rede local.' })
      const url = new URL(request.url ?? '/', `http://${host}`)
      // Antes da checagem de origem: o HTML do projeto roda isolado (sandbox), sem origem, e pede o CSS e as imagens
      // dele daqui. O link só lê arquivos e é a chave dele que autoriza, não o cookie do celular.
      if (url.pathname.startsWith('/raw/') && request.method === 'GET') return this.raw(url.pathname, request, response)
      const origin = request.headers.origin
      // Pelo relay a tela do app roda numa origem https; pela rede local, na http do próprio PC.
      const sameOrigin = origin === `http://${host}` || (certificate !== undefined && origin === `https://${host}`)
      if ((origin && !sameOrigin) || request.headers['sec-fetch-site'] === 'cross-site') return json(response, 403, { error: 'Origem não autorizada.' })
      if (url.pathname === '/health' && request.method === 'GET') {
        const uptime = Math.floor((Date.now() - this.started) / 1000)
        const hours = Math.floor(uptime / 3600)
        const minutes = Math.floor((uptime % 3600) / 60)
        const human = uptime < 60 ? `${uptime}s` : hours ? `${hours}h ${minutes}m` : `${minutes}m`
        // app e name: o app do celular varre a rede atrás deste endereço e mostra o PC pelo nome. pc e relay: com eles o
        // app que já está pareado passa a entrar de fora pelo relay, sem ler outro QR (a impressão digital é pública).
        return json(response, 200, { app: 'kora', id: this.pairing.serverId, name: hostname(), edition: this.options.edition ?? 'prod', pc: this.pairing.identity().fingerprint, relay: this.relayHost, started_at: new Date(this.started).toISOString(), uptime_seconds: uptime, uptime_human: human })
      }
      // Sem pareamento: o app precisa se atualizar mesmo antes de parear de novo, e o APK não tem nada secreto.
      if ((url.pathname === '/app/android.json' || url.pathname === '/app/kora-celular.apk') && request.method === 'GET') {
        const file = this.options.androidDir && resolve(this.options.androidDir, url.pathname.slice(5))
        const content = file ? await readFile(file).catch(() => null) : null
        if (!content) return json(response, 404, { error: 'Este Kora não trouxe o app do celular.' })
        response.writeHead(200, { 'content-type': file!.endsWith('.apk') ? 'application/vnd.android.package-archive' : 'application/json; charset=utf-8' })
        response.end(content)
        return
      }
      if (url.pathname.startsWith('/pdfjs/') && request.method === 'GET') return await this.pdfjs(url.pathname, response)
      if (url.pathname === '/api/pair' && request.method === 'POST') {
        const { code, name, certificado } = PairSchema.parse(await this.body(request))
        const token = this.pairing.pair(code, name, certificate ?? certificado)
        this.syncRelay()
        response.setHeader('set-cookie', `${this.cookieName()}=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=31536000`)
        this.options.changed()
        this.notify()
        return json(response, 200, { ok: true })
      }
      if (url.pathname.startsWith('/api/')) {
        const device = certificate ? this.pairing.deviceByCertificate(certificate) : this.pairing.authenticate(this.deviceToken(request.headers.cookie ?? ''))
        if (!device) return json(response, 401, { error: 'Pareie este celular pelo QR code no PC.' })
        if (url.pathname === '/api/state' && request.method === 'GET') return json(response, 200, { deviceId: device, state: this.options.runtime.snapshot() })
        if (url.pathname === '/api/folders' && request.method === 'GET') {
          const path = z.string().max(4096).optional().parse(url.searchParams.get('path') ?? undefined)
          return json(response, 200, await this.options.runtime.folders(path))
        }
        if (url.pathname === '/api/folders' && request.method === 'POST') {
          const { parent, name } = FolderCreateSchema.parse(await this.body(request))
          return json(response, 200, await this.options.runtime.createFolder(parent, name))
        }
        if (url.pathname === '/api/project-icon' && request.method === 'GET') return json(response, 200, { icon: await this.options.runtime.projectIcon(url.searchParams.get('project') ?? '') })
        if (url.pathname === '/api/usage' && request.method === 'GET') return json(response, 200, await this.options.runtime.usage())
        if (url.pathname === '/api/resolve-link' && request.method === 'GET') return json(response, 200, await this.options.runtime.resolveLink(url.searchParams.get('project') ?? '', (url.searchParams.get('text') ?? '').slice(0, 4096)))
        if (url.pathname === '/api/metrics/session' && request.method === 'GET') return json(response, 200, await this.options.runtime.tabMetrics(url.searchParams.get('tab') ?? ''))
        if (url.pathname === '/api/metrics/day' && request.method === 'GET') return json(response, 200, await this.options.runtime.dayMetrics(z.coerce.number().finite().parse(url.searchParams.get('since'))))
        if (url.pathname === '/api/image' && request.method === 'POST') return await this.image(request, response)
        if (url.pathname === '/api/attachment' && request.method === 'POST') return await this.attachment(request, response)
        if (url.pathname === '/api/audio' && request.method === 'POST') return await this.audio(request, response)
        if (url.pathname === '/api/files' && request.method === 'GET') {
          return json(response, 200, this.options.runtime.files(url.searchParams.get('project') ?? '', url.searchParams.get('path') ?? ''))
        }
        if (url.pathname === '/api/git' && request.method === 'GET') return json(response, 200, await this.options.runtime.git(url.searchParams.get('project') ?? ''))
        if (url.pathname === '/api/file' && request.method === 'GET') {
          const project = url.searchParams.get('project') ?? ''
          const path = url.searchParams.get('path') ?? ''
          return json(response, 200, { ...this.options.runtime.readFile(project, path), raw: this.rawLink(project, path, device) })
        }
        if (url.pathname === '/api/file-link' && request.method === 'GET') {
          const project = url.searchParams.get('project') ?? ''
          const path = url.searchParams.get('path') ?? ''
          this.options.runtime.filePath(project, path)
          return json(response, 200, { raw: this.rawLink(project, path, device) })
        }
        if (url.pathname === '/api/file-stat' && request.method === 'GET') {
          return json(response, 200, this.options.runtime.fileStat(url.searchParams.get('project') ?? '', url.searchParams.get('path') ?? ''))
        }
        if (url.pathname === '/api/file' && request.method === 'POST') {
          // O JSON pode dobrar o tamanho do texto (aspas, barras e quebras de linha escapadas).
          const save = FileSaveSchema.parse(await this.body(request, 14 * 1024 * 1024))
          try {
            return json(response, 200, { mtimeMs: this.options.runtime.writeFile(save.projectId, save.path, save.content, save.mtimeMs) })
          } catch (error) {
            if (error instanceof ConflictError) return json(response, 409, { error: 'O arquivo mudou no PC depois que você abriu.', conflict: true })
            throw error
          }
        }
        if (url.pathname === '/api/entry' && request.method === 'POST') {
          return json(response, 200, await this.options.runtime.entry(EntryActionSchema.parse(await this.body(request))))
        }
        // O app registra o certificado dele no pareamento que já existe (feito pela rede local, com o cookie), para depois
        // entrar pelo relay sem parear de novo.
        if (url.pathname === '/api/device/certificate' && request.method === 'POST') {
          const { certificado } = z.object({ certificado: z.string().regex(/^[0-9a-f]{64}$/) }).parse(await this.body(request))
          this.pairing.setCertificate(device, certificado)
          this.syncRelay()
          return json(response, 200, {})
        }
        if (url.pathname === '/api/device') {
          if (request.method === 'DELETE') {
            // Pelo relay, revogar derruba o túnel deste mesmo pedido: a resposta precisa sair antes.
            response.once('finish', () => this.revoke(device))
            response.setHeader('set-cookie', `${this.cookieName()}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0`)
            return json(response, 200, {})
          }
          if (request.method === 'POST') this.rename(device, z.object({ name: DeviceNameSchema }).parse(await this.body(request)).name)
          else if (request.method !== 'GET') return json(response, 405, { error: 'Método não permitido.' })
          return json(response, 200, { id: device, name: this.pairing.devices.find((d) => d.id === device)?.name ?? '' })
        }
        if (url.pathname === '/api/sessions' && request.method === 'GET') return json(response, 200, await this.options.runtime.sessions(url.searchParams.get('project') ?? ''))
        if (url.pathname === '/api/transcript' && request.method === 'GET') {
          const query = (name: string): string | undefined => url.searchParams.get(name) ?? undefined
          const { tab, ...cursor } = TranscriptQuerySchema.parse({ tab: query('tab'), before: query('before'), after: query('after'), limit: query('limit') })
          return json(response, 200, await this.options.runtime.tabTranscript(tab, cursor, query('present') === '1'))
        }
        if (url.pathname === '/api/chat' && request.method === 'GET') return json(response, 200, this.options.runtime.chat.snapshot(url.searchParams.get('tab') ?? ''))
        if (url.pathname === '/api/chat/open' && request.method === 'POST') {
          const { tab } = ChatTabSchema.parse(await this.body(request))
          return json(response, 200, await this.options.runtime.chat.open(tab))
        }
        if (url.pathname === '/api/chat/close' && request.method === 'POST') {
          await this.options.runtime.chat.close(ChatTabSchema.parse(await this.body(request)).tab)
          return json(response, 200, {})
        }
        if (url.pathname === '/api/chat/command' && request.method === 'POST') {
          const { tab, command } = ChatCommandSchema.parse(await this.body(request))
          await this.options.runtime.chat.command(tab, command)
          return json(response, 200, {})
        }
        if (url.pathname === '/api/skills' && request.method === 'GET') return json(response, 200, await this.options.runtime.tabSkills(url.searchParams.get('tab') ?? ''))
        if (url.pathname === '/api/snapshot' && request.method === 'GET') {
          const id = url.searchParams.get('tab') ?? ''
          return json(response, 200, await this.options.runtime.snapshotTerminal(id))
        }
        if (url.pathname === '/api/action' && request.method === 'POST') {
          const command = MobileCommandSchema.parse(await this.body(request))
          if (command.type === 'send' && !command.images.every((path) => this.pastedImage(path))) return json(response, 400, { error: 'Imagem desconhecida: envie de novo pelo app.' })
          if (command.type === 'send' && !command.files.every((path) => this.pastedFile(path))) return json(response, 400, { error: 'Arquivo desconhecido: anexe de novo pelo app.' })
          return json(response, 200, await this.options.runtime.execute(device, command))
        }
        if (url.pathname === '/api/events' && request.method === 'GET') {
          if ([...this.clients].filter((c) => c.device === device).length >= 4) return json(response, 429, { error: 'Muitas conexões deste dispositivo.' })
          const arrived = !this.online(device)
          clearTimeout(this.disconnectTimers.get(device))
          this.disconnectTimers.delete(device)
          response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', connection: 'keep-alive' })
          const client = { device, response, tunnel: certificate !== undefined }
          this.clients.add(client)
          sendEvent(response, 'state', this.options.runtime.snapshot())
          if (arrived) this.notify()
          response.on('close', () => {
            this.clients.delete(client)
            if (!this.server && !this.link) return
            if (![...this.clients].some((c) => c.device === device)) {
              const timer = setTimeout(() => {
                this.disconnectTimers.delete(device)
                this.options.runtime.leave(device)
                this.notify()
              }, 3000)
              this.disconnectTimers.set(device, timer)
            }
          })
          return
        }
        return json(response, 404, { error: 'Operação não encontrada.' })
      }
      if (request.method !== 'GET') return json(response, 405, { error: 'Método não permitido.' })
      await this.asset(url.pathname === '/' ? '/mobile.html' : url.pathname + url.search, response, String(request.headers['accept-encoding'] ?? ''))
    } catch (error) {
      if (response.headersSent) response.end()
      // Arquivo ou pasta apagados (o agente pode ter mexido): aviso claro, sem o erro do Node com o caminho do PC.
      else if ((error as NodeJS.ErrnoException).code === 'ENOENT') json(response, 404, { error: 'Esse arquivo ou pasta não existe mais no PC: pode ter sido apagado ou renomeado.' })
      else if (error instanceof z.ZodError && error.issues.some((issue) => issue.code === 'too_big' && issue.path[0] === 'content')) json(response, 413, { error: 'Arquivo grande demais para salvar pelo celular.' })
      else json(response, 400, { error: error instanceof z.ZodError ? 'Pedido inválido.' : error instanceof Error ? error.message : 'Falha na operação.' })
    }
  }

  // Versão comprimida de cada arquivo da página, feita uma vez: os arquivos só mudam com uma versão nova do Kora.
  private readonly compressed = new Map<string, Promise<Buffer>>()

  private async asset(path: string, response: ServerResponse, acceptEncoding = ''): Promise<void> {
    const pathname = path.split('?')[0]!
    if (this.options.devUrl) {
      const fsPath = pathname.startsWith('/@fs/') ? resolve(decodeURIComponent(pathname.slice(5))) : null
      const allowedFs = fsPath !== null && (this.options.devAssetRoots ?? []).some((root) => fsPath.toLowerCase().startsWith(resolve(root).toLowerCase() + sep))
      if (!(allowedFs || pathname === '/mobile.html' || pathname === '/mobile.webmanifest' || pathname === '/mobile-icon.svg' || pathname.startsWith('/src/') || pathname.startsWith('/node_modules/.vite/') || pathname.startsWith('/@vite/') || pathname === '/@react-refresh')) {
        return json(response, 404, { error: 'Arquivo não encontrado.' })
      }
      // Na primeira carga o Vite segura os arquivos até terminar de preparar as dependências (CodeMirror, pdf.js);
      // com a máquina ocupada isso passa de 5 s, e a página do celular não subia.
      const resource = await fetch(new URL(path, this.options.devUrl), { signal: AbortSignal.timeout(30000) })
      response.writeHead(resource.status, { 'content-type': resource.headers.get('content-type') ?? 'text/plain' })
      response.end(Buffer.from(await resource.arrayBuffer()))
      return
    }
    const root = resolve(this.options.rendererDir)
    const file = resolve(root, `.${decodeURIComponent(pathname)}`)
    if (!file.startsWith(root + sep) || !(pathname === '/mobile.html' || pathname === '/mobile.webmanifest' || pathname === '/mobile-icon.svg' || pathname.startsWith('/assets/'))) return json(response, 404, { error: 'Arquivo não encontrado.' })
    let content: Buffer
    try {
      content = await readFile(file)
    } catch {
      return json(response, 404, { error: 'Arquivo não encontrado.' })
    }
    const headers: Record<string, string> = { 'content-type': contentTypes[extname(file)] ?? 'application/octet-stream' }
    // Fora de casa tudo passa pelo upload da casa, pela VPS e pelo 4G: sem cache, o app baixava todo o código da
    // página a cada abertura e ficava em branco esperando. Em /assets/ o nome muda a cada versão (leva o hash do
    // conteúdo), então guardar para sempre é seguro; a mobile.html segue sem cache e aponta sempre para a versão certa.
    if (pathname.startsWith('/assets/')) headers['cache-control'] = 'public, max-age=31536000, immutable'
    const encoding = COMPRESSIBLE.has(extname(file)) ? (/\bbr\b/.test(acceptEncoding) ? 'br' : /\bgzip\b/.test(acceptEncoding) ? 'gzip' : null) : null
    if (encoding) {
      const key = `${encoding}:${file}`
      let packed = this.compressed.get(key)
      if (!packed) {
        packed = encoding === 'br' ? brotli(content, { params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 9 } }) : gzipAsync(content)
        this.compressed.set(key, packed)
        packed.catch(() => this.compressed.delete(key))
      }
      content = await packed
      headers['content-encoding'] = encoding
      headers['vary'] = 'accept-encoding'
    }
    response.writeHead(200, headers)
    response.end(content)
  }
}
