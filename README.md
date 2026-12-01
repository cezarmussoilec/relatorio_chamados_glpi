# Relatório Gerencial de Chamados GLPI

Painel web interno para acompanhar demanda, backlog, atendimento, qualidade e satisfação dos chamados de TI. O IIS serve uma página estática e uma fotografia em JSON. Uma tarefa do Windows coleta os dados da API REST do GLPI em modo somente leitura e publica novas fotografias. O navegador recalcula os indicadores ao mudar os filtros e verifica novas publicações automaticamente.

## Como funciona

```text
Agendador do Windows → PowerShell → API REST do GLPI → cache SQLite
    → Node.js (análise e publicação) → JSON versionado e manifesto
    → IIS → navegador
```

| Pasta | Conteúdo |
| --- | --- |
| `server/` | Coletor Python, configuração dos tokens, sincronização, instalação no IIS, agendamento e diagnóstico por chamado. |
| `work/` | Transformação analítica e publicação em Node.js. |
| `site/` | HTML, CSS, JavaScript, logotipo e configuração do IIS. É a raiz física publicada. |
| `tests/` | Testes do coletor com dados simulados e SQLite temporário. |
| `runtime/` e `site/data/` | Dados e estado gerados na implantação, excluídos do controle de versão. |

A primeira coleta popula o SQLite. Em seguida, o Agendador verifica o vencimento a cada minuto e inicia a rotina quando passaram cinco minutos desde a última conclusão bem-sucedida. A reconciliação completa ocorre depois de 24 horas. A página consulta o manifesto publicado pelo IIS a cada 30 segundos por padrão. A solução é web e funciona sem Excel ou servidor de aplicação Node/Python.

## Pré-requisitos

- Máquina Windows com IIS, acesso administrativo para instalar e configurar a aplicação e conectividade com o GLPI na rede interna. Em Windows cliente, use uma edição com suporte à Autenticação do Windows no IIS.
- Windows PowerShell 5.1, Python 3.11 ou posterior e Node.js LTS instalados para a máquina. A identidade da tarefa precisa conseguir executar Python e Node.js. A rotina usa as bibliotecas padrão e dispensa `pip install` e `npm install`.
- API REST **V1** do GLPI (`apirest.php`), cliente API ativo, App Token e User Token de uma conta com permissão de leitura para os chamados e entidades do relatório.
- Nome DNS interno ou nome de máquina acessível pelos usuários. Para HTTPS, use um certificado confiável pelos computadores da rede que corresponda ao nome usado no acesso.

## Implantação na rede local

### 1. Preparar a máquina e o IIS

Copie ou clone o repositório no servidor. Os exemplos usam `C:\Paineis\relatorio_chamados_glpi`. Execute os comandos em **Windows PowerShell 5.1 como administrador**.

No Windows cliente, confira os recursos individualmente e habilite apenas os ausentes. Se o Windows indicar que precisa reiniciar, faça isso antes da instalação da aplicação.

```powershell
$features = @('IIS-WebServerRole', 'IIS-StaticContent', 'IIS-DefaultDocument',
              'IIS-ManagementConsole', 'IIS-ManagementScriptingTools', 'IIS-WindowsAuthentication')
foreach ($name in $features) {
    Get-WindowsOptionalFeature -Online -FeatureName $name |
        Select-Object FeatureName, State
}

# Exemplo para um recurso ausente
Enable-WindowsOptionalFeature -Online -FeatureName IIS-WindowsAuthentication -All -NoRestart
```

