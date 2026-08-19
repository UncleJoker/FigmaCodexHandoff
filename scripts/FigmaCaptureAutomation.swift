// Launches only the imported Figma collector from the Development plugin menu.
import AppKit
import Foundation
import Security

enum FigmaCaptureAutomation {
  private static let keychainService = "com.kclios.figma-codex-handoff"

  // Reads the login secret inside the signed automation app so credentials are
  // never passed through command arguments, environment variables, or logs.
  private static func keychainSecret(account: String) -> String? {
    let query: [String: Any] = [
      kSecClass as String: kSecClassGenericPassword,
      kSecAttrService as String: keychainService,
      kSecAttrAccount as String: account,
      kSecReturnData as String: true,
      kSecMatchLimit as String: kSecMatchLimitOne,
    ]
    var item: CFTypeRef?
    guard SecItemCopyMatching(query as CFDictionary, &item) == errSecSuccess,
          let secretData = item as? Data else { return nil }
    return String(data: secretData, encoding: .utf8)?.trimmingCharacters(in: .whitespacesAndNewlines)
  }

  private static func escapedAppleScriptString(_ value: String) -> String {
    value.replacingOccurrences(of: "\\", with: "\\\\").replacingOccurrences(of: "\"", with: "\\\"")
  }

  private static func automationScript(pluginName: String, fileName: String, manifestPath: String) -> String {
    let escapedPluginName = escapedAppleScriptString(pluginName)
    let escapedFileName = escapedAppleScriptString(fileName)
    let escapedManifestPath = escapedAppleScriptString(manifestPath)
    return """
    set targetPluginName to "\(escapedPluginName)"
    set targetFileName to "\(escapedFileName)"
    set targetManifestPath to "\(escapedManifestPath)"
    tell application "Figma" to activate
    delay 1
    tell application "System Events"
      tell process "Figma"
        set frontmost to true
        repeat with figmaWindow in windows
          if name of figmaWindow contains targetFileName then
            perform action "AXRaise" of figmaWindow
            delay 2
            exit repeat
          end if
        end repeat
        click menu bar item "Plugins" of menu bar 1
        delay 1
        if exists menu item "Development" of menu 1 of menu bar item "Plugins" of menu bar 1 then
          repeat with developmentMenuItem in menu items of menu 1 of menu item "Development" of menu 1 of menu bar item "Plugins" of menu bar 1
            try
              if (name of developmentMenuItem as text) is targetPluginName then
                click developmentMenuItem
                return "started"
              end if
            end try
          end repeat
        end if
        error "未找到可用的 Figma 开发插件：" & targetPluginName
      end tell
    end tell
    """
  }

  private static func menuDiagnosticsScript() -> String {
    """
    tell application "Figma" to activate
    delay 1
    tell application "System Events"
      tell process "Figma"
        set frontmost to true
        set diagnosticText to "windows="
        repeat with figmaWindow in windows
          try
            set diagnosticText to diagnosticText & "[" & (name of figmaWindow as text) & "]"
          end try
        end repeat
        set diagnosticText to diagnosticText & ";plugins="
        if exists menu bar item "Plugins" of menu bar 1 then
          click menu bar item "Plugins" of menu bar 1
          delay 1
          repeat with pluginMenuItem in menu items of menu 1 of menu bar item "Plugins" of menu bar 1
            try
              set diagnosticText to diagnosticText & "[" & (name of pluginMenuItem as text) & "]"
              if exists menu 1 of pluginMenuItem then
                set diagnosticText to diagnosticText & "{"
                repeat with nestedMenuItem in menu items of menu 1 of pluginMenuItem
                  try
                    set diagnosticText to diagnosticText & (name of nestedMenuItem as text) & "|"
                  end try
                end repeat
                set diagnosticText to diagnosticText & "}"
              end if
            end try
          end repeat
          key code 53
        else
          set diagnosticText to diagnosticText & "<missing>"
        end if
        return diagnosticText
      end tell
    end tell
    """
  }

