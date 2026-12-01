# ACQ-2B synthetic ONLY. A Windows Job Object owns the complete launched process tree.
# Never invoke production acquisition, credentials, provider clients, or production tasks.
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

if (($env:JARVIS_OPERATION_MODE -and $env:JARVIS_OPERATION_MODE -ne 'halt') -or
    ($env:JARVIS_ALLOW_NETWORK -and $env:JARVIS_ALLOW_NETWORK -ne 'false')) {
    throw 'acq2b_unsafe_environment'
}
$env:JARVIS_OPERATION_MODE = 'halt'
$env:JARVIS_ALLOW_NETWORK = 'false'
foreach ($name in @(
    'VU_MOODLE_TOKEN','GMAIL_ACCESS_TOKEN','GMAIL_REFRESH_TOKEN',
    'GMAIL_READONLY_REFRESH_TOKEN','GMAIL_OAUTH_CLIENT_ID','GMAIL_OAUTH_CLIENT_SECRET',
    'GOOGLE_GMAIL_REFRESH_TOKEN','GOOGLE_CALENDAR_REFRESH_TOKEN',
    'JARVIS_EXTERNAL_WRITE_AUTHORIZED','JARVIS_ALLOW_WRITES','JARVIS_ALLOW_EXTERNAL_WRITES'
)) {
    if ([Environment]::GetEnvironmentVariable($name, 'Process') -ne $null) {
        throw 'acq2b_forbidden_environment'
    }
}

if (-not ('JarvisAcq2bJob' -as [type])) {
Add-Type -TypeDefinition @'
using System;
using System.Text;
using System.Runtime.InteropServices;
[StructLayout(LayoutKind.Sequential)]
public struct Acq2bStartupInfo {
  public uint cb; public string reserved; public string desktop; public string title;
  public uint x; public uint y; public uint xSize; public uint ySize;
  public uint xCountChars; public uint yCountChars; public uint fillAttribute;
  public uint flags; public ushort showWindow; public ushort reserved2;
  public IntPtr reserved2Ptr; public IntPtr stdInput; public IntPtr stdOutput; public IntPtr stdError;
}
[StructLayout(LayoutKind.Sequential)]
public struct Acq2bProcessInfo {
  public IntPtr process; public IntPtr thread; public uint processId; public uint threadId;
}
[StructLayout(LayoutKind.Sequential)]
public struct Acq2bBasicLimits {
  public long processTime; public long jobTime; public uint flags;
  public UIntPtr minWorkingSet; public UIntPtr maxWorkingSet;
  public uint activeProcessLimit; public IntPtr affinity; public uint priorityClass; public uint schedulingClass;
}
[StructLayout(LayoutKind.Sequential)]
public struct Acq2bIoCounters {
  public ulong readOps; public ulong writeOps; public ulong otherOps;
  public ulong readBytes; public ulong writeBytes; public ulong otherBytes;
}
[StructLayout(LayoutKind.Sequential)]
public struct Acq2bExtendedLimits {
  public Acq2bBasicLimits basic;
  public Acq2bIoCounters io;
  public UIntPtr processMemoryLimit; public UIntPtr jobMemoryLimit;
  public UIntPtr peakProcessMemoryUsed; public UIntPtr peakJobMemoryUsed;
}
public static class JarvisAcq2bJob {
  [DllImport("kernel32.dll",CharSet=CharSet.Unicode,SetLastError=true)]
  public static extern IntPtr CreateJobObjectW(IntPtr attributes, string name);
  [DllImport("kernel32.dll",SetLastError=true)]
  [return: MarshalAs(UnmanagedType.Bool)]
  public static extern bool SetHandleInformation(IntPtr handle, uint mask, uint flags);
  [DllImport("kernel32.dll",SetLastError=true)]
  [return: MarshalAs(UnmanagedType.Bool)]
  public static extern bool SetInformationJobObject(IntPtr job, int infoClass,
    ref Acq2bExtendedLimits limits, uint length);
  [DllImport("kernel32.dll",SetLastError=true)]
  [return: MarshalAs(UnmanagedType.Bool)]
  public static extern bool QueryInformationJobObject(IntPtr job, int infoClass,
    out Acq2bExtendedLimits limits, uint length, IntPtr returnedLength);
  [DllImport("kernel32.dll",CharSet=CharSet.Unicode,SetLastError=true)]
  [return: MarshalAs(UnmanagedType.Bool)]
  public static extern bool CreateProcessW(string application,
    StringBuilder commandLine, IntPtr processAttributes, IntPtr threadAttributes,
    [MarshalAs(UnmanagedType.Bool)] bool inheritHandles, uint creationFlags,
    IntPtr environment, string currentDirectory, ref Acq2bStartupInfo startup,
    out Acq2bProcessInfo process);
  [DllImport("kernel32.dll",SetLastError=true)]
  [return: MarshalAs(UnmanagedType.Bool)]
  public static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
  [DllImport("kernel32.dll",SetLastError=true)]
  public static extern uint ResumeThread(IntPtr thread);
  [DllImport("kernel32.dll",SetLastError=true)]
  public static extern uint WaitForSingleObject(IntPtr handle, uint milliseconds);
  [DllImport("kernel32.dll",SetLastError=true)]
  [return: MarshalAs(UnmanagedType.Bool)]
  public static extern bool TerminateJobObject(IntPtr job, uint exitCode);
  [DllImport("kernel32.dll",SetLastError=true)]
  [return: MarshalAs(UnmanagedType.Bool)]
  public static extern bool GetExitCodeProcess(IntPtr process, out uint exitCode);
  [DllImport("kernel32.dll",SetLastError=true)]
  [return: MarshalAs(UnmanagedType.Bool)]
  public static extern bool CloseHandle(IntPtr handle);
}
'@
}

