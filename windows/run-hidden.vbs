' Pokrece ipad-hls.exe bez prozora i ponovo ga dize ako padne.
' Log ide u server.log (stari se cuva kao server.old.log kad predje 5 MB).
Set sh = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")
dir = fso.GetParentFolderName(WScript.ScriptFullName)
sh.CurrentDirectory = dir
logFile = dir & "\server.log"

Do
  If fso.FileExists(logFile) Then
    If fso.GetFile(logFile).Size > 5000000 Then
      If fso.FileExists(dir & "\server.old.log") Then fso.DeleteFile dir & "\server.old.log"
      fso.MoveFile logFile, dir & "\server.old.log"
    End If
  End If
  sh.Run "cmd /c """"" & dir & "\ipad-hls.exe"" >> """ & logFile & """ 2>&1""", 0, True
  WScript.Sleep 5000
Loop
