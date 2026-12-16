#requires -Version 5.1
[CmdletBinding()]
param(
    [switch]$Install,
    [string]$ServiceName = "LarkBot",
    [string]$Branch = "main",
    [int]$BackupKeep = 7,
    [string]$BundlePath = "",
    [string]$HistoryLibraryArchive = ''
)

$ErrorActionPreference = "Stop"
$ProgressPreference = "SilentlyContinue"
$OutputEncoding = [System.Text.UTF8Encoding]::new($false)
if (-not [Console]::IsOutputRedirected) {
    [Console]::OutputEncoding = $OutputEncoding
}
$RepoDir = Split-Path -Parent $PSScriptRoot
Set-Location -LiteralPath $RepoDir

function Invoke-Step([string]$Command, [string[]]$Arguments) {
    $ErrorActionPreference = "Continue"
    & $Command @Arguments
    if ($LASTEXITCODE -ne 0) { throw "$Command $($Arguments[0]) failed (exit $LASTEXITCODE)." }
}

function Get-HistoryLibraryFiles([string]$Directory) {
    if (Test-Path -LiteralPath $Directory -PathType Container) {
        Get-ChildItem -LiteralPath $Directory -File -Force | Where-Object {
            $_.Name.EndsWith('.json', [StringComparison]::Ordinal) -and
                -not ($_.Attributes -band [IO.FileAttributes]::ReparsePoint)
        }
    }
}

function Sync-HistoryLibrary([string]$Directory, [string]$Archive, [string]$TarExe, [switch]$ForceLocalTar) {
    $parent = Split-Path -Parent $Directory
    if (-not $parent) { $parent = $Directory }
    $staging = Join-Path $parent ('.history-library-' + [Guid]::NewGuid().ToString('N'))
    try {
        $incoming = [IO.Directory]::CreateDirectory((Join-Path $staging 'incoming')).FullName
        $tarArgs = @('-xzf', $Archive, '-C', $incoming)
        if ($ForceLocalTar) { $tarArgs = @('--force-local') + $tarArgs }
        Invoke-Step $TarExe $tarArgs
        $files = @(Get-HistoryLibraryFiles $incoming)
        if (-not $files.Count) { throw "Archive contains no .json files: $Archive" }

        $previous = [IO.Directory]::CreateDirectory((Join-Path $staging 'previous')).FullName
        [void][IO.Directory]::CreateDirectory($Directory)
        $installed = [Collections.Generic.List[string]]::new()
        try {
            foreach ($file in (Get-HistoryLibraryFiles $Directory)) {
                [IO.File]::Move($file.FullName, (Join-Path $previous $file.Name))
            }
            foreach ($file in $files) {
                $destination = Join-Path $Directory $file.Name
                [IO.File]::Move($file.FullName, $destination)
                $installed.Add($destination)
            }
        } catch {
            foreach ($path in $installed) { [IO.File]::Delete($path) }
            foreach ($file in (Get-HistoryLibraryFiles $previous)) {
                [IO.File]::Move($file.FullName, (Join-Path $Directory $file.Name))
            }
            throw
        }
    } finally {
        if (Test-Path -LiteralPath $staging -PathType Container) {
            Remove-Item -LiteralPath $staging -Recurse -Force
        }
    }
}

function Invoke-Nssm([string[]]$Arguments) {
    # PS 5.1 loses nested quotes in native arguments. Encode each argv element
    # explicitly, including the literal quotes NSSM must store in AppParameters.
    $quoted = foreach ($arg in $Arguments) {
        '"' + (($arg -replace '(\\*)"', '$1$1\"') -replace '(\\+)$', '$1$1') + '"'
    }
    $info = [Diagnostics.ProcessStartInfo]::new($NssmExe, ($quoted -join ' '))
    $info.UseShellExecute = $false
    $process = [Diagnostics.Process]::Start($info)
    try {
        if (-not $process.WaitForExit(25000)) {
            $process.Kill() # Only the NSSM command-line client.
            throw "Timed out running nssm $($Arguments[0]) for $ServiceName."
        }
        if ($process.ExitCode -ne 0) {
            throw "nssm $($Arguments[0]) for $ServiceName failed (exit $($process.ExitCode))."
        }
    } finally { $process.Dispose() }
}

