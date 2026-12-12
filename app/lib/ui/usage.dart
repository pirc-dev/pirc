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
  const Spend({this.cost, this.contextTokens, required this.contextWindow, this.agent = 'pi'});
  Spend.of(SessionUsageView u) : this(cost: u.cost, contextTokens: u.contextTokens, contextWindow: u.contextWindow);

  // Absent when the agent counts none (a subscription's).
  final double? cost;
  // Who keeps the context: its name, for the sheet that explains it.
  final String agent;
  // Absent until a reply says.
  final int? contextTokens;
  // 0 when there is no model.
  final int contextWindow;

  // A stats request's answer; null when it has none.
  static Spend? fromStats(Outcome r, {String agent = 'pi'}) {
    final st = r.result;
    if (!r.ok || st?['kind'] != 'stats') return null;
    return Spend(cost: (st!['cost'] as num?)?.toDouble(), contextTokens: st['contextTokens'] as int?, contextWindow: st['contextWindow'] as int, agent: agent);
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

  String get costText => cost == null ? '' : dollars(cost!);

  // The header's: "61% context · $1.84", or either alone.
  String get text => [if (pctText != null) '$pctText context', if (cost != null) costText].join(' · ');

  // Said, and the list's row: "Context 61% used · $1.84 so far".
  String get said {
    final context = contextWindow == 0
        ? 'Context unknown'
        : pctText == null
            ? 'Context unknown until the next reply'
            : 'Context $pctText used';
    return cost == null ? context : '$context · $costText so far';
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

// The context meter: grey, and the sand that means pi needs you above
// 90%; a little shows a sliver.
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
              child: ColoredBox(color: pct > 90 ? look.attn : look.ink3),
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
        child: Padding(
          padding: const EdgeInsets.symmetric(vertical: 4),
          child: Row(mainAxisSize: MainAxisSize.min, spacing: 4, children: [
            if (usage.pct != null) ContextRing(usage.pct!, size: (style.fontSize ?? 13) * 0.85, color: style.color),
            Flexible(child: Text(usage.text, style: style.copyWith(fontFeatures: const [FontFeature.tabularFigures()]))),
          ]),
        ),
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
              ? "How much of the model's context this conversation fills. It is known after ${u.agent}'s next reply."
              : "This conversation fills ${tokensText(tokens)} of the model's ${tokensText(u.contextWindow)} tokens of context, all of which the model reads each turn.";
      return Sheet(title: u.cost == null ? 'Context' : 'Context and cost', done: 'Done', children: [
        Padding(
          padding: EdgeInsets.fromLTRB(20, 0, 20, math.max(20, MediaQuery.paddingOf(context).bottom)),
          child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, spacing: 20, children: [
            Column(crossAxisAlignment: CrossAxisAlignment.stretch, spacing: 6, children: [
              Row(spacing: 8, children: [
                // Alone, the sheet's title says it already.
                if (u.cost != null) Expanded(child: Text('Context', style: head)),
                if (u.pctText != null) ContextMeter(u, width: 40),
                Text(u.pctText != null ? '${u.pctText} used' : 'Not known yet', style: head),
              ]),
              Text('$context0 When it is nearly full, ${u.agent} compacts it: it sums up the earlier part to make room.', style: body),
              Text(u.cost == null ? 'In the list, the bar beside a session is this meter.' : "In the list, the bar beside a session's cost is this meter.", style: body.copyWith(color: look.ink3)),
            ]),
            if (u.cost != null)
              Column(crossAxisAlignment: CrossAxisAlignment.stretch, spacing: 6, children: [
                Row(children: [Expanded(child: Text('Cost', style: head)), Text('${u.costText} so far', style: head)]),
                Text("What this session's model calls have cost, as ${u.agent} counts them at the provider's prices. What you pay depends on your plan with the provider.", style: body),
              ]),
          ]),
        ),
      ]);
    });

// How full the context is, as a ring (web/page/src/Usage.tsx, Ring): the
// sand that means the agent needs you past 90%; a little shows a sliver.
class ContextRing extends StatelessWidget {
  const ContextRing(this.pct, {super.key, this.size = 12, this.color});
  final double pct;
  final double size;
  final Color? color;

  @override
  Widget build(BuildContext context) {
    final look = Look.of(context);
    return SizedBox.square(
      dimension: size,
      child: CustomPaint(painter: _Ring(pct: pct, track: look.wash2, fill: pct > 90 ? look.asks : (color ?? look.ink3))),
    );
  }
}

class _Ring extends CustomPainter {
  _Ring({required this.pct, required this.track, required this.fill});
  final double pct;
  final Color track;
  final Color fill;

  @override
  void paint(Canvas canvas, Size size) {
    final w = size.shortestSide * 0.16;
    final r = Rect.fromLTWH(w / 2, w / 2, size.width - w, size.height - w);
    final line = Paint()
      ..style = PaintingStyle.stroke
      ..strokeWidth = w;
    canvas.drawArc(r, 0, 2 * math.pi, false, line..color = track);
    final full = pct <= 0 ? 0.0 : math.min(100, math.max(pct, 3)) / 100;
    canvas.drawArc(r, -math.pi / 2, 2 * math.pi * full, false, line
      ..color = fill
      ..strokeCap = StrokeCap.round);
  }

  @override
  bool shouldRepaint(_Ring old) => old.pct != pct || old.track != track || old.fill != fill;
}
