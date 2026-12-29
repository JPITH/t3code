# Run with Windows PowerShell as the user who runs Brave.
[CmdletBinding()]
param(
    [Parameter(Mandatory, Position=0)]
    [ValidateSet('Install','Status','Uninstall','Tunnel','StartBrave')]
    [string] $Action,
    [switch] $WithBrave
)
$ErrorActionPreference = 'Stop'
$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$base = "Browser Companion - $($identity.User.Value)"
$tunnelTask = "$base - SSH"
$braveTask = "$base - Brave"
$config = Join-Path $env:LOCALAPPDATA 'BrowserCompanion\config.json'
$ssh = Join-Path $env:SystemRoot 'System32\OpenSSH\ssh.exe'
$shell = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
$console = Join-Path $env:SystemRoot 'System32\conhost.exe'

function Get-CompanionConfig {
    $settings = Get-Content -Raw -LiteralPath $config -Encoding UTF8 | ConvertFrom-Json
    if ($settings.bridge) {
        # A key locked to a forced command cannot forward ports. Supervise a local bridge instead.
        foreach ($path in $settings.runtime, $settings.bridge) {
            if (-not $path -or -not [IO.Path]::IsPathRooted($path) -or -not (Test-Path -LiteralPath $path -PathType Leaf)) {
                throw 'Set runtime and bridge to existing absolute paths.'
            }
        }
    }
    elseif ($settings.destination -notmatch '^[a-zA-Z0-9_][a-zA-Z0-9._-]*@[a-zA-Z0-9][a-zA-Z0-9.-]*$') {
        throw 'Set destination to user@host in the local config.'
    }
    if (-not (Test-Path -LiteralPath $ssh -PathType Leaf)) { throw 'Install Windows OpenSSH Client.' }
    if (-not $settings.bridge -and (-not [IO.Path]::IsPathRooted($settings.key) -or -not (Test-Path -LiteralPath $settings.key -PathType Leaf))) {
        throw 'Set key to an existing absolute private key path.'
    }
    if ($settings.knownHosts -and (-not [IO.Path]::IsPathRooted($settings.knownHosts) -or
        $settings.knownHosts -match '[\s"]' -or -not (Test-Path -LiteralPath $settings.knownHosts -PathType Leaf))) {
        throw 'Set knownHosts to an existing absolute path without spaces, or remove it.'
    }
    if ($WithBrave -or $Action -eq 'StartBrave') {
        if (-not [IO.Path]::IsPathRooted($settings.brave) -or
            [IO.Path]::GetFileName($settings.brave) -ne 'brave.exe' -or
            -not (Test-Path -LiteralPath $settings.brave -PathType Leaf)) {
            throw 'Set brave to the installed brave.exe path.'
        }
    }
    return $settings
}
function Remove-CompanionTask([string] $Name) {
    $task = Get-ScheduledTask -TaskPath '\' -TaskName $Name -ErrorAction SilentlyContinue
    if ($task) {
        if ($task.State -eq 'Running') { Stop-ScheduledTask -InputObject $task }
        Unregister-ScheduledTask -InputObject $task -Confirm:$false
    }
}
function Set-CompanionTask([string] $Name, [string] $Mode) {
    # A headless console has no window or taskbar entry that could be closed by mistake.
    $params = '--headless "{0}" -NoLogo -NoProfile -NonInteractive -ExecutionPolicy RemoteSigned -WindowStyle Hidden -File "{1}" {2}' -f $shell, $PSCommandPath, $Mode
    $command = New-ScheduledTaskAction -Execute $console -Argument $params
    $trigger = @(New-ScheduledTaskTrigger -AtLogOn -User $identity.Name)
    # Task Scheduler does not restart an interrupted process. IgnoreNew makes this a no-op while it runs.
    if ($Mode -eq 'Tunnel') {
        $trigger += New-ScheduledTaskTrigger -Once -At (Get-Date) -RepetitionInterval (New-TimeSpan -Minutes 1)
    }
    $principal = New-ScheduledTaskPrincipal -UserId $identity.Name -LogonType Interactive -RunLevel Limited
    $options = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
        -StartWhenAvailable -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew `
        -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1)
    Register-ScheduledTask -TaskPath '\' -TaskName $Name -Action $command -Trigger $trigger `
        -Settings $options -Principal $principal -Description "T3 Browser Companion ($Mode). Remove with companion.ps1 Uninstall." -Force | Out-Null
}
switch ($Action) {
    'Install' {
        $null = Get-CompanionConfig
        Set-CompanionTask $tunnelTask 'Tunnel'
        if ($WithBrave) { Set-CompanionTask $braveTask 'StartBrave' }
        else { Remove-CompanionTask $braveTask }
        Start-ScheduledTask -TaskPath '\' -TaskName $tunnelTask
    }
    'Status' {
        foreach ($name in $tunnelTask, $braveTask) {
            $task = Get-ScheduledTask -TaskPath '\' -TaskName $name -ErrorAction SilentlyContinue
            if ($task) { $task | Select-Object TaskName,State }
            else { Write-Output "$name - not installed" }
        }
        $listener = Get-NetTCPConnection -LocalAddress 127.0.0.1 -LocalPort 18761 -State Listen -ErrorAction SilentlyContinue
        Write-Output "Local listener present: $([bool]$listener)"
    }
    'Uninstall' {
        Remove-CompanionTask $tunnelTask
        Remove-CompanionTask $braveTask
    }
    'StartBrave' {
        $settings = Get-CompanionConfig
        if (-not (Get-Process -Name brave -ErrorAction SilentlyContinue | Where-Object SessionId -eq (Get-Process -Id $PID).SessionId)) {
            Start-Process -FilePath $settings.brave -WindowStyle Minimized
        }
    }
    'Tunnel' {
        $delay = 2
        while ($true) {
            $settings = Get-CompanionConfig
            $started = [DateTime]::UtcNow
            $hosts = if ($settings.knownHosts) { @('-o', "UserKnownHostsFile=$($settings.knownHosts)") } else { @() }
            if ($settings.bridge) {
                # An orphaned bridge keeps headless conhost alive and blocks the next scheduled start.
                $guard = 'data:text/javascript,const parent=process.ppid;setInterval(()=>{try{process.kill(parent,0)}catch{process.exit(1)}},500).unref()'
                & $settings.runtime --import $guard $settings.bridge
            }
            else {
                & $ssh -N -T -o BatchMode=yes -o IdentitiesOnly=yes -o ForwardAgent=no -o StrictHostKeyChecking=yes `
                    -o ServerAliveInterval=15 -o ServerAliveCountMax=3 -o ExitOnForwardFailure=yes -o ConnectTimeout=10 @hosts `
                    -i $settings.key -L '127.0.0.1:18761:127.0.0.1:18761' $settings.destination
            }
            if (([DateTime]::UtcNow - $started).TotalSeconds -gt 60) { $delay = 2 }
            Start-Sleep -Seconds $delay
            $delay = [Math]::Min(30, 2 * $delay)
        }
    }
}
