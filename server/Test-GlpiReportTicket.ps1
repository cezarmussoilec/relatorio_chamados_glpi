[CmdletBinding()]
param(
    [Parameter(Mandatory)][ValidateRange(1, 2147483647)][int]$TicketId,
    [string]$ProjectRoot,
    [string]$Cutoff
)

$ErrorActionPreference = 'Stop'
if (-not $ProjectRoot) { $ProjectRoot = Split-Path -Parent $PSScriptRoot }
$settings = Get-Content -LiteralPath (Join-Path $ProjectRoot 'server\config\report-settings.json') -Raw | ConvertFrom-Json
$secrets = Get-Content -LiteralPath (Join-Path $ProjectRoot 'server\config\glpi-secrets.json') -Raw | ConvertFrom-Json
Add-Type -AssemblyName System.Security

function Read-Token([string]$Encrypted) {
    $bytes = [Convert]::FromBase64String($Encrypted)
    $plain = [Security.Cryptography.ProtectedData]::Unprotect($bytes, $null, 'LocalMachine')
    try { [Text.Encoding]::UTF8.GetString($plain) }
    finally { [Array]::Clear($plain, 0, $plain.Length) }
}

function Get-Glpi([string]$Endpoint, [hashtable]$Headers, [System.Collections.IDictionary]$Query) {
    $uri = "$($settings.base_url.TrimEnd('/'))/$Endpoint"
    if ($Query) {
        $encoded = foreach ($key in $Query.Keys) {
            [Uri]::EscapeDataString($key) + '=' + [Uri]::EscapeDataString([string]$Query[$key])
        }
        $uri += '?' + ($encoded -join '&')
    }
    try { Invoke-RestMethod -Uri $uri -Method Get -Headers $Headers -ContentType 'application/json' -TimeoutSec 30 -MaximumRedirection 0 }
    catch {
        $response = $_.Exception.Response
        if ($response) { throw "GLPI: HTTP $([int]$response.StatusCode) em $Endpoint." }
        throw "GLPI: falha na requisicao $Endpoint."
    }
}

function Test-PythonSearch([string]$AppToken, [string]$UserToken) {
    $python = @('C:\Program Files\Python312\python.exe', 'C:\Program Files\Python313\python.exe', 'C:\Program Files\Python311\python.exe') |
        Where-Object { Test-Path -LiteralPath $_ } | Select-Object -First 1
    if (-not $python) { $python = (Get-Command python.exe -ErrorAction Stop).Source }
    $names = @('GLPI_APP_TOKEN', 'GLPI_USER_TOKEN')
    $previous = @{}
    foreach ($name in $names) { $previous[$name] = [Environment]::GetEnvironmentVariable($name, 'Process') }
    try {
        [Environment]::SetEnvironmentVariable($names[0], $AppToken, 'Process')
        [Environment]::SetEnvironmentVariable($names[1], $UserToken, 'Process')
        $probe = @'
import datetime as dt
import importlib.util
import json
import os
import sys
import urllib.request
from pathlib import Path

try:
    root, cutoff, ticket_id = sys.argv[1:]
    root = Path(root)
    settings = json.loads((root / 'server/config/report-settings.json').read_text(encoding='utf-8-sig'))
    spec = importlib.util.spec_from_file_location('glpi_live', root / 'server/GlpiIncrementalCollector.py')
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)

    class ProbeClient(module.GlpiClient):
        def request_json(self, endpoint, params=None, **kwargs):
            payload = super().request_json(endpoint, params, **kwargs)
            if endpoint == 'search/Ticket/':
                print('PythonBusca:', json.dumps(dict(
                    corte=params['criteria[0][value]'], campo_data=params['criteria[0][field]'],
                    campo_id=params['forcedisplay[0]'], total=payload.get('totalcount'),
                    linhas=len(payload.get('data', [])))))
            return payload

    print('PythonIgnoraProxyGlpi:', urllib.request.proxy_bypass(urllib.parse.urlsplit(settings['base_url']).hostname))
    print('PythonProxyHttpConfigurado:', 'http' in urllib.request.getproxies())
    timezone = settings.get('timezone') or 'America/Sao_Paulo'
    with ProbeClient(settings['base_url'], os.environ['GLPI_APP_TOKEN'], os.environ['GLPI_USER_TOKEN'],
                     int(settings['page_size']), timezone) as client:
        since = dt.datetime.fromisoformat(cutoff).replace(tzinfo=client.timezone)
        ids = client.changed_ticket_ids(since)
        print('PythonEncontrouTicket:', int(ticket_id) in ids)
except Exception as error:
    print('PythonFalha:', type(error).__name__, getattr(error, 'status', None))
    sys.exit(1)
'@
        $probe | & $python -B - $ProjectRoot $Cutoff $TicketId
    }
    finally {
        foreach ($name in $names) { [Environment]::SetEnvironmentVariable($name, $previous[$name], 'Process') }
    }
}

