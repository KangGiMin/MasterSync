import { homedir } from 'node:os';
import path from 'node:path';

export function windowsPowerShell(): string {
  const system = process.arch === 'ia32' && process.env.PROCESSOR_ARCHITEW6432 ? 'Sysnative' : 'System32';
  return path.win32.join(process.env.SystemRoot ?? 'C:\\Windows', system, 'WindowsPowerShell', 'v1.0', 'powershell.exe');
}

export function windowsLocalAppData(): string {
  return process.env.LOCALAPPDATA ?? path.win32.join(homedir(), 'AppData', 'Local');
}

// Win32_Process does not expose CWD. The native reader only reads that field
// after the caller has matched the session, owner SID and process creation time.
export const windowsProcessScript = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$nativeAvailable = $true
try {
  Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Text;

public static class WorkspaceSyncDirectory {
  [StructLayout(LayoutKind.Sequential)]
  private struct BasicInfo {
    public IntPtr Reserved1, Peb, Reserved2, Reserved3, ProcessId, Reserved4;
  }

  [DllImport("kernel32.dll")] private static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
  [DllImport("kernel32.dll")] private static extern bool CloseHandle(IntPtr handle);
  [DllImport("kernel32.dll")] private static extern bool GetProcessTimes(IntPtr handle, out long created, out long exited, out long kernel, out long user);
  [DllImport("kernel32.dll")] private static extern bool ReadProcessMemory(IntPtr handle, IntPtr address, [Out] byte[] bytes, UIntPtr size, out UIntPtr read);
  [DllImport("ntdll.dll", EntryPoint="NtQueryInformationProcess")]
  private static extern int QueryBasic(IntPtr handle, int kind, out BasicInfo info, int size, out int returned);
  [DllImport("ntdll.dll", EntryPoint="NtQueryInformationProcess")]
  private static extern int QueryWow64(IntPtr handle, int kind, out IntPtr info, int size, out int returned);

  private static byte[] Read(IntPtr handle, IntPtr address, int count) {
    if (address == IntPtr.Zero || count < 1) return null;
    byte[] bytes = new byte[count];
    UIntPtr read;
    return ReadProcessMemory(handle, address, bytes, (UIntPtr)(uint)count, out read)
      && read.ToUInt64() == (ulong)count ? bytes : null;
  }

  private static IntPtr Pointer(byte[] bytes, int offset, int width) {
    if (width == 8) return new IntPtr(BitConverter.ToInt64(bytes, offset));
    return IntPtr.Size == 4 ? new IntPtr(BitConverter.ToInt32(bytes, offset))
      : new IntPtr((long)BitConverter.ToUInt32(bytes, offset));
  }

  public static string CurrentDirectory(uint pid, long expectedCreation) {
    const uint queryInformation = 0x0400;
    const uint readMemory = 0x0010;
    IntPtr handle = OpenProcess(queryInformation | readMemory, false, pid);
    if (handle == IntPtr.Zero) return null;
    try {
      long created, exited, kernel, user;
      if (expectedCreation <= 0 || !GetProcessTimes(handle, out created, out exited, out kernel, out user)
          || Math.Abs(created - expectedCreation) > TimeSpan.TicksPerMillisecond) return null;

      BasicInfo basic;
      int returned;
      if (QueryBasic(handle, 0, out basic, Marshal.SizeOf(typeof(BasicInfo)), out returned) != 0) return null;
      int width = IntPtr.Size;
      IntPtr peb = basic.Peb;
      IntPtr wow64Peb;
      if (width == 8 && QueryWow64(handle, 26, out wow64Peb, width, out returned) == 0 && wow64Peb != IntPtr.Zero) {
        peb = wow64Peb;
        width = 4;
      }
      if (peb == IntPtr.Zero) return null;

      // PEB.ProcessParameters and RTL_USER_PROCESS_PARAMETERS.CurrentDirectory.DosPath.
      byte[] parameterPointer = Read(handle, IntPtr.Add(peb, width == 8 ? 0x20 : 0x10), width);
      if (parameterPointer == null) return null;
      IntPtr parameters = Pointer(parameterPointer, 0, width);
      if (parameters == IntPtr.Zero) return null;
      byte[] cwd = Read(handle, IntPtr.Add(parameters, width == 8 ? 0x38 : 0x24), width * 2);
      if (cwd == null) return null;
      int length = BitConverter.ToUInt16(cwd, 0);
      int capacity = BitConverter.ToUInt16(cwd, 2);
      if (length == 0 || length > capacity || (length & 1) != 0) return null;
      byte[] text = Read(handle, Pointer(cwd, width, width), length);
      return text == null ? null : Encoding.Unicode.GetString(text);
    } finally { CloseHandle(handle); }
  }
}
'@
} catch { $nativeAvailable = $false }

$sessionId = (Get-Process -Id $PID).SessionId
$userSid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$names = @('WindowsTerminal.exe', 'pwsh.exe', 'powershell.exe', 'cmd.exe', 'Code.exe')
$shells = @('pwsh.exe', 'powershell.exe', 'cmd.exe')
$entries = @(Get-CimInstance Win32_Process -Filter "SessionId = $sessionId" | ForEach-Object {
  $entry = $_
  $observed = $false
  $interactive = $false
  $cwd = $null
  $created = if ($entry.CreationDate) { $entry.CreationDate.ToFileTimeUtc() } else { 0L }
  if ($entry.ProcessId -ne $PID -and $entry.Name -in $names) {
    try {
      $owner = Invoke-CimMethod -InputObject $entry -MethodName GetOwnerSid
      $observed = $owner.ReturnValue -eq 0 -and $owner.Sid -eq $userSid
      if ($observed) {
        $interactive = $entry.Name -in $shells
        if ($entry.Name -eq 'cmd.exe' -and $entry.CommandLine -match '(?:^|\s)/c(?:\s|$)') { $interactive = $false }
        if ($entry.Name -in @('pwsh.exe', 'powershell.exe') -and
            ($entry.CommandLine -match '(?:^|\s)-(?:noni|noninteractive)(?:\s|$)' -or
             ($entry.CommandLine -match '(?:^|\s)-(?:c|command|ec|encodedcommand|f|file)(?:\s|$)' -and
              $entry.CommandLine -notmatch '(?:^|\s)-noexit(?:\s|$)'))) { $interactive = $false }
        if ($nativeAvailable) { $cwd = [WorkspaceSyncDirectory]::CurrentDirectory([uint32]$entry.ProcessId, $created) }
      }
    } catch { }
  }
  [PSCustomObject]@{
    pid = $entry.ProcessId; parentPid = $entry.ParentProcessId; image = $entry.Name
    created = $created.ToString(); observed = $observed; interactive = $interactive; cwd = $cwd
  }
})
ConvertTo-Json -InputObject $entries -Compress
`;
