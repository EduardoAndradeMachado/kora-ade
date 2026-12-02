import { vocabulary, type Harness } from './types'

export const agyHarness: Harness = {
  tool: vocabulary({
    read_file: ['Leu', 'read'], view_file: ['Leu', 'read'], view_code_item: ['Leu', 'read'],
    write_file: ['Criou', 'create'], write_to_file: ['Criou', 'create'],
    replace: ['Editou', 'edit'], edit_file: ['Editou', 'edit'], replace_file_content: ['Editou', 'edit'], multi_replace_file_content: ['Editou', 'edit'],
    run_shell_command: ['Rodou', 'run'], run_command: ['Rodou', 'run'], command_status: ['Conferiu o comando', 'run'],
    grep_search: ['Buscou', 'search'], search_file_content: ['Buscou', 'search'], find_by_name: ['Buscou', 'search'], codebase_search: ['Buscou', 'search'],
    list_dir: ['Listou', 'search'], list_directory: ['Listou', 'search'],
    web_fetch: ['Abriu', 'web'], read_url_content: ['Abriu', 'web'], web_search: ['Pesquisou', 'web'], search_web: ['Pesquisou', 'web'],
    browser_subagent: ['Usou o navegador', 'agent'], invoke_subagent: ['Delegou', 'agent'],
    task_boundary: ['Atualizou a tarefa', 'task'], update_plan: ['Atualizou o plano', 'task']
  })
}