No Windows Server, instale a função e os serviços correspondentes pelo Gerenciador do Servidor ou use `Install-WindowsFeature Web-Server,Web-Static-Content,Web-Default-Doc,Web-Windows-Auth,Web-Scripting-Tools -IncludeManagementTools`. [Configuração da Autenticação do Windows no IIS](https://learn.microsoft.com/en-us/iis/configuration/system.webserver/security/authentication/windowsauthentication/)

### 2. Configurar o GLPI e os tokens

Em **Configurar → Geral → API** no GLPI, habilite a API REST legada e o login por token. Use um cliente API ativo cuja faixa aceite o IP de origem que o GLPI enxerga para a máquina coletora. O App Token vem do cliente API. O User Token vem das preferências da conta de leitura. [Documentação da API REST V1](https://help.glpi-project.org/documentation/modules/configuration/general/api/api)

```powershell
$root = 'C:\Paineis\relatorio_chamados_glpi'
Set-Location $root
Copy-Item '.\server\config\report-settings.example.json' '.\server\config\report-settings.json'
notepad '.\server\config\report-settings.json'
```

Troque `base_url` pelo endereço real da API. Salve o JSON em UTF-8. O campo `timezone` deve corresponder ao horário usado pelo GLPI na pesquisa de datas. Use `technician_name_overrides` para ajustes de exibição específicos da instalação, com um objeto no formato `{"123":"Nome de exibição"}`. Em atualizações de uma implantação existente, preserve o arquivo local e copie apenas as chaves novas de que precisar.

O exemplo usa a conta interna do Windows `NETWORK SERVICE` (`S-1-5-20`). Ela executa a tarefa no servidor. A conta do GLPI que emitiu o User Token define o que a API permite ler.

```powershell
$account = 'NT AUTHORITY\NETWORK SERVICE'
powershell.exe -NoProfile -ExecutionPolicy Bypass -File '.\server\Initialize-GlpiReportSecrets.ps1' -ServiceAccount $account -ProjectRoot $root
```

Digite os dois tokens nos campos protegidos. O script grava `server/config/glpi-secrets.json` com proteção DPAPI vinculada à máquina e aplica permissões NTFS de leitura à identidade da tarefa. Em outra máquina, execute o configurador novamente.

### 3. Fazer a primeira coleta e preparar permissões

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File '.\server\Invoke-GlpiReportSync.ps1' -Mode Full -Force -ProjectRoot $root

Get-Content '.\runtime\schedule-state.json' -Raw | ConvertFrom-Json |
    Format-List status, last_success_at, next_due_at, last_error
Get-Content '.\site\data\manifest.json' -Raw | ConvertFrom-Json |
    Format-List version, collected_at, published_at, ticket_count
```

Prossiga quando o `status` for `success` e o manifesto tiver sido gerado. A coleta cria `runtime` e `site/data`. Conceda à tarefa leitura do código e modificação nas pastas em que ela grava.

```powershell
icacls "$root\server" /grant '*S-1-5-20:(OI)(CI)(RX)'
icacls "$root\work" /grant '*S-1-5-20:(OI)(CI)(RX)'
icacls "$root\runtime" /grant '*S-1-5-20:(OI)(CI)(M)'
icacls "$root\site\data" /grant '*S-1-5-20:(OI)(CI)(M)'
```

### 4. Publicar e testar o acesso

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File '.\server\Install-GlpiReportIis.ps1' -SiteName 'Default Web Site' -ApplicationName 'chamados' -ProjectRoot $root
icacls "$root\site" /grant 'IIS AppPool\RelatorioChamadosGLPI:(OI)(CI)(RX)'
```

O script cria `/chamados` no site indicado, aponta somente para `site`, usa um App Pool dedicado e habilita a Autenticação do Windows. Mantenha o acesso anônimo desabilitado. Configure no IIS a entrada do site para o nome e a porta usados na rede. Para acesso entre máquinas, permita essa porta de entrada no firewall apenas para as redes autorizadas. Se usar HTTPS, associe o certificado ao binding do IIS.

Teste no navegador no próprio servidor com o nome e a porta configurados. Depois teste em outro computador da rede com uma conta autorizada, por exemplo `https://relatorios.exemplo.interno/chamados/`. Confirme que a página e `data/manifest.json`, sob o mesmo endereço, abrem. A autenticação controla o acesso aos arquivos publicados. Para limitar o público a um grupo do domínio, aplique autorização ao aplicativo e valide com uma conta permitida e outra sem acesso. Os filtros da tela são analíticos e todos os usuários autorizados a ler o JSON recebem o mesmo conjunto publicado.

### 5. Ativar a atualização automática

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File '.\server\Register-GlpiReportScheduledTask.ps1' -ServiceAccount $account -ProjectRoot $root
Get-ScheduledTaskInfo -TaskName 'RelatorioChamadosGLPI' |
    Format-List LastRunTime, LastTaskResult, NextRunTime
```

Mantenha a página aberta e aguarde um ciclo elegível. Compare o horário da versão publicada e confirme que uma alteração recente aparece após uma execução incremental. Um retorno `0` do Agendador também pode indicar uma verificação que terminou antes de `next_due_at`. Para comprovar uma coleta efetiva, veja o log e `last_success_at`.

## Operação e metodologia

### Coleta e publicação

1. `Invoke-GlpiReportSync.ps1` verifica o estado do agendamento, lê a configuração e só então abre as credenciais para uma coleta elegível. A tarefa usa `IgnoreNew`, e o executor usa um mutex para evitar concorrência dentro da mesma sessão.
2. `GlpiIncrementalCollector.py` abre sessão na API REST V1 e usa requisições `GET`. Na incremental, descobre a opção de busca de `Ticket.date_mod`, filtra pela data no fuso configurado e lê os IDs pelas chaves da pesquisa indexada do GLPI (`withindexes`). O corte usa o início da coleta anterior menos a sobreposição. Para cada ID encontrado, atualiza o chamado e seus vínculos. O SQLite mantém o cache, os cursores e o histórico. Uma base nova ou sem o cursor da versão atual passa por uma coleta completa.
3. `Analyze-GlpiExecutive.mjs` combina as coleções e tabelas de referência, prepara as datas e associa grupo, técnicos, SLA, OLA e métricas de cada chamado. `Publish-GlpiWebData.mjs` grava o JSON com versão baseada no conteúdo, atualiza `current.json` e publica `manifest.json` por último.
4. O IIS serve a página e o JSON. Os filtros e os gráficos são calculados no navegador. Após uma publicação, a página consulta o manifesto e carrega a nova versão dos dados. Se a coleta falhar antes da publicação, a última versão continua disponível.

### Regras dos indicadores

- **Entradas no período** usa a data de abertura. **Solucionados** e **Fechados** usam a data do evento correspondente. As datas inicial e final são inclusivas.
- **Backlog inicial** é a fotografia de chamados abertos antes da data inicial e sem solução antes dessa data. **Backlog final** inclui chamados abertos até o fim do período cuja solução estava ausente ou ocorreu depois. O fim do backlog é determinado pela solução, ainda que o fechamento formal ocorra depois. A reconstrução usa as datas disponíveis na fotografia atual do GLPI.
- **Entradas no período + Backlog da data final** une os dois conjuntos por chamado. Um chamado aberto dentro do período que segue pendente conta uma vez. Um chamado aberto antes do período e solucionado durante ele entra na série de soluções, mas fica fora da base combinada.
- **Grupo** segue a precedência vínculo explícito → grupo da categoria → grupo de técnico atribuído → heurística de categoria e título. Divergências entre as fontes estruturadas são contabilizadas. As opções específicas de grupo na interface refletem a implantação original e constam em `site/index.html` e `site/assets/app.js`. Os IDs usados pela heurística constam em `work/Analyze-GlpiExecutive.mjs` e devem ser revisados ao adaptar o painel a outro GLPI.
- **Técnicos** são os usuários vinculados como atribuídos (`Ticket_User.type = 2`). O filtro encontra qualquer técnico atribuído ao chamado. Nomes iguais de contas distintas são desambiguados e ajustes locais de exibição podem ser configurados em `technician_name_overrides`.
- **SLA e OLA** comparam a data de solução com o prazo correspondente, quando ambos existem. Mediana e P90 usam os valores numéricos disponíveis. A solução no primeiro contato é exploratória e considera chamados solucionados com uma solução e no máximo um acompanhamento.
- **Privacidade**. O JSON publicado contém metadados operacionais, títulos, IDs e nomes de exibição dos técnicos atribuídos. Corpos dos chamados, comentários, conteúdos de soluções, e-mails e anexos ficam fora da publicação. O JSON deve receber a mesma proteção de acesso da página.

### Configuração e arquivos de operação

| Configuração | Padrão e uso |
| --- | --- |
| `base_url` | URL da API REST V1. Prefira HTTPS com certificado confiável. |
| `sync_interval_minutes` | 5 minutos desde o término da sincronização bem-sucedida. |
| `overlap_minutes` | 2 minutos de sobreposição do corte incremental. |
| `full_reconciliation_hours` | Reconciliação depois de 24 horas desde a última coleta completa bem-sucedida. |
| `page_size` | Até 200 itens por requisição paginada. |
| `browser_manifest_poll_seconds` | Consulta do manifesto a cada 30 segundos por padrão. |
| `timezone` | Fuso da busca de datas na API. A análise do painel atual foi implementada para `America/Sao_Paulo` e `-03:00`. |
| `technician_name_overrides` | Mapa opcional de ID do técnico para nome de exibição. |

- `runtime/schedule-state.json` apresenta o último resultado, a próxima data elegível e o último erro. `runtime/logs/sync-AAAAMMDD.log` detalha as execuções que iniciaram a coleta. `runtime/glpi-cache.sqlite` armazena os itens sincronizados.
- `runtime/glpi-kpi-dataset.json`, `runtime/glpi-configuration-inventory.json` e `runtime/glpi-executive.json` são intermediários privados. `site/data/manifest.json` identifica a última publicação e `site/data/current.<versão>.json` contém os dados que o navegador carrega.
- Preserve as ACLs e a configuração local ao atualizar uma instalação. Em migrações, gere os tokens novamente no destino. Para respaldar o cache, pare novas execuções, aguarde a coleta corrente terminar e assegure uma cópia consistente do banco SQLite.

### Diagnóstico rápido

| Sintoma | Verificação |
| --- | --- |
| `ERROR_WRONG_APP_TOKEN_PARAMETER` | Confira a instância, o App Token final do cliente ativo e a faixa do IP de origem observado pelo GLPI. |
| `LastTaskResult = 0` com horário antigo | Compare `LastRunTime` com `next_due_at`. Uma execução antes do vencimento pode sair com código `0` sem coletar. Confira também a ação e a conta da tarefa. |
| Manual funciona, agendada falha | Confira as permissões da conta da tarefa em `server`, `work`, `runtime` e `site/data`, a ACL do arquivo de tokens e o acesso a Python e Node.js. |
| Incremental não inclui uma alteração | Verifique a linha `Chamados modificados desde` e compare o corte local com `Ticket.date_mod`. Use o diagnóstico por ID abaixo. |
| Manifesto em disco avançou, página não | Compare `version` do manifesto servido pelo IIS com o arquivo em disco. Verifique a raiz física, as permissões e o acesso ao JSON versionado referenciado. |
| IIS responde `401` | Confira a Autenticação do Windows, as regras de autorização e permissões de leitura. Teste com o nome de rede configurado. |

Diagnóstico somente leitura para um chamado, executado na máquina que protegeu os tokens:

```powershell
$root = 'C:\Paineis\relatorio_chamados_glpi'
$ticketId = 1234 # Substitua pelo chamado a analisar.
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "$root\server\Test-GlpiReportTicket.ps1" -ProjectRoot $root -TicketId $ticketId
```

Use `-Cutoff '2026-01-15 10:00:00'` para repetir o limite de uma execução específica. Substitua o valor pelo log em horário local. O diagnóstico compara GLPI, busca incremental e JSON publicado. Compartilhe apenas a saída necessária e mantenha credenciais e dados operacionais fora do Git.

## Verificações locais

Execute na raiz do projeto para validar o coletor e a sintaxe dos arquivos JavaScript.

```powershell
python -B -m unittest discover -s tests -v
node --check site/assets/app.js
node --check work/Analyze-GlpiExecutive.mjs
node --check work/Publish-GlpiWebData.mjs
```

