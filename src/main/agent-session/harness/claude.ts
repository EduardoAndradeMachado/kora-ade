import { vocabulary, type Harness } from './types'

export const claudeHarness: Harness = {
  tool: vocabulary({
    Read: ['Leu', 'read'], NotebookRead: ['Leu', 'read'],
    Edit: ['Editou', 'edit'], MultiEdit: ['Editou', 'edit'], NotebookEdit: ['Editou', 'edit'],
    Write: ['Criou', 'create'],
    Bash: ['Rodou', 'run'], PowerShell: ['Rodou', 'run'], BashOutput: ['Leu a saída', 'run'], KillShell: ['Parou', 'run'], KillBash: ['Parou', 'run'],
    Grep: ['Buscou', 'search'], Glob: ['Buscou', 'search'],
    WebFetch: ['Abriu', 'web'], WebSearch: ['Pesquisou', 'web'],
    Task: ['Delegou', 'agent'], Agent: ['Delegou', 'agent'],
    TodoWrite: ['Atualizou as tarefas', 'task'],
    Skill: ['Usou a skill', 'other'], ToolSearch: ['Carregou ferramentas', 'other'],
    AskUserQuestion: ['Perguntou', 'other'], ExitPlanMode: ['Propôs o plano', 'task']
  }),
  note: (text) => {
    // A troca de modelo pelo chat grava o comando e a confirmação: só a confirmação fica.
    if (/^\/(model|effort)\b/.test(text)) return null
    const model = text.match(/^Set model to `?([^`(]+?)\s*(?:\([^)]*\))?`?$/)
    if (model) return `Modelo trocado para ${model[1]}`
    const background = text.match(/^Background command "(.+)" (completed|failed|was stopped)(?: \(exit code (\d+)\))?/)
    if (!background) return text
    const [, name, how, code] = background
    return `Comando em segundo plano “${name}” ${how === 'completed' ? 'terminou' : how === 'failed' ? 'falhou' : 'foi parado'}${code !== undefined ? ` (código ${code})` : ''}`
  }
}
