param([ValidateSet('Install','Status','Remove')][string]$Action = 'Status')
$ErrorActionPreference = 'Stop'
$root = Join-Path $env:LOCALAPPDATA 'CodexChatBridgePlugin\startup'
$follow = Join-Path $root 'follow.ps1'
$enabled = Join-Path $root 'enabled.json'
$status = Join-Path $root 'status.json'
$shortcut = Join-Path ([Environment]::GetFolderPath('Startup')) 'Codex Chat Bridge - Follow Codex.lnk'
$ps = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
$arguments = '-NoLogo -NoProfile -NonInteractive -WindowStyle Hidden -File "' + $follow + '"'
$shell = New-Object -ComObject WScript.Shell
function Check-Shortcut {
    if (!(Test-Path -LiteralPath $shortcut)) { return $false }
    $s = $shell.CreateShortcut($shortcut)
    if ($s.TargetPath -ne $ps -or $s.Arguments -cne $arguments) { throw "A different shortcut already uses the requested name; no changes made." }
    return $true
}
function Stop-Follower {
    if (!(Test-Path -LiteralPath $enabled)) { return }
    $previous = [IO.File]::ReadAllBytes($enabled)
    Remove-Item -LiteralPath $enabled
    $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    $gate = New-Object Threading.Mutex($false, "Local\CodexChatBridgeFollow_$sid")
    $held = $false
    try {
        try { $held = $gate.WaitOne(18000) } catch [Threading.AbandonedMutexException] { $held = $true }
        if (!$held) { [IO.File]::WriteAllBytes($enabled,$previous); throw 'The startup helper is busy. No process was terminated; try again later.' }
    } finally { if ($held) { $gate.ReleaseMutex() }; $gate.Dispose() }
}
$ours = Check-Shortcut
if ($Action -eq 'Install') {
    $node = (Get-Command node.exe -CommandType Application | Select-Object -First 1).Source
    if (!$node -or ((& $node --version) -notmatch '^v(\d+)\.(\d+)') -or [int]$Matches[1] -lt 22 -or
        ([int]$Matches[1] -eq 22 -and [int]$Matches[2] -lt 12)) { throw 'Install Node.js 22.12 or newer first.' }
    [IO.Directory]::CreateDirectory($root) | Out-Null
    $source = Join-Path $PSScriptRoot 'follow.ps1'
    if ($ours -and (Test-Path -LiteralPath $follow) -and (Get-FileHash -LiteralPath $source).Hash -ne (Get-FileHash -LiteralPath $follow).Hash) { Stop-Follower }
    if (([IO.Path]::GetFullPath($source)) -ne $follow) { Copy-Item -LiteralPath $source -Destination $follow -Force }
    [IO.File]::WriteAllText($enabled, (@{ node = $node } | ConvertTo-Json -Compress))
    $s = $shell.CreateShortcut($shortcut); $s.TargetPath = $ps; $s.Arguments = $arguments; $s.WorkingDirectory = $root
    $s.Description = 'Starts the local chat bridge only after the official Codex desktop app opens.'
    $s.WindowStyle = 7; $s.Save()
    Start-Process -FilePath $ps -ArgumentList $arguments -WindowStyle Hidden
} elseif ($Action -eq 'Remove') {
    Stop-Follower
    if ($ours) { Remove-Item -LiteralPath $shortcut }
    if ($ours -and (Test-Path -LiteralPath $follow)) { Remove-Item -LiteralPath $follow }
    if ($ours -and (Test-Path -LiteralPath $status)) { Remove-Item -LiteralPath $status }
}
$observation = $null
if (Test-Path -LiteralPath $status) {
    try { $observation = Get-Content -LiteralPath $status -Raw | ConvertFrom-Json } catch {}
}
$running = $false
if ($observation -and $observation.watcherPid) {
    $p = Get-CimInstance -ClassName Win32_Process -Filter ("ProcessId = " + [int]$observation.watcherPid) -ErrorAction SilentlyContinue
    $running = $null -ne $p -and $p.ExecutablePath -eq $ps -and $p.CommandLine.Contains($follow)
}
[ordered]@{ enabled = ((Check-Shortcut) -and (Test-Path -LiteralPath $enabled)); running = $running; observation = $observation; shortcut = $shortcut } | ConvertTo-Json -Depth 3