  // Handles only known, non-destructive Figma states. Unknown dialogs are left
  // untouched and reported to the durable queue instead of being clicked blindly.
  private static func recoveryScript(loginEmail: String?, loginPassword: String?) -> String {
    let escapedEmail = escapedAppleScriptString(loginEmail ?? "")
    let escapedPassword = escapedAppleScriptString(loginPassword ?? "")
    return """
    set loginEmail to "\(escapedEmail)"
    set loginPassword to "\(escapedPassword)"
    tell application "Figma" to activate
    delay 1
    tell application "System Events"
      tell process "Figma"
        set frontmost to true
        if (count of windows) is 0 then return "action:reopen_required"
        set allElements to entire contents of front window
        set diagnosticText to ""
        repeat with currentElement in allElements
          try
            set currentRole to role of currentElement as text
            if currentRole is not "AXSecureTextField" then
              set diagnosticText to diagnosticText & " " & (name of currentElement as text)
              try
                set diagnosticText to diagnosticText & " " & (description of currentElement as text)
              end try
            end if
          end try
        end repeat

        if diagnosticText contains "Unavailable in view-only" or diagnosticText contains "View only" or diagnosticText contains "仅查看" then
          return "blocked:view_only"
        end if
        if diagnosticText contains "verification code" or diagnosticText contains "two-factor" or diagnosticText contains "验证码" or diagnosticText contains "CAPTCHA" then
          return "blocked:interactive_auth"
        end if

        set loginDetected to diagnosticText contains "Log in to Figma" or diagnosticText contains "Log in" or diagnosticText contains "Sign in" or diagnosticText contains "Password" or diagnosticText contains "登录 Figma" or diagnosticText contains "密码"
        if loginDetected then
          if loginEmail is "" or loginPassword is "" then return "blocked:missing_credentials"
          set emailWasFilled to false
          set passwordWasFilled to false
          repeat with currentElement in allElements
            try
              set currentRole to role of currentElement as text
              if currentRole is "AXTextField" and emailWasFilled is false then
                set value of currentElement to loginEmail
                set emailWasFilled to true
              else if currentRole is "AXSecureTextField" and passwordWasFilled is false then
                set value of currentElement to loginPassword
                set passwordWasFilled to true
              end if
            end try
          end repeat
          if passwordWasFilled then set emailWasFilled to true
          if emailWasFilled is false then return "blocked:login_form_unavailable"
          repeat with currentElement in allElements
            try
              if (role of currentElement as text) is "AXButton" then
                set buttonName to name of currentElement as text
                if buttonName is "Log in" or buttonName is "Continue" or buttonName is "Sign in" or buttonName is "登录" or buttonName is "继续" then
                  perform action "AXPress" of currentElement
                  return "action:login_submitted"
                end if
              end if
            end try
          end repeat
          return "blocked:login_submit_unavailable"
        end if

        set knownPopupDetected to diagnosticText contains "Unable to establish connection to Figma" or diagnosticText contains "Connection lost" or diagnosticText contains "Something went wrong" or diagnosticText contains "Update available" or diagnosticText contains "无法连接到 Figma" or diagnosticText contains "网络连接"
        if knownPopupDetected then
          repeat with currentElement in allElements
            try
              if (role of currentElement as text) is "AXButton" then
                set buttonName to name of currentElement as text
                if buttonName is "Not now" or buttonName is "Later" or buttonName is "Close" or buttonName is "Cancel" or buttonName is "Dismiss" or buttonName is "稍后" or buttonName is "关闭" or buttonName is "取消" then
                  perform action "AXPress" of currentElement
                  return "action:known_popup_dismissed"
                end if
              end if
            end try
          end repeat
          return "action:reopen_required"
        end if
        return "action:refresh_required"
      end tell
    end tell
    """
  }

  private static func refreshViewScript() -> String {
    """
    tell application "Figma" to activate
    delay 1
    tell application "System Events"
      tell process "Figma"
        set frontmost to true
        keystroke "r" using {command down}
        return "refreshed"
      end tell
    end tell
    """
  }

  // Uses Figma's documented Shift-D shortcut only after diagnostics explicitly
  // report a view-only editor state. Unknown dialogs are never clicked.
  private static func switchDevModeScript(fileName: String) -> String {
    let escapedFileName = escapedAppleScriptString(fileName)
    return """
    set targetFileName to "\(escapedFileName)"
    tell application "Figma" to activate
    delay 1
    tell application "System Events"
      tell process "Figma"
        set frontmost to true
        repeat with figmaWindow in windows
          if name of figmaWindow contains targetFileName then
            perform action "AXRaise" of figmaWindow
            exit repeat
          end if
        end repeat
        key code 53
        delay 1
        key code 2 using {shift down}
        delay 5
        return "dev_mode_toggle_requested"
      end tell
    end tell
    """
  }

  private static func forceImportScript(manifestPath: String) -> String {
    let escapedManifestPath = escapedAppleScriptString(manifestPath)
    return """
    set targetManifestPath to "\(escapedManifestPath)"
    tell application "Figma" to activate
    delay 1
    tell application "System Events"
      tell process "Figma"
        set frontmost to true
        click menu bar item "Plugins" of menu bar 1
        delay 1
        if not (exists menu item "Development" of menu 1 of menu bar item "Plugins" of menu bar 1) then
          error "Figma Development 菜单不可用"
        end if
        set importMenuItem to missing value
        repeat with developmentMenuItem in menu items of menu 1 of menu item "Development" of menu 1 of menu bar item "Plugins" of menu bar 1
          try
            if (name of developmentMenuItem as text) is "Import plugin from manifest..." then
              set importMenuItem to developmentMenuItem
              exit repeat
            end if
          end try
        end repeat
        if importMenuItem is missing value then error "未找到 Import plugin from manifest 菜单"
        click importMenuItem
        delay 2
        keystroke "g" using {command down, shift down}
        delay 1
        keystroke targetManifestPath
        delay 1
        key code 36
        delay 2
        key code 36
        delay 5
        return "imported"
      end tell
    end tell
    """
  }

