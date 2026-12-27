# Windows PowerShell 5.1. Read data from stdin, never from a command string.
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

Show-BrowserConfirmation
