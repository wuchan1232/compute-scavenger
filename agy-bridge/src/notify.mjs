import { spawn } from 'node:child_process';

const PS_NOTIFY_SCRIPT = `
$title = $env:AGY_NOTIFY_TITLE
$msg = $env:AGY_NOTIFY_MESSAGE
try {
  [Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null
  [Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] | Out-Null
  $escapedTitle = [System.Security.SecurityElement]::Escape($title)
  $escapedMsg = [System.Security.SecurityElement]::Escape($msg)
  $xml = "<toast><visual><binding template='ToastText02'><text id='1'>$escapedTitle</text><text id='2'>$escapedMsg</text></binding></visual></toast>"
  $doc = New-Object Windows.Data.Xml.Dom.XmlDocument
  $doc.LoadXml($xml)
  $toast = [Windows.UI.Notifications.ToastNotification]::new($doc)
  $appId = '{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe'
  [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($appId).Show($toast)
} catch {
  try {
    Add-Type -AssemblyName System.Windows.Forms
    $ni = New-Object System.Windows.Forms.NotifyIcon
    $ni.Icon = [System.Drawing.SystemIcons]::Information
    $ni.Visible = $true
    $ni.ShowBalloonTip(5000, $title, $msg, [System.Windows.Forms.ToolTipIcon]::Info)
    Start-Sleep -Milliseconds 1500
    $ni.Dispose()
  } catch {}
}
`.trim();

const PS_ENCODED_SCRIPT = Buffer.from(PS_NOTIFY_SCRIPT, 'utf16le').toString('base64');

/**
 * Trigger a detached, non-blocking Windows Toast (with NotifyIcon balloon fallback).
 * No-ops when `AGY_BRIDGE_DISABLE_NOTIFY === '1'`.
 * @param {string} title
 * @param {string} message
 * @param {object} [deps]
 * @returns {Promise<void>}
 */
export async function sendToast(title, message, deps = {}) {
  const env = deps.env ?? process.env;
  if (env.AGY_BRIDGE_DISABLE_NOTIFY === '1') {
    return;
  }

  const spawnFn = deps.spawn ?? spawn;
  try {
    const child = spawnFn(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-WindowStyle',
        'Hidden',
        '-ExecutionPolicy',
        'Bypass',
        '-EncodedCommand',
        PS_ENCODED_SCRIPT,
      ],
      {
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
        env: {
          ...env,
          AGY_NOTIFY_TITLE: String(title ?? 'Agy Bridge'),
          AGY_NOTIFY_MESSAGE: String(message ?? ''),
        },
      },
    );
    child?.on?.('error', () => {});
    child?.unref?.();
  } catch {
    // Notifications must never stall or fail task dispatch
  }
}
