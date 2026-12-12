// The clipboard over 'dev.pirc.app/clipboard': copying a secret, for
// lib/ui/invite.dart's copySecret, kept on this phone only (not Handoff's
// universal clipboard) and gone from the clipboard when it expires; and
// images for a message, for lib/ui/images.dart: whether it holds any, asked
// without reading them, so without the paste prompt; the images, each in its
// own encoding where it has one of pi's, else as a PNG; 'changed' told as
// the clipboard changes; and 'paste' with the images, when a text box is
// asked to paste a clipboard of images and no text (the keyboard's "Paste
// from Screenshots", the edit menu's Paste), which Flutter's text box drops.
import Flutter
import UIKit
import UniformTypeIdentifiers

enum Clipboard {
  // pi's kinds, as they come on the clipboard.
  static let kinds = [UTType.png, UTType.jpeg, UTType.gif, UTType.webP].map(\.identifier)

  static func register(with messenger: FlutterBinaryMessenger) {
    let channel = FlutterMethodChannel(name: "dev.pirc.app/clipboard", binaryMessenger: messenger)
    Clipboard.channel = channel
    takeImagePastes()
    NotificationCenter.default.addObserver(forName: UIPasteboard.changedNotification, object: nil, queue: .main) { _ in
      channel.invokeMethod("changed", arguments: nil)
    }
    channel.setMethodCallHandler { call, result in
      switch call.method {
      case "copySecret":
        guard let args = call.arguments as? [String: Any], let text = args["text"] as? String else {
          return result(FlutterError(code: "args", message: "no text", details: nil))
        }
        var options: [UIPasteboard.OptionsKey: Any] = [.localOnly: true]
        if let ms = args["expiresAt"] as? Int64 ?? (args["expiresAt"] as? Int).map(Int64.init) {
          options[.expirationDate] = Date(timeIntervalSince1970: TimeInterval(ms) / 1000)
        }
        UIPasteboard.general.setItems([[UTType.plainText.identifier: text]], options: options)
        result(nil)
      case "hasImages":
        result(UIPasteboard.general.hasImages)
      case "images":
        result(images().map { FlutterStandardTypedData(bytes: $0) })
      #if DEBUG
      // For integration_test/paste_test.dart: the image given on the
      // clipboard, then Paste sent to the text box being typed in, as the
      // keyboard sends it.
      case "pasteForTest":
        guard let data = (call.arguments as? FlutterStandardTypedData)?.data else {
          return result(FlutterError(code: "args", message: "no image", details: nil))
        }
        UIPasteboard.general.setItems([[UTType.png.identifier: data]])
        result(UIApplication.shared.sendAction(#selector(UIResponderStandardEditActions.paste(_:)), to: nil, from: nil, for: nil))
      #endif
      default:
        result(FlutterMethodNotImplemented)
      }
    }
  }

  static var channel: FlutterMethodChannel?
  static var taken = false

  // A clipboard of images and no text: Flutter's text box (the engine's
  // FlutterTextInputView) pastes only text, and says it cannot paste
  // anything else, so the keyboard's "Paste from Screenshots" puts the
  // picture on the clipboard and nothing happens. Its paste: and
  // canPerformAction:withSender: are wrapped: with images only, Paste is
  // offered, and pasting sends them to Dart, read here, inside the paste the
  // user asked for, so without the phone's paste prompt. Anything else goes
  // to Flutter's own. Without that class (an engine that renamed it), pasting
  // stays as Flutter has it; integration_test/paste_test.dart tells.
  static func takeImagePastes() {
    guard !taken, let box = NSClassFromString("FlutterTextInputView") else { return }
    taken = true
    let paste = #selector(UIResponderStandardEditActions.paste(_:))
    let can = #selector(UIResponder.canPerformAction(_:withSender:))
    let onlyImages = { UIPasteboard.general.hasImages && !UIPasteboard.general.hasStrings }

    if let m = class_getInstanceMethod(box, paste) {
      typealias Paste = @convention(c) (AnyObject, Selector, Any?) -> Void
      let flutter = unsafeBitCast(method_getImplementation(m), to: Paste.self)
      let ours: @convention(block) (AnyObject, Any?) -> Void = { this, sender in
        guard onlyImages() else { return flutter(this, paste, sender) }
        channel?.invokeMethod("paste", arguments: images().map { FlutterStandardTypedData(bytes: $0) })
      }
      wrap(box, m, imp_implementationWithBlock(ours))
    }
    if let m = class_getInstanceMethod(box, can) {
      typealias Can = @convention(c) (AnyObject, Selector, Selector, Any?) -> Bool
      let flutter = unsafeBitCast(method_getImplementation(m), to: Can.self)
      let ours: @convention(block) (AnyObject, Selector, Any?) -> Bool = { this, action, sender in
        action == paste && onlyImages() ? true : flutter(this, can, action, sender)
      }
      wrap(box, m, imp_implementationWithBlock(ours))
    }
  }

  // The class's own method replaced; one it inherits is given its own, so
  // the superclass's is left as it is.
  static func wrap(_ box: AnyClass, _ m: Method, _ imp: IMP) {
    if !class_addMethod(box, method_getName(m), imp, method_getTypeEncoding(m)) {
      method_setImplementation(m, imp)
    }
  }

  static func images() -> [Data] {
    let board = UIPasteboard.general
    var found: [Data] = []
    for (i, types) in (board.types(forItemSet: nil) ?? []).enumerated() {
      let one = IndexSet(integer: i)
      // As it was copied, where it is one of pi's kinds: the bytes, not a
      // picture drawn again.
      if let kind = kinds.first(where: types.contains), let data = board.data(forPasteboardType: kind, inItemSet: one)?.first {
        found.append(data)
        continue
      }
      // Any other image the phone can draw (a HEIC, a TIFF): as a JPEG, or a
      // PNG when it may be transparent; made to fit in lib/ui/images.dart.
      if let kind = types.first(where: { UTType($0)?.conforms(to: .image) == true }),
        let data = board.data(forPasteboardType: kind, inItemSet: one)?.first,
        let image = UIImage(data: data)
      {
        let alpha = image.cgImage.map { ![.none, .noneSkipFirst, .noneSkipLast].contains($0.alphaInfo) } ?? true
        if let encoded = alpha ? image.pngData() : image.jpegData(compressionQuality: 0.85) {
          found.append(encoded)
        }
      }
    }
    return found
  }
}
