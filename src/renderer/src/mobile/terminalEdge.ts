import type { IBufferCell, ITheme, Terminal } from '@xterm/xterm'

const ANSI: (keyof ITheme)[] = [
  'black', 'red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'white',
  'brightBlack', 'brightRed', 'brightGreen', 'brightYellow', 'brightBlue', 'brightMagenta', 'brightCyan', 'brightWhite'
]

const hex = (value: number): string => `#${value.toString(16).padStart(6, '0')}`

// Cores 16–255 da paleta de 256 do xterm: cubo 6×6×6 e depois 24 tons de cinza.
function palette256(index: number): string {
  if (index >= 232) {
    const gray = 8 + (index - 232) * 10
    return hex((gray << 16) | (gray << 8) | gray)
  }
  const n = index - 16
  const level = (v: number): number => (v === 0 ? 0 : 55 + v * 40)
  return hex((level(Math.floor(n / 36)) << 16) | (level(Math.floor(n / 6) % 6) << 8) | level(n % 6))
}

function cellColor(cell: IBufferCell, theme: ITheme): string | undefined {
  const inverse = cell.isInverse() !== 0
  const rgb = inverse ? cell.isFgRGB() : cell.isBgRGB()
  const indexed = inverse ? cell.isFgPalette() : cell.isBgPalette()
  const value = inverse ? cell.getFgColor() : cell.getBgColor()
  if (rgb) return hex(value)
  if (indexed) return value < 16 ? (theme[ANSI[value]!] as string | undefined) : palette256(value)
  return inverse ? theme.foreground : theme.background
}

// A cor de fundo que o programa pinta no canto de baixo à direita da tela. A sobra do terminal (o pedaço que não
// cabe numa coluna ou numa linha inteira) usa essa cor: o OpenCode pinta o fundo escuro mesmo no tema claro, e com o
// fundo do tema a sobra virava uma faixa clara em volta.
export function edgeColor(term: Terminal): string | undefined {
  const buffer = term.buffer.active
  const cell = buffer.getLine(buffer.viewportY + term.rows - 1)?.getCell(term.cols - 1)
  return cell ? cellColor(cell, term.options.theme ?? {}) : undefined
}
