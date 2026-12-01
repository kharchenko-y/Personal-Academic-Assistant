// ACQ-2B synthetic task only. Windows Script Host GUI entrypoint.
// The OS action supplies no user script parameters; the only child is the
// fixed repo-owned PowerShell Job Object launcher in this directory.
// No generic command proxy, shell arguments, provider calls or fallback.
(function () {
  var code = 1;
  try {
    if (WScript.Arguments.length !== 0) WScript.Quit(87);
    var host = String(WScript.FullName);
    if (!/\\wscript\.exe$/i.test(host)) WScript.Quit(87);
    var fso = new ActiveXObject("Scripting.FileSystemObject");
    var sh = new ActiveXObject("WScript.Shell");
    var parent = fso.GetParentFolderName(WScript.ScriptFullName);
    var script = fso.BuildPath(parent, "launch-contained.ps1");
    var systemRoot = sh.ExpandEnvironmentStrings("%SystemRoot%");
    var powershell = fso.BuildPath(systemRoot, "System32\\WindowsPowerShell\\v1.0\\powershell.exe");
    if (!/^[A-Za-z]:\\/.test(systemRoot) || !fso.FileExists(script) ||
        !fso.FileExists(powershell) || /["%]/.test(script) ||
        /["%]/.test(powershell)) WScript.Quit(87);
    var command = '"' + powershell +
      '" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "' + script + '"';
    // SW_HIDE from process creation, WaitOnReturn. No visible console host,
    // no startup shell window, and no early success while the Job lives.
    code = sh.Run(command, 0, true);
    if (typeof code !== "number" || !isFinite(code) || code < 0) WScript.Quit(1);
    WScript.Quit(code);
  } catch (error) {
    // Includes WSH policy restrictions, COM failures or launch failures.
    // Never silently fall back to a visible PowerShell console.
    WScript.Quit(1);
  }
})();