function Get-LogBaseline([string]$Stem) {
    $path = Join-Path $LogDir "$Stem.log"
    $length = 0L
    if (Test-Path -LiteralPath $path -PathType Leaf) { $length = (Get-Item -LiteralPath $path).Length }
    @{
        Path = $path
        Length = $length
        Pattern = "$Stem-*.log"
        Archives = @(Get-ChildItem -LiteralPath $LogDir -Filter "$Stem-*.log" -File -Name)
    }
}

function Read-StartupLog($Baseline) {
    # If NSSM rotated during startup, the first new archive owns the old offset.
    $files = @(Get-ChildItem -LiteralPath $LogDir -Filter $Baseline.Pattern -File |
        Where-Object { $_.Name -notin $Baseline.Archives } | Sort-Object Name |
        Select-Object -ExpandProperty FullName)
    $offset = $Baseline.Length
    $text = [Text.StringBuilder]::new()
    foreach ($file in ($files + $Baseline.Path)) {
        try {
            $stream = [IO.File]::Open($file, 'Open', 'Read', 'ReadWrite, Delete')
        } catch [IO.FileNotFoundException] { continue }
        try {
            if ($stream.Length -ge $offset) { $stream.Position = $offset }
            $reader = [IO.StreamReader]::new($stream, [Text.Encoding]::UTF8)
            try { [void]$text.Append($reader.ReadToEnd()) } finally { $reader.Dispose() }
        } finally { $stream.Dispose() }
        $offset = 0L
    }
    $text.ToString()
}

