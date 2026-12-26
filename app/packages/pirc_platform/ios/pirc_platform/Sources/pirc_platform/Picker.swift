// Files the person picks with the document picker, for lib/ui/files.dart
// over the channel 'dev.pirc.app/pick': each as its name, type, size and
// the path of a copy in the app's caches (pirc-uploads/<random>/<name>),
// which the app reads as it sends and removes once sent. One over the
// call's max, or that cannot be copied, comes without a path.
//
// 'thumbnail' makes a video's picture: a JPEG of its frame at about 1 s,
// at most 400 pixels a side, beside the video, whose path it answers; or
// null when it cannot.
import AVFoundation
import Flutter
import UIKit
import UniformTypeIdentifiers

final class Picker: NSObject, UIDocumentPickerDelegate {
  private var pending: FlutterResult?
  private var max = Int.max

  static func register(with messenger: FlutterBinaryMessenger) -> Picker {
    let picker = Picker()
    let channel = FlutterMethodChannel(name: "dev.pirc.app/pick", binaryMessenger: messenger)
    channel.setMethodCallHandler { call, result in
      if call.method == "thumbnail" {
        let path = (call.arguments as? [String: Any])?["path"] as? String ?? ""
        DispatchQueue.global(qos: .userInitiated).async {
          let made = Picker.thumbnail(path)
          DispatchQueue.main.async { result(made) }
        }
        return
      }
      guard call.method == "files" else { return result(FlutterMethodNotImplemented) }
      picker.pick(max: (call.arguments as? [String: Any])?["max"] as? Int ?? Int.max, result)
    }
    return picker
  }

  private func pick(max: Int, _ result: @escaping FlutterResult) {
    guard pending == nil, let top = Picker.top() else {
      return result(FlutterError(code: "busy", message: "the picker cannot show now", details: nil))
    }
    pending = result
    self.max = max
    let vc = UIDocumentPickerViewController(forOpeningContentTypes: [.item], asCopy: true)
    vc.allowsMultipleSelection = true
    vc.delegate = self
    top.present(vc, animated: true)
  }

  static func thumbnail(_ path: String) -> String? {
    let url = URL(fileURLWithPath: path)
    let gen = AVAssetImageGenerator(asset: AVURLAsset(url: url))
    gen.appliesPreferredTrackTransform = true
    gen.maximumSize = CGSize(width: 400, height: 400)
    let at = CMTime(seconds: 1, preferredTimescale: 600)
    guard let frame = (try? gen.copyCGImage(at: at, actualTime: nil)) ?? (try? gen.copyCGImage(at: .zero, actualTime: nil)),
      let jpeg = UIImage(cgImage: frame).jpegData(compressionQuality: 0.7) else { return nil }
    let out = url.deletingLastPathComponent().appendingPathComponent(".preview-\(UUID().uuidString).jpg")
    return (try? jpeg.write(to: out)) == nil ? nil : out.path
  }

  private static func top() -> UIViewController? {
    let scenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
    let scene = scenes.first { $0.activationState == .foregroundActive } ?? scenes.first
    var vc = scene?.windows.first { $0.isKeyWindow }?.rootViewController ?? scene?.windows.first?.rootViewController
    while let shown = vc?.presentedViewController { vc = shown }
    return vc
  }

  func documentPicker(_ controller: UIDocumentPickerViewController, didPickDocumentsAt urls: [URL]) {
    let result = pending
    let max = self.max
    pending = nil
    DispatchQueue.global(qos: .userInitiated).async {
      let fm = FileManager.default
      let caches = fm.urls(for: .cachesDirectory, in: .userDomainMask)[0].appendingPathComponent("pirc-uploads")
      var files: [[String: Any]] = []
      for url in urls {
        let mime = UTType(filenameExtension: url.pathExtension)?.preferredMIMEType ?? "application/octet-stream"
        let size = (try? url.resourceValues(forKeys: [.fileSizeKey]).fileSize) ?? 0
        var file: [String: Any] = ["name": url.lastPathComponent, "mimeType": mime, "size": size]
        if size > max {
          try? fm.removeItem(at: url)
          files.append(file)
          continue
        }
        let dir = caches.appendingPathComponent(UUID().uuidString)
        let copy = dir.appendingPathComponent(url.lastPathComponent)
        do {
          try fm.createDirectory(at: dir, withIntermediateDirectories: true)
          try fm.moveItem(at: url, to: copy)
          file["size"] = (try? copy.resourceValues(forKeys: [.fileSizeKey]).fileSize) ?? 0
          file["path"] = copy.path
        } catch {
          try? fm.removeItem(at: url)
        }
        files.append(file)
      }
      DispatchQueue.main.async { result?(files) }
    }
  }

  func documentPickerWasCancelled(_ controller: UIDocumentPickerViewController) {
    pending?([])
    pending = nil
  }
}
