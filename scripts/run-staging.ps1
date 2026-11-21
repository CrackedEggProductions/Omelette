$ErrorActionPreference = 'Stop'

$projectRoot = Split-Path -Parent $PSScriptRoot
$workspaceRoot = Split-Path -Parent $projectRoot
$stagingDataDir = Join-Path $workspaceRoot 'Artifacts\Omelette-Staging-Profile'
$stagingRedirect = 'https://omelette-meta-worker-staging.rochelle-0c9.workers.dev/omelette/auth/callback'
$sourceFiles = @{
  main = Join-Path $projectRoot 'src\main.js'
  service = Join-Path $projectRoot 'src\backend\service.js'
  hostedPostClient = Join-Path $projectRoot 'src\backend\hosted-post-client.js'
}
$mainHash = (Get-FileHash -Algorithm SHA256 -LiteralPath $sourceFiles.main).Hash.Substring(0, 12).ToLowerInvariant()
$serviceHash = (Get-FileHash -Algorithm SHA256 -LiteralPath $sourceFiles.service).Hash.Substring(0, 12).ToLowerInvariant()
$hostedPostClientHash = (Get-FileHash -Algorithm SHA256 -LiteralPath $sourceFiles.hostedPostClient).Hash.Substring(0, 12).ToLowerInvariant()

New-Item -ItemType Directory -Path $stagingDataDir -Force | Out-Null

$previousDataDir = $env:OMELETTE_DATA_DIR
$previousRedirect = $env:OMELETTE_HOSTED_REDIRECT_URI
$previousStagingMode = $env:OMELETTE_STAGING_MODE
$previousLocation = Get-Location
try {
  $env:OMELETTE_DATA_DIR = $stagingDataDir
  $env:OMELETTE_HOSTED_REDIRECT_URI = $stagingRedirect
  $env:OMELETTE_STAGING_MODE = '1'
  Write-Host "Omelette staging source fingerprint: main=$mainHash service=$serviceHash hosted-post-client=$hostedPostClientHash"
  Set-Location -LiteralPath $projectRoot
  & npm start
  if ($LASTEXITCODE -ne 0) {
    throw "Omelette staging exited with code $LASTEXITCODE."
  }
} finally {
  Set-Location -LiteralPath $previousLocation
  $env:OMELETTE_DATA_DIR = $previousDataDir
  $env:OMELETTE_HOSTED_REDIRECT_URI = $previousRedirect
  $env:OMELETTE_STAGING_MODE = $previousStagingMode
}
