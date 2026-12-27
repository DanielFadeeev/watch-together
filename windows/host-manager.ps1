$ErrorActionPreference='Stop'
$app=(Resolve-Path (Join-Path $PSScriptRoot '..')).Path
function User-Setting($name) {
 $value=[Environment]::GetEnvironmentVariable($name,'Process')
 if(!$value){$value=[Environment]::GetEnvironmentVariable($name,'User')}
 return $value
}
$root=Join-Path $app '.watch-together-host'
New-Item -ItemType Directory -Path $root -Force | Out-Null
$node=(Get-Command node.exe -ErrorAction Stop).Source
$ngrokCmd=Get-Command ngrok.exe -ErrorAction SilentlyContinue
if($ngrokCmd){$ngrok=$ngrokCmd.Source}
else {$ngrok=Join-Path ((Get-AppxPackage -Name ngrok.ngrok -ErrorAction Stop).InstallLocation) 'ngrok.exe'}
$cfg=User-Setting 'WATCH_TOGETHER_NGROK_CONFIG'
if($cfg -and !(Test-Path -LiteralPath $cfg)){throw 'Configured ngrok file does not exist'}
$base=User-Setting 'WATCH_TOGETHER_PUBLIC_URL'
if(!$base -or $base -notmatch '^https://[a-zA-Z0-9][a-zA-Z0-9.-]+$'){throw 'Set WATCH_TOGETHER_PUBLIC_URL to your assigned HTTPS endpoint'}
$portSetting=User-Setting 'WATCH_TOGETHER_PORT'
$port=38765
if($portSetting){if(![int]::TryParse($portSetting,[ref]$port) -or $port -lt 1024 -or $port -gt 65535){throw 'Invalid WATCH_TOGETHER_PORT'}}
$state=Join-Path $root 'host-state.json';$link=Join-Path $root 'LINK.txt'
$managerLog=Join-Path $root 'manager.log';$out=Join-Path $root 'ngrok.log';$err=Join-Path $root 'ngrok-error.log'
function Log($message){Add-Content -LiteralPath $managerLog -Value ("{0:s} {1}" -f (Get-Date),$message) -Encoding UTF8}
function Remove-Link {if(Test-Path $link){Remove-Item -LiteralPath $link -ErrorAction SilentlyContinue}}
function Wait-Local {
 for($i=0;$i -lt 20;$i++){
  if($np.HasExited){return $false}
  try{$r=Invoke-RestMethod "http://127.0.0.1:$port/voice-config" -TimeoutSec 2;if($r.limit -eq 8){return $true}}catch{}
  Start-Sleep 1
 };return $false
}
$np=$null;$tp=$null;$env:PORT=[string]$port
function Save-State {
 if($np -and !$np.HasExited){
  $s=@{nodePid=$np.Id;nodeStart=$np.StartTime.ToUniversalTime().Ticks;provider='ngrok';tunnelPid=0;tunnelStart=0;tunnelPath=''}
  if($tp -and !$tp.HasExited){$s.tunnelPid=$tp.Id;$s.tunnelStart=$tp.StartTime.ToUniversalTime().Ticks;$s.tunnelPath=$tp.Path}
  $s | ConvertTo-Json | Set-Content -LiteralPath $state -Encoding UTF8
 }
}
if(Test-Path $state){
 try{
 $prev=Get-Content -LiteralPath $state -Raw | ConvertFrom-Json
 $p=Get-Process -Id $prev.nodePid -ErrorAction SilentlyContinue
 if($p -and $p.Path -eq $node -and $p.StartTime.ToUniversalTime().Ticks -eq [long]$prev.nodeStart){$np=$p}
 if($prev.provider -eq 'ngrok' -and [int]$prev.tunnelPid -gt 0){
 $p=Get-Process -Id $prev.tunnelPid -ErrorAction SilentlyContinue
 if($p -and $p.Path -eq $prev.tunnelPath -and $p.ProcessName -eq 'ngrok' -and $p.StartTime.ToUniversalTime().Ticks -eq [long]$prev.tunnelStart){$tp=$p;$started=Get-Date}
 }
 }catch{Log 'Previous state was invalid; starting clean'}
}
Remove-Link;Log 'Stable host manager started'
try {
 while($true){
  if(!$np -or $np.HasExited){
   if($tp -and !$tp.HasExited){Stop-Process -Id $tp.Id};$tp=$null;Remove-Link
   if(Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue){Log "Port $port busy; retrying";Start-Sleep 10;continue}
   $np=Start-Process -FilePath $node -ArgumentList 'server.js' -WorkingDirectory $app -WindowStyle Hidden -RedirectStandardOutput (Join-Path $root 'server.log') -RedirectStandardError (Join-Path $root 'server-error.log') -PassThru
   Save-State
   if(!(Wait-Local)){Log 'Node failed to start';if(!$np.HasExited){Stop-Process -Id $np.Id};$np=$null;Start-Sleep 10;continue}
   Log "Node ready PID $($np.Id)"
  }
  if($tp -and $tp.HasExited){
   Remove-Link
   $reason=[string](Get-Content -LiteralPath $err -Raw -ErrorAction SilentlyContinue)
   if($reason -match 'ERR_NGROK_9040') {Log 'ngrok declined the current network; waiting 5 minutes before normal retry';Start-Sleep 300}
   else {Log "Tunnel exited: $($tp.ExitCode); waiting before reconnect";Start-Sleep 15}
   $tp=$null
  }
  if(!$tp -or $tp.HasExited){
   Remove-Link
   $args=@('http',"http://127.0.0.1:$port",'--url',$base,'--inspect=false','--log','stdout','--log-level','info')
   if($cfg){$args+=@('--config',('"'+$cfg+'"'))}
   $tp=Start-Process -FilePath $ngrok -ArgumentList $args -WorkingDirectory $root -WindowStyle Hidden -RedirectStandardOutput $out -RedirectStandardError $err -PassThru
   Start-Sleep 1; Save-State
   Log "ngrok starting PID $($tp.Id)";$started=Get-Date
  }
  if(!(Test-Path $link)){
   $raw=[string](Get-Content -LiteralPath $out -Raw -ErrorAction SilentlyContinue)
   if($raw -match ('started tunnel[^\r\n]*url='+[regex]::Escape($base))){
    try{
     $check=Invoke-WebRequest -UseBasicParsing -Uri ($base+'/voice-config') -Headers @{'ngrok-skip-browser-warning'='true'} -TimeoutSec 10
     if($check.StatusCode -eq 200 -and ($check.Content|ConvertFrom-Json).limit -eq 8){Set-Content -LiteralPath $link -Value $base -Encoding ASCII;Log "Public link $base"}
    }catch{}
   }
   if(!(Test-Path $link) -and ((Get-Date)-$started).TotalSeconds -gt 100){Log 'Tunnel startup timeout; reconnect';if(!$tp.HasExited){Stop-Process -Id $tp.Id};$tp=$null;Start-Sleep 15}
  }

  Start-Sleep 3
 }
}catch{Log ('Host manager error: '+$_.Exception.Message);throw}finally{
 if($tp -and !$tp.HasExited){Stop-Process -Id $tp.Id}
 if($np -and !$np.HasExited){Stop-Process -Id $np.Id}
 Remove-Link;Log 'Stable host manager stopped'
}

