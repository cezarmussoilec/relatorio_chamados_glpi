[CmdletBinding()]
param(
    [ValidateSet('Auto', 'Full', 'Incremental')]
    [string]$Mode = 'Auto',

    [switch]$Force,

    [string]$ProjectRoot
)

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
if ([string]::IsNullOrWhiteSpace($ProjectRoot)) {
    $scriptDirectory = if (-not [string]::IsNullOrWhiteSpace($PSScriptRoot)) {
        $PSScriptRoot
    }
    elseif (-not [string]::IsNullOrWhiteSpace($PSCommandPath)) {
        Split-Path -Parent $PSCommandPath
    }
    elseif (-not [string]::IsNullOrWhiteSpace($MyInvocation.MyCommand.Path)) {
        Split-Path -Parent $MyInvocation.MyCommand.Path
    }
    else {
        throw 'Não foi possível identificar a pasta do script. Informe -ProjectRoot explicitamente.'
    }
    $ProjectRoot = Split-Path -Parent $scriptDirectory
}
$ProjectRoot = [IO.Path]::GetFullPath($ProjectRoot)

function Initialize-DpapiSupport {
    if ('System.Security.Cryptography.ProtectedData' -as [type]) { return }
    foreach ($assembly in @('System.Security', 'System.Security.Cryptography.ProtectedData')) {
        try {
            Add-Type -AssemblyName $assembly -ErrorAction Stop
            if ('System.Security.Cryptography.ProtectedData' -as [type]) { return }
        }
        catch { }
    }
    throw 'O DPAPI do Windows não pôde ser carregado. Execute com Windows PowerShell 5.1 (powershell.exe) ou instale o componente System.Security.Cryptography.ProtectedData.'
}

Initialize-DpapiSupport

$settingsPath = Join-Path $ProjectRoot 'server\config\report-settings.json'
$secretPath = Join-Path $ProjectRoot 'server\config\glpi-secrets.json'
$runtimeDir = Join-Path $ProjectRoot 'runtime'
$logsDir = Join-Path $runtimeDir 'logs'
$statePath = Join-Path $runtimeDir 'schedule-state.json'
$databasePath = Join-Path $runtimeDir 'glpi-cache.sqlite'
$datasetPath = Join-Path $runtimeDir 'glpi-kpi-dataset.json'
$inventoryPath = Join-Path $runtimeDir 'glpi-configuration-inventory.json'
$executivePath = Join-Path $runtimeDir 'glpi-executive.json'
$collectorPath = Join-Path $ProjectRoot 'server\GlpiIncrementalCollector.py'
$analyzerPath = Join-Path $ProjectRoot 'work\Analyze-GlpiExecutive.mjs'
$publisherPath = Join-Path $ProjectRoot 'work\Publish-GlpiWebData.mjs'
$siteDataDir = Join-Path $ProjectRoot 'site\data'

New-Item -ItemType Directory -Force -Path $runtimeDir, $logsDir, $siteDataDir | Out-Null

function Write-AtomicJson {
    param([Parameter(Mandatory)][string]$Path, [Parameter(Mandatory)]$Value)
    $temporary = "$Path.tmp"
    $backup = "$Path.bak"
    try {
        [IO.File]::WriteAllText($temporary, ($Value | ConvertTo-Json -Depth 8), [Text.UTF8Encoding]::new($false))
        if ([IO.File]::Exists($Path)) {
            if ([IO.File]::Exists($backup)) { [IO.File]::Delete($backup) }
            [IO.File]::Replace($temporary, $Path, $backup)
            [IO.File]::Delete($backup)
        }
        else {
            [IO.File]::Move($temporary, $Path)
        }
    }
    finally {
        if ([IO.File]::Exists($temporary)) { [IO.File]::Delete($temporary) }
        if ([IO.File]::Exists($backup)) { [IO.File]::Delete($backup) }
    }
}

function Unprotect-LocalMachineValue {
    param([Parameter(Mandatory)][string]$Base64)
    $protected = [Convert]::FromBase64String($Base64)
    try {
        $plain = [System.Security.Cryptography.ProtectedData]::Unprotect(
            $protected,
            $null,
            [System.Security.Cryptography.DataProtectionScope]::LocalMachine
        )
        try { return [Text.Encoding]::UTF8.GetString($plain) }
        finally { [Array]::Clear($plain, 0, $plain.Length) }
    }
    finally {
        [Array]::Clear($protected, 0, $protected.Length)
    }
}

function Resolve-Python {
    $candidates = @(
        'C:\Program Files\Python312\python.exe',
        'C:\Program Files\Python313\python.exe',
        'C:\Program Files\Python311\python.exe'
    )
    foreach ($candidate in $candidates) { if (Test-Path -LiteralPath $candidate) { return $candidate } }
    $command = Get-Command python.exe -ErrorAction SilentlyContinue
    if ($command) { return $command.Source }
    throw 'Python 3 não foi encontrado. Instale-o no servidor ou ajuste Resolve-Python.'
}

function Resolve-Node {
    $command = Get-Command node.exe -ErrorAction SilentlyContinue
    if ($command) { return $command.Source }
    foreach ($candidate in @('C:\Program Files\nodejs\node.exe', 'C:\Program Files (x86)\nodejs\node.exe')) {
        if (Test-Path -LiteralPath $candidate) { return $candidate }
    }
    throw 'Node.js não foi encontrado. Instale uma versão LTS no servidor.'
}

