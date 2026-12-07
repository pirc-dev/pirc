// Time in the background for a join, for lib/app/awake.dart over
// 'dev.pirc.app/awake': while a join is open, the app the person has just
// left (to paste its code into the account's phone app, on the same
// phone) keeps running for as long as iOS gives, so that it can answer the
// join's steps.
import Flutter
import UIKit

final class Awake {
  static func register(with messenger: FlutterBinaryMessenger) {
    var task = UIBackgroundTaskIdentifier.invalid
    func end() {
      guard task != .invalid else { return }
      UIApplication.shared.endBackgroundTask(task)
      task = .invalid
    }
    let channel = FlutterMethodChannel(name: "dev.pirc.app/awake", binaryMessenger: messenger)
    channel.setMethodCallHandler { call, result in
      switch call.method {
      case "begin":
        end()
        task = UIApplication.shared.beginBackgroundTask(withName: "join") { end() }
        result(nil)
      case "end":
        end()
        result(nil)
      default:
        result(FlutterMethodNotImplemented)
      }
    }
  }
}
