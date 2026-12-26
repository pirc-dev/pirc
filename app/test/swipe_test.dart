import 'package:flutter/cupertino.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:pirc/core/names.dart';
import 'package:pirc/ui/sessions_screen.dart';
import 'package:pirc/ui/swipe.dart';

import 'screens_test.dart' show fixture, frame, phone;

void main() {
  test('the dots: one a session up to seven, then seven with the place among them', () {
    expect(dotsOf(3, 1), (count: 3, lit: 1));
    expect(dotsOf(13, 0), (count: 7, lit: 0));
    expect(dotsOf(13, 12), (count: 7, lit: 6));
    expect(dotsOf(13, 6), (count: 7, lit: 3));
  });

  test('a swipe goes on past a third of the width, or flicked that way', () {
    expect(swipeCommits(-140, 0, 390), isTrue);
    expect(swipeCommits(-100, -100, 390), isFalse);
    expect(swipeCommits(-60, -900, 390), isTrue);
    expect(swipeCommits(60, -900, 390), isFalse);
    expect(swipeCommits(-20, -2000, 390), isFalse);
  });

  testWidgets("the list keeps its groups' order as drawn, for the swipe", (tester) async {
    await phone(tester);
    final model = await fixture(tester);
    await tester.pumpWidget(frame(SessionsScreen(model: model, open: (_) {}, settings: () {})));
    await tester.pump();
    final ids = {for (final s in model.sessions) s.id};
    expect(listGroups, isNotEmpty);
    expect(listGroups.expand((g) => g).every(ids.contains), isTrue);
    // Each group as its card shows it, top to bottom.
    for (final g in listGroups.where((g) => g.length > 1)) {
      final tops = [for (final id in g) tester.getTopLeft(find.text(title(model.session(id)!)).first).dy];
      expect(tops, [...tops]..sort());
    }
    listGroups = const [];
  });

  group('a sideways swipe in a chat', () {
    late List<String> shown;
    late int backs;
    Widget pager({Widget Function(String id)? chat}) => frame(ChatPager(
          first: 'b',
          chat: chat ?? (id) => Center(child: Text('chat $id')),
          session: (_) => null,
          shown: shown.add,
          back: () => backs++,
        ));
    setUp(() {
      listGroups = [
        ['x'],
        ['a', 'b', 'c'],
      ];
      shown = [];
      backs = 0;
    });
    tearDown(() => listGroups = const []);

    testWidgets('left goes to the next in its group, right to the one before', (tester) async {
      await tester.pumpWidget(pager());
      await tester.drag(find.text('chat b'), const Offset(-250, 0));
      await tester.pumpAndSettle();
      expect(find.text('chat c'), findsOneWidget);
      await tester.drag(find.text('chat c'), const Offset(-250, 0));
      await tester.pumpAndSettle();
      expect(find.text('chat c'), findsOneWidget, reason: 'the last has nothing after it');
      await tester.drag(find.text('chat c'), const Offset(250, 0));
      await tester.pumpAndSettle();
      await tester.drag(find.text('chat b'), const Offset(250, 0));
      await tester.pumpAndSettle();
      expect(find.text('chat a'), findsOneWidget);
      expect(shown, ['c', 'b', 'a']);
      expect(backs, 0);
    });

    testWidgets('the dots say where it is in its group, and only in a pager', (tester) async {
      await tester.pumpWidget(pager(chat: (id) => Column(children: [Text('chat $id'), const GroupDots()])));
      expect(find.bySemanticsLabel('2 of 3 in this group'), findsOneWidget);
      await tester.pumpWidget(frame(const GroupDots()));
      expect(find.bySemanticsLabel(RegExp('in this group')), findsNothing);
    });

    testWidgets('right from the first goes back to the list; a short swipe stays', (tester) async {
      listGroups = [
        ['b', 'c'],
      ];
      await tester.pumpWidget(pager());
      await tester.drag(find.text('chat b'), const Offset(-60, 0));
      await tester.pumpAndSettle();
      expect(find.text('chat b'), findsOneWidget);
      await tester.drag(find.text('chat b'), const Offset(250, 0));
      await tester.pumpAndSettle();
      expect(backs, 1);
    });

    testWidgets('a swipe that starts on what scrolls sideways scrolls it', (tester) async {
      await tester.pumpWidget(pager(
        chat: (id) => Column(children: [
          Text('chat $id'),
          SizedBox(height: 80, child: SingleChildScrollView(scrollDirection: Axis.horizontal, child: SizedBox(width: 1200, child: Text('wide $id')))),
        ]),
      ));
      await tester.drag(find.text('wide b'), const Offset(-250, 0));
      await tester.pumpAndSettle();
      expect(find.text('chat b'), findsOneWidget);
      expect(shown, isEmpty);
    });
  });
}
