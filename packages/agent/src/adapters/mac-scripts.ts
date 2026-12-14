export const macRunningTerminals = `
use framework "AppKit"
use scripting additions
set bundleIDs to {}
repeat with bundleID in {"com.googlecode.iterm2", "com.apple.Terminal"}
  set runningApps to current application's NSRunningApplication's runningApplicationsWithBundleIdentifier:(contents of bundleID)
  if (runningApps's |count|()) > 0 then set end of bundleIDs to contents of bundleID
end repeat
set AppleScript's text item delimiters to linefeed
return bundleIDs as text
`;

export const macItermTtys = `
set terminalDevices to {}
tell application id "com.googlecode.iterm2"
  repeat with terminalWindow in windows
    repeat with terminalTab in tabs of terminalWindow
      repeat with terminalSession in sessions of terminalTab
        set end of terminalDevices to tty of terminalSession
      end repeat
    end repeat
  end repeat
end tell
set AppleScript's text item delimiters to linefeed
return terminalDevices as text
`;

export const macTerminalTtys = `
set terminalDevices to {}
tell application id "com.apple.Terminal"
  repeat with terminalWindow in windows
    repeat with terminalTab in tabs of terminalWindow
      set end of terminalDevices to tty of terminalTab
    end repeat
  end repeat
end tell
set AppleScript's text item delimiters to linefeed
return terminalDevices as text
`;

export const macPreferredTerminal = `
use framework "AppKit"
use scripting additions
set workspace to current application's NSWorkspace's sharedWorkspace()
if (workspace's URLForApplicationWithBundleIdentifier:"com.googlecode.iterm2") is missing value then return "terminal"
return "iterm2"
`;

export const macRestoreIterm = `
on run argv
  set cdCommand to "cd -- " & quoted form of (item 1 of argv)
  tell application id "com.googlecode.iterm2"
    if (count of windows) = 0 then
      set terminalWindow to (create window with default profile command "/bin/zsh -l")
      set terminalSession to current session of terminalWindow
    else
      tell current window to set terminalTab to (create tab with default profile command "/bin/zsh -l")
      set terminalSession to current session of terminalTab
    end if
    tell terminalSession to write text cdCommand
    activate
  end tell
end run
`;

export const macRestoreTerminal = `
on run argv
  set cdCommand to "cd -- " & quoted form of (item 1 of argv)
  set existingTTYs to {}
  tell application id "com.apple.Terminal"
    activate
    if (count of windows) = 0 then
      do script cdCommand
      return
    end if
    set originalWindowID to id of front window
    repeat with terminalTab in tabs of front window
      set end of existingTTYs to tty of terminalTab
    end repeat
  end tell

  tell application id "com.apple.systemevents"
    tell application process "Terminal"
      repeat 10 times
        if frontmost then exit repeat
        delay 0.05
      end repeat
      if not frontmost then error "Terminal did not activate"
      keystroke "t" using command down
    end tell
  end tell

  repeat 30 times
    tell application id "com.apple.Terminal"
      if exists (window id originalWindowID) then
        set originalWindow to window id originalWindowID
        if (count of tabs of originalWindow) = (count of existingTTYs) + 1 then
          set newTab to selected tab of originalWindow
          set newTTY to tty of newTab
          if newTTY is not "" and newTTY is not in existingTTYs then
            do script cdCommand in newTab
            return
          end if
        end if
      end if
    end tell
    delay 0.1
  end repeat
  error "Terminal did not create a new tab"
end run
`;
