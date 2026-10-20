<#
.SYNOPSIS
  Tunnel SSH des montres : le VPS recoit les montres sur le port 9030 et les renvoie vers le PSIM de ce PC (voir docs/MONTRES.md § 6).

.DESCRIPTION
  La box est derriere le reseau de l'operateur (CGNAT) : aucune redirection de port ne marche. Ce PC ouvre donc une connexion SSH
  SORTANTE vers le VPS (compte `psimwatch`, cle secrets\watch-tunnel) et lui fait ecouter le port 9030, renvoye vers 127.0.0.1:9030.

    .\scripts\watch-tunnel.ps1 -Action Install    # PowerShell en ADMINISTRATEUR, une seule fois : tache « PSIM-montres-tunnel »
    .\scripts\watch-tunnel.ps1 -Action Status | Start | Stop | Restart | Uninstall

  `-Action Run` (utilise par la tache) : boucle qui relance le tunnel (pause 5 s, 10 s... 60 s au plus). Journal : data-prod\watch-tunnel.log
#>
[CmdletBinding(SupportsShouldProcess = $true)]
param(
    [Parameter(Mandatory = $true)]
    [ValidateSet('Install', 'Uninstall', 'Status', 'Start', 'Stop', 'Restart', 'Run')]
    [string]$Action,
    [string]$VpsHost = '147.93.44.169',
    [int]$VpsSshPort = 2222,
    [int]$WatchPort = 9030
)

$ErrorActionPreference = 'Stop'
$Root = Split-Path -Parent $PSScriptRoot
$TaskName = 'PSIM-montres-tunnel'
$Key = Join-Path $Root 'secrets\watch-tunnel'
$LogFile = Join-Path $Root 'data-prod\watch-tunnel.log'
$Ssh = Join-Path $env:SystemRoot 'System32\OpenSSH\ssh.exe'

function Test-Admin {
    $id = [Security.Principal.WindowsIdentity]::GetCurrent()
    return ([Security.Principal.WindowsPrincipal]$id).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}
function Get-TunnelProcs { Get-CimInstance Win32_Process -Filter "Name='ssh.exe'" | Where-Object { $_.CommandLine -like '*watch-tunnel*' } }
function Stop-Tunnel {
    Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    foreach ($p in Get-TunnelProcs) { & taskkill.exe /PID $p.ProcessId /T /F | Out-Null }
}

if ($Action -eq 'Install' -and -not $WhatIfPreference -and -not (Test-Admin)) {
    throw "Cette action demande un PowerShell ouvert en administrateur (clic droit > Executer en tant qu'administrateur)."
}

switch ($Action) {
    'Run' {
        if (-not (Test-Path $Key)) { throw "Cle introuvable : $Key" }
        $delay = 5
        while ($true) {
            $started = Get-Date
            Add-Content -Path $LogFile -Value "$($started.ToString('o')) [tunnel] connexion a ${VpsHost}:$VpsSshPort"
            # -R : le VPS ecoute sur toutes ses adresses (autorise cote VPS pour ce seul compte) et renvoie vers le PSIM local.
            & cmd.exe /d /c "`"$Ssh`" -N -i `"$Key`" -p $VpsSshPort -o IdentitiesOnly=yes -o BatchMode=yes -o ExitOnForwardFailure=yes -o ServerAliveInterval=20 -o ServerAliveCountMax=3 -o StrictHostKeyChecking=accept-new -R 0.0.0.0:${WatchPort}:127.0.0.1:${WatchPort} psimwatch@$VpsHost >> `"$LogFile`" 2>&1"
            $code = $LASTEXITCODE
            if (((Get-Date) - $started).TotalMinutes -ge 10) { $delay = 5 }
            Add-Content -Path $LogFile -Value "$((Get-Date).ToString('o')) [tunnel] coupe (code $code), nouvel essai dans $delay s"
            Start-Sleep -Seconds $delay
            $delay = [Math]::Min($delay * 2, 60)
        }
    }
    'Install' {
        $me = [Security.Principal.WindowsIdentity]::GetCurrent().Name
        $ps = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
        $run = New-ScheduledTaskAction -Execute $ps -Argument "-NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$PSCommandPath`" -Action Run" -WorkingDirectory $Root
        $boot = New-ScheduledTaskTrigger -AtStartup
        $principal = New-ScheduledTaskPrincipal -UserId $me -LogonType S4U -RunLevel Limited
        $settings = New-ScheduledTaskSettingsSet -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -ExecutionTimeLimit (New-TimeSpan -Seconds 0) -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -MultipleInstances IgnoreNew
        if ($PSCmdlet.ShouldProcess($TaskName, "Creer la tache planifiee (compte : $me)")) {
            Stop-Tunnel
            Register-ScheduledTask -TaskName $TaskName -Action $run -Trigger $boot -Settings $settings -Principal $principal -Description "Tunnel SSH des montres vers le VPS. Journal : $LogFile" -Force | Out-Null
            Start-ScheduledTask -TaskName $TaskName
            Write-Host "Installe et demarre. Etat : .\scripts\watch-tunnel.ps1 -Action Status ; journal : $LogFile"
        }
    }
    'Uninstall' {
        if (Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue) {
            if ($PSCmdlet.ShouldProcess($TaskName, 'Supprimer')) { Stop-Tunnel; Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false; Write-Host 'Tache supprimee.' }
        }
    }
    'Start' { if ($PSCmdlet.ShouldProcess($TaskName, 'Demarrer')) { Start-ScheduledTask -TaskName $TaskName; Write-Host 'Demarre.' } }
    'Stop' { if ($PSCmdlet.ShouldProcess($TaskName, 'Arreter')) { Stop-Tunnel; Write-Host 'Arrete.' } }
    'Restart' { if ($PSCmdlet.ShouldProcess($TaskName, 'Redemarrer')) { Stop-Tunnel; Start-ScheduledTask -TaskName $TaskName; Write-Host 'Redemarre.' } }
    'Status' {
        $task = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
        if (-not $task) { Write-Host "$TaskName non installee" } else { $i = Get-ScheduledTaskInfo -TaskName $TaskName; Write-Host "$TaskName $($task.State) ; derniere execution : $($i.LastRunTime)" }
        Write-Host $(if (@(Get-TunnelProcs).Count) { 'Tunnel ssh en marche.' } else { 'Tunnel ssh ARRETE.' })
        if (Test-Path $LogFile) { Get-Content $LogFile -Tail 5 }
    }
}
