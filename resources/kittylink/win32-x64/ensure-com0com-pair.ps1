param(
    [Parameter(Mandatory = $true)][string]$Setupc,
    [Parameter(Mandatory = $true)][string]$Output
)

$ErrorActionPreference = "Stop"

function Read-Pairs {
    $raw = (& $Setupc list 2>&1 | Out-String)
    $ports = @()
    foreach ($line in ($raw -split "`r?`n")) {
        $match = [regex]::Match($line, '^(CNC[A-Z]\d+)\s+(.+)$')
        if (-not $match.Success) { continue }
        $device = $match.Groups[1].Value
        $rest = $match.Groups[2].Value
        $real = [regex]::Match($rest, 'RealPortName=(COM[1-9]\d{0,2})')
        $port = if ($real.Success) {
            $real.Groups[1].Value.ToUpperInvariant()
        } else {
            $plain = [regex]::Match($rest, '(?:^|,)PortName=(COM[1-9]\d{0,2})')
            if ($plain.Success) { $plain.Groups[1].Value.ToUpperInvariant() } else { "" }
        }
        if ($port) {
            $ports += [pscustomobject]@{ device = $device; port = $port }
        }
    }
    $pairs = @()
    for ($i = 0; $i -lt $ports.Count; $i++) {
        $a = $ports[$i]
        if ($a.device -notmatch 'CNCA') { continue }
        $b = $ports | Where-Object {
            $_.device -eq ($a.device -replace 'CNCA', 'CNCB')
        } | Select-Object -First 1
        if ($b) {
            $pairs += [pscustomobject]@{ client = $a.port; bridge = $b.port }
        }
    }
    return @{ raw = $raw; pairs = $pairs }
}

$output = ""
try {
    $before = Read-Pairs
    $output += $before.raw
    $installText = (& $Setupc install "PortName=COM#" "PortName=COM#" 2>&1 | Out-String)
    $output += $installText
    Start-Sleep -Milliseconds 800
    $final = Read-Pairs
    $output += $final.raw
    $beforeKeys = @{}
    foreach ($pair in $before.pairs) {
        $beforeKeys["$($pair.client)-$($pair.bridge)"] = $true
    }
    $newPair = $final.pairs | Where-Object {
        -not $beforeKeys.ContainsKey("$($_.client)-$($_.bridge)")
    } | Select-Object -First 1
    if (-not $newPair -and $final.pairs.Count -gt 0) {
        $newPair = $final.pairs | Select-Object -Last 1
    }
    $result = [pscustomobject]@{
        ok = ($null -ne $newPair)
        created = $true
        selected = $newPair
        pairs = @($final.pairs)
        output = $output.Trim()
        error = if ($null -ne $newPair) { "" } else { "没有可用的 com0com COM 端口对" }
    }
} catch {
    $result = [pscustomobject]@{
        ok = $false
        created = $false
        selected = $null
        pairs = @()
        output = $output.Trim()
        error = $_.Exception.Message
    }
}

$result | ConvertTo-Json -Depth 5 -Compress | Set-Content -LiteralPath $Output -Encoding UTF8
