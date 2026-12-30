# setup.cmd starts this. It copies the files next to it, builds the small helper on this PC, then opens the page that adds the button.
# Run it again to update, repair or remove everything.

if (-not $env:LOCALAPPDATA) { Read-Host 'Windows did not say where your app folder is. Press Enter to close'; exit }
$Dir = Join-Path $env:LOCALAPPDATA 'YT Download'
$Exe = Join-Path $Dir 'YTDownload.exe'
$Key = 'HKCU:\Software\Classes\ytdl'
$Root = Split-Path -Parent $PSScriptRoot
$Files = 'helper\helper.cs', 'button\button.js', 'button\setup.html'

function Step($text) { Write-Host "  $text" -ForegroundColor Cyan }
function Fail($text) { Write-Host "`n  $text" -ForegroundColor Red; Read-Host '  Press Enter to close'; exit 1 }
function Update-Path {
    $env:Path = $env:Path + ';' + [Environment]::GetEnvironmentVariable('Path', 'Machine') + ';' + [Environment]::GetEnvironmentVariable('Path', 'User')
}
function Stop-Helper {
    Get-Process YTDownload -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $Exe } | Stop-Process -Force
    Start-Sleep -Milliseconds 400
}
function Save($name, $text) { [IO.File]::WriteAllText((Join-Path $Dir $name), $text) }

function Test-Winget($id) {
    if (-not (Get-Command winget -ErrorAction SilentlyContinue)) { return $false }
    winget list --source winget --id $id --exact | Out-Null
    return $LASTEXITCODE -eq 0
}
# Asks first, because only you know if another program or script uses it. Enter means no.
function Remove-Extra($id, $why) {
    if (-not (Test-Winget $id)) { return }
    Write-Host "`n  $why"
    if ((Read-Host "  Uninstall ${id}? (y/n, Enter = n)") -ne 'y') { Write-Host '  Kept.'; return }
    winget uninstall --source winget --id $id --exact | Out-Host
    if (Test-Winget $id) { Write-Host '  It could not be removed, so it was left as it is.' -ForegroundColor Yellow }
}

Write-Host "`n  YT Download setup`n"
if (Test-Path -LiteralPath $Exe) {
    Write-Host '  It is already installed.'
    Write-Host '    1  Update or repair'
    Write-Host '    2  Remove'
    $pick = Read-Host '  Choose 1 or 2'
    if ($pick -eq '2') {
        Stop-Helper
        # Downloads that are not finished have hidden folders in Music and Videos. The pipe makes PowerShell wait for it.
        if (Test-Path -LiteralPath (Join-Path $Dir 'downloads.txt')) { & $Exe --clean | Out-Null }
        Remove-Item -Path $Key -Recurse -Force -ErrorAction SilentlyContinue
        Remove-Item -LiteralPath $Dir -Recurse -Force
        Remove-Extra 'yt-dlp.yt-dlp' 'yt-dlp from the first version. Say n if you use the yt-dlp command yourself.'
        Remove-Extra 'yt-dlp.FFmpeg' 'FFmpeg. Say n if you use the ffmpeg command, or another program needs it.'
        Remove-Extra 'DenoLand.Deno' 'Deno. Say n if you use it for coding.'
        Write-Host "`n  Removed. Delete the script in OrangeMonkey too." -ForegroundColor Green
        Read-Host '  Press Enter to close'
        exit
    }
    if ($pick -ne '1') { exit }
}

foreach ($file in $Files) { if (-not (Test-Path -LiteralPath (Join-Path $Root $file))) { Fail "$file is missing. Unpack the whole zip and run setup.cmd again." } }
Step 'Building the helper'
Stop-Helper
New-Item -ItemType Directory -Path $Dir -Force | Out-Null

foreach ($file in $Files) { Copy-Item -LiteralPath (Join-Path $Root $file) -Destination $Dir -Force }

# The secret key stops websites from talking to the helper. It stays the same when you update. A full disk or lost power can damage it, and then it gets a new one.
if ("$(Get-Content -LiteralPath (Join-Path $Dir 'key.txt') -ErrorAction SilentlyContinue)" -notmatch '^[0-9a-f]{64}$') {
    $bytes = New-Object byte[] 32
    [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
    Save 'key.txt' ([BitConverter]::ToString($bytes).Replace('-', '').ToLower())
}

# csc.exe is the C# compiler that comes with Windows
$csc = @('Framework64', 'Framework') | ForEach-Object { Join-Path $env:SystemRoot "Microsoft.NET\$_\v4.0.30319\csc.exe" } | Where-Object { Test-Path -LiteralPath $_ } | Select-Object -First 1
if (-not $csc) { Fail 'The Windows C# compiler was not found. Tell Claude about this message.' }
$log = & $csc /nologo /optimize /target:winexe "/out:$Exe" /r:System.IO.Compression.dll /r:System.IO.Compression.FileSystem.dll (Join-Path $Dir 'helper.cs')
if ($LASTEXITCODE -ne 0) { $log | Select-Object -First 8 | Out-Host; Fail 'The helper could not be built. Send the text above to Claude.' }

Step 'Downloading the newest yt-dlp and checking it'
$out = Join-Path $Dir 'update.txt'
$job = Start-Process -FilePath $Exe -ArgumentList '--update' -Wait -PassThru -RedirectStandardOutput $out
if ($job.ExitCode -ne 0) { Fail (Get-Content -Raw -LiteralPath $out) }
Remove-Item -LiteralPath $out -Force -ErrorAction SilentlyContinue

# The first version installed yt-dlp with winget. This version has its own copy in its own folder.
Remove-Extra 'yt-dlp.yt-dlp' 'The first version installed a separate yt-dlp. This version does not use it. Say n if you use the yt-dlp command yourself.'

# Still needed. Installed only when missing, and checked last in case the step above changed something.
Update-Path
foreach ($need in @(@('ffmpeg', 'yt-dlp.FFmpeg', 'FFmpeg, to join and convert files'), @('deno', 'DenoLand.Deno', 'Deno, which YouTube downloads need'))) {
    if (-not (Get-Command $need[0] -ErrorAction SilentlyContinue)) {
        Step "Installing $($need[2])"
        winget install --source winget --id $need[1] --exact | Out-Host
        Update-Path
        if (-not (Get-Command $need[0] -ErrorAction SilentlyContinue)) { Fail "$($need[1]) was not installed. Run this file again." }
    }
}

Step 'Connecting the button'
New-Item -Path "$Key\shell\open\command" -Force | Out-Null
Set-ItemProperty -Path $Key -Name '(default)' -Value 'URL:YT Download'
Set-ItemProperty -Path $Key -Name 'URL Protocol' -Value ''
Set-ItemProperty -Path "$Key\shell\open\command" -Name '(default)' -Value ('"{0}" "%1"' -f $Exe)
Remove-Item -LiteralPath (Join-Path $Dir 'YT Download.ps1') -Force -ErrorAction SilentlyContinue

Step 'Looking for OrangeMonkey'
Start-Process -FilePath $Exe -ArgumentList '--managers' -Wait -RedirectStandardOutput $out
Write-Host "  $((Get-Content -Raw -LiteralPath $out).Trim())"
Remove-Item -LiteralPath $out -Force -ErrorAction SilentlyContinue

Start-Process -FilePath $Exe -ArgumentList '--setup'
Write-Host "`n  Done. Finish in the browser page that just opened." -ForegroundColor Green
Read-Host '  Press Enter to close'
