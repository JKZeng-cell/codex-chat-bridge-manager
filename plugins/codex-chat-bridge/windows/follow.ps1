param([switch]$CheckOnce)
$ErrorActionPreference = 'Stop'
if ($env:CODEX_CHAT_BRIDGE_CHILD -eq '1') { return }
$root = Join-Path $env:LOCALAPPDATA 'CodexChatBridgePlugin\startup'
$enabled = Join-Path $root 'enabled.json'
$status = Join-Path $root 'status.json'
$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$session = [Diagnostics.Process]::GetCurrentProcess().SessionId
$mutex = New-Object Threading.Mutex($false, "Local\CodexChatBridgeFollow_$sid")
$held = $false
$officialGui = ''
function Find-Desktop {
    $candidates = @(Get-Process -Name ChatGPT,Codex -ErrorAction SilentlyContinue | Where-Object {
        $_.SessionId -eq $session -and $_.Path -match '\\OpenAI\.Codex_[^\\]+\\app\\(?:ChatGPT|Codex)\.exe$'
    } | Sort-Object StartTime)
    if (!$candidates.Count) { return }
    if (!$script:officialGui -or $candidates.Path -notcontains $script:officialGui) {
        $pkg = Get-AppxPackage -Name OpenAI.Codex | Where-Object PackageFamilyName -eq 'OpenAI.Codex_2p2nqsd0c76g0' | Select-Object -First 1
        if (!$pkg) { return }
        $app = (Get-AppxPackageManifest -Package $pkg.PackageFullName).Package.Applications.Application | Where-Object Id -eq 'App' | Select-Object -First 1
        if (!$app.Executable) { return }
        $script:officialGui = [IO.Path]::GetFullPath((Join-Path $pkg.InstallLocation $app.Executable))
    }
    $p = $candidates | Where-Object Path -eq $script:officialGui | Select-Object -First 1
    if ($p) { return @{ file = $p.Path; key = "$($p.Id):$($p.StartTime.Ticks)" } }
}
function Publish-State($state) {
    $value = @{ watcherPid = $PID; state = $state; checked = [DateTime]::UtcNow.ToString('o') } | ConvertTo-Json -Compress
    if ($CheckOnce) { Write-Output $value; return }
    $temp = "$status.$PID.tmp"
    [IO.File]::WriteAllText($temp, $value)
    if ([IO.File]::Exists($status)) { [IO.File]::Replace($temp, $status, [System.Management.Automation.Language.NullString]::Value) } else { [IO.File]::Move($temp, $status) }
}
function Invoke-Bridge($gui, $node) {
    $cli = Join-Path (Split-Path -Parent $gui) 'resources\codex.exe'
    if (!(Test-Path -LiteralPath $cli -PathType Leaf) -or !(Test-Path -LiteralPath $node -PathType Leaf)) { return 'tools-unavailable' }
    $snapshot = & $cli plugin list --marketplace codex-chat-bridge-local --json 2>$null
    if ($LASTEXITCODE -ne 0) { return 'plugin-unavailable' }
    $item = @((($snapshot -join [Environment]::NewLine) | ConvertFrom-Json).installed) | Where-Object {
        $_.pluginId -eq 'codex-chat-bridge@codex-chat-bridge-local' -and $_.enabled -eq $true -and $_.installed -eq $true
    } | Select-Object -First 1
    if (!$item) { return 'plugin-disabled' }
    if ($item.version -notmatch '^\d+\.\d+\.\d+$') { return 'plugin-unavailable' }
    $homeDir = if ($env:CODEX_HOME) { $env:CODEX_HOME } else { Join-Path $env:USERPROFILE '.codex' }
    $entry = Join-Path $homeDir ('plugins\cache\codex-chat-bridge-local\codex-chat-bridge\' + $item.version + '\lifecycle.mjs')
    if (!(Test-Path -LiteralPath $entry -PathType Leaf)) { return 'plugin-unavailable' }
    $env:CODEX_CHAT_BRIDGE_CODEX_BIN = $cli
    $result = @(& $node $entry ensure 2>$null)
    if ($LASTEXITCODE -eq 0 -and $result -contains 'ready') { return 'ready' }
    if ($result -contains 'occupied') { return 'port-occupied' }
    return 'runtime-unavailable'
}
try {
    if (!$CheckOnce) {
        try { $held = $mutex.WaitOne(0) } catch [Threading.AbandonedMutexException] { $held = $true }
        if (!$held) { return }
    }
    $last = ''; $instance = ''; $attempt = 0; $next = [DateTime]::MinValue
    while (Test-Path -LiteralPath $enabled -PathType Leaf) {
        try {
            $gui = Find-Desktop
            if (!$gui) {
                if ($last -ne 'waiting') { Publish-State 'waiting' }
                $last = 'waiting'; $instance = ''
            } elseif ($instance -ne $gui.key -or ($attempt -lt 4 -and [DateTime]::UtcNow -ge $next)) {
                if ($instance -ne $gui.key) { $attempt = 0; $instance = $gui.key }
                $attempt++
                $settings = Get-Content -LiteralPath $enabled -Raw -Encoding UTF8 | ConvertFrom-Json
                $last = Invoke-Bridge $gui.file $settings.node
                Publish-State $last
                if ($last -in @('ready','port-occupied','plugin-disabled')) { $attempt = 4 }
                $next = [DateTime]::UtcNow.AddSeconds(10 * $attempt)
            }
        } catch {
            if ($last -ne 'check-failed') { Publish-State 'check-failed' }
            $last = 'check-failed'; $next = [DateTime]::UtcNow.AddSeconds(30)
        }
        if ($CheckOnce) { return }
        Start-Sleep -Seconds 4
    }
} finally {
    if ($held) { $mutex.ReleaseMutex() }
    $mutex.Dispose()
}