$resolvedLibrary = $HistoryLibraryArchive
if ($HistoryLibraryArchive -and -not [IO.Path]::IsPathRooted($HistoryLibraryArchive)) {
    $resolvedLibrary = Join-Path $env:USERPROFILE $HistoryLibraryArchive
}
try {
    if ($resolvedLibrary -and -not (Test-Path -LiteralPath $resolvedLibrary -PathType Leaf)) {
        throw "History library archive not found: $resolvedLibrary"
    }
    $resolvedBundle = $BundlePath
    if ($BundlePath) {
        if (-not [IO.Path]::IsPathRooted($BundlePath)) {
            $resolvedBundle = Join-Path $env:USERPROFILE $BundlePath
        }
        if (-not (Test-Path -LiteralPath $resolvedBundle -PathType Leaf)) { throw "Bundle not found: $resolvedBundle" }
    }

    try {
        if ($BackupKeep -lt 1) { throw "BackupKeep must be at least 1." }
        $seen = [Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
        $pathParts = foreach ($scope in 'Machine', 'User', 'Process') {
            foreach ($entry in ([Environment]::GetEnvironmentVariable('Path', $scope) -split ';')) {
                $dir = $entry.Trim().Trim('"')
                if ($dir -and $seen.Add($dir)) { $dir }
            }
        }
        $MergedPath = $pathParts -join ';'
        $env:Path = $MergedPath

        $missing = @('git', 'node', 'pnpm', 'ffmpeg', 'ffprobe', 'nssm' | Where-Object {
            -not (Get-Command $_ -CommandType Application -ErrorAction SilentlyContinue)
        })
        $TarExe = ''
        $ForceLocalTar = $false
        if ($resolvedLibrary) {
            $winTar = Join-Path $env:SystemRoot 'System32\tar.exe'
            if (Test-Path -LiteralPath $winTar -PathType Leaf) {
                $TarExe = $winTar
            } else {
                $tarCmd = Get-Command tar -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
                if ($tarCmd) {
                    $TarExe = $tarCmd.Source
                    $ForceLocalTar = $true
                } else {
                    $missing += 'tar'
                }
            }
        }
        if ($missing.Count) { throw "Missing commands on PATH: $($missing -join ', ')." }
        $NodeExe = (Get-Command node -CommandType Application | Select-Object -First 1).Source
        $NssmExe = (Get-Command nssm -CommandType Application | Select-Object -First 1).Source
        $PnpmExe = (Get-Command pnpm -CommandType Application | Select-Object -First 1).Source
        $version = Invoke-Step $NodeExe @('--version')
        if ($version -notmatch '^v(\d+)\.' -or [int]$Matches[1] -lt 22) { throw "Node >= 22 required, found $version." }
        if (-not (Test-Path -LiteralPath '.env' -PathType Leaf)) { throw "Missing .env in $RepoDir." }
        if (Invoke-Step git @('status', '--porcelain')) { throw "Server working tree is dirty." }

        $service = Get-Service | Where-Object { $_.Name -eq $ServiceName }
        if (-not $Install -and -not $service) { throw "Service $ServiceName does not exist. Run with -Install first." }
        if ($resolvedBundle -or -not $Install) {
            if ((Invoke-Step git @('branch', '--show-current')) -cne $Branch) { throw "Check out $Branch before deploying." }
            if ($resolvedBundle) {
                Invoke-Step git @('pull', '--ff-only', $resolvedBundle, $Branch)
            } else {
                Invoke-Step git @('pull', '--ff-only', 'origin', $Branch)
            }
        }
    } finally {
        if ($resolvedBundle) { Remove-Item -LiteralPath $resolvedBundle -Force }
    }

    Invoke-Step $PnpmExe @('install', '--frozen-lockfile')
    Invoke-Step $PnpmExe @('build')
    $MainJs = Join-Path $RepoDir 'dist\main.js'
    if (-not (Test-Path -LiteralPath $MainJs -PathType Leaf)) { throw "Build did not produce $MainJs." }
    # Reuse Node's .env parser. Base64 keeps Windows PowerShell 5.1's native output decoding from changing the path.
    $envExpression = @'
const env = require('node:util').parseEnv(require('node:fs').readFileSync('.env', 'utf8'));
const libraryPath = env.HISTORY_LIBRARY_PATH?.trim() ?? './data/history-library';
if (!libraryPath) throw new Error('HISTORY_LIBRARY_PATH must not be empty');
JSON.stringify({
    encodedLibraryPath: Buffer.from(require('node:path').resolve(libraryPath)).toString('base64'),
    historyBriefEnabled: Boolean(env.HISTORY_BRIEF_FEISHU_APP_ID?.trim() && env.HISTORY_BRIEF_FEISHU_APP_SECRET?.trim())
});
'@
    $deployConfig = Invoke-Step $NodeExe @('-p', $envExpression) | ConvertFrom-Json
    $libraryDir = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($deployConfig.encodedLibraryPath))
    $requiredBots = @('history', 'english')
    if ($deployConfig.historyBriefEnabled) { $requiredBots += 'history-brief' }
    $LogDir = Join-Path $RepoDir 'logs'
    $BackupDir = Join-Path $RepoDir 'backups'
    [void][IO.Directory]::CreateDirectory($LogDir)
    [void][IO.Directory]::CreateDirectory($BackupDir)

    if ($service) {
        $service.Refresh()
        if ($service.Status -ne 'Stopped') {
            $clock = [Diagnostics.Stopwatch]::StartNew()
            Invoke-Nssm @('stop', $ServiceName)
            $remaining = [Math]::Max(0, 25000 - $clock.ElapsedMilliseconds)
            $service.WaitForStatus('Stopped', [TimeSpan]::FromMilliseconds($remaining))
        }
    }

    if (Test-Path -LiteralPath 'data' -PathType Container) {
        $databases = @(Get-ChildItem -LiteralPath 'data' -Filter '*.db' -File | Where-Object Extension -eq '.db')
        if ($databases.Count) {
            $stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
            $staging = (New-Item -ItemType Directory -Path (Join-Path $BackupDir "$stamp.partial")).FullName
            try {
                foreach ($db in $databases) {
                    if (Test-Path -LiteralPath ($db.FullName + '-wal') -PathType Leaf) {
                        # A timed-out shutdown can leave an uncheckpointed WAL.
                        $checkpoint = "const db = require('better-sqlite3')(process.argv[1], {fileMustExist:true}); try { if (db.pragma('wal_checkpoint(TRUNCATE)')[0].busy) throw Error('WAL checkpoint busy'); } finally { db.close(); }"
                        Invoke-Step $NodeExe @('-e', $checkpoint, $db.FullName)
                    }
                    Copy-Item -LiteralPath $db.FullName -Destination $staging
                    foreach ($suffix in '-wal', '-shm') {
                        $sidecar = $db.FullName + $suffix
                        if (Test-Path -LiteralPath $sidecar) { Copy-Item -LiteralPath $sidecar -Destination $staging }
                    }
                }
                Rename-Item -LiteralPath $staging -NewName $stamp
            } finally {
                if (Test-Path -LiteralPath $staging) { Remove-Item -LiteralPath $staging -Recurse -Force }
            }
            Get-ChildItem -LiteralPath $BackupDir -Directory |
                Where-Object { $_.Name -match '^\d{8}-\d{6}$' -and -not ($_.Attributes -band [IO.FileAttributes]::ReparsePoint) } |
                Sort-Object LastWriteTimeUtc -Descending | Select-Object -Skip $BackupKeep |
                ForEach-Object { Remove-Item -LiteralPath $_.FullName -Recurse -Force }
        }
    }

    if ($resolvedLibrary) { Sync-HistoryLibrary $libraryDir $resolvedLibrary $TarExe -ForceLocalTar:$ForceLocalTar }
    $libraryCount = @(Get-HistoryLibraryFiles $libraryDir).Count
    if ($libraryCount -gt 0) {
        Write-Host "检测到 $libraryCount 份历史分集库文件"
    } else {
        Write-Host '尚未导入本地历史分集库，历史 Bot 将以空库上线，英语 Bot 正常服务'
    }
} finally {
    if ($resolvedLibrary -and (Test-Path -LiteralPath $resolvedLibrary -PathType Leaf)) {
        Remove-Item -LiteralPath $resolvedLibrary -Force
    }
}

