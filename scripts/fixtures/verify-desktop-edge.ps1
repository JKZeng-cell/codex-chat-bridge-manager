# Exercise the actual detector with synthetic process identity; never register a startup item.
param([Parameter(Mandatory)][string]$Profile,[Parameter(Mandatory)][string]$Follower)
$ErrorActionPreference = 'Stop'
$env:LOCALAPPDATA = $Profile
$stateDir = Join-Path $Profile 'CodexChatBridgePlugin\startup'
[IO.Directory]::CreateDirectory($stateDir) | Out-Null
[IO.File]::WriteAllText((Join-Path $stateDir 'enabled.json'), '{"node":"Z:\\bridge-fixture\\not-a-real-node.exe"}')
$store = Join-Path $Profile 'WindowsApps\OpenAI.Codex_fixture'
$gui = Join-Path $store 'app\ChatGPT.exe'
$sessionId = [Diagnostics.Process]::GetCurrentProcess().SessionId
function Get-Process { return [pscustomobject]@{ Path=$candidate; SessionId=$candidateSession; Id=2345; StartTime=[DateTime]::UtcNow } }
function Get-AppxPackage { return [pscustomobject]@{ PackageFamilyName=$family; InstallLocation=$store; PackageFullName='verified-fixture' } }
function Get-AppxPackageManifest { return @{ Package=@{ Applications=@{ Application=@{ Id='App'; Executable='app\ChatGPT.exe' } } } } }
$family = 'OpenAI.Codex_2p2nqsd0c76g0'; $candidateSession=$sessionId
foreach ($case in @('cli','similar-name','other-session','wrong-publisher','desktop')) {
    $candidate = $gui; $candidateSession=$sessionId; $family='OpenAI.Codex_2p2nqsd0c76g0'
    switch ($case) {
        'cli' { $candidate = Join-Path $store 'app\resources\codex.exe' }
        'similar-name' { $candidate = Join-Path $Profile 'other\app\Codex.exe' }
        'other-session' { $candidateSession = $sessionId+1 }
        'wrong-publisher' { $family = 'DifferentPublisher' }
    }
    $observed = (& $Follower -CheckOnce | ConvertFrom-Json).state
    $expected = if ($case -eq 'desktop') { 'tools-unavailable' } else { 'waiting' }
    if ($observed -ne $expected) { throw "$case expected $expected, got $observed" }
    Write-Output "$case : $observed"
}
