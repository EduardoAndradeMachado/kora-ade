import { randomUUID } from 'node:crypto'
import { mkdtempSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { Terminal, type IBufferCell } from '@xterm/headless'
import { Unicode11Addon } from '@xterm/addon-unicode11'
import { Terminals } from '../src/main/terminals'
import { gridSnapshot } from '../src/main/terminal-grid'

const opened: Terminals[] = []
afterEach(() => { for (const terminals of opened.splice(0)) terminals.killAll() })

// Antes, um histórico no terminal normal (linhas curtas e linhas que enchem a largura, como as do Claude). Depois, uma
// tela cheia como a do OpenCode: buffer alternativo, cada linha posicionada, fundo de cor diferente de uma linha para a
// outra; as linhas pares vão até a última coluna e terminam numa borda, as ímpares são curtas.
const COLS = 40
const ROWS = 10
function fullScreen(): string {
  let out = ''
  for (let i = 1; i <= 25; i++) out += i % 4 === 0 ? `${'x'.repeat(COLS - 1)}#\r\n` : `historico ${i}\r\n`
  out += '\x1b[?1049h\x1b[H\x1b[2J'
  for (let r = 1; r <= ROWS; r++) {
    const bg = 236 + (r % 3)
    const text = `linha ${r} ┃ caixa`
    out += r % 2 === 0
      ? `\x1b[${r};1H\x1b[48;5;${bg}m${' '.repeat(3)}\x1b[38;5;${100 + r}m${text}\x1b[39m${' '.repeat(COLS - 4 - text.length)}\x1b[38;5;45m┃\x1b[0m`
      : `\x1b[${r};3H\x1b[38;5;${100 + r}m${text}\x1b[0m`
  }
  out += '\x1b[5;7H'
  return out
}

// Os mesmos bytes num terminal novo, com as opções do espelho do PC: a tela que a foto precisa reproduzir.
async function reference(data: string): Promise<Terminal> {
  const terminal = new Terminal({ cols: COLS, rows: ROWS, allowProposedApi: true, windowsPty: { backend: 'conpty' } })
  terminal.loadAddon(new Unicode11Addon())
  terminal.unicode.activeVersion = '11'
  await new Promise<void>((resolve) => terminal.write(data, resolve))
  return terminal
}

function cells(terminal: Terminal, which: 'active' | 'normal' = 'active'): string[] {
  const buffer = terminal.buffer[which]
  const cell = buffer.getNullCell()
  const out: string[] = [buffer.type]
  const from = which === 'normal' ? 0 : buffer.baseY
  const count = which === 'normal' ? buffer.length : terminal.rows
  for (let y = from; y < from + count; y++) {
    const line = buffer.getLine(y)!
    let text = ''
    for (let x = 0; x < terminal.cols; x++) {
      const c = line.getCell(x, cell)!
      const char = c.getChars() || ' '
      // Cor do texto num espaço não aparece; o ConPTY às vezes a repete, às vezes não.
      text += `${char}/${char === ' ' ? '' : c.getFgColor()}:${c.getBgColor()}|`
    }
    out.push(text)
  }
  out.push(`cursor ${buffer.cursorX},${buffer.cursorY}`)
  return out
}

it('a foto da tela cheia, reaplicada num terminal novo, sai igual à tela de verdade (célula, cor e cursor)', async () => {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'kora-grade-')))
  const script = join(dir, 'tela.cjs')
  const screen = fullScreen()
  writeFileSync(script, `process.stdout.write(${JSON.stringify(screen)} + 'PRONTO'); setInterval(() => {}, 1000)`, 'utf8')
  let output = ''
  const terminals = new Terminals({ onData: (_id, data) => { output += data }, onExit: () => {} }, process.execPath, [script])
  opened.push(terminals)
  const id = randomUUID()
  terminals.spawn(id, dir, COLS, ROWS)
  await expect.poll(() => output.includes('PRONTO'), { timeout: 15000 }).toBe(true)
  const snapshot = await terminals.snapshot(id)
  const expected = cells(await reference(screen + 'PRONTO'))
  const replayed = new Terminal({ cols: snapshot!.cols, rows: snapshot!.rows, allowProposedApi: true })
  replayed.loadAddon(new Unicode11Addon())
  replayed.unicode.activeVersion = '11'
  await new Promise<void>((resolve) => replayed.write(snapshot!.data, resolve))
  // O que o ConPTY acrescenta (título, modos) não muda a grade; a comparação é só da tela.
  expect(cells(replayed).slice(0, -1)).toEqual(expected.slice(0, -1))
  // O histórico do terminal normal também volta linha a linha, sem colar linhas nem perder as que enchem a largura.
  const text = (t: Terminal): string[] => cells(t, 'normal').slice(1, -1).map((line) => line.split('|').map((c) => c.split('/')[0]).join('').trimEnd()).filter(Boolean)
  expect(text(replayed)).toEqual(text(await reference(screen + 'PRONTO')))
})

