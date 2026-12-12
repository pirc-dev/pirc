// On an iPhone or the simulator: a clipboard holding an image and no text,
// and Paste sent to the text box being typed in, as the keyboard's "Paste
// from Screenshots" sends it. Flutter's text box pastes only text, so the
// app's iOS side (pirc_platform's Clipboard.swift) takes such a paste and
// sends the images to Dart. Fails when a Flutter upgrade renames or changes
// the text box that side wraps.
//
//   flutter test integration_test/paste_test.dart -d <simulator>
import 'dart:async';
import 'dart:io';

import 'package:flutter/cupertino.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:integration_test/integration_test.dart';
import 'package:pirc/ui/images.dart';

// A 1x1 PNG.
final png = Uint8List.fromList([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52, //
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
  0x89, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9c, 0x63, 0xf8, 0xcf, 0xc0, 0xf0,
  0x1f, 0x00, 0x05, 0x00, 0x01, 0xff, 0x89, 0x99, 0x3d, 0x1d, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45,
  0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
]);

void main() {
  IntegrationTestWidgetsFlutterBinding.ensureInitialized();

  testWidgets('an image pasted into a text box reaches the app', (tester) async {
    if (!Platform.isIOS) return markTestSkipped('iOS only');
    listenToClipboard();
    final pasted = Completer<List<Uint8List>>();
    final sub = clipboardPasted.stream.listen(pasted.complete);
    addTearDown(sub.cancel);
    final focus = FocusNode();
    await tester.pumpWidget(CupertinoApp(home: CupertinoPageScaffold(child: Center(child: CupertinoTextField(focusNode: focus, autofocus: true)))));
    await tester.pumpAndSettle();
    expect(focus.hasFocus, isTrue);

    final handled = await clipboardChannel.invokeMethod<bool>('pasteForTest', png);
    expect(handled, isTrue, reason: 'a text box took the paste');
    final images = await pasted.future.timeout(const Duration(seconds: 5));
    expect(images.single, png);
  });
}
