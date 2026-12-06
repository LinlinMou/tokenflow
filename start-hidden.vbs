Option Explicit

' TokenFlow - start the server without a console window.
' Logs are appended to data\tokenflow.log.

Dim fso, shell, projectDir, dataDir, logPath, serverPath, command, exitCode

Set fso = CreateObject("Scripting.FileSystemObject")
Set shell = CreateObject("WScript.Shell")

projectDir = fso.GetParentFolderName(WScript.ScriptFullName)
dataDir = fso.BuildPath(projectDir, "data")
logPath = fso.BuildPath(dataDir, "tokenflow.log")
serverPath = fso.BuildPath(projectDir, "src\server.js")

If Not fso.FileExists(serverPath) Then
    MsgBox "TokenFlow: src\server.js was not found." & vbCrLf & serverPath, 16, "TokenFlow"
    WScript.Quit 1
End If

If Not fso.FolderExists(dataDir) Then
    fso.CreateFolder(dataDir)
End If

' Make sure node.exe is available in this user's PATH before starting hidden.
exitCode = shell.Run("cmd /c where node >nul 2>&1", 0, True)
If exitCode <> 0 Then
    MsgBox "TokenFlow: Node.js 24 or newer was not found in PATH.", 16, "TokenFlow"
    WScript.Quit 1
End If

shell.CurrentDirectory = projectDir
command = "cmd /c node src/server.js >> """ & logPath & """ 2>&1"
shell.Run command, 0, False
