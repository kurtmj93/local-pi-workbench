param(
    [switch]$Dev,
    [switch]$Rebuild,
    [switch]$NonInteractive
)

$ErrorActionPreference = 'Stop'
$repoRoot = $PSScriptRoot
$daemonEntry = Join-Path $repoRoot 'packages\daemon\dist\index.js'
$releaseExe = Join-Path $repoRoot 'apps\desktop\src-tauri\target\release\local-pi-workbench.exe'

try {
    if ($Dev) {
        Set-Location -LiteralPath $repoRoot
        & npm.cmd run tauri:dev
        exit $LASTEXITCODE
    }

    if ($Rebuild -or -not (Test-Path -LiteralPath $daemonEntry -PathType Leaf)) {
        Set-Location -LiteralPath $repoRoot
        & npm.cmd run build
        if ($LASTEXITCODE -ne 0) {
            throw "npm run build failed (exit code $LASTEXITCODE)."
        }
    }

    if ($Rebuild -or -not (Test-Path -LiteralPath $releaseExe -PathType Leaf)) {
        Set-Location -LiteralPath (Join-Path $repoRoot 'apps\desktop')
        & npx.cmd tauri build --no-bundle
        if ($LASTEXITCODE -ne 0) {
            throw "tauri build --no-bundle failed (exit code $LASTEXITCODE)."
        }
    }

    $env:PI_WORKBENCH_DAEMON_ENTRY = $daemonEntry
    Start-Process -FilePath $releaseExe -WorkingDirectory $repoRoot
} catch {
    if ($NonInteractive) { throw }
    Add-Type -AssemblyName System.Windows.Forms
    [void][System.Windows.Forms.MessageBox]::Show(
        $_.Exception.Message,
        'Local Pi Workbench',
        'OK',
        'Error'
    )
    exit 1
}
