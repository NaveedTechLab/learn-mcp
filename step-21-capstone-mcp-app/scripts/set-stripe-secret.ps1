# Puts ONE Stripe test-mode secret where it belongs, without showing it.
#
#   powershell -ExecutionPolicy Bypass -File scripts/set-stripe-secret.ps1 STRIPE_SECRET_KEY
#   powershell -ExecutionPolicy Bypass -File scripts/set-stripe-secret.ps1 STRIPE_WEBHOOK_SECRET
#   powershell -ExecutionPolicy Bypass -File scripts/set-stripe-secret.ps1 STRIPE_WEBHOOK_SECRET -Env staging
#
# You paste the value at a hidden prompt. It is then
#   - sent to the deployed Worker with `wrangler secret put` (production, or
#     staging with -Env staging), and
#   - for STRIPE_SECRET_KEY only, also written to the git-ignored .env, so
#     `npm run stripe:setup` can create the products and prices.
# The value is never printed. A live key (sk_live_) is refused: test mode only.
param(
  [Parameter(Mandatory = $true)][ValidateSet("STRIPE_SECRET_KEY", "STRIPE_WEBHOOK_SECRET")][string]$Name,
  [ValidateSet("production", "staging")][string]$Env = "production"
)

$ErrorActionPreference = "Stop"
Set-Location (Join-Path $PSScriptRoot "..")
# ALWAYS the capstone's own Cloudflare account, from the git-ignored .env,
# even if the shell has another account set: never the account that holds
# steps 16 to 20.
$line = Get-Content .env | Where-Object { $_ -match "^CLOUDFLARE_ACCOUNT_ID=" } | Select-Object -First 1
if (-not $line) { Write-Host "Set CLOUDFLARE_ACCOUNT_ID in .env first. Nothing was saved." -ForegroundColor Red; exit 1 }
$env:CLOUDFLARE_ACCOUNT_ID = ($line -split "=", 2)[1].Trim()

$secure = Read-Host -AsSecureString "Paste $Name (hidden), then press Enter"
$value = [Runtime.InteropServices.Marshal]::PtrToStringAuto([Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)).Trim()

if ($Name -eq "STRIPE_SECRET_KEY" -and -not ($value.StartsWith("sk_test_") -or $value.StartsWith("rk_test_"))) {
  Write-Host "That is not a Stripe TEST secret key (sk_test_...). Nothing was saved." -ForegroundColor Red; exit 1
}
if ($Name -eq "STRIPE_WEBHOOK_SECRET" -and -not $value.StartsWith("whsec_")) {
  Write-Host "That is not a webhook signing secret (whsec_...). Nothing was saved." -ForegroundColor Red; exit 1
}

# The deployed Worker: production (the top level of wrangler.jsonc) or staging.
$envArg = if ($Env -eq "staging") { "--env=staging" } else { '--env=""' }
$value | npx wrangler secret put $Name $envArg | Select-String -Pattern "Success|ERROR" | ForEach-Object { $_.Line }

if ($Name -eq "STRIPE_SECRET_KEY") {
  $lines = @(Get-Content .env | Where-Object { $_ -notmatch "^STRIPE_SECRET_KEY=" })
  $lines += "STRIPE_SECRET_KEY=$value"
  # UTF-8 WITHOUT a byte-order mark: node --env-file would misread one.
  [IO.File]::WriteAllLines((Join-Path (Get-Location) ".env"), [string[]]$lines, (New-Object Text.UTF8Encoding $false))
  Write-Host "Saved STRIPE_SECRET_KEY in .env (git-ignored)."
}
$value = $null
