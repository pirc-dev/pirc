// Finding words in a chat, as the web page's Find.tsx: a bar under the
// chat's header, from its actions or ⌘F (Ctrl+F). It searches what is
// written in the messages and replies loaded, as drawn (Markdown's words,
// not its marks), ignoring case; every match is marked and the one shown
// more strongly. The words searched are each paragraph's, each code
// block's and each inline code's, a match never running from one of them
// into the next; what is drawn and what is counted are found by the same
// walk (markdown.dart's findIn), so that the count and the marks agree.
import 'package:flutter/cupertino.dart';
import 'package:flutter/material.dart' show Icons;
import 'package:flutter/services.dart';

import 'adaptive.dart';
import 'look.dart';

// A match: where it is in its text, and its place among the matches of
// the text's message or reply block.
typedef Hit = ({int start, int end, int n});

// One match in the chat: the message or reply block it is in ([source],
// as the chat names them) and its place among that one's matches.
typedef FoundAt = ({String source, int n});

// What is searched for, as matched: lower case. Nothing for blanks only.
String needleOf(String query) => query.trim().isEmpty ? '' : query.toLowerCase();

// The matches of [needle] in [text], one after another, not overlapping,
// numbered from [first].
List<Hit> hitsIn(String text, String needle, {int first = 0}) {
  if (needle.isEmpty || text.length < needle.length) return const [];
  var lower = text.toLowerCase();
  // A letter whose lower case is longer ("İ") would move every place
  // after it: each such letter is kept as it is.
  if (lower.length != text.length) {
    lower = String.fromCharCodes([
      for (final c in text.codeUnits)
        if (String.fromCharCode(c).toLowerCase() case final l when l.length == 1) l.codeUnitAt(0) else c,
    ]);
  }
  final out = <Hit>[];
  var n = first;
  for (var at = lower.indexOf(needle); at >= 0; at = lower.indexOf(needle, at + needle.length)) {
    out.add((start: at, end: at + needle.length, n: n++));
  }
  return out;
}

// Where the match shown is drawn, told by the text that draws it
// (FoundMark), for the chat to scroll it into view.
class FindTarget {
  FoundAt? at;
  BuildContext? context;
  // Within the text drawn there.
  TextRange range = TextRange.empty;

  void clear() {
    at = null;
    context = null;
  }
}

// The search, for the chat's text under it: [needle] (empty while there is
// none) and the match shown.
class Finding extends InheritedWidget {
  const Finding({super.key, required this.needle, this.at, required this.target, required super.child});
  final String needle;
  final FoundAt? at;
  final FindTarget target;

  static Finding? of(BuildContext context) => context.dependOnInheritedWidgetOfExactType<Finding>();

  // The match shown, when it is in [source].
  int? shownIn(String source) => at?.source == source ? at!.n : null;

  @override
  bool updateShouldNotify(Finding old) => old.needle != needle || old.at != at;
}

// How a match is marked: every one on the "work" colour at about a quarter,
// the one shown in it in full, its letters in the chat's background.
TextStyle hitStyle(Look look, {required bool shown}) =>
    shown ? TextStyle(backgroundColor: look.work, color: look.card) : TextStyle(backgroundColor: look.work.withValues(alpha: 0.28));

// [span] with [hits] marked, their places counted in its text as drawn (a
// widget in it one place); [shown], the match shown, if among them.
InlineSpan markSpan(Look look, InlineSpan span, List<Hit> hits, int? shown) {
  if (hits.isEmpty) return span;
  var offset = 0;
  InlineSpan walk(InlineSpan s) {
    if (s is! TextSpan) {
      offset += 1;
      return s;
    }
    final text = s.text;
    final pieces = <InlineSpan>[];
    if (text != null && text.isNotEmpty) {
      final from = offset;
      var at = 0;
      for (final h in hits) {
        final start = (h.start - from).clamp(0, text.length);
        final end = (h.end - from).clamp(0, text.length);
        if (end <= start) continue;
        if (start > at) pieces.add(TextSpan(text: text.substring(at, start), recognizer: s.recognizer));
        pieces.add(TextSpan(text: text.substring(start, end), style: hitStyle(look, shown: h.n == shown), recognizer: s.recognizer));
        at = end;
      }
      if (at == 0) {
        pieces.clear();
      } else if (at < text.length) {
        pieces.add(TextSpan(text: text.substring(at), recognizer: s.recognizer));
      }
      offset += text.length;
    }
    final kids = [for (final c in s.children ?? const <InlineSpan>[]) walk(c)];
    if (pieces.isEmpty) return TextSpan(text: text, style: s.style, recognizer: s.recognizer, children: s.children == null ? null : kids, semanticsLabel: s.semanticsLabel);
    return TextSpan(style: s.style, children: [...pieces, ...kids]);
  }

  return walk(span);
}

