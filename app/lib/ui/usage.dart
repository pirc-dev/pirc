// A session's context and cost, as the web page's (web/page/src/usage.ts,
// Usage.tsx): in words, the context meter the list's rows show beside the
// cost, and the chat header's "61% context · $1.84", which a tap explains
// in a sheet, the meter with it, so that what the list's meter means can be
// learnt there too.
import 'dart:math' as math;

import 'package:flutter/cupertino.dart';

import '../core/results.dart';
import '../core/view.dart';
import 'look.dart';
import 'sheet.dart';

class Spend {
  const Spend({required this.cost, this.contextTokens, required this.contextWindow});
  Spend.of(SessionUsageView u) : this(cost: u.cost, contextTokens: u.contextTokens, contextWindow: u.contextWindow);

  final double cost;
  // Absent until a reply says.
  final int? contextTokens;
  // 0 when there is no model.
  final int contextWindow;

  // A stats request's answer; null when it has none.
  static Spend? fromStats(Outcome r) {
    final st = r.result;
    if (!r.ok || st?['kind'] != 'stats') return null;
    return Spend(cost: (st!['cost'] as num).toDouble(), contextTokens: st['contextTokens'] as int?, contextWindow: st['contextWindow'] as int);
  }

  // How full the context is, 0 to 100; null when not known.
  double? get pct {
    final tokens = contextTokens;
    return contextWindow > 0 && tokens != null ? tokens / contextWindow * 100 : null;
  }

  // "61%", or "<1%" for a little, which is not none.
  String? get pctText {
    final p = pct;
    if (p == null) return null;
    return p < 1 && contextTokens! > 0 ? '<1%' : '${p.round()}%';
  }

  String get costText => dollars(cost);

  // The header's: "61% context · $1.84", or the cost alone.
  String get text => [if (pctText != null) '$pctText context', costText].join(' · ');

  // Said, and the list's row: "Context 61% used · $1.84 so far".
  String get said {
    final context = contextWindow == 0
        ? 'Context unknown'
        : pctText == null
            ? 'Context unknown until the next reply'
            : 'Context $pctText used';
    return '$context · $costText so far';
  }
}

// "$1.84", "<$0.01".
String dollars(num cost) => cost > 0 && cost < 0.005 ? '<\$0.01' : '\$${cost.toStringAsFixed(2)}';

// Tokens, short: 950, 12k, 1.2M.
String tokensText(int n) {
  if (n < 1000) return '$n';
  if (n < 1000000) return '${(n / 1000).round()}k';
  return '${(n / 1000000).toStringAsFixed(n < 10000000 ? 1 : 0)}M'.replaceFirst('.0M', 'M');
}

// The context meter: grey, the working colour above 70% and the blocked
// colour above 90%; a little shows a sliver.
class ContextMeter extends StatelessWidget {
  const ContextMeter(this.usage, {super.key, this.width = 16});
  final Spend usage;
  final double width;

  @override
  Widget build(BuildContext context) {
    final look = Look.of(context);
    final pct = usage.pct;
    return ExcludeSemantics(child: Container(
      width: width,
      height: 4,
      clipBehavior: Clip.antiAlias,
      decoration: BoxDecoration(color: look.rule, borderRadius: BorderRadius.circular(2)),
      alignment: Alignment.centerLeft,
      child: pct == null
          ? null
          : FractionallySizedBox(
              widthFactor: math.min(100, math.max(pct, pct > 0 ? 8 : 0)) / 100,
              heightFactor: 1,
              child: ColoredBox(color: pct > 90 ? look.block : pct > 70 ? look.work : look.ink3),
            ),
    ));
  }
}

// The header's context and cost, which a tap explains.
class SpendButton extends StatelessWidget {
  const SpendButton(this.usage, {super.key, required this.style});
  final Spend usage;
  final TextStyle style;

  @override
  Widget build(BuildContext context) {
    return Semantics(
      button: true,
      label: '${usage.said}: what these mean',
      excludeSemantics: true,
      onTap: () => showUsage(context, usage),
      child: GestureDetector(
        behavior: HitTestBehavior.opaque,
        onTap: () => showUsage(context, usage),
        // A taller target than the line, which moves nothing.
        child: Padding(padding: const EdgeInsets.symmetric(vertical: 4), child: Text(usage.text, style: style.copyWith(fontFeatures: const [FontFeature.tabularFigures()]))),
      ),
    );
  }
}

Future<void> showUsage(BuildContext context, Spend u) => showSheet<void>(context, (context) {
      final look = Look.of(context);
      final body = look.text(size: TextSize.callout, height: 1.5, color: look.ink2);
      final head = look.text(size: TextSize.callout, weight: FontWeight.w600).copyWith(fontFeatures: const [FontFeature.tabularFigures()]);
      final tokens = u.contextTokens;
      final context0 = u.contextWindow == 0
          ? "How much of the model's context this conversation fills; there is no model to say."
          : tokens == null
              ? "How much of the model's context this conversation fills. It is known after pi's next reply."
              : "This conversation fills ${tokensText(tokens)} of the model's ${tokensText(u.contextWindow)} tokens of context, all of which the model reads each turn.";
      return Sheet(title: 'Context and cost', done: 'Done', children: [
        Padding(
          padding: EdgeInsets.fromLTRB(20, 0, 20, math.max(20, MediaQuery.paddingOf(context).bottom)),
          child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, spacing: 20, children: [
            Column(crossAxisAlignment: CrossAxisAlignment.stretch, spacing: 6, children: [
              Row(spacing: 8, children: [
                Expanded(child: Text('Context', style: head)),
                if (u.pctText != null) ContextMeter(u, width: 40),
                Text(u.pctText != null ? '${u.pctText} used' : 'Not known yet', style: head),
              ]),
              Text('$context0 When it is nearly full, pi compacts it: it sums up the earlier part to make room.', style: body),
              Text("In the list, the bar beside a session's cost is this meter.", style: body.copyWith(color: look.ink3)),
            ]),
            Column(crossAxisAlignment: CrossAxisAlignment.stretch, spacing: 6, children: [
              Row(children: [Expanded(child: Text('Cost', style: head)), Text('${u.costText} so far', style: head)]),
              Text("What this session's model calls have cost, as pi counts them at the provider's prices. What you pay depends on your plan with the provider.", style: body),
            ]),
          ]),
        ),
      ]);
    });
