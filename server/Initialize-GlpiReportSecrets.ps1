[CmdletBinding()]
param(
    [Parameter(Mandatory)]
    [string]$ServiceAccount,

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
$secretPath = Join-Path $ProjectRoot 'server\config\glpi-secrets.json'
$secretDirectory = Split-Path -Parent $secretPath
New-Item -ItemType Directory -Force -Path $secretDirectory | Out-Null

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

function ConvertFrom-LocalSecureString {
    param([Parameter(Mandatory)][Security.SecureString]$SecureValue)
    $pointer = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($SecureValue)
    try { return [Runtime.InteropServices.Marshal]::PtrToStringBSTR($pointer) }
    finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($pointer) }
}

function Protect-ForLocalMachine {
    param([Parameter(Mandatory)][string]$Value)
    $bytes = [Text.Encoding]::UTF8.GetBytes($Value)
    try {
        $protected = [System.Security.Cryptography.ProtectedData]::Protect(
            $bytes,
            $null,
            [System.Security.Cryptography.DataProtectionScope]::LocalMachine
        )
        return [Convert]::ToBase64String($protected)
    }
    finally {
        [Array]::Clear($bytes, 0, $bytes.Length)
    }
}

Write-Host ''
Write-Host 'Configuração segura dos tokens do relatório GLPI' -ForegroundColor Cyan
Write-Host 'Os tokens serão protegidos pelo DPAPI deste servidor e o arquivo ficará fora da pasta publicada pelo IIS.'
$secureAppToken = Read-Host 'App-Token (não será exibido)' -AsSecureString
$secureUserToken = Read-Host 'User-Token (não será exibido)' -AsSecureString
$rawAppToken = ConvertFrom-LocalSecureString $secureAppToken
$rawUserToken = ConvertFrom-LocalSecureString $secureUserToken
$appToken = [Text.RegularExpressions.Regex]::Replace($rawAppToken, '[\p{Cc}\p{Cf}\p{Z}]', '')
$userToken = [Text.RegularExpressions.Regex]::Replace($rawUserToken, '[\p{Cc}\p{Cf}\p{Z}]', '')
if ([string]::IsNullOrWhiteSpace($appToken) -or [string]::IsNullOrWhiteSpace($userToken)) {
    throw 'App-Token e User-Token devem ser informados.'
}
foreach ($tokenInfo in @(
    @{ Name = 'App-Token'; RawValue = $rawAppToken; Value = $appToken },
    @{ Name = 'User-Token'; RawValue = $rawUserToken; Value = $userToken }
)) {
    $removedCount = $tokenInfo.RawValue.Length - $tokenInfo.Value.Length
    if ($removedCount -gt 0) {
        Write-Host "$($tokenInfo.Name): $removedCount caractere(s) invisível(is) removido(s) automaticamente." -ForegroundColor Yellow
    }
    if ($tokenInfo.Value -notmatch '^[\x21-\x7E]+$') {
        throw "$($tokenInfo.Name) ainda contém caractere não permitido. Copie somente o valor alfanumérico exibido pelo GLPI."
    }
    Write-Host "$($tokenInfo.Name) recebido: $($tokenInfo.Value.Length) caracteres." -ForegroundColor DarkGray
    if ($tokenInfo.Value.Length -lt 20) {
        Write-Warning "$($tokenInfo.Name) parece curto. Confirme que o valor completo foi colado."
    }
}

try {
    $serviceIdentity = switch -Regex ($ServiceAccount) {
        '^NT AUTHORITY\\NETWORK SERVICE$' { 'S-1-5-20'; break }
        '^NT AUTHORITY\\LOCAL SERVICE$' { 'S-1-5-19'; break }
        '^NT AUTHORITY\\SYSTEM$' { 'S-1-5-18'; break }
        default { $ServiceAccount }
    }
    $payload = [ordered]@{
        schema_version = 1
        protection_scope = 'LocalMachine'
        created_at = [DateTimeOffset]::Now.ToString('o')
        service_account = $ServiceAccount
        app_token = Protect-ForLocalMachine $appToken
        user_token = Protect-ForLocalMachine $userToken
    }
    [IO.File]::WriteAllText(
        $secretPath,
        ($payload | ConvertTo-Json),
        [Text.UTF8Encoding]::new($false)
    )

    $acl = [Security.AccessControl.FileSecurity]::new()
    $acl.SetAccessRuleProtection($true, $false)
    foreach ($entry in @(
        @{ Identity = 'S-1-5-18'; Rights = 'FullControl' },
        @{ Identity = 'S-1-5-32-544'; Rights = 'FullControl' },
        @{ Identity = $serviceIdentity; Rights = 'Read' }
    )) {
        $rights = [Enum]::Parse([Security.AccessControl.FileSystemRights], [string]$entry.Rights)
        $identity = if ($entry.Identity -match '^S-1-') {
            [Security.Principal.SecurityIdentifier]::new($entry.Identity)
        }
        else {
            [Security.Principal.NTAccount]::new($entry.Identity)
        }
        $rule = [Security.AccessControl.FileSystemAccessRule]::new(
            $identity,
            $rights,
            [Security.AccessControl.AccessControlType]::Allow
        )
        $acl.AddAccessRule($rule)
    }
    Set-Acl -LiteralPath $secretPath -AclObject $acl
    Write-Host "Tokens protegidos em: $secretPath" -ForegroundColor Green
    Write-Host "Conta autorizada para leitura: $ServiceAccount"
}
finally {
    $appToken = $null
    $userToken = $null
    $rawAppToken = $null
    $rawUserToken = $null
    $secureAppToken = $null
    $secureUserToken = $null
}