  private static func hotReloadScript(fileName: String) -> String {
    let escapedFileName = escapedAppleScriptString(fileName)
    return """
    set targetFileName to "\(escapedFileName)"
    tell application "Figma" to activate
    delay 1
    tell application "System Events"
      tell process "Figma"
        set frontmost to true
        repeat with figmaWindow in windows
          if name of figmaWindow contains targetFileName then
            perform action "AXRaise" of figmaWindow
            delay 2
            exit repeat
          end if
        end repeat
        click menu bar item "Plugins" of menu bar 1
        delay 1
        if not (exists menu item "Development" of menu 1 of menu bar item "Plugins" of menu bar 1) then
          error "Figma Development 菜单不可用"
        end if
        repeat with developmentMenuItem in menu items of menu 1 of menu item "Development" of menu 1 of menu bar item "Plugins" of menu bar 1
          try
            if (name of developmentMenuItem as text) is "Hot reload plugin" then
              click developmentMenuItem
              delay 5
              return "reloaded"
            end if
          end try
        end repeat
        error "当前窗口没有可热重载的开发插件"
      end tell
    end tell
    """
  }

  private static func writeStatus(path: String?, ok: Bool, message: String) {
    guard let path, !path.isEmpty else { return }
    let payload: [String: Any] = ["ok": ok, "message": message]
    guard let encoded = try? JSONSerialization.data(withJSONObject: payload) else { return }
    try? encoded.write(to: URL(fileURLWithPath: path), options: .atomic)
  }

  static func run(pluginName: String, statusPath: String?, fileName: String, manifestPath: String) -> Int32 {
    let scriptSource: String
    if pluginName == "__diagnose__" {
      scriptSource = menuDiagnosticsScript()
    } else if pluginName == "__recover__" {
      scriptSource = recoveryScript(
        loginEmail: keychainSecret(account: "figma-login-email"),
        loginPassword: keychainSecret(account: "figma-login-password")
      )
    } else if pluginName == "__refresh_view__" {
      scriptSource = refreshViewScript()
    } else if pluginName == "__switch_dev_mode__" {
      scriptSource = switchDevModeScript(fileName: fileName)
    } else if pluginName == "__import__" {
      scriptSource = forceImportScript(manifestPath: manifestPath)
    } else if pluginName == "__reload__" {
      scriptSource = hotReloadScript(fileName: fileName)
    } else {
      scriptSource = automationScript(pluginName: pluginName, fileName: fileName, manifestPath: manifestPath)
    }
    guard let script = NSAppleScript(source: scriptSource) else {
      writeStatus(path: statusPath, ok: false, message: "无法创建 Figma 自动化脚本。")
      fputs("无法创建 Figma 自动化脚本。\n", stderr)
      return 1
    }
    var executionError: NSDictionary?
    let scriptOutput = script.executeAndReturnError(&executionError)
    if let executionError {
      let readableMessage = (executionError["NSAppleScriptErrorBriefMessage"] as? String)
        ?? (executionError["NSAppleScriptErrorMessage"] as? String)
        ?? "Figma 自动化操作失败"
      let errorNumber = executionError["NSAppleScriptErrorNumber"].map { String(describing: $0) }
      let statusMessage = errorNumber.map { "\(readableMessage)（AppleScript \($0)）" } ?? readableMessage
      writeStatus(path: statusPath, ok: false, message: statusMessage)
      fputs("Figma 插件启动失败：\(statusMessage)\n", stderr)
      return 1
    }
    let successMessage = pluginName == "__diagnose__" || pluginName == "__recover__"
      ? (scriptOutput.stringValue ?? "未返回菜单信息")
      : (pluginName == "__import__" ? "已重新导入采集插件"
        : (pluginName == "__reload__" ? "已热重载采集插件" : "已启动插件：\(pluginName)"))
    writeStatus(path: statusPath, ok: true, message: successMessage)
    return 0
  }
}

let pluginName = CommandLine.arguments.dropFirst().first ?? "Figma Codex 本机采集"
let statusPath = CommandLine.arguments.dropFirst(2).first
let fileName = CommandLine.arguments.dropFirst(3).first ?? ""
let manifestPath = CommandLine.arguments.dropFirst(4).first ?? ""
exit(FigmaCaptureAutomation.run(pluginName: pluginName, statusPath: statusPath, fileName: fileName, manifestPath: manifestPath))
