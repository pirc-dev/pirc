// What the user wrote, as shown in their bubble: as typed, but for code.
// A fenced block (a line of three or more backticks, its info string after
// them, to a line of at least as many, or to the end) and inline code (a
// run of backticks to the next run of as many) are code; every other mark
// stays as written, since the agent reads the text as it is. The web
// page's usertext.ts parses the same way.
import 'package:flutter/cupertino.dart';

import 'find.dart';
import 'look.dart';
import 'markdown.dart' show CopyButton, fence;

enum UserPartKind { text, code, block }

typedef UserPart = ({UserPartKind kind, String text, String? lang, String? meta});

UserPart _part(UserPartKind kind, String text, {String? lang, String? meta}) => (kind: kind, text: text, lang: lang, meta: meta);

final _open = RegExp(r'^ {0,3}(`{3,})([^`]*)$');

List<UserPart> userParts(String text) {
  final out = <UserPart>[];
  final lines = text.split('\n');
  var prose = <String>[];
  void flush({required bool beforeBlock}) {
    var s = prose.join('\n');
    prose = [];
    // A block stands apart: the line breaks beside it are its edges.
    if (out.isNotEmpty && out.last.kind == UserPartKind.block) s = s.replaceFirst(RegExp(r'^\n+'), '');
    if (beforeBlock) s = s.replaceFirst(RegExp(r'\n+$'), '');
    if (s.isNotEmpty) out.addAll(_inline(s));
  }

  for (var i = 0; i < lines.length; i++) {
    final open = _open.firstMatch(lines[i]);
    if (open == null) {
      prose.add(lines[i]);
      continue;
    }
    flush(beforeBlock: true);
    final close = RegExp('^ {0,3}`{${open.group(1)!.length},}\\s*\$');
    final code = <String>[];
    for (i++; i < lines.length && !close.hasMatch(lines[i]); i++) {
      code.add(lines[i]);
    }
    final info = open.group(2)!.trim();
    final sp = info.indexOf(RegExp(r'\s'));
    final lang = sp < 0 ? info : info.substring(0, sp);
    final meta = sp < 0 ? '' : info.substring(sp + 1).trim();
    out.add(_part(UserPartKind.block, code.join('\n').replaceFirst(RegExp(r'\r$'), ''), lang: lang.isEmpty ? null : lang, meta: meta.isEmpty ? null : meta));
  }
  if (prose.isNotEmpty) flush(beforeBlock: false);
  return out;
}

// Inline code in a stretch of text: a run of backticks closed by the next
// run of exactly as many; one space just inside each end, both there, is
// not the code's. A run with no partner is text.
List<UserPart> _inline(String s) {
  final out = <UserPart>[];
  final text = StringBuffer();
  var i = 0;
  int run(int at) {
    var n = 0;
    while (at + n < s.length && s[at + n] == '`') {
      n++;
    }
    return n;
  }

  int closing(int from, int n) {
    for (var i = from; i < s.length;) {
      if (s[i] != '`') {
        i++;
        continue;
      }
      final m = run(i);
      if (m == n) return i;
      i += m;
    }
    return -1;
  }

  while (i < s.length) {
    if (s[i] != '`') {
      text.write(s[i++]);
      continue;
    }
    final n = run(i);
    final close = closing(i + n, n);
    if (close < 0) {
      text.write(s.substring(i, i + n));
      i += n;
      continue;
    }
    var code = s.substring(i + n, close);
    if (code.length > 2 && code.startsWith(' ') && code.endsWith(' ') && code.trim().isNotEmpty) code = code.substring(1, code.length - 1);
    if (text.isNotEmpty) out.add(_part(UserPartKind.text, text.toString()));
    text.clear();
    out.add(_part(UserPartKind.code, code));
    i = close + n;
  }
  if (text.isNotEmpty) out.add(_part(UserPartKind.text, text.toString()));
  return out;
}

// What is drawn: each stretch of text with its inline code as one
// paragraph, each block alone. Words are found in each part apart: a
// stretch of text, an inline code, a block.
typedef _Piece = ({List<UserPart> run, UserPart? block});

List<_Piece> _pieces(List<UserPart> parts) {
  final out = <_Piece>[];
  var run = <UserPart>[];
  for (final p in parts) {
    if (p.kind != UserPartKind.block) {
      run.add(p);
      continue;
    }
    if (run.isNotEmpty) out.add((run: run, block: null));
    run = [];
    out.add((run: const [], block: p));
  }
  if (run.isNotEmpty) out.add((run: run, block: null));
  return out;
}

// How many times [needle] is in the message as drawn.
int countInUserText(String text, String needle) => userParts(text).fold(0, (n, p) => n + hitsIn(p.text, needle).length);

// The message's words, its code drawn as code, the words found in it
// marked: [source] is what the chat calls it (find.dart).
class UserText extends StatelessWidget {
  const UserText(this.text, {super.key, required this.style, this.source});
  final String text;
  final TextStyle style;
  final String? source;

