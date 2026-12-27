# Run as the ordinary Windows user after following the README.
$ErrorActionPreference='Stop'
$root=(Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$manager=Join-Path $PSScriptRoot 'host-manager.ps1'
if(!(Test-Path -LiteralPath (Join-Path $root 'node_modules\ws'))){throw 'Run npm ci in the repository first.'}
if(![Environment]::GetEnvironmentVariable('WATCH_TOGETHER_PUBLIC_URL','User')){throw 'Set WATCH_TOGETHER_PUBLIC_URL in user environment first.'}
$name='WatchTogetherPortableHost'
$user=[Security.Principal.WindowsIdentity]::GetCurrent().Name
$action=New-ScheduledTaskAction -Execute 'powershell.exe' -Argument ('-NoProfile -WindowStyle Hidden -ExecutionPolicy RemoteSigned -File "'+$manager+'"') -WorkingDirectory $root
$trigger=New-ScheduledTaskTrigger -AtLogOn -User $user
$principal=New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited
$settings=New-ScheduledTaskSettingsSet -StartWhenAvailable -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 3) -MultipleInstances IgnoreNew -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
if(Get-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue){throw 'Task already exists. Stop and unregister it intentionally before reinstalling.'}
Register-ScheduledTask -TaskName $name -Action $action -Trigger $trigger -Settings $settings -Principal $principal -Description 'Watch Together portable host (current user logon)' | Out-Null
Start-ScheduledTask -TaskName $name
Write-Host "Background host started; logs: $root\.watch-together-host"
