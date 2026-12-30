# Windows PowerShell 5.1. Read-only check of which lock files are held open by live processes of the current user.
# Paths pass only on stdin as JSON `{ "locks": ["C:\\...\\.lock", ...] }`, never on the command line.
$ErrorActionPreference = 'Stop'
$utf8 = [Text.UTF8Encoding]::new($false)
[Console]::InputEncoding = $utf8
[Console]::OutputEncoding = $utf8
$raw = [Console]::In.ReadToEnd()
if ([string]::IsNullOrWhiteSpace($raw)) { [Console]::Write('{}'); exit 0 }
$inputData = $raw | ConvertFrom-Json
$locks = @($inputData.locks)
if ($locks.Count -eq 0) { [Console]::Write('{}'); exit 0 }

Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Security.Principal;
using System.Text;

public static class A2ALockOwners {
    private const int CCH_RM_MAX_APP_NAME = 255;
    private const int CCH_RM_MAX_SVC_NAME = 63;
    private const int ERROR_MORE_DATA = 234;
    private const uint PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
    private const uint TOKEN_QUERY = 0x0008;
    private const int TokenUser = 1;

    [StructLayout(LayoutKind.Sequential)]
    private struct RM_UNIQUE_PROCESS {
        public int dwProcessId;
        public System.Runtime.InteropServices.ComTypes.FILETIME ProcessStartTime;
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct RM_PROCESS_INFO {
        public RM_UNIQUE_PROCESS Process;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = CCH_RM_MAX_APP_NAME + 1)]
        public string strAppName;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = CCH_RM_MAX_SVC_NAME + 1)]
        public string strServiceShortName;
        public int ApplicationType;
        public uint AppStatus;
        public uint TSSessionId;
        [MarshalAs(UnmanagedType.Bool)]
        public bool bRestartable;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct SID_AND_ATTRIBUTES {
        public IntPtr Sid;
        public uint Attributes;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct TOKEN_USER {
        public SID_AND_ATTRIBUTES User;
    }

    [DllImport("rstrtmgr.dll", CharSet = CharSet.Unicode)]
    private static extern int RmStartSession(out uint pSessionHandle, int dwSessionFlags, StringBuilder strSessionKey);

    [DllImport("rstrtmgr.dll", CharSet = CharSet.Unicode)]
    private static extern int RmRegisterResources(uint pSessionHandle, uint nFiles, string[] rgsFileNames, uint nApplications, IntPtr rgApplications, uint nServices, string[] rgsServiceNames);

    [DllImport("rstrtmgr.dll")]
    private static extern int RmGetList(uint dwSessionHandle, out uint pnProcInfoNeeded, ref uint pnProcInfo, [In, Out] RM_PROCESS_INFO[] rgAffectedApps, ref uint lpdwRebootReasons);

    [DllImport("rstrtmgr.dll")]
    private static extern int RmEndSession(uint pSessionHandle);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr OpenProcess(uint dwDesiredAccess, bool bInheritHandle, int dwProcessId);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool CloseHandle(IntPtr hObject);

    [DllImport("advapi32.dll", SetLastError = true)]
    private static extern bool OpenProcessToken(IntPtr ProcessHandle, uint DesiredAccess, out IntPtr TokenHandle);

    [DllImport("advapi32.dll", SetLastError = true)]
    private static extern bool GetTokenInformation(IntPtr TokenHandle, int TokenInformationClass, IntPtr TokenInformation, uint TokenInformationLength, out uint ReturnLength);

    private static bool IsOwnedByCurrentUser(int pid, SecurityIdentifier currentSid) {
        IntPtr hProc = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid);
        if (hProc == IntPtr.Zero) return false;
        try {
            IntPtr hTok;
            if (!OpenProcessToken(hProc, TOKEN_QUERY, out hTok)) return false;
            try {
                uint len;
                GetTokenInformation(hTok, TokenUser, IntPtr.Zero, 0, out len);
                if (len == 0) return false;
                IntPtr buf = Marshal.AllocHGlobal((int)len);
                try {
                    if (!GetTokenInformation(hTok, TokenUser, buf, len, out len)) return false;
                    TOKEN_USER tu = (TOKEN_USER)Marshal.PtrToStructure(buf, typeof(TOKEN_USER));
                    SecurityIdentifier procSid = new SecurityIdentifier(tu.User.Sid);
                    return procSid.Equals(currentSid);
                } finally {
                    Marshal.FreeHGlobal(buf);
                }
            } finally {
                CloseHandle(hTok);
            }
        } catch {
            return false;
        } finally {
            CloseHandle(hProc);
        }
    }

    public static int FindHolderPid(string path) {
        using (WindowsIdentity ident = WindowsIdentity.GetCurrent()) {
            SecurityIdentifier me = ident == null ? null : ident.User;
            if (me == null) return 0;
            uint handle;
            StringBuilder key = new StringBuilder(64);
            key.Append(Guid.NewGuid().ToString("N"));
            if (RmStartSession(out handle, 0, key) != 0) return 0;
            try {
                string[] files = new string[] { path };
                if (RmRegisterResources(handle, 1, files, 0, IntPtr.Zero, 0, null) != 0) return 0;
                uint needed = 0, count = 0, reasons = 0;
                int res = RmGetList(handle, out needed, ref count, null, ref reasons);
                if (res == ERROR_MORE_DATA && needed > 0) {
                    RM_PROCESS_INFO[] infos = new RM_PROCESS_INFO[needed];
                    count = needed;
                    res = RmGetList(handle, out needed, ref count, infos, ref reasons);
                    if (res == 0) {
                        for (uint i = 0; i < count; i++) {
                            int pid = infos[i].Process.dwProcessId;
                            if (pid > 0 && IsOwnedByCurrentUser(pid, me)) return pid;
                        }
                    }
                }
                return 0;
            } finally {
                RmEndSession(handle);
            }
        }
    }
}
'@

$result = @{}
foreach ($p in $locks) {
    if ($p -isnot [string] -or [string]::IsNullOrWhiteSpace($p)) { continue }
    try {
        $holder = [A2ALockOwners]::FindHolderPid($p)
        if ($holder -gt 0) {
            $id = [IO.Path]::GetFileNameWithoutExtension($p)
            if (-not [string]::IsNullOrEmpty($id)) { $result[$id] = $holder }
        }
    } catch { }
}
[Console]::Write(($result | ConvertTo-Json -Compress))
