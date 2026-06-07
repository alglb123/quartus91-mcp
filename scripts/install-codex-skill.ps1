param(
    [string]$SkillsRoot = "$env:USERPROFILE\.codex\skills",
    [switch]$Force
)

$ErrorActionPreference = "Stop"

$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$PackageRoot = Resolve-Path (Join-Path $ScriptDir "..")
$Source = Resolve-Path (Join-Path $PackageRoot "skills\quartus91-vhdl-flow")

if (-not (Test-Path $SkillsRoot)) {
    New-Item -ItemType Directory -Path $SkillsRoot | Out-Null
}

$ResolvedSkillsRoot = Resolve-Path $SkillsRoot
$Target = Join-Path $ResolvedSkillsRoot.Path "quartus91-vhdl-flow"

if (Test-Path $Target) {
    if (-not $Force) {
        Write-Host "Skill 'quartus91-vhdl-flow' already exists at $Target"
        Write-Host "Run again with -Force to replace it."
        exit 0
    }

    $resolvedTarget = Resolve-Path $Target
    if (-not $resolvedTarget.Path.StartsWith($ResolvedSkillsRoot.Path, [System.StringComparison]::OrdinalIgnoreCase)) {
        throw "Refusing to remove target outside SkillsRoot: $($resolvedTarget.Path)"
    }
    Remove-Item -LiteralPath $resolvedTarget.Path -Recurse -Force
}

Copy-Item -Path $Source.Path -Destination $Target -Recurse -Force

Write-Host "Installed Codex skill 'quartus91-vhdl-flow' to $Target"
Write-Host "Restart Codex for the skill list to refresh."
