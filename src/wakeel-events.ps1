# Wakeel - read-only Windows power/boot events for the watchdog.
# Emits one compact JSON object per line on stdout. No admin rights required:
# the System log is readable by the interactive user.
# ASCII only on purpose: Windows PowerShell 5.1 reads this file reliably.
$ErrorActionPreference = 'SilentlyContinue'

function Get-EventRows {
  param([int[]]$Ids, [string]$Provider)

  $filter = @{ LogName = 'System' }
  if ($Ids) { $filter.Id = $Ids }
  if ($Provider) { $filter.ProviderName = $Provider }

  $items = Get-WinEvent -FilterHashtable $filter -MaxEvents 400 -ErrorAction SilentlyContinue
  foreach ($event in @($items)) {
    $message = ''
    try { $message = [string]$event.Message } catch { $message = '' }
    if ($message.Length -gt 600) { $message = $message.Substring(0, 600) }
    $data = ''
    try {
      $xml = [xml]$event.ToXml()
      $pairs = @()
      foreach ($node in @($xml.Event.EventData.Data)) {
        if ($null -ne $node) { $pairs += ('{0}={1}' -f $node.Name, $node.InnerText) }
      }
      $data = ($pairs -join ' | ')
      if ($data.Length -gt 600) { $data = $data.Substring(0, 600) }
    } catch { $data = '' }

    $time = ''
    try { $time = $event.TimeCreated.ToUniversalTime().ToString('o') } catch { $time = '' }
    if (-not $time) { continue }

    [pscustomobject]@{
      time = $time
      id = [int]$event.Id
      provider = [string]$event.ProviderName
      message = $message
      data = $data
    } | ConvertTo-Json -Compress -Depth 4
  }
}

Get-EventRows -Ids @(41, 42, 107, 1074, 6005, 6006, 6008)
Get-EventRows -Provider 'Microsoft-Windows-Power-Troubleshooter' -Ids @(1)
