// The look: tinted greys with white cards, and the system's own font. One
// colour from the logo, its green, only for the main thing to do on a
// screen (New agent, Send, Answer, Allow); links, selections and success
// marks are ink and grey, so that green never also means "it worked". The
// sand, from the logo's cream, is what needs the person. Surfaces and text greys are the web
// page's New look's (web/page/src/index.css, :root[data-new]). ink2 and ink3
// are the lightest that read at 4.5:1 on every surface and on a wash over
// it (test/contrast_test.dart). Every colour the screens use is here, so
// that another look is a second Look, not a rewrite.
import 'package:flutter/cupertino.dart';
import 'package:flutter/foundation.dart';

import '../core/view.dart';

class Look {
  const Look({
    required this.page,
    required this.card,
    required this.sheetCard,
    required this.sheet,
    required this.scrim,
    required this.wash,
    required this.wash2,
    required this.rule,
    required this.ink,
    required this.ink2,
    required this.ink3,
    required this.accent,
    required this.onAccent,
    required this.accentSoft,
    required this.attn,
    required this.attnWash,
    required this.asks,
    required this.fresh,
    required this.add,
    required this.del,
    required this.addWash,
    required this.delWash,
    required this.block,
    required this.done,
    required this.work,
    required this.idle,
    required this.blockWash,
    required this.doneWash,
    required this.workWash,
    required this.idleWash,
    this.fontFamily,
    this.monoFamily,
  });

  // The page behind the cards, a card, and a card on a sheet.
  final Color page;
  final Color card;
  final Color sheetCard;
  // A sheet over the page, and the shade behind it.
  final Color sheet;
  final Color scrim;
  // A grey fill (a search field, a pill), and a stronger one.
  final Color wash;
  final Color wash2;
  // A hairline.
  final Color rule;
  // Text, from strongest to faintest.
  final Color ink;
  final Color ink2;
  final Color ink3;
  final Color accent;
  final Color onAccent;
  final Color accentSoft;
  // pi needs the person: it asks, or waits for a yes. The one colour that
  // calls for attention; nothing else uses it.
  final Color attn;
  final Color attnWash;
  // A session list's dots, small enough that sand would read as the
  // green: orange, pi asks; green, something new.
  final Color asks;
  final Color fresh;
  // A diff's added and removed lines, and a command's exit: a quiet green
  // and red, not the statuses', as the web page's.
  final Color add;
  final Color del;
  final Color addWash;
  final Color delWash;
  // The statuses, as herdr's: blocked (pi asks), done (finished since last
  // opened), working, idle; and each one's tint, for a badge or a pill.
  final Color block;
  final Color done;
  final Color work;
  final Color idle;
  final Color blockWash;
  final Color doneWash;
  final Color workWash;
  final Color idleWash;
  // Null: the system's (San Francisco, Roboto). Tests name one they load.
  final String? fontFamily;
  // For code and tool output; null: the system's monospace (Menlo on
  // Apple's, monospace on Android).
  final String? monoFamily;

  // What the screens called these before the web's tokens.
  // The person's own message, as the web page's New (--mine): the light
  // page's or the dark one's.
  Color get mine => page == Look.light.page ? const Color(0xFFE4E4EB) : const Color(0xFF33343F);
  Color get secondary => ink2;
  Color get separator => rule;
  Color get toolCard => wash;
  Color get working => work;
  Color get asking => accent;
  Color get failed => block;

  static const light = Look(
    page: Color(0xFFF1F1F4),
    card: Color(0xFFFFFFFF),
    sheetCard: Color(0xFFFFFFFF),
    sheet: Color(0xFFF1F1F4),
    scrim: Color(0x520A0A14),
    wash: Color(0x1F767680),
    wash2: Color(0x33767680),
    rule: Color(0x2B3C3C43),
    ink: Color(0xFF17181F),
    ink2: Color(0xFF4B4D57),
    ink3: Color(0xFF62646D),
    accent: Color(0xFF196B49),
    onAccent: Color(0xFFFFFFFF),
    accentSoft: Color(0x1F196B49),
    attn: Color(0xFF675E3A),
    attnWash: Color(0x1A8A7A3C),
    asks: Color(0xFFA8380A),
    fresh: Color(0xFF237A35),
    add: Color(0xFF4E7A59),
    del: Color(0xFFA24F47),
    addWash: Color(0x123C8250),
    delWash: Color(0x0FAA463C),
    block: Color(0xFFB8221A),
    done: Color(0xFF0D6B63),
    work: Color(0xFF9C4806),
    idle: Color(0xFF13702F),
    blockWash: Color(0x1CC2261D),
    doneWash: Color(0x1F0F766E),
    workWash: Color(0x1FB45309),
    idleWash: Color(0x1A15803D),
  );

