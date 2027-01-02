# Windows PowerShell 5.1. Short-lived one-shot process memory snapshot: emits one JSON line `{ "procs": [{ "pid", "ppid", "name", "mib" }, ...] }` and exits.
# Reads no command lines, environment variables, or file paths; never touches any console window.
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Runtime.InteropServices;
public static class A2AProcs {
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)] struct ProcessEntry32 {
        public uint Size; public uint Usage; public uint Pid; public IntPtr HeapId; public uint ModuleId; public uint Threads; public uint Ppid; public int BasePri; public uint Flags;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)] public string ExeFile;
    }
    [StructLayout(LayoutKind.Sequential)] struct MemCounters {
        public uint Size; public uint PageFaults; public UIntPtr PeakWorkingSet; public UIntPtr WorkingSet; public UIntPtr QuotaPeakPaged; public UIntPtr QuotaPaged; public UIntPtr QuotaPeakNonPaged; public UIntPtr QuotaNonPaged; public UIntPtr Pagefile; public UIntPtr PeakPagefile;
    }
    public sealed class ProcRow { public uint pid; public uint ppid; public string name; public double mib; }
    [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr CreateToolhelp32Snapshot(uint flags, uint pid);
    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern bool Process32FirstW(IntPtr snap, ref ProcessEntry32 entry);
    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern bool Process32NextW(IntPtr snap, ref ProcessEntry32 entry);
    [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool CloseHandle(IntPtr handle);
    [DllImport("psapi.dll", SetLastError = true)] static extern bool GetProcessMemoryInfo(IntPtr process, out MemCounters counters, uint size);
    public static List<ProcRow> Snapshot() {
        List<ProcRow> list = new List<ProcRow>();
        IntPtr snap = CreateToolhelp32Snapshot(2, 0);
        if (snap == new IntPtr(-1)) throw new Win32Exception();
        try {
            ProcessEntry32 entry = new ProcessEntry32();
            entry.Size = (uint)Marshal.SizeOf(typeof(ProcessEntry32));
            if (Process32FirstW(snap, ref entry)) {
                do {
                    double mib = 0;
                    IntPtr proc = OpenProcess(0x1000, false, entry.Pid);
                    if (proc != IntPtr.Zero) {
                        try {
                            MemCounters mem = new MemCounters();
                            mem.Size = (uint)Marshal.SizeOf(typeof(MemCounters));
                            if (GetProcessMemoryInfo(proc, out mem, mem.Size)) {
                                mib = Math.Round((double)mem.WorkingSet.ToUInt64() / 1048576.0, 2);
                            }
                        } finally { CloseHandle(proc); }
                    }
                    list.Add(new ProcRow { pid = entry.Pid, ppid = entry.Ppid, name = entry.ExeFile ?? "", mib = mib });
                } while (Process32NextW(snap, ref entry));
            }
        } finally { CloseHandle(snap); }
        return list;
    }
}
'@
@{ procs = @([A2AProcs]::Snapshot()) } | ConvertTo-Json -Compress -Depth 4
