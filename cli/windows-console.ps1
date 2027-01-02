# Windows PowerShell 5.1. The console that a session's own process runs in: what it shows, and keys for it. Each line on stdin asks for one thing, each line on stdout
# answers one: no word of either stands in a command line, or in a file.
$ErrorActionPreference = 'Stop'
$utf8 = [Text.UTF8Encoding]::new($false)
Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Text;
public static class A2AConsole {
    [StructLayout(LayoutKind.Sequential)] struct Coord { public short X; public short Y; }
    [StructLayout(LayoutKind.Sequential)] struct Info { public Coord Size; public Coord Cursor; public ushort Look; public short Left; public short Top; public short Right; public short Bottom; public Coord Most; }
    // A KEY_EVENT among the input records.
    [StructLayout(LayoutKind.Sequential)] struct Key { public ushort Type; public ushort Gap; public int Down; public ushort Repeat; public ushort Code; public ushort Scan; public ushort Char; public uint State; }
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool FreeConsole();
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool AttachConsole(uint pid);
    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern IntPtr CreateFile(string name, uint access, uint share, IntPtr security, uint how, uint flags, IntPtr template);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool CloseHandle(IntPtr handle);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool GetConsoleScreenBufferInfo(IntPtr output, out Info info);
    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern bool ReadConsoleOutputCharacter(IntPtr output, [Out] char[] text, uint cells, Coord from, out uint read);
    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern bool WriteConsoleInput(IntPtr input, [In] Key[] keys, uint count, out uint written);
    delegate T Work<T>(IntPtr handle);
    // A program has one console at a time: this one lets go of its own for good, and of the other as soon as it has done its work there.
    static T With<T>(uint pid, string name, Work<T> work) {
        FreeConsole();
        if (!AttachConsole(pid)) throw new Win32Exception();
        try {
            IntPtr handle = CreateFile(name, 0xC0000000, 3, IntPtr.Zero, 3, 0, IntPtr.Zero);
            if (handle == new IntPtr(-1)) throw new Win32Exception();
            try { return work(handle); } finally { CloseHandle(handle); }
        } finally { FreeConsole(); }
    }
    public class Shown { public string Text; public int Row; public int Column; }
    // The end of what stands there, as many lines as the window has: also when somebody has scrolled up. And which of these lines the cursor stands in, and in which cell.
    public static Shown Screen(uint pid) {
        return With<Shown>(pid, "CONOUT$", delegate(IntPtr output) {
            Info info;
            if (!GetConsoleScreenBufferInfo(output, out info)) throw new Win32Exception();
            int high = info.Bottom - info.Top + 1, from = Math.Max(0, info.Cursor.Y - 2 * high), to = Math.Min(info.Size.Y, info.Cursor.Y + high + 1);
            char[] row = new char[info.Size.X * 2];
            StringBuilder all = new StringBuilder();
            for (int y = from; y < to; y++) {
                uint read; Coord at = new Coord(); at.Y = (short)y;
                // It may just have been made smaller.
                if (!ReadConsoleOutputCharacter(output, row, (uint)info.Size.X, at, out read)) break;
                all.Append(new string(row, 0, (int)read).TrimEnd()).Append('\n');
            }
            string[] rows = all.ToString().TrimEnd().Split('\n');
            int over = Math.Max(0, rows.Length - high);
            Shown shown = new Shown(); shown.Text = string.Join("\n", rows, over, rows.Length - over); shown.Row = info.Cursor.Y - from - over; shown.Column = info.Cursor.X;
            return shown;
        });
    }
    public static void Type(uint pid, string text) {
        Key[] keys = new Key[text.Length * 2];
        for (int n = 0; n < text.Length; n++) {
            Key key = new Key(); key.Type = 1; key.Down = 1; key.Repeat = 1; key.Char = text[n];
            // Enter, Escape, and a letter with Ctrl have a key of their own; for all else the character is enough.
            if (text[n] == '\r') { key.Code = 13; key.Scan = 28; } else if (text[n] == '\u001b') { key.Code = 27; key.Scan = 1; } else if (text[n] < 27) { key.Code = (ushort)(text[n] + 64); key.State = 8; }
            keys[2 * n] = key; key.Down = 0; keys[2 * n + 1] = key;
        }
        With<bool>(pid, "CONIN$", delegate(IntPtr input) {
            for (int at = 0; at < keys.Length; ) {
                Key[] some = new Key[Math.Min(1024, keys.Length - at)]; Array.Copy(keys, at, some, 0, some.Length);
                uint written;
                // Once some have arrived they count as typed: what came of them is looked for in the session's log.
                if (!WriteConsoleInput(input, some, (uint)some.Length, out written) || written == 0) { if (at > 0) return true; throw new Win32Exception(); }
                at += (int)written;
            }
            return true;
        });
    }
}
'@
$asks = [IO.StreamReader]::new([Console]::OpenStandardInput(), $utf8)
$tells = [IO.StreamWriter]::new([Console]::OpenStandardOutput(), $utf8)
$tells.AutoFlush = $true
while ($null -ne ($line = $asks.ReadLine())) {
    try {
        $ask = $line | ConvertFrom-Json
        $target = Get-Process -Id $ask.pid -ErrorAction SilentlyContinue
        # A number is given to another process once its own is gone; when that began tells them apart.
        if (!$target -or $target.StartTime.ToFileTimeUtc().ToString() -cne $ask.start) { $told = @{ no = 'closed' } }
        elseif ($null -eq $ask.text) { $shown = [A2AConsole]::Screen($ask.pid); $told = @{ got = $shown.Text; at = @($shown.Row, $shown.Column) } }
        else { [A2AConsole]::Type($ask.pid, $ask.text); $told = @{ got = 'typed' } }
    } catch {
        # Only the kind of failure is told. 5 is what Windows refuses: the window of an administrator, to a program that is none.
        $fault = $_.Exception
        while ($fault.InnerException) { $fault = $fault.InnerException }
        $told = @{ no = $(if ($fault.NativeErrorCode -eq 5) { 'access' } else { 'window' }) }
    }
    $tells.WriteLine(($told | ConvertTo-Json -Compress))
}
