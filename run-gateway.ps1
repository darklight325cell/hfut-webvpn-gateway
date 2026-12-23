$ErrorActionPreference = 'Stop'
Set-Location -LiteralPath $PSScriptRoot

$logDir = Join-Path $PSScriptRoot 'logs'
New-Item -ItemType Directory -Force -Path $logDir | Out-Null

# Task Scheduler keeps this process alive; the append redirection is also how
# the detached service's stdout reaches a file on Windows.
& node gateway.mjs serve *>> (Join-Path $logDir 'gateway.service.log')
