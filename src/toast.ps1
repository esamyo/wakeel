# Wakeel toast sender.
# Windows PowerShell 5.1 only: it projects the WinRT toast API natively.
#
# The whole payload arrives in ONE JSON file passed as -RequestFile, because
# PowerShell 5.1 mangles -File argument binding for values that contain spaces,
# em dashes or non-ASCII text. The file is written by notify() in job-lib.mjs as
# UTF-8 with keys: title, body, aumid, appName.
#
# This file MUST stay pure ASCII (PowerShell 5.1 misreads UTF-8 without a BOM).
param(
  [Parameter(Mandatory = $true)][string]$RequestFile
)
$ErrorActionPreference = "Stop"

$payload = [System.IO.File]::ReadAllText($RequestFile, [System.Text.Encoding]::UTF8) | ConvertFrom-Json
$title = [string]$payload.title
$body = [string]$payload.body
$aumid = if ([string]::IsNullOrWhiteSpace($payload.aumid)) { "Wakeel.Notify" } else { [string]$payload.aumid }
$appName = if ([string]::IsNullOrWhiteSpace($payload.appName)) { "Wakeel" } else { [string]$payload.appName }

try { Remove-Item -LiteralPath $RequestFile -Force -ErrorAction SilentlyContinue } catch { }

# Register the AppUserModelId under HKCU once, otherwise Win32 toasts are dropped.
$key = "HKCU:\SOFTWARE\Classes\AppUserModelId\$aumid"
try {
  if (-not (Test-Path $key)) {
    New-Item -Path $key -Force | Out-Null
    New-ItemProperty -Path $key -Name DisplayName -Value $appName -PropertyType String -Force | Out-Null
  }
} catch {
  # Best effort: an unregistered AUMID may still show the toast.
}

[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null
[Windows.UI.Notifications.ToastNotification, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null

$xml = [Windows.UI.Notifications.ToastNotificationManager]::GetTemplateContent(
  [Windows.UI.Notifications.ToastTemplateType]::ToastText02)
$texts = $xml.GetElementsByTagName("text")
$texts.Item(0).AppendChild($xml.CreateTextNode($title)) | Out-Null
$texts.Item(1).AppendChild($xml.CreateTextNode($body)) | Out-Null

$toast = New-Object Windows.UI.Notifications.ToastNotification($xml)
$notifier = [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($aumid)
$notifier.Show($toast)
Write-Output "toast shown"
