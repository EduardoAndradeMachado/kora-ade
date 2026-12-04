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
  const underline = cell.getUnderlineStyle()
  if (underline === 1) codes.push('4')
  else if (underline > 1) codes.push(`4:${underline}`)
  if (cell.isBlink()) codes.push('5')
  if (cell.isInverse()) codes.push('7')
  if (cell.isInvisible()) codes.push('8')
  if (cell.isStrikethrough()) codes.push('9')
  if (cell.isOverline()) codes.push('53')
  codes.push(...colorCodes('fg', cell), ...colorCodes('bg', cell))
  if (underline && !cell.isUnderlineColorDefault()) {
    const color = cell.getUnderlineColor()
    codes.push(cell.isUnderlineColorRGB() ? `58;2;${(color >> 16) & 0xff};${(color >> 8) & 0xff};${color & 0xff}` : `58;5;${color}`)
  }
  return `${ESC}${codes.join(';')}m`
}

// Uma linha da grade: os caracteres com o estilo de cada um, sem as células nunca escritas do fim. Espaço escrito fica:
// para o xterm ele é texto da linha (translateToString e quebra ao redimensionar), diferente de célula vazia.
function row(buffer: IBuffer, y: number, cols: number, cell: IBufferCell): string {
  const line = buffer.getLine(y)
  if (!line) return ''
  let end = cols
  while (end > 0) {
    const c = line.getCell(end - 1, cell)
    if (!c || c.getChars() !== '' || !c.isAttributeDefault()) break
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

// A última coluna já escrita, com o cursor parado nela esperando o próximo caractere para quebrar a linha: o xterm guarda
// isso como cursorX === cols, e um "vá para a coluna N" não reproduz. Reescrever a última célula deixa o cursor igual.
// Com o modo de origem ligado, "vá para a linha N" conta a partir do topo da região de rolagem (top).
function pendingWrap(buffer: IBuffer, y: number, cols: number, cell: IBufferCell, top: number): string {
  const line = buffer.getLine(y)
  let x = cols - 1
  if (line?.getCell(x, cell)?.getWidth() === 0) x--
  const last = line?.getCell(x, cell)
  if (!last || x < 0) return ''
  return `${ESC}${y - buffer.baseY - top + 1};${x + 1}H${style(last)}${last.getChars() || ' '}${ESC}0m`
}

function cursor(buffer: IBuffer, cols: number, cell: IBufferCell, top = 0): string {
  if (buffer.cursorX >= cols) return pendingWrap(buffer, buffer.baseY + buffer.cursorY, cols, cell, top)
  return `${ESC}${buffer.cursorY - top + 1};${buffer.cursorX + 1}H`
}

// Estado do parser que não está na API pública do xterm: o estilo com que o próximo texto sai (o programa pode ter
// ligado uma cor e mandar o texto no pedaço seguinte), a região de rolagem e a codificação do mouse.
interface Internals {
  _core?: {
    _inputHandler?: { _curAttrData?: IBufferCell }
    buffer?: { scrollTop?: number; scrollBottom?: number }
    mouseStateService?: { activeEncoding?: string }
  }
}
const internals = (terminal: Terminal): Internals['_core'] => (terminal as unknown as Internals)._core

// Modos que quem desenha precisa ter iguais: mouse (o toque vira clique), colagem, teclas de aplicação, foco, cursor.
function modes(terminal: Terminal): string {
  const m = terminal.modes
  let out = ''
  if (m.applicationCursorKeysMode) out += `${ESC}?1h`
  if (m.applicationKeypadMode) out += '\x1b='
  if (m.bracketedPasteMode) out += `${ESC}?2004h`
  if (m.sendFocusMode) out += `${ESC}?1004h`
  if (m.insertMode) out += `${ESC}4h`
  if (!m.wraparoundMode) out += `${ESC}?7l`
  if (m.reverseWraparoundMode) out += `${ESC}?45h`
  const mouse = { x10: '9', vt200: '1000', drag: '1002', any: '1003', none: '' }[m.mouseTrackingMode]
  if (mouse) out += `${ESC}?${mouse}h`
  const encoding = internals(terminal)?.mouseStateService?.activeEncoding
  if (encoding === 'SGR') out += `${ESC}?1006h`
  else if (encoding === 'SGR_PIXELS') out += `${ESC}?1016h`
  if (!m.showCursor) out += `${ESC}?25l`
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
  // O cursor do terminal normal vai para o lugar antes de entrar na tela cheia: o ?1049h guarda essa posição, e é nela
  // que o shell volta quando o programa sai.
  out += cursor(normal, cols, cell)
  if (terminal.buffer.active.type === 'alternate') {
    const alt = terminal.buffer.alternate
    out += `${ESC}?1049h${ESC}H${ESC}2J`
    for (let y = 0; y < rows; y++) out += `${ESC}${y + 1};1H${row(alt, y, cols, cell)}`
    out += cursor(alt, cols, cell)
  }
  // Região de rolagem e modo de origem levam o cursor para o canto; ele volta para o lugar em seguida.
  const core = internals(terminal)
  const top = core?.buffer?.scrollTop ?? 0
  const bottom = core?.buffer?.scrollBottom ?? rows - 1
  let region = ''
  if (top !== 0 || bottom !== rows - 1) region += `${ESC}${top + 1};${bottom + 1}r`
  if (terminal.modes.originMode) region += `${ESC}?6h`
  if (region) out += region + cursor(terminal.buffer.active, cols, cell, terminal.modes.originMode ? top : 0)
  const pen = core?._inputHandler?._curAttrData
  return out + modes(terminal) + (pen ? style(pen) : '')
}
