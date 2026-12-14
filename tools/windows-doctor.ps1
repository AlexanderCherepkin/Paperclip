# tools/windows-doctor.ps1 — Windows-нативный doctor фабрики Nexus Works
# Инвариант 5: владение процессами строго по связке PID + порт + родитель + CommandLine + путь БД

param(
    [int[]]$Ports = @(3100, 1234, 54329),
    [switch]$Json
)

$ErrorActionPreference = 'SilentlyContinue'

$allProcs = @{}
Get-CimInstance Win32_Process | ForEach-Object {
    $allProcs[[int]$_.ProcessId] = $_
}

$records = @()

foreach ($port in $Ports) {
    $conns = Get-NetTCPConnection -LocalPort $port -State Listen
    if (-not $conns) {
        $records += [PSCustomObject]@{
            Port            = $port
            State           = 'NOT_LISTENING'
            PID             = $null
            ParentPID       = $null
            ProcessName     = $null
            ParentName      = $null
            DbOrWorkPath    = $null
            CommandLine     = $null
        }
        continue
    }

    foreach ($c in $conns) {
        $procId = [int]$c.OwningProcess
        $proc = $allProcs[$procId]
        $parentId = if ($proc) { [int]$proc.ParentProcessId } else { $null }
        $parent = if ($parentId -and $allProcs.ContainsKey($parentId)) { $allProcs[$parentId] } else { $null }
        $cmdLine = if ($proc) { [string]$proc.CommandLine } else { '' }

        # Извлекаем путь БД / рабочей директории из аргументов командной строки
        $dbPath = $null
        if ($cmdLine -match '([A-Za-z]:\\[^\s"''`]+(?:postgres|db|data|PAPERCLIP)[^\s"''`]*)') {
            $dbPath = $Matches[1]
        }

        $records += [PSCustomObject]@{
            Port            = $port
            State           = [string]$c.State
            PID             = $procId
            ParentPID       = $parentId
            ProcessName     = if ($proc) { $proc.Name } else { 'unknown' }
            ParentName      = if ($parent) { $parent.Name } else { 'unknown' }
            DbOrWorkPath    = $dbPath
            CommandLine     = $cmdLine
        }
    }
}

if ($Json) {
    $records | ConvertTo-Json -Depth 4
} else {
    Write-Host "=== NEXUS WORKS WINDOWS-DOCTOR (PID + Port + Parent + CommandLine + DB) ===" -ForegroundColor Cyan
    $records | Format-Table Port, State, PID, ParentPID, ProcessName, ParentName, DbOrWorkPath -AutoSize
    foreach ($r in ($records | Where-Object { $_.PID })) {
        Write-Host ("  [Port {0} | PID {1} -> PPID {2}] {3}" -f $r.Port, $r.PID, $r.ParentPID, $r.CommandLine) -ForegroundColor Gray
    }
}