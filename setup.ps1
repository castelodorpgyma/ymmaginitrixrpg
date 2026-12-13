$ErrorActionPreference = "Stop"
Set-Location $PSScriptRoot

Write-Host "Instalando o Wrangler..." -ForegroundColor Cyan
& npm.cmd install
if ($LASTEXITCODE -ne 0) {
  throw "A instalação do Wrangler falhou."
}

$whoami = (& npx.cmd wrangler whoami 2>&1 | Out-String)
if ($LASTEXITCODE -ne 0) {
  Write-Host "Abra o navegador e autorize o Cloudflare." -ForegroundColor Cyan
  & npx.cmd wrangler login
  if ($LASTEXITCODE -ne 0) {
    throw "O login do Cloudflare falhou."
  }
}

$configPath = Join-Path $PSScriptRoot "wrangler.toml"
$config = Get-Content $configPath -Raw
if ($config.Contains("REPLACE_WITH_CLOUDFLARE_KV_NAMESPACE_ID")) {
  $namespaceListOutput = (& npx.cmd wrangler kv namespace list 2>&1 | Out-String)
  if ($LASTEXITCODE -ne 0) {
    throw "Não foi possível listar os armazenamentos KV da conta Cloudflare."
  }
  try {
    $namespaces = $namespaceListOutput | ConvertFrom-Json
  } catch {
    throw "A resposta do Cloudflare ao listar os armazenamentos KV era inválida."
  }
  $existingNamespace = @($namespaces) |
    Where-Object { $_.title -eq "SUNO_KV" } |
    Select-Object -First 1
  $namespaceId = if ($existingNamespace) { [string]$existingNamespace.id } else { "" }

  if (-not $namespaceId) {
    $namespaceOutput = (& npx.cmd wrangler kv namespace create SUNO_KV 2>&1 | Out-String)
    if ($LASTEXITCODE -ne 0) {
      Write-Host $namespaceOutput
      throw "Não foi possível criar o armazenamento KV do Worker."
    }
    $namespaceId = [regex]::Match($namespaceOutput, 'id\s*=\s*"([a-f0-9]{32})"').Groups[1].Value
  }
  if (-not $namespaceId) {
    throw "Não foi possível identificar o ID do namespace KV existente ou recém-criado."
  }
  $config = $config.Replace("REPLACE_WITH_CLOUDFLARE_KV_NAMESPACE_ID", $namespaceId)
  $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
  [System.IO.File]::WriteAllText($configPath, $config, $utf8NoBom)
}

# Wrangler needs an existing Worker before listing or adding its secrets.
$initialDeployOutput = (& npx.cmd wrangler deploy 2>&1 | Out-String)
if ($LASTEXITCODE -ne 0) {
  Write-Host $initialDeployOutput
  throw "A criação inicial do Worker falhou."
}

$secretList = (& npx.cmd wrangler secret list 2>&1 | Out-String)
if ($LASTEXITCODE -ne 0) {
  throw "Não foi possível verificar os segredos do Worker."
}
if (-not $secretList.Contains("SUNO_ENCRYPTION_KEY")) {
  $bytes = New-Object byte[] 32
  $rng = New-Object System.Security.Cryptography.RNGCryptoServiceProvider
  try {
    $rng.GetBytes($bytes)
  } finally {
    $rng.Dispose()
  }
  $secret = [Convert]::ToBase64String($bytes)
  $secret | & npx.cmd wrangler secret put SUNO_ENCRYPTION_KEY
  if ($LASTEXITCODE -ne 0) {
    throw "Não foi possível configurar a chave secreta do Worker."
  }
}

$deployOutput = (& npx.cmd wrangler deploy 2>&1 | Out-String)
if ($LASTEXITCODE -ne 0) {
  throw "A publicação do Worker falhou."
}
Write-Host $deployOutput
$workerUrl = [regex]::Match($deployOutput, 'https://[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.workers\.dev').Value
if (-not $workerUrl) {
  throw "O Worker foi publicado, mas a URL não foi encontrada. Copie a URL exibida acima."
}

$indexPath = Join-Path $PSScriptRoot "..\index.html"
$index = Get-Content $indexPath -Raw
$marker = 'window.YMM_SUNO_WORKER_URL = window.YMM_SUNO_WORKER_URL || "";'
if (-not $index.Contains($marker)) {
  throw "Não foi possível localizar o ponto de configuração da URL do Worker."
}
$index = $index.Replace($marker, 'window.YMM_SUNO_WORKER_URL = "' + $workerUrl + '";')
$utf8NoBom = New-Object System.Text.UTF8Encoding($false)
[System.IO.File]::WriteAllText($indexPath, $index, $utf8NoBom)

Write-Host ""
Write-Host "Worker publicado em: $workerUrl" -ForegroundColor Green
Write-Host "Envie o index.html atualizado ao GitHub e publique-o." -ForegroundColor Green