// A foto tirada no meio do caminho e o que o programa manda depois: o terminal reconstruído precisa terminar igual ao
// que viu tudo. Sem PTY, direto no xterm com as opções do espelho do PC.
async function headless(data: string, cols = 20, rows = 5): Promise<Terminal> {
  const terminal = new Terminal({ cols, rows, allowProposedApi: true, windowsPty: { backend: 'conpty' } })
  terminal.loadAddon(new Unicode11Addon())
  terminal.unicode.activeVersion = '11'
  await new Promise<void>((resolve) => terminal.write(data, resolve))
  return terminal
}

async function afterSnapshot(before: string, after: string, cols = 20, rows = 5): Promise<{ expected: Terminal; replayed: Terminal }> {
  const original = await headless(before, cols, rows)
  const replayed = await headless(gridSnapshot(original), cols, rows)
  await new Promise<void>((resolve) => replayed.write(after, resolve))
  return { expected: await headless(before + after, cols, rows), replayed }
}

const screenText = (terminal: Terminal, which: 'active' | 'normal' = 'active'): string[] => {
  const buffer = terminal.buffer[which]
  const out: string[] = []
  for (let y = 0; y < buffer.length; y++) out.push(buffer.getLine(y)!.translateToString(true))
  return out
}

it('ao sair da tela cheia depois da foto, o shell continua onde o cursor estava antes de entrar', async () => {
  const { expected, replayed } = await afterSnapshot('um\r\nprompt> \x1b[?1049htela cheia', '\x1b[?1049lZ')
  expect(screenText(replayed, 'normal')).toEqual(screenText(expected, 'normal'))
  expect(screenText(replayed, 'normal')[1]).toBe('prompt> Z')
})

it('com a linha cheia e o cursor esperando para quebrar, o próximo caractere vai para a linha de baixo', async () => {
  const full = 'x'.repeat(20)
  const normal = await afterSnapshot(`a\r\n${full}`, 'Y')
  expect(screenText(normal.replayed)).toEqual(screenText(normal.expected))
  const alt = await afterSnapshot(`\x1b[?1049h\x1b[2;1H${full}`, 'Y')
  expect(screenText(alt.replayed)).toEqual(screenText(alt.expected))
  expect(screenText(alt.replayed).slice(0, 3)).toEqual(['', full, 'Y'])
})

it('os modos do mouse voltam com a codificação SGR, que é a que o OpenCode e o Codex leem', async () => {
  type Core = { _core: { mouseStateService: { activeEncoding: string } } }
  for (const [set, encoding] of [['\x1b[?1000h\x1b[?1006h', 'SGR'], ['\x1b[?1002h\x1b[?1016h', 'SGR_PIXELS'], ['\x1b[?1000h', 'DEFAULT']] as const) {
    const original = await headless(`${set}\x1b[?25l`)
    const replayed = await headless(gridSnapshot(original))
    expect(replayed.modes.mouseTrackingMode).toBe(original.modes.mouseTrackingMode)
    expect((replayed as unknown as Core)._core.mouseStateService.activeEncoding).toBe(encoding)
    expect(replayed.modes.showCursor).toBe(false)
  }
})

it('a cor ligada antes da foto vale para o texto que chega depois', async () => {
  const { expected, replayed } = await afterSnapshot('\x1b[1;31;44mVER', 'X')
  expect(cells(replayed)).toEqual(cells(expected))
  const x = replayed.buffer.active.getLine(0)!.getCell(3)!
  expect([x.getChars(), x.isBold() !== 0, x.getFgColor(), x.getBgColor()]).toEqual(['X', true, 1, 4])
})

it('a região de rolagem e o modo de origem continuam valendo depois da foto', async () => {
  const region = await afterSnapshot('HEADER\r\n111\r\n222\r\nFOOTER\x1b[2;3r', '\x1b[3;1H\r\nXXX', 20, 4)
  expect(screenText(region.replayed)).toEqual(screenText(region.expected))
  expect(screenText(region.replayed).at(-1)).toBe('FOOTER')
  const origin = await afterSnapshot('HEADER\r\n111\r\n222\r\nFOOTER\x1b[2;3r\x1b[?6h\x1b[1;2HA', 'B', 20, 4)
  expect(screenText(origin.replayed)).toEqual(screenText(origin.expected))
  expect(screenText(origin.replayed).slice(1, 3)).toEqual(['1AB', '222'])
})

it('o recuo que volta para a linha de cima (quebra reversa) continua ligado depois da foto', async () => {
  const { expected, replayed } = await afterSnapshot('\x1b[?45h123', '\r\nabcdefghijk\b\bZ', 10, 5)
  expect(screenText(replayed)).toEqual(screenText(expected))
})

it('o sublinhado ondulado e a cor dele voltam iguais', async () => {
  const original = await headless('\x1b[4:3;58;2;255;0;0mABC\x1b[0m')
  const replayed = await headless(gridSnapshot(original))
  const cell = (t: Terminal): IBufferCell => t.buffer.active.getLine(0)!.getCell(1)!
  const look = (c: IBufferCell): unknown[] => [c.getUnderlineStyle(), c.isUnderlineColorRGB(), c.getUnderlineColor()]
  expect(look(cell(replayed))).toEqual(look(cell(original)))
  expect(look(cell(replayed))).toEqual([3, true, 0xff0000])
})