$repoRoot = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\..'))
$worker = [IO.Path]::GetFullPath((Join-Path $repoRoot 'jarvis-core\src\cli\scheduled-acquisition-windows-worker.js'))
$descendant = [IO.Path]::GetFullPath((Join-Path $repoRoot 'jarvis-core\src\cli\scheduled-acquisition-windows-descendant.js'))
$node = (Get-Command node.exe -ErrorAction Stop).Source
$proof = $env:ACQ2B_CONTAINMENT_PROOF -eq '1'
$entrypoint = if ($proof) { $descendant } else { $worker }
if (-not (Test-Path -LiteralPath $entrypoint -PathType Leaf)) { throw 'acq2b_entrypoint_missing' }
if ($entrypoint.Contains('"') -or $node.Contains('"')) { throw 'acq2b_path_invalid' }

$timeoutMs = 120000
if ($env:ACQ2B_SYNTH_TIMEOUT_MS) {
    if ($env:ACQ2B_SYNTH_TIMEOUT_MS -notmatch '^[0-9]{1,6}$') { throw 'acq2b_timeout_invalid' }
    $timeoutMs = [int]$env:ACQ2B_SYNTH_TIMEOUT_MS
    if ($timeoutMs -lt 1000 -or $timeoutMs -gt 120000) { throw 'acq2b_timeout_invalid' }
}

$job = [JarvisAcq2bJob]::CreateJobObjectW([IntPtr]::Zero, $null)
if ($job -eq [IntPtr]::Zero) { throw 'acq2b_job_create_failed' }
# Defensively prevent Job handles from escaping into any child via inheritance.
if (-not [JarvisAcq2bJob]::SetHandleInformation($job, 1, 0)) {
    [void][JarvisAcq2bJob]::CloseHandle($job)
    throw 'acq2b_job_handle_inherit_invalid'
}
$process = [IntPtr]::Zero
$thread = [IntPtr]::Zero
try {
    $limits = New-Object Acq2bExtendedLimits
    $basicLimits = New-Object Acq2bBasicLimits
    $basicLimits.flags = 0x2000 # JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
    # PowerShell nested value-type field assignment may update a boxed copy.
    # Assign the complete BasicLimitInformation struct instead.
    $limits.basic = $basicLimits
    if (($limits.basic.flags -band 0x2000) -ne 0x2000) {
        throw 'acq2b_job_limit_structure_invalid'
    }
    $size = [Runtime.InteropServices.Marshal]::SizeOf([type][Acq2bExtendedLimits])
    if (-not [JarvisAcq2bJob]::SetInformationJobObject($job, 9, [ref]$limits, [uint32]$size)) {
        throw 'acq2b_job_limit_failed'
    }
    # Fail closed unless the kernel confirms kill-on-close before any child is created.
    $verifiedLimits = New-Object Acq2bExtendedLimits
    if (-not [JarvisAcq2bJob]::QueryInformationJobObject($job, 9,
        [ref]$verifiedLimits, [uint32]$size, [IntPtr]::Zero) -or
        ($verifiedLimits.basic.flags -band 0x2000) -ne 0x2000) {
        throw 'acq2b_job_limit_unverified'
    }
    $startup = New-Object Acq2bStartupInfo
    $startup.cb = [Runtime.InteropServices.Marshal]::SizeOf([type][Acq2bStartupInfo])
    $info = New-Object Acq2bProcessInfo
    # The Scheduled Task always performs a fixed provider-free synthetic due cycle.
    # A bounded hold exposes the IgnoreNew lifecycle in real Windows CI; no caller action input.
    $fixedArgs = if ($proof) { '' } else { ' --mode due --hold-ms 3500' }
    $cmd = New-Object System.Text.StringBuilder ('"' + $node + '" "' + $entrypoint + '"' + $fixedArgs)
    # CREATE_SUSPENDED: all descendants inherit containment before the child can execute.
    if (-not [JarvisAcq2bJob]::CreateProcessW($node, $cmd, [IntPtr]::Zero,
      [IntPtr]::Zero, $false, 0x08000004, [IntPtr]::Zero, $repoRoot,
      [ref]$startup, [ref]$info)) {
        throw 'acq2b_child_create_failed'
    }
    $process = $info.process
    $thread = $info.thread
    if (-not [JarvisAcq2bJob]::AssignProcessToJobObject($job, $process)) {
        throw 'acq2b_job_assignment_failed'
    }
    if ([JarvisAcq2bJob]::ResumeThread($thread) -eq [uint32]::MaxValue) {
        throw 'acq2b_child_resume_failed'
    }
    $wait = [JarvisAcq2bJob]::WaitForSingleObject($process, [uint32]$timeoutMs)
    if ($wait -eq 0x102) {
        [void][JarvisAcq2bJob]::TerminateJobObject($job, 124)
        throw 'acq2b_runtime_timeout'
    }
    if ($wait -ne 0) { throw 'acq2b_wait_failed' }
    $exitCode = [uint32]0
    if (-not [JarvisAcq2bJob]::GetExitCodeProcess($process, [ref]$exitCode)) {
        throw 'acq2b_child_exit_unknown'
    }
    if ($exitCode -ne 0) { throw 'acq2b_worker_failed' }
} finally {
    if ($thread -ne [IntPtr]::Zero) { [void][JarvisAcq2bJob]::CloseHandle($thread) }
    if ($process -ne [IntPtr]::Zero) { [void][JarvisAcq2bJob]::CloseHandle($process) }
    # Closing the last job handle kills all descendants even on forced parent termination.
    [void][JarvisAcq2bJob]::CloseHandle($job)
}