if ($Install) {
    $mainArgument = '"' + $MainJs + '"'
    if (-not $service) {
        Invoke-Nssm @('install', $ServiceName, $NodeExe, $mainArgument)
    } else {
        Invoke-Nssm @('set', $ServiceName, 'Application', $NodeExe)
        Invoke-Nssm @('set', $ServiceName, 'AppParameters', $mainArgument)
    }
    $settings = [ordered]@{
        AppDirectory = $RepoDir
        DisplayName = 'Lark Multi-Bot Platform'
        Description = 'History & English Feishu Learning Bots (Node.js)'
        Start = 'SERVICE_AUTO_START'
        AppStopMethodSkip = 0
        AppStopMethodConsole = 18000
        AppStopMethodWindow = 0
        AppStopMethodThreads = 0
        AppRestartDelay = 5000
        AppStdout = Join-Path $LogDir 'stdout.log'
        AppStderr = Join-Path $LogDir 'stderr.log'
        AppStdoutCreationDisposition = 4
        AppStderrCreationDisposition = 4
        AppRotateFiles = 1
        AppRotateOnline = 1
        AppRotateBytes = 10485760
        AppEnvironmentExtra = "PATH=$MergedPath"
    }
    foreach ($setting in $settings.GetEnumerator()) {
        Invoke-Nssm @('set', $ServiceName, $setting.Key, $setting.Value)
    }
}

$stdout = Get-LogBaseline 'stdout'
$stderr = Get-LogBaseline 'stderr'
$clock = [Diagnostics.Stopwatch]::StartNew()
try {
    Invoke-Nssm @('start', $ServiceName)
    $service = Get-Service -Name ([WildcardPattern]::Escape($ServiceName))
    do {
        $service.Refresh()
        if ($service.Status -eq 'Stopped') { throw "$ServiceName stopped during startup." }
        $lines = ((Read-StartupLog $stdout) + "`n" + (Read-StartupLog $stderr)) -split "`n"
        $ready = @($lines -cmatch '"ws client ready"')
        $pendingBots = @($requiredBots | Where-Object { -not ($ready -cmatch ('"botId":"{0}"' -f $_)) })
        if ($pendingBots.Count -eq 0 -and $service.Status -eq 'Running') { break }
        $remaining = 25000 - $clock.ElapsedMilliseconds
        if ($remaining -le 0) { throw "Timed out waiting for WebSocket readiness ($($requiredBots -join ', '))." }
        Start-Sleep -Milliseconds ([Math]::Min(1000, $remaining))
    } while ($true)
} finally {
    Write-Host "stdout.log (this start):"
    Write-Host (Read-StartupLog $stdout)
    Write-Host "stderr.log (this start):"
    Write-Host (Read-StartupLog $stderr)
}
Write-Host 'Deploy succeeded'
