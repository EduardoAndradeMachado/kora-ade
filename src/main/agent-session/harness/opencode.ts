import { vocabulary, type Harness } from './types'

export const opencodeHarness: Harness = {
  tool: vocabulary({
    read: ['Leu', 'read'], view: ['Leu', 'read'],
    edit: ['Editou', 'edit'], patch: ['Editou', 'edit'], apply_patch: ['Editou', 'edit'], multiedit: ['Editou', 'edit'],
    write: ['Criou', 'create'],
    bash: ['Rodou', 'run'], shell: ['Rodou', 'run'],
    grep: ['Buscou', 'search'], glob: ['Buscou', 'search'], list: ['Listou', 'search'],
    webfetch: ['Abriu', 'web'], websearch: ['Pesquisou', 'web'],
    task: ['Delegou', 'agent'], subagent: ['Delegou', 'agent'],
    todowrite: ['Atualizou as tarefas', 'task'], todoread: ['Leu as tarefas', 'task']
  })
}
