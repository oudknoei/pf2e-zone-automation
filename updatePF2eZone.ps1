[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)]
    [ValidatePattern('^\d+\.\d+\.\d+$')]
    [string]$Version
)

$ErrorActionPreference = "Stop"

$RepositoryPath = "E:\git\pf2e-zone-automation"
$Tag = "v$Version"

function Invoke-Git {
    param(
        [Parameter(Mandatory = $true)]
        [string[]]$GitArgs
    )

    & git @GitArgs
    if ($LASTEXITCODE -ne 0) {
        throw "git $($GitArgs -join ' ') failed with exit code $LASTEXITCODE."
    }
}

Set-Location -LiteralPath $RepositoryPath

$currentBranch = (& git branch --show-current).Trim()
if ($LASTEXITCODE -ne 0) {
    throw "Could not determine the current Git branch."
}
if ($currentBranch -ne "main") {
    throw "Releases must run from main. Current branch: $currentBranch"
}

& git show-ref --tags --verify --quiet "refs/tags/$Tag"
if ($LASTEXITCODE -eq 0) {
    throw "Local tag $Tag already exists. Choose a new version."
}
if ($LASTEXITCODE -ne 1) {
    throw "Could not check local tags."
}

$remoteTag = & git ls-remote --tags origin "refs/tags/$Tag"
if ($LASTEXITCODE -ne 0) {
    throw "Could not check GitHub tags."
}
if ($remoteTag) {
    throw "GitHub tag $Tag already exists. Choose a new version."
}

$manifestPath = Join-Path $RepositoryPath "module.json"
$module = Get-Content -LiteralPath $manifestPath -Raw | ConvertFrom-Json
$repositoryUrl = ([string]$module.url).TrimEnd([char[]]'/')

$module.version = $Version
$module.manifest = "$repositoryUrl/releases/latest/download/module.json"
$module.download = "${repositoryUrl}/releases/download/v${Version}/module.zip"

$json = $module | ConvertTo-Json -Depth 20
$utf8WithoutBom = [System.Text.UTF8Encoding]::new($false)
[System.IO.File]::WriteAllText(
    $manifestPath,
    "$json$([Environment]::NewLine)",
    $utf8WithoutBom
)

Invoke-Git -GitArgs @("status")
Invoke-Git -GitArgs @("add", "-A")
Invoke-Git -GitArgs @("commit", "-m", "Release PF2e Zone Automation $Version")
Invoke-Git -GitArgs @("push", "origin", "main")
Invoke-Git -GitArgs @("tag", "-a", $Tag, "-m", "Release $Tag")
Invoke-Git -GitArgs @("push", "origin", $Tag)

Write-Host ""
Write-Host "Release tag pushed: $Tag"
Write-Host "GitHub Actions will publish:"
Write-Host "$repositoryUrl/releases/tag/$Tag"