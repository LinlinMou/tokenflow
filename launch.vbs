Option Explicit

' TokenFlow desktop launcher:
' - if the local dashboard is already healthy, just open it
' - otherwise start start-hidden.vbs, wait for health, then open the dashboard
' Keep this file ASCII-only so Windows Script Host reads it reliably.

Dim shell, fso, projectDir, starter, url, running, i, wscriptPath

Set shell = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")

projectDir = fso.GetParentFolderName(WScript.ScriptFullName)
starter = fso.BuildPath(projectDir, "start-hidden.vbs")
url = "http://localhost:8788/"

running = CheckHealth()

If Not running Then
    If Not fso.FileExists(starter) Then
        MsgBox "TokenFlow starter was not found:" & vbCrLf & starter, 16, "TokenFlow"
        WScript.Quit 1
    End If

    shell.CurrentDirectory = projectDir
    wscriptPath = fso.BuildPath(shell.ExpandEnvironmentStrings("%SystemRoot%"), "System32\wscript.exe")
    shell.Run """" & wscriptPath & """ //B //Nologo """ & starter & """", 0, False

    For i = 1 To 30
        WScript.Sleep 250
        running = CheckHealth()
        If running Then Exit For
    Next
End If

If running Then
    shell.Run url, 1, False
Else
    MsgBox "TokenFlow did not start." & vbCrLf & vbCrLf & _
        "Run start.cmd to see the error, then check data\tokenflow.log.", 16, "TokenFlow"
    WScript.Quit 1
End If

Function CheckHealth()
    Dim req
    CheckHealth = False

    On Error Resume Next
    Set req = CreateObject("WinHttp.WinHttpRequest.5.1")
    If Err.Number <> 0 Then
        Err.Clear
        Exit Function
    End If

    req.SetTimeouts 600, 600, 600, 900
    req.Open "GET", "http://127.0.0.1:8788/api/health", False
    req.Send

    If Err.Number = 0 Then
        If req.Status = 200 Then CheckHealth = True
    End If

    Err.Clear
    On Error GoTo 0
End Function
