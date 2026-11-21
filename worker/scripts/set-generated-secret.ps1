param(
  [Parameter(Mandatory = $true)]
  [ValidateSet('OMELETTE_TOKEN_ENCRYPTION_KEY', 'OMELETTE_CONTENT_ENCRYPTION_KEY')]
  [string]$Name
)

$ErrorActionPreference = 'Stop'
$projectRoot = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$wrangler = Join-Path $projectRoot 'node_modules\.bin\wrangler.cmd'
$config = Join-Path $projectRoot 'worker\wrangler.jsonc'

if (-not (Test-Path -LiteralPath $wrangler)) {
  throw 'Project-scoped Wrangler was not found. Run npm install from the Omelette project first.'
}

$bytes = New-Object byte[] 32
$generator = [System.Security.Cryptography.RandomNumberGenerator]::Create()
$generator.GetBytes($bytes)
$value = [Convert]::ToBase64String($bytes).TrimEnd('=').Replace('+', '-').Replace('/', '_')
try {
  $value | & $wrangler secret put $Name --config $config
  if ($LASTEXITCODE -ne 0) {
    throw "Wrangler failed while setting $Name."
  }
} finally {
  $generator.Dispose()
  [Array]::Clear($bytes, 0, $bytes.Length)
  $value = $null
}