  static const dark = Look(
    page: Color(0xFF16171D),
    card: Color(0xFF20212A),
    sheetCard: Color(0xFF2B2C37),
    sheet: Color(0xFF20212A),
    scrim: Color(0x8C000000),
    wash: Color(0x3D767680),
    wash2: Color(0x57767680),
    rule: Color(0x8C545458),
    ink: Color(0xFFF2F2F5),
    ink2: Color(0xFFD0D1D8),
    ink3: Color(0xFFA9ABB5),
    accent: Color(0xFF56D7A1),
    onAccent: Color(0xFF0E0D12),
    accentSoft: Color(0x2456D7A1),
    attn: Color(0xFFCFC59F),
    attnWash: Color(0x1FCFC59F),
    asks: Color(0xFFFF8A50),
    fresh: Color(0xFF69DB7C),
    add: Color(0xFF86B391),
    del: Color(0xFFD39089),
    addWash: Color(0x1486B391),
    delWash: Color(0x12D39089),
    block: Color(0xFFFCA5A5),
    done: Color(0xFF5EEAD4),
    work: Color(0xFFFCD34D),
    idle: Color(0xFF86EFAC),
    blockWash: Color(0x26FCA5A5),
    doneWash: Color(0x245EEAD4),
    workWash: Color(0x24FCD34D),
    idleWash: Color(0x1F86EFAC),
  );

  Look withFont(String? family, {String? mono}) => Look(
        page: page, card: card, sheetCard: sheetCard, sheet: sheet, scrim: scrim, wash: wash, wash2: wash2, rule: rule,
        ink: ink, ink2: ink2, ink3: ink3, accent: accent, onAccent: onAccent, accentSoft: accentSoft, attn: attn, attnWash: attnWash, asks: asks, fresh: fresh, add: add, del: del, addWash: addWash, delWash: delWash,
        block: block, done: done, work: work, idle: idle,
        blockWash: blockWash, doneWash: doneWash, workWash: workWash, idleWash: idleWash,
        fontFamily: family, monoFamily: mono,
      );

  // [size] is a step of [TextSize]; any other size is taken to the nearest
  // step, so that the screens keep to the scale. Each step has its own
  // tracking, as the system font's; [spacing] overrides it (capitals).
  TextStyle text({double size = TextSize.body, FontWeight weight = FontWeight.w400, Color? color, double? height, double? spacing, FontStyle? style}) {
    final step = TextSize.snap(size);
    return TextStyle(fontFamily: fontFamily, fontSize: step, fontWeight: weight, color: color ?? ink, height: height, letterSpacing: spacing ?? TextSize.tracking(step), fontStyle: style);
  }

  TextStyle mono({double size = TextSize.footnote, Color? color, FontWeight weight = FontWeight.w400}) => TextStyle(
        fontFamily: monoFamily ?? (defaultTargetPlatform == TargetPlatform.iOS || defaultTargetPlatform == TargetPlatform.macOS ? 'Menlo' : 'monospace'),
        fontSize: TextSize.snap(size),
        fontWeight: weight,
        color: color ?? ink,
        height: 1.3,
      );

  static Look of(BuildContext context) => LookScope.of(context);
}

// The text sizes, the system's own steps: a screen's large title, a
// heading, the body (a message, a row's name), a row's detail, a note,
// and a label. Weight, not another size, sets a heading apart from body.
abstract final class TextSize {
  static const large = 28.0;
  static const title = 22.0;
  static const body = 17.0;
  static const callout = 15.0;
  static const footnote = 13.0;
  static const caption = 11.0;
  static const steps = [caption, footnote, callout, body, title, large];

  static double snap(double size) => steps.reduce((a, b) => (b - size).abs() < (a - size).abs() ? b : a);

  static double tracking(double step) => switch (step) {
        large => 0.38,
        title => -0.26,
        body => -0.43,
        callout => -0.23,
        footnote => -0.08,
        _ => 0.06,
      };
}

class LookScope extends InheritedWidget {
  const LookScope({super.key, required this.look, required super.child});
  final Look look;