function Invoke-CollectorProcess {
    param(
        [Parameter(Mandatory)][string]$Python,
        [Parameter(Mandatory)][string[]]$Arguments,
        [Parameter(Mandatory)][string]$AppToken,
        [Parameter(Mandatory)][string]$UserToken
    )
    $previousAppToken = [Environment]::GetEnvironmentVariable('GLPI_APP_TOKEN', 'Process')
    $previousUserToken = [Environment]::GetEnvironmentVariable('GLPI_USER_TOKEN', 'Process')
    $previousDirectory = [Environment]::CurrentDirectory
    try {
        [Environment]::SetEnvironmentVariable('GLPI_APP_TOKEN', $AppToken, 'Process')
        [Environment]::SetEnvironmentVariable('GLPI_USER_TOKEN', $UserToken, 'Process')
        [Environment]::CurrentDirectory = $ProjectRoot
        & $Python @Arguments
        if ($LASTEXITCODE -ne 0) { throw "O coletor terminou com código $LASTEXITCODE." }
    }
    finally {
        [Environment]::SetEnvironmentVariable('GLPI_APP_TOKEN', $previousAppToken, 'Process')
        [Environment]::SetEnvironmentVariable('GLPI_USER_TOKEN', $previousUserToken, 'Process')
        [Environment]::CurrentDirectory = $previousDirectory
    }
}

$mutex = [Threading.Mutex]::new($false, 'LeclairGlpiReportSync')
$lockTaken = $false
$logPath = Join-Path $logsDir ("sync-{0}.log" -f (Get-Date -Format 'yyyyMMdd'))
$startedAt = [DateTimeOffset]::Now

try {
    $lockTaken = $mutex.WaitOne(0)
    if (-not $lockTaken) {
        Write-Host 'Já existe uma sincronização em andamento. Esta execução será encerrada.'
        exit 0
    }
    if (-not (Test-Path -LiteralPath $settingsPath)) { throw "Configuração não encontrada: $settingsPath" }
    if (-not (Test-Path -LiteralPath $secretPath)) { throw "Tokens não configurados. Execute Initialize-GlpiReportSecrets.ps1." }
    $settings = Get-Content -LiteralPath $settingsPath -Raw | ConvertFrom-Json
    $state = if (Test-Path -LiteralPath $statePath) { Get-Content -LiteralPath $statePath -Raw | ConvertFrom-Json } else { $null }
    $now = [DateTimeOffset]::Now
    if (-not $Force -and $Mode -eq 'Auto' -and $null -ne $state.next_due_at) {
        $nextDue = [DateTimeOffset]::Parse([string]$state.next_due_at)
        if ($now -lt $nextDue) {
            Write-Host "Ainda não é hora da próxima coleta. Próxima execução: $($nextDue.ToLocalTime().ToString('dd/MM/yyyy HH:mm:ss'))."
            exit 0
        }
    }

    Start-Transcript -LiteralPath $logPath -Append | Out-Null
    Write-Host "Início: $($startedAt.ToString('o'))"
    Write-Host "Modo solicitado: $Mode"

    $secrets = Get-Content -LiteralPath $secretPath -Raw | ConvertFrom-Json
    $appToken = Unprotect-LocalMachineValue ([string]$secrets.app_token)
    $userToken = Unprotect-LocalMachineValue ([string]$secrets.user_token)
    $python = Resolve-Python
    $node = Resolve-Node
    $collectorMode = $Mode.ToLowerInvariant()
    $collectorArguments = @(
        $collectorPath,
        '--base-url', [string]$settings.base_url,
        '--database', $databasePath,
        '--dataset', $datasetPath,
        '--inventory', $inventoryPath,
        '--mode', $collectorMode,
        '--overlap-minutes', [string]$settings.overlap_minutes,
        '--full-reconciliation-hours', [string]$settings.full_reconciliation_hours,
        '--page-size', [string]$settings.page_size
    )
    if (-not [string]::IsNullOrWhiteSpace($settings.timezone)) {
        $collectorArguments += @('--timezone', [string]$settings.timezone)
    }
    try {
        Invoke-CollectorProcess -Python $python -Arguments $collectorArguments -AppToken $appToken -UserToken $userToken
    }
    finally {
        $appToken = $null
        $userToken = $null
    }

    & $node $analyzerPath $datasetPath $inventoryPath $executivePath $settingsPath
    if ($LASTEXITCODE -ne 0) { throw "A preparação analítica terminou com código $LASTEXITCODE." }
    & $node $publisherPath $executivePath $siteDataDir $settingsPath
    if ($LASTEXITCODE -ne 0) { throw "A publicação web terminou com código $LASTEXITCODE." }

    $completedAt = [DateTimeOffset]::Now
    $nextDue = $completedAt.AddMinutes([double]$settings.sync_interval_minutes)
    Write-AtomicJson -Path $statePath -Value ([ordered]@{
        schema_version = 1
        status = 'success'
        last_started_at = $startedAt.ToString('o')
        last_success_at = $completedAt.ToString('o')
        next_due_at = $nextDue.ToString('o')
        interval_minutes = [double]$settings.sync_interval_minutes
        last_error = $null
    })
    Write-Host "Sincronização concluída. Próxima coleta após $($nextDue.ToLocalTime().ToString('dd/MM/yyyy HH:mm:ss'))." -ForegroundColor Green
}
catch {
    $failedAt = [DateTimeOffset]::Now
    $retryAt = $failedAt.AddMinutes(1)
    Write-AtomicJson -Path $statePath -Value ([ordered]@{
        schema_version = 1
        status = 'failed'
        last_started_at = $startedAt.ToString('o')
        last_success_at = if ($null -ne $state) { $state.last_success_at } else { $null }
        next_due_at = $retryAt.ToString('o')
        interval_minutes = 5
        last_error = $_.Exception.Message
    })
    Write-Error $_
    exit 1
}
finally {
    try { Stop-Transcript | Out-Null } catch { }
    if ($lockTaken) { $mutex.ReleaseMutex() }
    $mutex.Dispose()
}

