[CmdletBinding()]
param(
    [string]$SiteName = 'Default Web Site',

    [string]$ApplicationName = 'chamados',

    [string]$AppPoolName = 'RelatorioChamadosGLPI',

    [string]$ProjectRoot,

    [switch]$AllowAnonymous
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
$physicalPath = Join-Path $ProjectRoot 'site'
if (-not (Test-Path -LiteralPath (Join-Path $physicalPath 'index.html'))) {
    throw "Site não encontrado em $physicalPath"
}

Import-Module WebAdministration -ErrorAction Stop
if (-not (Test-Path "IIS:\Sites\$SiteName")) { throw "Site IIS '$SiteName' não encontrado." }

if (-not (Test-Path "IIS:\AppPools\$AppPoolName")) {
    New-WebAppPool -Name $AppPoolName | Out-Null
}
Set-ItemProperty "IIS:\AppPools\$AppPoolName" -Name managedRuntimeVersion -Value ''
Set-ItemProperty "IIS:\AppPools\$AppPoolName" -Name managedPipelineMode -Value 'Integrated'

$applicationPath = "IIS:\Sites\$SiteName\$ApplicationName"
if (Test-Path $applicationPath) {
    Set-ItemProperty $applicationPath -Name physicalPath -Value $physicalPath
    Set-ItemProperty $applicationPath -Name applicationPool -Value $AppPoolName
}
else {
    New-WebApplication -Site $SiteName -Name $ApplicationName -PhysicalPath $physicalPath -ApplicationPool $AppPoolName | Out-Null
}

$configurationPath = "$SiteName/$ApplicationName"
if ($AllowAnonymous) {
    Set-WebConfigurationProperty -PSPath 'MACHINE/WEBROOT/APPHOST' -Location $configurationPath -Filter 'system.webServer/security/authentication/anonymousAuthentication' -Name enabled -Value $true
}
else {
    try {
        Set-WebConfigurationProperty -PSPath 'MACHINE/WEBROOT/APPHOST' -Location $configurationPath -Filter 'system.webServer/security/authentication/anonymousAuthentication' -Name enabled -Value $false
        Set-WebConfigurationProperty -PSPath 'MACHINE/WEBROOT/APPHOST' -Location $configurationPath -Filter 'system.webServer/security/authentication/windowsAuthentication' -Name enabled -Value $true
    }
    catch {
        throw 'Não foi possível habilitar a Autenticação do Windows. Instale o recurso IIS-WindowsAuthentication e execute novamente, ou use -AllowAnonymous conscientemente.'
    }
}

Restart-WebAppPool -Name $AppPoolName
Write-Host "Aplicação IIS publicada em: http://$env:COMPUTERNAME/$ApplicationName/" -ForegroundColor Green
Write-Host "Pasta física: $physicalPath"
Write-Host "Autenticação: $(if ($AllowAnonymous) { 'anônima' } else { 'Windows' })"