  static Look of(BuildContext context) => context.dependOnInheritedWidgetOfExactType<LookScope>()!.look;

  @override
  bool updateShouldNotify(LookScope old) => old.look != look;
}

// What a session's badge says.
enum Status { asking, working, done, idle }

Status statusOf(SessionView s, Set<String> news) {
  if ((s.questions ?? const []).isNotEmpty) return Status.asking;
  if (s.working || s.compacting) return Status.working;
  if (news.contains(s.id)) return Status.done;
  return Status.idle;
}

// How many sessions ask, work and finished since last opened, each counted
// once, by its status, so that with the idle they add up to all of them.
({int asking, int working, int fresh}) counts(Iterable<SessionView> sessions, Set<String> news) {
  var (asking, working, fresh) = (0, 0, 0);
  for (final s in sessions) {
    switch (statusOf(s, news)) {
      case Status.asking:
        asking++;
      case Status.working:
        working++;
      case Status.done:
        fresh++;
      case Status.idle:
    }
  }
  return (asking: asking, working: working, fresh: fresh);
}

// A status's colour, its tint, its symbol and what it says, as the web
// page's Status: ? asks, ◐ working, ✓ done, ○ idle. A question is pi
// waiting for you, not something gone wrong: the sand that means pi
// needs you, not red.
(Color, Color, String, String) statusLook(Look look, Status status, {bool compacting = false}) => switch (status) {
      Status.asking => (look.attn, look.attnWash, '?', 'Asks a question'),
      Status.working => (look.work, look.workWash, '◐', compacting ? 'Compacting' : 'Working'),
      Status.done => (look.done, look.doneWash, '✓', 'Finished since last opened'),
      Status.idle => (look.idle, look.idleWash, '○', 'Idle'),
    };

// The round tinted badge with the status's symbol, where a messaging app
// puts a face. The symbols are drawn, not set in a font, since not every
// phone's fonts have them.
class StatusBadge extends StatelessWidget {
  const StatusBadge(this.status, {super.key, this.size = 32, this.compacting = false});
  final Status status;
  final double size;
  final bool compacting;

  @override
  Widget build(BuildContext context) {
    final look = Look.of(context);
    final (color, wash, _, label) = statusLook(look, status, compacting: compacting);
    return Semantics(
      label: label,
      child: Container(
        width: size,
        height: size,
        decoration: BoxDecoration(color: wash, shape: BoxShape.circle),
        child: CustomPaint(painter: _Symbol(status, color)),
      ),
    );
  }
}

// A status's symbol alone, in its colour, size points high.
class StatusGlyph extends StatelessWidget {
  const StatusGlyph(this.status, {super.key, this.size = 16});
  final Status status;
  final double size;

  @override
  Widget build(BuildContext context) {
    final (color, _, _, label) = statusLook(Look.of(context), status);
    // The badge's symbol fills 38% of it: drawn in a box that large.
    return Semantics(
      label: label,
      child: SizedBox.square(
        dimension: size,
        child: OverflowBox(maxWidth: size / 0.38, maxHeight: size / 0.38, child: CustomPaint(size: Size.square(size / 0.38), painter: _Symbol(status, color))),
      ),
    );
  }
}

// ? asks, ◐ working, ✓ done, ○ idle, in a box a third of the badge's size.
class _Symbol extends CustomPainter {
  _Symbol(this.status, this.color);
  final Status status;
  final Color color;

  @override
  void paint(Canvas canvas, Size size) {
    final c = size.center(Offset.zero);
    final r = size.shortestSide * 0.19;
    final line = Paint()
      ..color = color
      ..style = PaintingStyle.stroke
      ..strokeWidth = size.shortestSide * 0.06
      ..strokeCap = StrokeCap.round
      ..strokeJoin = StrokeJoin.round;
    switch (status) {
      case Status.asking:
        // A hook over a stem, and the dot under it.
        final q = r * 0.62;
        canvas.drawPath(
          Path()
            ..moveTo(c.dx - q, c.dy - r * 0.55)
            ..arcToPoint(Offset(c.dx + q, c.dy - r * 0.55), radius: Radius.circular(q))
            ..cubicTo(c.dx + q, c.dy - r * 0.05, c.dx, c.dy - r * 0.1, c.dx, c.dy + r * 0.35),
          line,
        );
        canvas.drawCircle(Offset(c.dx, c.dy + r * 0.95), line.strokeWidth * 0.75, Paint()..color = color);
      case Status.working:
        canvas.drawCircle(c, r, line);
        canvas.drawArc(Rect.fromCircle(center: c, radius: r), -1.5708, 3.1416, true, Paint()..color = color);
      case Status.done:
        canvas.drawPath(
          Path()
            ..moveTo(c.dx - r, c.dy)
            ..lineTo(c.dx - r * 0.3, c.dy + r * 0.7)
            ..lineTo(c.dx + r, c.dy - r * 0.75),
          line,
        );
      case Status.idle:
        canvas.drawCircle(c, r, line);
    }
  }

