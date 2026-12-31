$ErrorActionPreference='Stop'
function Flag([scriptblock]$task){try { & $task } catch { $null }}
$files=@('Mozilla Firefox\firefox.exe','Google\Chrome\Application\chrome.exe','Microsoft\Edge\Application\msedge.exe','AnyDesk\AnyDesk.exe')
$roots=@($env:ProgramFiles,[Environment]::GetEnvironmentVariable('ProgramFiles(x86)'),$env:LOCALAPPDATA) | Where-Object { $_ } | Select-Object -Unique
$results=@(foreach($root in $roots){foreach($rel in $files){
 $p=Join-Path $root $rel
 if(Test-Path -LiteralPath $p -PathType Leaf){
  $s=Flag { (Get-AuthenticodeSignature -LiteralPath $p).Status.ToString() }
  if(!$s){$s='Unknown'}
  [pscustomobject]@{app=[IO.Path]::GetFileName($p);file=$p;status=$s}
 }
}})
[pscustomobject]@{
 fw=Flag { $p=@(Get-NetFirewallProfile -PolicyStore ActiveStore); if($p.Count -eq 3){ @($p | Where-Object { $_.Enabled -ne 'True' }).Count -eq 0 } }
 av=Flag { (Get-MpComputerStatus).RealTimeProtectionEnabled }
 disk=Flag { $b=Get-BitLockerVolume -MountPoint $env:SystemDrive; if($b){ $b.ProtectionStatus -eq 'On' } }
 boot=Flag { Confirm-SecureBootUEFI }
 apps=$results
} | ConvertTo-Json -Compress -Depth 4