$headers = @{ 'App-Token' = (Read-Token $secrets.app_token); Accept = 'application/json' }
$login = $headers.Clone()
$login.Authorization = 'user_token ' + (Read-Token $secrets.user_token)
try {
    $session = Get-Glpi 'initSession' $login
    if (-not $session.session_token) { throw 'GLPI nao devolveu uma sessao.' }
    $headers['Session-Token'] = $session.session_token
    $ticket = Get-Glpi "Ticket/$TicketId" $headers @{with_deleted='true'; expand_dropdowns='false'; get_hateoas='false'}
    try {
        $actors = Get-Glpi "Ticket/$TicketId/Ticket_User" $headers @{range='0-199'; get_hateoas='false'}
        $liveTechnicians = ($actors | Where-Object { $_.type -eq 2 } | ForEach-Object { $_.users_id }) -join ', '
    }
    catch { $liveTechnicians = $_.Exception.Message }
    $options = Get-Glpi 'listSearchOptions/Ticket' $headers @{raw='true'}
    $ticketOptions = @($options.PSObject.Properties | Where-Object { $_.Name -match '^\d+$' -and $_.Value.table -eq 'glpi_tickets' })
    $idOption = $ticketOptions | Where-Object { $_.Value.field -eq 'id' } | Select-Object -First 1 -ExpandProperty Name
    $dateOption = $ticketOptions | Where-Object { $_.Value.field -eq 'date_mod' } | Select-Object -First 1 -ExpandProperty Name
    if (-not $idOption -or -not $dateOption) { throw 'Opcoes de pesquisa de Ticket.id e Ticket.date_mod indisponiveis.' }
    $query = [ordered]@{
        'criteria[0][field]'=$idOption; 'criteria[0][searchtype]'='equals'; 'criteria[0][value]'=$TicketId
        'forcedisplay[0]'=$idOption; 'forcedisplay[1]'=$dateOption; range='0-9'; reset='reset'
    }
    $searchId = Get-Glpi 'search/Ticket/' $headers $query
    $query['criteria[1][link]'] = 'AND'
    $query['criteria[1][field]'] = $dateOption
    $query['criteria[1][searchtype]'] = 'morethan'
    $modified = [datetime]::ParseExact([string]$ticket.date_mod, 'yyyy-MM-dd HH:mm:ss', [Globalization.CultureInfo]::InvariantCulture)
    $query['criteria[1][value]'] = $modified.AddMinutes(-1).ToString('yyyy-MM-dd HH:mm:ss', [Globalization.CultureInfo]::InvariantCulture)
    $searchDate = Get-Glpi 'search/Ticket/' $headers $query
    if (-not $Cutoff) { $Cutoff = $query['criteria[1][value]'] }
    $null = [datetime]::ParseExact($Cutoff, 'yyyy-MM-dd HH:mm:ss', [Globalization.CultureInfo]::InvariantCulture)
    $batch = [ordered]@{
        'criteria[0][field]'=$dateOption; 'criteria[0][searchtype]'='morethan'; 'criteria[0][value]'=$Cutoff
        'forcedisplay[0]'=$idOption; 'forcedisplay[1]'=$dateOption; sort=$dateOption; order='ASC'; reset='reset'; range='0-199'
    }
    $batchResult = Get-Glpi 'search/Ticket/' $headers $batch
    $batchRows = @($batchResult.data | Where-Object { $null -ne $_ })
    $ids = @($batchRows | ForEach-Object { $_.PSObject.Properties[$idOption].Value } | Where-Object { $null -ne $_ })
    $batch['withindexes'] = 'true'
    $indexed = Get-Glpi 'search/Ticket/' $headers $batch
    $query['criteria[1][value]'] = $Cutoff
    $exact = Get-Glpi 'search/Ticket/' $headers $query

    $manifest = Get-Content -LiteralPath (Join-Path $ProjectRoot 'site\data\manifest.json') -Raw | ConvertFrom-Json
    if ($manifest.data_url -notmatch '^data/current\.[a-f0-9]{20}\.json$') { throw 'Caminho inesperado no manifesto.' }
    $published = (Get-Content -LiteralPath (Join-Path (Join-Path $ProjectRoot 'site') $manifest.data_url) -Raw | ConvertFrom-Json).tickets |
        Where-Object { $_.id -eq $TicketId } | Select-Object -First 1
    [pscustomobject]@{
        TicketId = $TicketId
        GlpiDateMod = $ticket.date_mod
        GlpiStatusId = $ticket.status
        GlpiExcluido = $ticket.is_deleted
        TecnicosGlpiIds = $liveTechnicians
        BuscaPorId = $searchId.totalcount
        BuscaPorIdEData = $searchDate.totalcount
        CorteDaIncremental = $Cutoff
        BuscaPorIdComCorte = $exact.totalcount
        CampoIdPowerShell = $idOption
        CampoDataPowerShell = $dateOption
        TotalBuscaIncremental = $batchResult.totalcount
        LinhasPrimeiraPagina = $batchRows.Count
        IdsNaPrimeiraPagina = $ids.Count
        TicketNaPrimeiraPagina = $ids -contains $TicketId
        PrimeiraPaginaIndexadaContemTicket = [bool]($indexed.data -and $indexed.data.PSObject.Properties[[string]$TicketId])
        PublicadoEm = $manifest.published_at
        PresenteNoRelatorio = [bool]$published
        StatusPublicado = $published.status_id
        TecnicosPublicadosIds = ($published.technician_ids -join ', ')
    } | Format-List
    Test-PythonSearch $headers['App-Token'] $login.Authorization.Substring('user_token '.Length)
}
finally {
    if ($headers['Session-Token']) { try { Get-Glpi 'killSession' $headers | Out-Null } catch {} }
    $headers.Clear()
    $login.Clear()
}
