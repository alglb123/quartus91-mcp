param(
    [string]$ConfigPath = "$env:USERPROFILE\.codex\config.toml",
    [string]$NodeCommand = "node",
    [string]$QuartusRoot = $env:QUARTUS91_ROOT,
    [switch]$Force
)

$ErrorActionPreference = "Stop"

$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$PackageRoot = Resolve-Path (Join-Path $ScriptDir "..")
$ServerPath = Resolve-Path (Join-Path $PackageRoot "src\server.js")

function Resolve-Quartus91Root {
    param([string]$PathValue)

    if ([string]::IsNullOrWhiteSpace($PathValue)) {
        $defaultSibling = Join-Path $PackageRoot "..\quartus"
        if (Test-Path $defaultSibling) {
            $PathValue = $defaultSibling
        }
    }

    if ([string]::IsNullOrWhiteSpace($PathValue)) {
        throw "Quartus II 9.1 root was not found. Pass -QuartusRoot 'C:\path\to\quartus' or set QUARTUS91_ROOT."
    }

    $resolved = Resolve-Path $PathValue
    $root = $resolved.Path
    $quartusSh = Join-Path $root "bin\quartus_sh.exe"
    $quartusSh64 = Join-Path $root "bin64\quartus_sh.exe"
    if ((Test-Path $quartusSh) -or (Test-Path $quartusSh64)) {
        return $root
    }

    $childRoot = Join-Path $root "quartus"
    $childQuartusSh = Join-Path $childRoot "bin\quartus_sh.exe"
    $childQuartusSh64 = Join-Path $childRoot "bin64\quartus_sh.exe"
    if ((Test-Path $childQuartusSh) -or (Test-Path $childQuartusSh64)) {
        return (Resolve-Path $childRoot).Path
    }

    throw "Could not find quartus_sh.exe under '$root'. Pass the Quartus 9.1 'quartus' directory or its parent install directory."
}

$ResolvedQuartusRoot = Resolve-Quartus91Root $QuartusRoot

$configDir = Split-Path -Parent $ConfigPath
if (-not (Test-Path $configDir)) {
    New-Item -ItemType Directory -Path $configDir | Out-Null
}

if (-not (Test-Path $ConfigPath)) {
    New-Item -ItemType File -Path $ConfigPath | Out-Null
}

$content = [string](Get-Content -Raw -Path $ConfigPath)
if ($content -match '(?m)^\[mcp_servers\.quartus91\]\s*$') {
    if (-not $Force) {
        Write-Host "Codex MCP server 'quartus91' already exists in $ConfigPath"
        Write-Host "Run again with -Force to replace the existing block."
        exit 0
    }
}

$timestamp = Get-Date -Format "yyyyMMdd-HHmmss"
$backupPath = "$ConfigPath.bak.quartus91-$timestamp"
Copy-Item -Path $ConfigPath -Destination $backupPath

$content = [string]($content -replace '(?ms)^\[mcp_servers\.quartus91\.env\]\s*\r?\n.*?(?=^\[|\z)', '')
$content = [string]($content -replace '(?ms)^\[mcp_servers\.quartus91\]\s*\r?\n.*?(?=^\[|\z)', '')
Set-Content -Path $ConfigPath -Value ([string]$content).TrimEnd() -Encoding UTF8

$serverToml = ($ServerPath.Path -replace "'", "''")
$quartusToml = ($ResolvedQuartusRoot -replace "'", "''")
$nodeToml = ($NodeCommand -replace "'", "''")

$block = @"

[mcp_servers.quartus91]
command = '$nodeToml'
args = ['$serverToml']
startup_timeout_sec = 30
tool_timeout_sec = 1800

[mcp_servers.quartus91.env]
QUARTUS91_ROOT = '$quartusToml'
"@

Add-Content -Path $ConfigPath -Value $block

Write-Host "Added Codex MCP server 'quartus91' to $ConfigPath"
Write-Host "Quartus root: $ResolvedQuartusRoot"
Write-Host "Backup created: $backupPath"
Write-Host "Restart Codex for the new MCP server to be loaded."