  @override
  bool shouldRepaint(_Symbol old) => old.status != status || old.color != color;
}

// A count on a tinted pill, as the web page's: "2 working".
class Pill extends StatelessWidget {
  const Pill({super.key, required this.count, required this.word, required this.color, required this.wash, this.big = false, this.ring = false, this.mark});
  final int count;
  final String word;
  final Color color;
  final Color wash;
  // The list's own counts, under its title; else a host's or group's.
  final bool big;
  // The one the list shows only the sessions of: filled in ink.
  final bool ring;
  // A dot before the count, in a colour that means something (pi asks).
  final Color? mark;

  @override
  Widget build(BuildContext context) {
    final look = Look.of(context);
    final color = ring ? look.page : this.color;
    final mark = this.mark;
    // 26 high at least, and as high as larger text needs.
    return Container(
      constraints: big ? const BoxConstraints(minHeight: 26) : null,
      padding: big ? const EdgeInsets.symmetric(horizontal: 10, vertical: 3) : const EdgeInsets.symmetric(horizontal: 7, vertical: 2),
      decoration: BoxDecoration(color: ring ? look.ink : wash, borderRadius: BorderRadius.circular(999)),
      child: Align(widthFactor: 1, child: Text.rich(
        TextSpan(children: [
          if (mark != null) WidgetSpan(alignment: PlaceholderAlignment.middle, child: Padding(padding: const EdgeInsets.only(right: 5), child: Container(width: 7, height: 7, decoration: BoxDecoration(color: mark, shape: BoxShape.circle)))),
          TextSpan(text: '$count', style: big ? look.mono(size: TextSize.footnote, color: color, weight: FontWeight.w600) : look.text(size: TextSize.footnote, color: color, weight: FontWeight.w600)),
          TextSpan(text: ' $word', style: look.text(size: TextSize.footnote, color: color, weight: big ? FontWeight.w400 : FontWeight.w600)),
        ]),
      )),
    );
  }
}

// Text with the characters a search matched marked, as the web page's
// New look marks them (Marked.tsx): bold, underlined in the logo's green.
// Positions index the searched text, of which this starts at offset.
Widget marked(Look look, String text, int offset, Set<int>? positions, TextStyle style) => positions == null || positions.isEmpty
    ? Text(text, style: style, maxLines: 1, overflow: TextOverflow.ellipsis)
    : Text.rich(markedSpan(look, text, offset, positions, style), maxLines: 1, overflow: TextOverflow.ellipsis);

InlineSpan markedSpan(Look look, String text, int offset, Set<int> positions, TextStyle style) {
  final hit = style.copyWith(fontWeight: FontWeight.w700, color: look.ink, decoration: TextDecoration.underline, decorationColor: look.accent, decorationThickness: 2);
  // Runs of matched and unmatched characters, each one span.
  final runs = <TextSpan>[];
  var start = 0;
  for (var i = 1; i <= text.length; i++) {
    if (i == text.length || positions.contains(offset + i) != positions.contains(offset + start)) {
      runs.add(TextSpan(text: text.substring(start, i), style: positions.contains(offset + start) ? hit : style));
      start = i;
    }
  }
  return TextSpan(children: runs);
}

// A control drawn smaller than a finger: its target a whole 44 points, the
// drawing centred in it, the taps around the drawing its own.
class Reach extends StatelessWidget {
  const Reach({super.key, required this.onTap, required this.child});
  final VoidCallback? onTap;
  final Widget child;

  @override
  Widget build(BuildContext context) => GestureDetector(
        behavior: HitTestBehavior.opaque,
        onTap: onTap,
        child: ConstrainedBox(constraints: const BoxConstraints(minWidth: 44, minHeight: 44), child: Center(widthFactor: 1, heightFactor: 1, child: child)),
      );
}
