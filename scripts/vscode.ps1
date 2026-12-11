# The VS Code tasks and launch configurations (.vscode) call this file. See docs/vscode.md.
# Every action uses the local database below, whatever .env says: the backend migrates its
# database and runs queued OCR jobs at startup, so it must never start against a shared one.
param([Parameter(Mandatory)][ValidateSet('setup','database','migrate','backend','frontend','stop','test-backend','test-frontend','test-e2e')][string]$Action)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$backend = Join-Path $root 'backend'
$frontend = Join-Path $root 'frontend'
$python = Join-Path $backend '.venv\Scripts\python.exe'
$server = 'postgresql+psycopg://ocr:ocr_local_dev@127.0.0.1:54329'   # docker-compose.yml's local account
$env:DATABASE_URL = "$server/ocr_benchmark"
$env:TEST_DATABASE_URL = "$server/ocrlab_test"
$env:NEXT_PUBLIC_API_BASE_URL = 'http://127.0.0.1:8000'
$env:POSTGRES_PORT = '54329'
$env:PYTHONUTF8 = '1'

function Invoke-Native([string]$Exe, [string[]]$Arguments, [string]$Directory = $root) {
    Push-Location $Directory
    try { & $Exe @Arguments; if ($LASTEXITCODE -ne 0) { throw "$(Split-Path -Leaf $Exe) failed ($LASTEXITCODE)" } }
    finally { Pop-Location }
}
function Get-Docker {
    $found = (Get-Command docker.exe -ErrorAction SilentlyContinue).Source
    foreach ($path in @($found, "$env:LOCALAPPDATA\Programs\DockerDesktop\resources\bin\docker.exe", "$env:ProgramFiles\Docker\Docker\resources\bin\docker.exe")) {
        if ($path -and (Test-Path -LiteralPath $path)) {
            $env:PATH = "$(Split-Path -Parent $path);$env:PATH"   # credential helpers live beside it
            return $path
        }
    }
    throw 'Docker Desktop is required for the local PostgreSQL.'
}
function Invoke-Compose([string[]]$Arguments) {
    Invoke-Native (Get-Docker) (@('compose', '-p', 'ocrlab-dev', '-f', (Join-Path $root 'docker-compose.yml')) + $Arguments)
}
function Start-Database {
    Invoke-Compose @('up', '-d', '--wait', 'postgres')
    $exists = & (Get-Docker) compose -p ocrlab-dev -f (Join-Path $root 'docker-compose.yml') exec -T postgres psql -U ocr -d ocr_benchmark -tAc "select 1 from pg_database where datname='ocrlab_test'"
    if ("$exists".Trim() -ne '1') { Invoke-Compose @('exec', '-T', 'postgres', 'createdb', '-U', 'ocr', 'ocrlab_test') }
    Write-Output 'PostgreSQL is ready on 127.0.0.1:54329.'
}
function Get-Listener([int]$Port) {
    Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue |
        ForEach-Object { Get-CimInstance Win32_Process -Filter "ProcessId=$($_.OwningProcess)" } | Select-Object -Unique -First 1
}

switch ($Action) {
    'setup' {
        if (-not (Test-Path -LiteralPath $python)) { Invoke-Native 'py' @('-3.12', '-m', 'venv', (Join-Path $backend '.venv')) }
        Invoke-Native $python @('-m', 'pip', 'install', '--disable-pip-version-check', '-r', 'requirements-lock.txt') $backend
        Invoke-Native $python @('-m', 'pip', 'check')
        Invoke-Native 'npm.cmd' @('ci', '--no-audit', '--no-fund') $frontend
        Start-Database
        Invoke-Native $python @('-m', 'alembic', 'upgrade', 'head') $backend
        Write-Output 'Setup complete. Press F5 to start.'
    }
    'database' { Start-Database }
    'migrate' {
        Start-Database
        Invoke-Native $python @('-m', 'alembic', 'upgrade', 'head') $backend
        Invoke-Native $python @('-m', 'alembic', 'current') $backend
    }
    'backend' {
        Start-Database
        Invoke-Native $python @('-m', 'uvicorn', 'app.main:app', '--host', '127.0.0.1', '--port', '8000') $backend
    }
    'frontend' { Invoke-Native 'npm.cmd' @('run', 'dev', '--', '--port', '3000') $frontend }
    'stop' {
        foreach ($port in 8000, 3000) {
            $process = Get-Listener $port
            if (-not $process) { continue }
            if ("$($process.CommandLine)" -like "*$root*" -or "$($process.ExecutablePath)" -like "$root*" -or ($port -eq 8000 -and "$($process.CommandLine)" -like '*app.main:app*')) {
                & taskkill.exe /PID $process.ProcessId /T /F | Out-Null
                Write-Output "Stopped port $port."
            } else { Write-Output "Port $port belongs to another program ($($process.Name)); left running." }
        }
        Invoke-Compose @('stop', 'postgres')
    }
    'test-backend' {
        Start-Database
        Invoke-Native $python @('-m', 'pytest', '-q') $backend
    }
    'test-frontend' { foreach ($check in 'typecheck', 'lint', 'build') { Invoke-Native 'npm.cmd' @('run', $check) $frontend } }
    'test-e2e' { Start-Database; & (Join-Path $PSScriptRoot 'e2e.ps1') }
}
