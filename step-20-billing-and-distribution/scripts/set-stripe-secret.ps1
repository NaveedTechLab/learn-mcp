# Step 20: puts ONE Stripe test-mode secret where it belongs, without showing it.
#
#   powershell -ExecutionPolicy Bypass -File scripts/set-stripe-secret.ps1 STRIPE_SECRET_KEY
#   powershell -ExecutionPolicy Bypass -File scripts/set-stripe-secret.ps1 STRIPE_WEBHOOK_SECRET
#
# You paste the value at a hidden prompt. It is then
#   - sent to the deployed Worker with `wrangler secret put` (production), and
#   - for STRIPE_SECRET_KEY only, also written to the git-ignored .env, so
#     `npm run stripe:setup` can create the products and prices.
# The value is never printed. A live key (sk_live_) is refused: test mode only.
param([Parameter(Mandatory = $true)][ValidateSet("STRIPE_SECRET_KEY", "STRIPE_WEBHOOK_SECRET")][string]$Name)

$ErrorActionPreference = "Stop"
Set-Location (Join-Path $PSScriptRoot "..")
if (-not $env:CLOUDFLARE_ACCOUNT_ID) { $env:CLOUDFLARE_ACCOUNT_ID = "47ff37085bd47e199f0cc8a6fcc98fb9" }

$secure = Read-Host -AsSecureString "Paste $Name (hidden), then press Enter"
$value = [Runtime.InteropServices.Marshal]::PtrToStringAuto([Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)).Trim()

if ($Name -eq "STRIPE_SECRET_KEY" -and -not ($value.StartsWith("sk_test_") -or $value.StartsWith("rk_test_"))) {
  Write-Host "That is not a Stripe TEST secret key (sk_test_...). Nothing was saved." -ForegroundColor Red; exit 1
}
if ($Name -eq "STRIPE_WEBHOOK_SECRET" -and -not $value.StartsWith("whsec_")) {
  Write-Host "That is not a webhook signing secret (whsec_...). Nothing was saved." -ForegroundColor Red; exit 1
}

# The deployed Worker (production, the top level of wrangler.jsonc).
$value | npx wrangler secret put $Name --env="" | Select-String -Pattern "Success|ERROR" | ForEach-Object { $_.Line }

if ($Name -eq "STRIPE_SECRET_KEY") {
  $lines = @(Get-Content .env | Where-Object { $_ -notmatch "^STRIPE_SECRET_KEY=" })
  $lines += "STRIPE_SECRET_KEY=$value"
  # UTF-8 WITHOUT a byte-order mark: node --env-file would misread one.
  [IO.File]::WriteAllLines((Join-Path (Get-Location) ".env"), [string[]]$lines, (New-Object Text.UTF8Encoding $false))
  Write-Host "Saved STRIPE_SECRET_KEY in .env (git-ignored)."
}
$value = $null
