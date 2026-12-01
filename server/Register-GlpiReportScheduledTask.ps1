[CmdletBinding()]
param(
    [string]$TaskName = 'RelatorioChamadosGLPI',

    [string]$ServiceAccount = 'NT AUTHORITY\NETWORK SERVICE',

    [string]$ProjectRoot
)

$ErrorActionPreference = 'Stop'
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
$runner = Join-Path $ProjectRoot 'server\Invoke-GlpiReportSync.ps1'
if (-not (Test-Path -LiteralPath $runner)) { throw "Executor não encontrado: $runner" }

$powerShell = (Get-Command powershell.exe -ErrorAction Stop).Source
$arguments = "-NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File `"$runner`""
$action = New-ScheduledTaskAction -Execute $powerShell -Argument $arguments -WorkingDirectory $ProjectRoot
$trigger = New-ScheduledTaskTrigger -Once -At ((Get-Date).AddMinutes(1)) `
    -RepetitionInterval (New-TimeSpan -Minutes 1) `
    -RepetitionDuration (New-TimeSpan -Days 3650)
$settings = New-ScheduledTaskSettingsSet `
    -MultipleInstances IgnoreNew `
    -StartWhenAvailable `
    -ExecutionTimeLimit (New-TimeSpan -Minutes 30) `
    -RestartCount 2 `
    -RestartInterval (New-TimeSpan -Minutes 1)

$taskIdentity = switch -Regex ($ServiceAccount) {
    '^NT AUTHORITY\\NETWORK SERVICE$' { 'S-1-5-20'; break }
    '^NT AUTHORITY\\LOCAL SERVICE$' { 'S-1-5-19'; break }
    '^NT AUTHORITY\\SYSTEM$' { 'S-1-5-18'; break }
    default { $ServiceAccount }
}

if ($taskIdentity -match '^S-1-5-(18|19|20)$') {
    $principal = New-ScheduledTaskPrincipal -UserId $taskIdentity -LogonType ServiceAccount -RunLevel Highest
    Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Settings $settings -Principal $principal -Force | Out-Null
}
else {
    $credential = Get-Credential -UserName $taskIdentity -Message 'Credenciais da conta dedicada que executará a coleta GLPI'
    $principal = New-ScheduledTaskPrincipal -UserId $taskIdentity -LogonType Password -RunLevel Highest
    $task = New-ScheduledTask -Action $action -Trigger $trigger -Settings $settings -Principal $principal
    Register-ScheduledTask -TaskName $TaskName -InputObject $task -User $credential.UserName -Password $credential.GetNetworkCredential().Password -Force | Out-Null
}

Write-Host "Tarefa '$TaskName' registrada. Ela verifica o vencimento a cada minuto e só acessa o GLPI quando os cinco minutos tiverem transcorrido." -ForegroundColor Green
Write-Host "Conta: $ServiceAccount"
Write-Host "Executor: $runner"

