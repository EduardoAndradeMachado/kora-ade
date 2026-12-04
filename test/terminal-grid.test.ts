import { randomUUID } from 'node:crypto'
import { mkdtempSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { Terminal } from '@xterm/headless'
import { Unicode11Addon } from '@xterm/addon-unicode11'
import { Terminals } from '../src/main/terminals'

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
