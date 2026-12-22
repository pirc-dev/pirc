// The system's own request for a rating, for lib/app/rating.dart over
// 'dev.pirc.app/review': StoreKit decides whether it shows (at most three
// times a year; in TestFlight, never).
import Flutter
import StoreKit
import UIKit

enum Review {
  static func register(with messenger: FlutterBinaryMessenger) {
    let channel = FlutterMethodChannel(name: "dev.pirc.app/review", binaryMessenger: messenger)
    channel.setMethodCallHandler { call, result in
      guard call.method == "request" else { return result(FlutterMethodNotImplemented) }
      guard let scene = UIApplication.shared.connectedScenes.first(where: { $0.activationState == .foregroundActive }) as? UIWindowScene else { return result(false) }
      if #available(iOS 16.0, *) {
        AppStore.requestReview(in: scene)
      } else {
        SKStoreReviewController.requestReview(in: scene)
      }
      result(true)
    }
  }
}