  @override
  Widget build(BuildContext context) {
    final look = Look.of(context);
    final source = this.source;
    final finding = source == null ? null : Finding.of(context);
    final needle = finding?.needle ?? '';
    final shown = source == null ? null : finding?.shownIn(source);
    final parts = userParts(text);
    // Without code, as it was typed, in one piece.
    if (parts.length == 1 && parts.first.kind == UserPartKind.text && parts.first.text == text) {
      final hits = hitsIn(text, needle);
      final Widget words = hits.isEmpty ? Text(text, style: style) : Text.rich(markSpan(look, TextSpan(text: text), hits, shown), style: style);
      final hit = hits.where((h) => h.n == shown).firstOrNull;
      return hit == null ? words : FoundMark(at: (source: source!, n: hit.n), range: TextRange(start: hit.start, end: hit.end), child: words);
    }
    var n = 0;
    List<Hit> next(String words) {
      final hits = hitsIn(words, needle, first: n);
      n += hits.length;
      return hits;
    }

    Widget found(Widget drawn, List<Hit> hits, int at) {
      final hit = hits.where((h) => h.n == shown).firstOrNull;
      return hit == null ? drawn : FoundMark(at: (source: source!, n: hit.n), range: TextRange(start: at + hit.start, end: at + hit.end), child: drawn);
    }

    final mono = look.mono(size: (style.fontSize ?? TextSize.callout) - 2, color: style.color);
    final ink = style.color ?? look.ink;
    Widget paragraph(List<UserPart> run) {
      // Its spans, each piece's matches marked; inline code a box of its
      // own, one place in the paragraph's text.
      final spans = <InlineSpan>[];
      Hit? shownHit;
      var at = 0;
      for (final r in run) {
        final hits = next(r.text);
        if (r.kind == UserPartKind.text) {
          spans.add(markSpan(look, TextSpan(text: r.text), hits, shown));
          if (hits.where((h) => h.n == shown).firstOrNull case final h?) shownHit = (start: at + h.start, end: at + h.end, n: h.n);
          at += r.text.length;
          continue;
        }
        final Widget code = hits.isEmpty ? Text(r.text, style: mono) : Text.rich(markSpan(look, TextSpan(text: r.text), hits, shown), style: mono);
        spans.add(WidgetSpan(
          alignment: PlaceholderAlignment.baseline,
          baseline: TextBaseline.alphabetic,
          child: Container(
            padding: const EdgeInsets.symmetric(horizontal: 4, vertical: 1),
            decoration: BoxDecoration(color: ink.withValues(alpha: 0.1), borderRadius: BorderRadius.circular(4)),
            child: found(code, hits, 0),
          ),
        ));
        at += 1;
      }
      final Widget drawn = Text.rich(TextSpan(children: spans), style: style);
      final h = shownHit;
      return h == null ? drawn : FoundMark(at: (source: source!, n: h.n), range: TextRange(start: h.start, end: h.end), child: drawn);
    }

    return Column(crossAxisAlignment: CrossAxisAlignment.start, mainAxisSize: MainAxisSize.min, children: [
      for (final p in _pieces(parts))
        if (p.block case final b?)
          _block(look, b, (words, mono) {
            final hits = next(words);
            return found(hits.isEmpty ? Text(words, style: mono, softWrap: false) : Text.rich(markSpan(look, TextSpan(text: words), hits, shown), style: mono, softWrap: false), hits, 0);
          })
        else
          paragraph(p.run),
    ]);
  }

  // A code block in a box of its own that scrolls sideways, with its
  // language and file when named, and Copy.
  Widget _block(Look look, UserPart b, Widget Function(String, TextStyle) marked) {
    final f = fence(b.lang, b.meta);
    final ink = style.color ?? look.ink;
    final mono = look.mono(size: TextSize.footnote, color: ink).copyWith(height: 1.55);
    final label = look.text(size: TextSize.footnote, color: ink.withValues(alpha: 0.75));
    return Container(
      margin: const EdgeInsets.symmetric(vertical: 6),
      decoration: BoxDecoration(color: ink.withValues(alpha: 0.08), borderRadius: BorderRadius.circular(8)),
      clipBehavior: Clip.antiAlias,
      child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, mainAxisSize: MainAxisSize.min, children: [
        // Its language, file and Copy are not the code: left out of a
        // selection.
        SelectionContainer.disabled(
          child: Padding(
            padding: const EdgeInsets.fromLTRB(12, 2, 4, 0),
            child: Row(children: [
              if (f.lang != null) ...[Text(f.lang!, style: label.copyWith(fontWeight: FontWeight.w600)), const SizedBox(width: 8)],
              if (f.file != null)
                Expanded(child: Text(f.file!, style: look.mono(size: TextSize.footnote, color: ink.withValues(alpha: 0.75)), maxLines: 1, overflow: TextOverflow.ellipsis))
              else
                const Spacer(),
              CopyButton(text: b.text, label: 'Copy code'),
            ]),
          ),
        ),
        SingleChildScrollView(
          scrollDirection: Axis.horizontal,
          padding: const EdgeInsets.fromLTRB(12, 2, 12, 10),
          child: marked(b.text, mono),
        ),
      ]),
    );
  }
}