// Text holding the match shown, at [range] in it: told to the chat's
// target as it is drawn.
class FoundMark extends StatelessWidget {
  const FoundMark({super.key, required this.at, required this.range, required this.child});
  final FoundAt at;
  final TextRange range;
  final Widget child;

  @override
  Widget build(BuildContext context) {
    final target = Finding.of(context)?.target;
    if (target != null) {
      target
        ..at = at
        ..context = context
        ..range = range;
    }
    return child;
  }
}

// The bar: the field, how many matches and which is shown, Earlier and
// Later, and Done; under it, when the chat holds only its latest messages,
// that only those are searched.
class FindBar extends StatelessWidget {
  const FindBar({
    super.key,
    required this.controller,
    required this.focus,
    required this.count,
    required this.earlier,
    required this.later,
    required this.done,
    this.onSubmitted,
    this.partial = false,
  });
  final TextEditingController controller;
  final FocusNode focus;
  // "2 of 3", "No matches", or nothing before anything is typed.
  final String count;
  // Each null while there is nowhere else to go.
  final VoidCallback? earlier;
  final VoidCallback? later;
  final VoidCallback done;
  final ValueChanged<String>? onSubmitted;
  final bool partial;

  @override
  Widget build(BuildContext context) {
    final look = Look.of(context);
    final pad = MediaQuery.paddingOf(context);
    Widget move(String label, IconData icon, VoidCallback? go) => Semantics(
          button: true,
          enabled: go != null,
          label: label,
          excludeSemantics: true,
          onTap: go,
          child: Press(
            padding: EdgeInsets.zero,
            minimumSize: const Size(44, 44),
            onPressed: go,
            child: Icon(icon, size: 20, color: go == null ? look.ink3 : look.ink),
          ),
        );
    return MediaQuery.withClampedTextScaling(
      maxScaleFactor: 1.5,
      child: Semantics(
        container: true,
        label: 'Find in chat',
        child: Container(
          decoration: BoxDecoration(color: look.card, border: Border(bottom: BorderSide(color: look.rule, width: 0.5))),
          padding: EdgeInsets.fromLTRB(12 + pad.left, 6, 4 + pad.right, 6),
          child: Center(
            child: ConstrainedBox(
              constraints: const BoxConstraints(maxWidth: 640),
              child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, mainAxisSize: MainAxisSize.min, children: [
                Row(children: [
                  Expanded(child: SearchField(controller: controller, focusNode: focus, placeholder: 'Find in chat', onSubmitted: onSubmitted)),
                  if (count.isNotEmpty)
                    Padding(
                      padding: const EdgeInsets.only(left: 8),
                      child: Semantics(
                        liveRegion: true,
                        child: Text(count, style: look.text(size: TextSize.footnote, color: look.ink2).copyWith(fontFeatures: const [FontFeature.tabularFigures()])),
                      ),
                    ),
                  move('Earlier match', onAndroid ? Icons.keyboard_arrow_up : CupertinoIcons.chevron_up, earlier),
                  move('Later match', onAndroid ? Icons.keyboard_arrow_down : CupertinoIcons.chevron_down, later),
                  Press(
                    padding: const EdgeInsets.symmetric(horizontal: 8),
                    minimumSize: const Size(44, 44),
                    onPressed: done,
                    child: Text('Done', style: look.text(size: TextSize.callout, weight: FontWeight.w600, color: look.accent)),
                  ),
                ]),
                if (partial)
                  Padding(
                    padding: const EdgeInsets.fromLTRB(4, 4, 8, 2),
                    child: Text('Only the messages loaded are searched.', style: look.text(size: TextSize.footnote, color: look.ink2)),
                  ),
              ]),
            ),
          ),
        ),
      ),
    );
  }
}

// Whether a key is ⌘F (Ctrl+F) and nothing else.
bool isFind(KeyEvent e) =>
    e is KeyDownEvent &&
    e.logicalKey == LogicalKeyboardKey.keyF &&
    (HardwareKeyboard.instance.isMetaPressed || HardwareKeyboard.instance.isControlPressed) &&
    !HardwareKeyboard.instance.isAltPressed &&
    !HardwareKeyboard.instance.isShiftPressed;
