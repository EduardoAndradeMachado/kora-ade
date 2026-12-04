import type { IBuffer, IBufferCell, Terminal } from '@xterm/headless'

// Foto da tela para quem abre o terminal (celular, janela do PC recarregada): a grade que o espelho do PC já interpretou,
// linha a linha. No histórico, cada linha termina com CRLF; na tela cheia, cada linha começa com "vá para a linha N".
// Nada depende de quebra automática nem de cursor relativo: o SerializeAddon contava com a marca de "linha que
// continua", que o modo ConPTY do xterm põe em toda linha que não termina em espaço, e a tela do OpenCode chegava ao
// celular com as linhas coladas e deslocadas.

const ESC = '\x1b['

function colorCodes(mode: 'fg' | 'bg', cell: IBufferCell): string[] {
  const rgb = mode === 'fg' ? cell.isFgRGB() : cell.isBgRGB()
  const palette = mode === 'fg' ? cell.isFgPalette() : cell.isBgPalette()
  const color = mode === 'fg' ? cell.getFgColor() : cell.getBgColor()
  const base = mode === 'fg' ? 38 : 48
  if (rgb) return [`${base};2;${(color >> 16) & 0xff};${(color >> 8) & 0xff};${color & 0xff}`]
  if (palette) return [`${base};5;${color}`]
  return []
}

// SGR completo da célula, sempre a partir do zero: mais curto de conferir que diferenças de estilo entre células.
function style(cell: IBufferCell): string {
  const codes = ['0']
  if (cell.isBold()) codes.push('1')
  if (cell.isDim()) codes.push('2')
  if (cell.isItalic()) codes.push('3')
  if (cell.isUnderline()) codes.push('4')
  if (cell.isBlink()) codes.push('5')
  if (cell.isInverse()) codes.push('7')
  if (cell.isInvisible()) codes.push('8')
  if (cell.isStrikethrough()) codes.push('9')
  if (cell.isOverline()) codes.push('53')
  codes.push(...colorCodes('fg', cell), ...colorCodes('bg', cell))
  return `${ESC}${codes.join(';')}m`
}

// Uma linha da grade: os caracteres com o estilo de cada um, sem os espaços simples do fim (o fundo colorido fica).
function row(buffer: IBuffer, y: number, cols: number, cell: IBufferCell): string {
  const line = buffer.getLine(y)
  if (!line) return ''
  let end = cols
  while (end > 0) {
    const c = line.getCell(end - 1, cell)
    if (!c || c.getChars() !== '' && c.getChars() !== ' ' || !c.isAttributeDefault()) break
    end--
  }
  let out = ''
  let current = ''
  for (let x = 0; x < end; x++) {
    const c = line.getCell(x, cell)
    if (!c || c.getWidth() === 0) continue
    const sgr = style(c)
    if (sgr !== current) {
      out += sgr
      current = sgr
    }
    out += c.getChars() || ' '
  }
  return out + `${ESC}0m`
}

// Modos que quem desenha precisa ter iguais: mouse (o toque vira clique), colagem, teclas de aplicação, foco, cursor.
// A codificação SGR do mouse e o cursor escondido não estão na API pública do xterm.
function modes(terminal: Terminal): string {
  const m = terminal.modes
  let out = ''
  if (m.applicationCursorKeysMode) out += `${ESC}?1h`
  if (m.applicationKeypadMode) out += '\x1b='
  if (m.bracketedPasteMode) out += `${ESC}?2004h`
  if (m.sendFocusMode) out += `${ESC}?1004h`
  if (m.insertMode) out += `${ESC}4h`
  if (!m.wraparoundMode) out += `${ESC}?7l`
  const mouse = { x10: '9', vt200: '1000', drag: '1002', any: '1003', none: '' }[m.mouseTrackingMode]
  if (mouse) out += `${ESC}?${mouse}h`
  const core = (terminal as unknown as { _core?: { coreMouseService?: { activeEncoding?: string }; coreService?: { isCursorHidden?: boolean } } })._core
  if (mouse && core?.coreMouseService?.activeEncoding === 'SGR') out += `${ESC}?1006h`
  if (core?.coreService?.isCursorHidden) out += `${ESC}?25l`
  return out
}

export function gridSnapshot(terminal: Terminal): string {
  const cell = terminal.buffer.normal.getNullCell()
  const { cols, rows } = terminal
  const normal = terminal.buffer.normal
  // Histórico e tela normal: uma linha por linha do buffer, na ordem, sem depender da quebra automática.
  let out = ''
  for (let y = 0; y < normal.length; y++) {
    out += row(normal, y, cols, cell)
    if (y < normal.length - 1) out += '\r\n'
  }
  const onAlt = terminal.buffer.active.type === 'alternate'
  if (onAlt) {
    const alt = terminal.buffer.alternate
    out += `${ESC}?1049h${ESC}H${ESC}2J`
    for (let y = 0; y < rows; y++) out += `${ESC}${y + 1};1H${row(alt, y, cols, cell)}`
  }
  const active = terminal.buffer.active
  out += `${ESC}${active.cursorY + 1};${active.cursorX + 1}H`
  return out + modes(terminal)
}
