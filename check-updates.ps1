# DeepSeek Harness update check
# Compares the installed dsh version against a configured npm dist-tag and,
# when a newer version exists, logs it and (optionally) notifies via toast and
# (optionally) auto-updates. Invoked automatically by start-harness.ps1 at
# logon, or manually:
#   powershell -NoProfile -ExecutionPolicy Bypass -File check-updates.ps1
#
# Configuration (env vars):
#   DSH_UPDATE_TRACK - npm dist-tag to track: "next" (default, newest) or
#                      "latest" (stable). dsh currently ships only pre-releases.
#   DSH_AUTO_UPDATE  - "1" to auto-install the newer version (backs up ~/.dsh
#                      first); unset/"0" (default) to check-and-notify only.

$ErrorActionPreference = 'Stop'

# Ensure TLS 1.2 for the registry call (Windows PowerShell 5.1 default is older).
[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12

$track    = if ($env:DSH_UPDATE_TRACK) { $env:DSH_UPDATE_TRACK } else { 'next' }
$auto     = ($env:DSH_AUTO_UPDATE -eq '1')
$logFile  = Join-Path $PSScriptRoot 'update-check.log'
$registry = 'https://registry.npmjs.org/@deepseek-ai%2fdsh'

function Write-UpdateLog([string]$message) {
    $line = '[{0}] {1}' -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $message
    Add-Content -LiteralPath $logFile -Value $line
}

function Resolve-DshBin {
    # Find the dsh bin.js the same way start-harness.ps1 does.
    $bin = $env:DSH_DSH_BIN

    if (-not $bin) {
        $dshCmd = Get-Command dsh -ErrorAction SilentlyContinue
        if ($dshCmd) {
            $candidate = Join-Path (Split-Path $dshCmd.Source) 'node_modules\@deepseek-ai\dsh\lib\bin.js'
            if (Test-Path -LiteralPath $candidate) { $bin = $candidate }
        }
    }

    if (-not $bin) {
        $npmRoot = & npm root -g 2>$null | Select-Object -First 1
        if ($npmRoot) {
            $candidate = Join-Path $npmRoot '@deepseek-ai\dsh\lib\bin.js'
            if (Test-Path -LiteralPath $candidate) { $bin = $candidate }
        }
    }

    if (-not $bin -and $env:APPDATA) {
        $candidate = Join-Path (Join-Path $env:APPDATA 'npm') 'node_modules\@deepseek-ai\dsh\lib\bin.js'
        if (Test-Path -LiteralPath $candidate) { $bin = $candidate }
    }

    if (-not $bin -or -not (Test-Path -LiteralPath $bin)) { return $null }
    return $bin
}

function Resolve-InstalledVersion([string]$bin) {
    # Read the version from bin.js's sibling package.json.
    if (-not $bin) { return $null }
    $pkg = Join-Path (Split-Path (Split-Path $bin)) 'package.json'
    if (-not (Test-Path -LiteralPath $pkg)) { return $null }
    return (Get-Content -LiteralPath $pkg -Raw | ConvertFrom-Json).version
}

function ConvertTo-DshVersion([string]$version) {
    # Parse X.Y.Z[-suffix] into comparable numeric fields. A stable release
    # (no suffix) sorts above any pre-release of the same X.Y.Z. Only rc.N
    # prereleases are shipped today, but any other suffix (beta, next, ...)
    # must still sort below the stable release instead of being mistaken for
    # one, so non-rc suffixes compare as rc = -1.
    $m = [regex]::Match($version, '^(\d+)\.(\d+)\.(\d+)(?:-(.+))?$')
    if (-not $m.Success) { return $null }
    $rc = [int]::MaxValue
    if ($m.Groups[4].Success) {
        $rcMatch = [regex]::Match($m.Groups[4].Value, '^rc\.(\d+)$')
        if ($rcMatch.Success) { $rc = [int]$rcMatch.Groups[1].Value } else { $rc = -1 }
    }
    return [pscustomobject]@{
        major = [int]$m.Groups[1].Value
        minor = [int]$m.Groups[2].Value
        patch = [int]$m.Groups[3].Value
        rc    = $rc
    }
}

function Backup-DshHome([string]$dshHome, [string]$backup) {
    # Copy ~/.dsh without node_modules and without following junctions or
    # symlinks. The profile node_modules trees are pnpm-style junction farms:
    # they are regenerated on install, are large, and can hold dangling links
    # (e.g. a package dropped by a later dsh release). Copy-Item -Recurse
    # aborts on the first dangling link, which left auto-update failing on
    # every start and littered ~ with partial .dsh-backup-* folders.
    # robocopy exit codes 0-7 are success; 8+ means something was not copied.
    & robocopy $dshHome $backup /E /XJ /XD node_modules /R:0 /W:0 /NFL /NDL /NJH /NJS /NP | Out-Null
    $code = $LASTEXITCODE
    if ($code -ge 8) {
        if (Test-Path -LiteralPath $backup) { Remove-Item -Recurse -Force -LiteralPath $backup -ErrorAction SilentlyContinue }
        return $false
    }
    return $true
}

function Resolve-InstallPrefix([string]$bin) {
    # <prefix>\node_modules\@deepseek-ai\dsh\lib\bin.js -> <prefix>. Installing
    # with this prefix makes the update land where start-harness.ps1 loads dsh
    # from; a plain `npm install -g` uses the PATH npm's global root, which can
    # be a different copy (e.g. AppData\Roaming\npm vs a scoop Node).
    $prefix = $bin
    for ($i = 0; $i -lt 5; $i++) {
        $parent = [System.IO.Path]::GetDirectoryName($prefix)
        if (-not $parent -or $parent -eq $prefix) { return $null }
        $prefix = $parent
    }
    if (Test-Path -LiteralPath (Join-Path $prefix 'node_modules')) { return $prefix }
    return $null
}

function Compare-DshVersion([string]$a, [string]$b) {
    # Returns 1 if a > b, -1 if a < b, 0 if equal.
    $pa = ConvertTo-DshVersion $a
    $pb = ConvertTo-DshVersion $b
    if (-not $pa -or -not $pb) { return 0 }
    foreach ($key in @('major', 'minor', 'patch', 'rc')) {
        if ($pa.$key -gt $pb.$key) { return 1 }
        if ($pa.$key -lt $pb.$key) { return -1 }
    }
    return 0
}

try {
    $bin = Resolve-DshBin
    $installed = Resolve-InstalledVersion $bin
    if (-not $installed) { Write-UpdateLog 'could not resolve installed dsh version'; exit 0 }

    $doc = Invoke-RestMethod -Uri $registry -TimeoutSec 15
    $distTags = $doc.'dist-tags'
    $available = $distTags.$track
    if (-not $available) { Write-UpdateLog "unknown update track '$track'"; exit 0 }

    if ((Compare-DshVersion $available $installed) -le 0) {
        Write-UpdateLog "up to date (installed=$installed, track=$track=$available)"
        exit 0
    }

    Write-UpdateLog "newer version available: installed=$installed track=$track=$available"

    if (Get-Module -ListAvailable -Name BurntToast -ErrorAction SilentlyContinue) {
        try {
            Import-Module BurntToast -ErrorAction Stop
            New-BurntToastNotification -Text "DeepSeek Harness update available", "v$available (installed v$installed)"
        } catch { }
    }

    if ($auto) {
        $dshHome = Join-Path $env:USERPROFILE '.dsh'
        if (Test-Path -LiteralPath $dshHome) {
            $stamp  = Get-Date -Format 'yyyyMMdd-HHmmss'
            $backup = Join-Path $env:USERPROFILE ".dsh-backup-$installed-$stamp"
            if (-not (Backup-DshHome $dshHome $backup)) {
                Write-UpdateLog "backup of $dshHome FAILED (robocopy exit $LASTEXITCODE); not updating"
                exit 0
            }
            Write-UpdateLog "backed up $dshHome -> $backup (node_modules excluded)"
        }
        $prefix = Resolve-InstallPrefix $bin
        if ($prefix) {
            Write-UpdateLog "installing with pinned prefix: $prefix"
            npm install -g --prefix "$prefix" "@deepseek-ai/dsh@$available" 2>&1 | Out-Null
        } else {
            Write-UpdateLog 'install prefix not found from dsh bin; using the global npm root'
            npm install -g "@deepseek-ai/dsh@$available" 2>&1 | Out-Null
        }
        if ($LASTEXITCODE -eq 0) {
            Write-UpdateLog "auto-updated to @deepseek-ai/dsh@$available; restart dsh and update profile plugins (dsh plugin --profile web ...)"
        } else {
            Write-UpdateLog "auto-update FAILED (npm exit $LASTEXITCODE)"
        }
    }
    exit 0
} catch {
    Write-UpdateLog "update check failed: $($_.Exception.Message)"
    exit 0
}
