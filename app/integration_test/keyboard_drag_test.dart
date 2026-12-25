// On an iPhone or the simulator, with its on-screen keyboard: a finger
// dragging the screen down into the keyboard takes it down, and let go moving
// down it goes and the text box lets go; dragged back up, it stays. The
// keyboard is moved by Flutter's iOS engine, which keyboard_drag.dart tells
// where the finger is; fails when a Flutter upgrade drops or renames that.
//
//   flutter test integration_test/keyboard_drag_test.dart -d <simulator>
//
// The simulator shows its keyboard only with no hardware keyboard connected
// (I/O > Keyboard > Connect Hardware Keyboard off).
import 'dart:io';

import 'package:flutter/cupertino.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:integration_test/integration_test.dart';
import 'package:pirc/ui/keyboard_drag.dart';

void main() {
  IntegrationTestWidgetsFlutterBinding.ensureInitialized();

  Future<(FocusNode, double Function())> open(WidgetTester tester) async {
    final focus = FocusNode();
    await tester.pumpWidget(CupertinoApp(
      home: KeyboardDrag(
        child: CupertinoPageScaffold(
          child: Builder(builder: (context) {
            return Column(children: [
              Expanded(
                child: ListView(
                  keyboardDismissBehavior: dragDismisses,
                  children: [for (var i = 0; i < 40; i++) SizedBox(height: 60, child: Center(child: Text('Message $i')))],
                ),
              ),
              SafeArea(top: false, child: CupertinoTextField(focusNode: focus, autofocus: true, maxLines: 4, minLines: 1)),
            ]);
          }),
        ),
      ),
    ));
    // The room under the screen: the keyboard, or its picture while held.
    double keyboard() => MediaQuery.viewInsetsOf(tester.element(find.byType(CupertinoPageScaffold))).bottom;
    for (var i = 0; i < 50 && keyboard() == 0; i++) {
      await Future<void>.delayed(const Duration(milliseconds: 100));
      await tester.pump();
    }
    await Future<void>.delayed(const Duration(seconds: 1));
    await tester.pump();
    return (focus, keyboard);
  }

  // A finger from [from] through each of [ys] in turn, as slowly as a person.
  Future<void> drag(WidgetTester tester, Offset from, List<double> ys) async {
    final g = await tester.startGesture(from);
    for (final y in ys) {
      await g.moveTo(Offset(from.dx, y));
      await Future<void>.delayed(const Duration(milliseconds: 16));
      await tester.pump();
    }
    await g.up();
    for (var i = 0; i < 40; i++) {
      await Future<void>.delayed(const Duration(milliseconds: 50));
      await tester.pump();
    }
  }

  testWidgets('dragged down into the keyboard and let go moving down, the keyboard goes', (tester) async {
    if (!Platform.isIOS) return markTestSkipped('iOS only');
    final (focus, keyboard) = await open(tester);
    expect(focus.hasFocus, isTrue);
    final up = keyboard();
    expect(up, greaterThan(100), reason: 'the on-screen keyboard is up');
    final height = tester.view.physicalSize.height / tester.view.devicePixelRatio;
    await drag(tester, const Offset(200, 150), [for (var y = 160.0; y < height - 10; y += 12) y]);
    expect(focus.hasFocus, isFalse);
    expect(keyboard(), 0);
  });

  testWidgets('dragged into the keyboard and back up, it stays', (tester) async {
    if (!Platform.isIOS) return markTestSkipped('iOS only');
    final (focus, keyboard) = await open(tester);
    final up = keyboard();
    final height = tester.view.physicalSize.height / tester.view.devicePixelRatio;
    final into = height - up + 120;
    await drag(tester, const Offset(200, 150), [for (var y = 160.0; y < into; y += 12) y, for (var y = into; y > 200; y -= 12) y]);
    expect(focus.hasFocus, isTrue);
    expect(keyboard(), closeTo(up, 1));
  });
}
