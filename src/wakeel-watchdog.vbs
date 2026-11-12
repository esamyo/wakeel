' Wakeel - hidden startup launcher for wakeel-watchdog.mjs (v1.5.0).
' Place a copy of this file in the user's Startup folder. It opens no window,
' waits for nothing, and the Node process exits on its own.
'
' If this launcher is not stored next to wakeel-watchdog.mjs, set WAKEEL_SRC
' to the full path of the repository's src folder before running it.
Option Explicit
Dim fso, shell, base, nodeExe, command
Set fso = CreateObject("Scripting.FileSystemObject")
Set shell = CreateObject("WScript.Shell")
base = fso.GetParentFolderName(WScript.ScriptFullName)
If Not fso.FileExists(base & "\wakeel-watchdog.mjs") Then
  base = shell.ExpandEnvironmentStrings("%WAKEEL_SRC%")
End If
If Not fso.FileExists(base & "\wakeel-watchdog.mjs") Then
  WScript.Quit 1
End If
nodeExe = shell.ExpandEnvironmentStrings("%ProgramFiles%") & "\nodejs\node.exe"
If Not fso.FileExists(nodeExe) Then
  nodeExe = "node.exe"
End If
command = """" & nodeExe & """ """ & base & "\wakeel-watchdog.mjs"""
shell.Run command, 0, False
