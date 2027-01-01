import 'package:flutter/cupertino.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:pirc/core/view.dart';
import 'package:pirc/ui/actions.dart';
import 'package:pirc/ui/look.dart';

Json choice(String provider, String id, String name) => {'model': {'provider': provider, 'id': id, 'name': name}, 'reasoning': false, 'images': false, 'contextWindow': 0};

final models = [
  choice('deepinfra', 'deepseek-ai/DeepSeek-V4.1-Flash-1214', 'DeepSeek 4.1 Flash 1214'),
  choice('fireworks', 'accounts/fireworks/models/deepseek-v4p1-flash-1214', 'DeepSeek 4.1 Flash 1214'),
  choice('fireworks', 'accounts/fireworks/models/kimi-k3', 'Kimi K3'),
  choice('fireworks', 'accounts/fireworks/routers/kimi-k3-fast', 'Kimi K3 Fast'),
  choice('openrouter', 'deepseek/deepseek-v4.1-flash-1214', 'DeepSeek 4.1 Flash 1214'),
];

Future<void> open(WidgetTester tester) async {
  await tester.pumpWidget(MediaQuery(
    data: const MediaQueryData(size: Size(390, 844)),
    child: LookScope(look: Look.light, child: CupertinoApp(home: ModelPicker(models: models, current: null))),
  ));
  await tester.pumpAndSettle();
}

// The rows' second lines: the provider, if shown, and the ID.
List<String> lines(WidgetTester tester) => [
  for (final w in tester.widgetList<RichText>(find.byType(RichText)))
    if (w.text.toPlainText().contains('/')) w.text.toPlainText(),
];

void main() {
  testWidgets("the model picker's providers show one provider's models and count a search's matches with each; a row shows the ID after what all its provider's IDs start with", (tester) async {
    await open(tester);
    expect(find.bySemanticsLabel('All, 5'), findsOneWidget);
    expect(find.bySemanticsLabel('fireworks, 3'), findsOneWidget);
    expect(lines(tester), contains('fireworks · …/models/kimi-k3'), reason: 'after accounts/fireworks/');
    expect(lines(tester), contains('deepinfra · deepseek-ai/DeepSeek-V4.1-Flash-1214'), reason: "a provider's only model, whole");

    await tester.tap(find.bySemanticsLabel('fireworks, 3'));
    await tester.pumpAndSettle();
    expect(find.text('Search 3 fireworks models'), findsOneWidget);
    expect(find.text('Kimi K3'), findsOneWidget);
    expect(find.textContaining('openrouter', findRichText: true), findsOneWidget, reason: 'its button alone');
    expect(lines(tester), contains('…/routers/kimi-k3-fast'), reason: 'a row under one provider does not name it again');

    await tester.enterText(find.byType(CupertinoTextField), 'kimi');
    await tester.pumpAndSettle();
    expect(find.bySemanticsLabel('All, 2'), findsOneWidget);
    expect(find.bySemanticsLabel('deepinfra, 0'), findsOneWidget);

    // Tapped again, every provider's matches.
    await tester.tap(find.bySemanticsLabel('fireworks, 2'));
    await tester.enterText(find.byType(CupertinoTextField), 'deepseek');
    await tester.pumpAndSettle();
    expect(find.text('DeepSeek 4.1 Flash 1214'), findsNWidgets(3));
  });
}
