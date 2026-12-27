# Windows PowerShell 5.1. Read data from stdin, never from a command string.
param([ValidateSet('confirm','inbox')][string] $Action)
$ErrorActionPreference = 'Stop'
$utf8 = [Text.UTF8Encoding]::new($false)
[Console]::InputEncoding = $utf8
[Console]::OutputEncoding = $utf8
$inputData = [Console]::In.ReadToEnd() | ConvertFrom-Json

function Show-BrowserConfirmation {
    Add-Type -AssemblyName System.Windows.Forms
    Add-Type -AssemblyName System.Drawing
    # A hidden PowerShell launch can override the first ShowWindow call (STARTF_USESHOWWINDOW).
    # Once WinForms has shown the dialog, reveal just its HWND without activating it or the console.
    Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class A2ABrowserDialog {
    [DllImport("user32.dll")]
    private static extern bool ShowWindow(IntPtr hwnd, int command);
    public static void Reveal(IntPtr hwnd) {
        const int SW_SHOWNOACTIVATE = 4;
        ShowWindow(hwnd, SW_SHOWNOACTIVATE);
    }
}
'@
    [Windows.Forms.Application]::EnableVisualStyles()
    $form = [Windows.Forms.Form]::new()
    $timer = [Windows.Forms.Timer]::new()
    try {
        $form.Text = 'A2A-NET'
        $form.Font = [Drawing.Font]::new('Microsoft YaHei UI', 10)
        $form.StartPosition = 'CenterScreen'
        $form.FormBorderStyle = 'FixedDialog'
        $form.MaximizeBox = $false
        $form.MinimizeBox = $false
        $form.TopMost = $true
        $form.Add_Shown({ [A2ABrowserDialog]::Reveal($this.Handle) })
        $form.ClientSize = [Drawing.Size]::new(510, 336)
        $form.AutoScaleMode = 'Dpi'
        $message = [Windows.Forms.Label]::new()
        $message.SetBounds(20, 18, 470, 200)
        $message.UseMnemonic = $false
        $message.Text = $inputData.text
        $form.Controls.Add($message)
        $code = [Windows.Forms.Label]::new()
        $code.SetBounds(20, 219, 465, 45)
        $code.Font = [Drawing.Font]::new('Consolas', 21, [Drawing.FontStyle]::Bold)
        $code.TextAlign = 'MiddleCenter'
        $code.Text = $inputData.letters
        $form.Controls.Add($code)
        $deny = [Windows.Forms.Button]::new()
        $deny.SetBounds(218, 277, 126, 40)
        $deny.Text = $inputData.deny
        $deny.Add_Click({ $form.DialogResult = 'No' })
        $form.Controls.Add($deny)
        $allow = [Windows.Forms.Button]::new()
        $allow.SetBounds(362, 277, 126, 40)
        $allow.Text = $inputData.allow
        # No default action, Enter/Space in another window must not grant access.
        $allow.TabStop = $false
        $allow.Add_MouseClick({ if ($_.Button -eq 'Left') { $form.DialogResult = 'Yes' } })
        $form.Controls.Add($allow)
        $timer.Interval = [int]$inputData.timeout
        $timer.Add_Tick({ $form.Close() })
        $timer.Start()
        $choice = $form.ShowDialog()
        if ($choice -eq 'Yes') { [Console]::Write('allow') }
        if ($choice -eq 'No') { [Console]::Write('deny') }
    } finally {
        $timer.Dispose()
        $form.Dispose()
    }
}

function Write-SessionInbox {
    # Verify the process behind the connected pipe before authenticating.
    Add-Type -TypeDefinition @'
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;
public static class PipePeer {
    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern bool GetNamedPipeServerProcessId(SafePipeHandle handle, out uint pid);
}
'@
    $target = Get-Process -Id $inputData.pid
    # An npm upgrade may rename a still-running claude.exe to claude.exe.old.<timestamp>.
    if ($target.ProcessName -notmatch '^claude(?:\.exe\.old\.\d+)?$' -or $target.StartTime.ToFileTimeUtc().ToString() -cne $inputData.start) { return }
    if ($inputData.pipe -cnotmatch '^LOCAL\\cc-msg-[a-f0-9]{32}$') { return }
    $pipe = [IO.Pipes.NamedPipeClientStream]::new('.', $inputData.pipe, 'InOut', 'None', 'Identification')
    try {
        $pipe.Connect(1500)
        [uint32]$peer = 0
        if (![PipePeer]::GetNamedPipeServerProcessId($pipe.SafePipeHandle, [ref]$peer) -or $peer -ne $target.Id -or $target.HasExited) { return }
        $registration = [IO.File]::ReadAllText($inputData.registration, $utf8) | ConvertFrom-Json
        $key = [IO.File]::ReadAllText($inputData.key, $utf8) | ConvertFrom-Json
        if ($registration.sessionId -cne $inputData.id -or $registration.pid -ne $peer -or
            $registration.procStart -cne $inputData.start -or $registration.peerProtocol -ne 1 -or
            $registration.messagingSocketPath -cne ('\\.\pipe\' + $inputData.pipe) -or
            $null -ne $registration.parkedJobId -or $key.procStartFt -cne $inputData.start -or
            !$key.pidDomain -or $key.pidDomain -cne $registration.pidDomain -or !$key.peerToken) { return }
        $auth = @{type='auth'; token=$key.peerToken} | ConvertTo-Json -Compress
        $entry = @{type='user'; message=@{role='user'; content=$inputData.text}} | ConvertTo-Json -Compress -Depth 4
        $payload = $utf8.GetBytes($auth + [char]10 + $entry + [char]10)
        $pipe.Write($payload, 0, $payload.Length)
        $pipe.Flush()
        [Console]::Write('wrote')
    } finally {
        $pipe.Dispose()
    }
}

try {
    if ($Action -eq 'confirm') { Show-BrowserConfirmation }
    if ($Action -eq 'inbox') { Write-SessionInbox }
} catch {
    # Neither the message nor the local inbox secret belongs in diagnostics.
    exit 1
}
