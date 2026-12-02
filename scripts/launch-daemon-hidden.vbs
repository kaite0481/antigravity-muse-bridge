Option Explicit
Dim shell, fso, scriptDir, rootDir, nodeExe, progFiles, serverScript, cmd
Set shell = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")

scriptDir = fso.GetParentFolderName(WScript.ScriptFullName)
rootDir = fso.GetParentFolderName(scriptDir)
progFiles = shell.ExpandEnvironmentStrings("%ProgramFiles%")

If fso.FileExists(progFiles & "\nodejs\node.exe") Then
    nodeExe = progFiles & "\nodejs\node.exe"
ElseIf fso.FileExists("C:\Program Files\nodejs\node.exe") Then
    nodeExe = "C:\Program Files\nodejs\node.exe"
Else
    nodeExe = "node.exe"
End If

serverScript = rootDir & "\daemon\server.mjs"
shell.CurrentDirectory = rootDir
cmd = """" & nodeExe & """ """ & serverScript & """"

' Window style 0 = hidden (no console window); WaitOnReturn = True
Dim exitCode
exitCode = shell.Run(cmd, 0, True)
WScript.Quit exitCode
