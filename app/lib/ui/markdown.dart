// Replies as Markdown, as the web page sets them
// (web/page/src/Markdown.tsx, index.css's .prose-chat): GitHub's flavour,
// parsed by package:markdown and drawn here; code blocks with their
// language, their file when the reply names one (fence.ts), and Copy;
// highlighted when they name their language (highlight.dart); tables that
// scroll sideways under their first column, and open full screen; links
// opened in the phone's browser. While a reply
// streams, a thin cursor follows its last word, or waits under the code
// block or table it ends with (index.css's .cursor). Words found in the
// chat (find.dart) are marked where they are drawn.
import 'dart:async';
import 'dart:math' as math;

import 'package:flutter/cupertino.dart';
import 'package:flutter/gestures.dart';
import 'package:flutter/services.dart';
import 'package:markdown/markdown.dart' as md;
import 'package:url_launcher/url_launcher.dart';

import '../core/files.dart' show linkedFile;
import 'file_view.dart' show FileLinks;
import 'find.dart';
import 'highlight.dart';
import 'look.dart';
import 'wide.dart';
import 'selectable.dart';

// Something that reads as a file: with a folder, or a name and an
// extension ("sync.sh"), not a version or a number ("1.2").
final _path = RegExp(r'''^(?:[^\s"'=]*/[^\s"'=]+|[\w-]*[A-Za-z][\w-]*\.[A-Za-z]\w{0,7})$''');

// A code block's language and file, from what follows its opening fence:
// ```ts src/a.ts, ```ts title="src/a.ts" (or file=, filename=),
// ```ts:src/a.ts, or ```src/a.ts, whose language is then its extension.
({String? lang, String? file}) fence(String? lang, String? meta) {
  var l = lang;
  String? file;
  final colon = l?.indexOf(':') ?? -1;
  if (l != null && colon > 0 && _path.hasMatch(l.substring(colon + 1))) {
    file = l.substring(colon + 1);
    l = l.substring(0, colon);
  } else if (l != null && _path.hasMatch(l)) {
    file = l;
    l = RegExp(r'\.([A-Za-z]\w*)$').firstMatch(l)?.group(1)?.toLowerCase();
  }
  if (file == null && meta != null && meta.trim().isNotEmpty) {
    final named = RegExp(r'''(?:^|\s)(?:title|file|filename)=(?:"([^"]+)"|'([^']+)'|(\S+))''').firstMatch(meta);
    final first = meta.trim().split(RegExp(r'\s+')).first;
    file = named != null
        ? (named.group(1) ?? named.group(2) ?? named.group(3))
        : _path.hasMatch(first) && !first.startsWith('//') && !first.contains('://')
            ? first
            : null;
  }
  return (lang: l, file: file);
}

class Markdown extends StatelessWidget {
  const Markdown(this.text, {super.key, this.writing = false, this.source});
  final String text;
  // Still streaming: the cursor at its end.
  final bool writing;
  // What the chat calls it, for the words found in it (find.dart).
  final String? source;

  @override
  Widget build(BuildContext context) {
    final look = Look.of(context);
    final finding = source != null && (Finding.of(context)?.needle ?? '').isNotEmpty;
    // While words are found in it, drawn whole, as they were counted.
    if (!writing || finding) return _Blocks(look, _parse(text), writing: writing, source: source);
    // Being written: the blocks finished kept as drawn, only the last, still
    // growing, parsed and drawn again with each word (blocksOf).
    final parts = blocksOf(text);
    if (parts.length < 2) return _Blocks(look, _parse(text), writing: true);
    return Column(crossAxisAlignment: CrossAxisAlignment.stretch, spacing: 10, children: [
      for (final (i, t) in parts.indexed) i == parts.length - 1 ? _Blocks(look, _parse(t), writing: true) : _finished(look, t),
    ]);
  }
}

// How many times Markdown was parsed, for the tests that check it is not
// parsed again for nothing.
@visibleForTesting
int markdownParses = 0;

List<md.Node> _parse(String text) {
  markdownParses++;
  return md.Document(extensionSet: md.ExtensionSet.gitHubFlavored, encodeHtml: false).parse(text);
}

// Finished blocks of replies being written, as drawn, for the same look: the
// same widget again is not built again. Emptied when it grows large.
final _drawn = <String, (Look, Widget)>{};

Widget _finished(Look look, String text) {
  final kept = _drawn[text];
  if (kept != null && identical(kept.$1, look)) return kept.$2;
  if (_drawn.length > 400) _drawn.clear();
  final w = _Blocks(look, _parse(text));
  _drawn[text] = (look, w);
  return w;
}

// A reply being written, split where one top-level block ends and the next
// begins: at a blank line outside a code fence, before a line that starts at
// the margin and is not a list item, a table row or a quote's next line, as
// the web page's (blocks.ts). A reply with reference links or footnotes,
// which may be defined in another block, stays whole.
List<String> blocksOf(String text) {
  if (RegExp(r'^ {0,3}\[[^\]]+\]:', multiLine: true).hasMatch(text)) return [text];
  final lines = text.split('\n');
  final blocks = <String>[];
  var start = 0;
  String? fence;
  final fenceLine = RegExp(r'^ {0,3}(`{3,}|~{3,})');
  final item = RegExp(r'^([-*+]|\d+[.)])\s');
  for (var i = 0; i < lines.length; i++) {
    final line = lines[i];
    final f = fenceLine.firstMatch(line);
    if (f != null) {
      if (fence == null) {
        fence = f.group(1)![0] * f.group(1)!.length;
      } else if (line.trim().startsWith(fence)) {
        fence = null;
      }
      continue;
    }
    if (fence != null || line.trim().isNotEmpty || i + 1 >= lines.length) continue;
    final next = lines[i + 1];
    if (next.trim().isEmpty || RegExp(r'^\s').hasMatch(next) || item.hasMatch(next) || next.startsWith('|') || next.startsWith('>')) continue;
    blocks.add(lines.sublist(start, i).join('\n'));
    start = i + 1;
  }
  blocks.add(lines.sublist(start).join('\n'));
  return blocks.where((b) => b.trim().isNotEmpty).toList();
}

// Blocks one under another, 0.6em apart, as Native's prose.
class _Blocks extends StatelessWidget {
  const _Blocks(this.look, this.nodes, {this.color, this.writing = false, this.source});
  final Look look;
  final List<md.Node> nodes;
  final Color? color;
  // The cursor after the last block: in its last line, or under it.
  final bool writing;
  // A reply's whole text, named for finding words in it: the matches of
  // each paragraph and code block numbered for the text under it (_Marks).
  final String? source;

  @override
  Widget build(BuildContext context) {
    final source = this.source;
    final f = source == null ? null : Finding.of(context);
    if (source == null || f == null || f.needle.isEmpty) return _column(context);
    final bases = <md.Node, int>{};
    var n = 0;
    for (final u in _units(nodes)) {
      bases[u.key] = n;
      n += _count(u, f.needle);
    }
    return _Marks(needle: f.needle, bases: bases, source: source, shown: f.shownIn(source), child: Builder(builder: _column));
  }

  Widget _column(BuildContext context) {
    final shown = nodes.where((n) => n is md.Element || (n is md.Text && n.text.trim().isNotEmpty)).toList();
    // Code and tables may grow beside the chat's column; the rest is in it
    // (wide.dart).
    final blocks = [
      for (final n in shown)
        if (_block(context, n, writing && identical(n, shown.last)) case final b?) n is md.Element && (n.tag == 'pre' || n.tag == 'table') ? b : InColumn(child: b),
    ];
    final under = writing && (shown.isEmpty || !_inline(shown.last));
    return Column(crossAxisAlignment: CrossAxisAlignment.stretch, spacing: 10, children: [
      ...blocks,
      if (under) const InColumn(loose: true, child: Cursor()),
    ]);
  }

  TextStyle get _prose => look.text(size: TextSize.callout, height: 1.42, color: color);

  // A block the cursor can follow the last word of.
  static bool _inline(md.Node n) => n is md.Text || (n is md.Element && !const {'pre', 'table', 'blockquote', 'hr'}.contains(n.tag));

  Widget? _block(BuildContext context, md.Node n, bool writing) {
    if (n is md.Text) return n.text.trim().isEmpty ? null : _Inline(look, [n], _prose, writing: writing);
    if (n is! md.Element) return null;
    switch (n.tag) {
      case 'p':
        return _Inline(look, n.children ?? const [], _prose, writing: writing);
      case 'h1' || 'h2' || 'h3' || 'h4' || 'h5' || 'h6':
        final size = n.tag == 'h1' ? TextSize.title : TextSize.body;
        return _Inline(look, n.children ?? const [], look.text(size: size, weight: FontWeight.w600, height: 1.3, color: color), writing: writing);
      case 'ul' || 'ol':
        return _list(context, n, writing);
      case 'blockquote':
        return Container(
          padding: const EdgeInsets.only(left: 14),
          decoration: BoxDecoration(border: Border(left: BorderSide(color: look.wash2, width: 2))),
          child: _Blocks(look, n.children ?? const [], color: look.ink2),
        );
      case 'pre':
        return _code(n);
      case 'table':
        return _Table(look, n);
      case 'hr':
        return Container(height: 1, color: look.rule);
      default:
        return _Inline(look, [n], _prose, writing: writing);
    }
  }

  Widget _list(BuildContext context, md.Element n, bool writing) {
    final ordered = n.tag == 'ol';
    final start = int.tryParse(n.attributes['start'] ?? '') ?? 1;
    final items = (n.children ?? const []).whereType<md.Element>().where((e) => e.tag == 'li').toList();
    return Column(crossAxisAlignment: CrossAxisAlignment.stretch, spacing: 4, children: [
      for (final (i, li) in items.indexed)
        Row(crossAxisAlignment: CrossAxisAlignment.start, children: [
          SizedBox(
            width: ordered ? 22 : 18,
            // A disc 6 across, in ink3 as the web page's li::marker,
            // centred on the first line.
            child: ordered
                ? Text('${start + i}.', style: _prose.copyWith(color: look.ink3))
                : SizedBox(
                    height: MediaQuery.textScalerOf(context).scale(_prose.fontSize ?? 15) * (_prose.height ?? 1.42),
                    child: Align(alignment: const Alignment(-0.6, 0), child: Container(width: 6, height: 6, decoration: BoxDecoration(color: look.ink3, shape: BoxShape.circle))),
                  ),
          ),
          Expanded(
            child: (li.children ?? const []).any((c) => c is md.Element && const {'p', 'ul', 'ol', 'pre', 'blockquote', 'table'}.contains(c.tag))
                ? _Blocks(look, li.children!, color: color, writing: writing && i == items.length - 1)
                : _Inline(look, li.children ?? const [], _prose, writing: writing && i == items.length - 1),
          ),
        ]),
    ]);
  }

  // A code block on the grouped grey, with its language, its file and Copy.
  Widget _code(md.Element pre) {
    final code = pre.children?.whereType<md.Element>().firstOrNull;
    final text = _codeText(pre);
    final lang = RegExp(r'language-(\S+)').firstMatch(code?.attributes['class'] ?? '')?.group(1);
    final f = fence(lang, pre.attributes['data-metadata']);
    final mono = look.mono(size: TextSize.footnote, color: look.ink).copyWith(height: 1.6);
    final spans = highlight(text, f.lang, look, mono);
    Widget lines() => spans == null ? Text(text, style: mono, softWrap: false) : Text.rich(spans, softWrap: false);
    // In the chat, the words found in it marked.
    Widget marked(BuildContext context) {
      final marks = _Marks.of(context);
      final first = marks?.bases[pre];
      if (marks == null || first == null) return lines();
      final hits = hitsIn(text, marks.needle, first: first);
      if (hits.isEmpty) return lines();
      final drawn = Text.rich(markSpan(look, spans ?? TextSpan(text: text, style: mono), hits, marks.shown), style: mono, softWrap: false);
      return switch (hits.where((h) => h.n == marks.shown).firstOrNull) {
        final h? => FoundMark(at: (source: marks.source, n: h.n), range: TextRange(start: h.start, end: h.end), child: drawn),
        null => drawn,
      };
    }

    return WideBlock(builder: (context, wide) => Container(
      decoration: BoxDecoration(color: look.card, borderRadius: BorderRadius.circular(12), border: Border.all(color: look.rule, width: 0.5)),
      clipBehavior: Clip.antiAlias,
      child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
        // Its language, file and Copy are not the code: left out of a
        // selection.
        SelectionContainer.disabled(
          child: Padding(
            padding: const EdgeInsets.fromLTRB(12, 4, 4, 0),
            child: Row(children: [
              if (f.lang != null) ...[Text(f.lang!, style: look.text(size: TextSize.footnote, weight: FontWeight.w600, color: look.ink)), const SizedBox(width: 8)],
              if (f.file != null)
                Expanded(child: Text(f.file!, style: look.mono(size: TextSize.footnote, color: look.ink2), maxLines: 1, overflow: TextOverflow.ellipsis, textAlign: TextAlign.left))
              else
                const Spacer(),
              if (wide)
                FullScreenButton(
                  small: true,
                  open: () => FullScreen.open(
                    context,
                    look,
                    Selectable(child: SingleChildScrollView(scrollDirection: Axis.horizontal, child: lines())),
                    title: f.file ?? f.lang,
                  ),
                ),
              if (wide) const SizedBox(width: 8),
              CopyButton(text: text, label: 'Copy code'),
            ]),
          ),
        ),
        SingleChildScrollView(
          scrollDirection: Axis.horizontal,
          padding: const EdgeInsets.fromLTRB(12, 4, 12, 10),
          child: marked(context),
        ),
      ]),
    ));
  }
}

// Inline text: emphasis, code, links and line breaks, in one paragraph.
class _Inline extends StatefulWidget {
  const _Inline(this.look, this.nodes, this.style, {this.writing = false, this.strong});
  final Look look;
  final List<md.Node> nodes;
  final TextStyle style;
  // The colour of bold text, when not the text's.
  final Color? strong;
  // The cursor after the last word.
  final bool writing;

  @override
  State<_Inline> createState() => _InlineState();
}

class _InlineState extends State<_Inline> {
  // The links' taps, made anew with each build and let go of after.
  final _taps = <TapGestureRecognizer>[];
  // While words are found: the chat's marks, each piece of text's matches
  // (in _leaves' order, which the spans are made in), the next piece, where
  // it starts in the text drawn, and where the match shown is in it.
  _Marks? _marks;
  List<List<Hit>>? _hits;
  var _leaf = 0;
  var _offset = 0;
  TextRange? _found;

  @override
  void dispose() {
    _forget();
    super.dispose();
  }

  void _forget() {
    for (final t in _taps) {
      t.dispose();
    }
    _taps.clear();
  }

  @override
  Widget build(BuildContext context) {
    _forget();
    final marks = widget.nodes.isEmpty ? null : _Marks.of(context);
    final first = marks?.bases[widget.nodes.first];
    _marks = first == null ? null : marks;
    _hits = first == null ? null : _inlineHits(_leaves(widget.nodes), marks!.needle, first).$1;
    _leaf = 0;
    _offset = 0;
    _found = null;
    final text = Text.rich(
      TextSpan(children: [
        for (final n in widget.nodes) _span(n, widget.style),
        // Its foot 3 below the line's baseline, as the web's vertical-align.
        if (widget.writing)
          WidgetSpan(
            alignment: PlaceholderAlignment.baseline,
            baseline: TextBaseline.alphabetic,
            child: Transform.translate(offset: const Offset(0, 3), child: const Padding(padding: EdgeInsets.only(left: 2), child: Cursor())),
          ),
      ]),
      style: widget.style,
    );
    final found = _found;
    final shown = _marks?.shown;
    return found == null || shown == null ? text : FoundMark(at: (source: _marks!.source, n: shown), range: found, child: text);
  }

  // A piece of text, its matches marked.
  InlineSpan _piece(String text, TextStyle? s, {TapGestureRecognizer? tap}) {
    final span = TextSpan(text: text, style: s, recognizer: tap);
    final hits = _next();
    final at = _offset;
    _offset += text.length;
    if (hits.isEmpty) return span;
    _see(hits, at);
    return markSpan(widget.look, span, hits, _marks!.shown);
  }

  List<Hit> _next() {
    final hits = _hits;
    return hits == null || _leaf >= hits.length ? const [] : hits[_leaf++];
  }

  // The match shown, if among [hits] (whose places start at [at]).
  void _see(List<Hit> hits, int at) {
    for (final h in hits.where((h) => h.n == _marks!.shown)) {
      final f = _found;
      _found = TextRange(start: math.min(f?.start ?? at + h.start, at + h.start), end: math.max(f?.end ?? 0, at + h.end));
    }
  }

  InlineSpan _span(md.Node n, TextStyle s, {TapGestureRecognizer? tap}) {
    final look = widget.look;
    if (n is md.Text) return _piece(n.text, s, tap: tap);
    if (n is! md.Element) return const TextSpan();
    List<InlineSpan> kids(TextStyle t, {TapGestureRecognizer? tap}) => [for (final c in n.children ?? const <md.Node>[]) _span(c, t, tap: tap)];
    switch (n.tag) {
      case 'strong':
        return TextSpan(children: kids(s.copyWith(fontWeight: FontWeight.w600, color: widget.strong), tap: tap));
      case 'em':
        return TextSpan(children: kids(s.copyWith(fontStyle: FontStyle.italic), tap: tap));
      case 'del':
        return TextSpan(children: kids(s.copyWith(decoration: TextDecoration.lineThrough), tap: tap));
      case 'a':
        // A web address opens outside; a file on the computer (a path, or a
        // file: URL) opens from there (file_view.dart), where the chat can.
        // Any other is its words.
        final href = n.attributes['href'];
        final uri = openable(href);
        final file = uri == null ? linkedFile(href) : null;
        final open = file == null ? null : FileLinks.of(context);
        if (uri == null && open == null) return TextSpan(children: kids(s, tap: tap));
        final t = TapGestureRecognizer()..onTap = uri != null ? () => launchUrl(uri, mode: LaunchMode.externalApplication) : () => open!(file!);
        _taps.add(t);
        return TextSpan(children: kids(s.copyWith(color: look.ink, decoration: TextDecoration.underline, decorationColor: look.ink3), tap: t));
      case 'br':
        return _piece('\n', null);
      case 'img':
        return _piece(n.attributes['alt'] ?? '', s.copyWith(color: look.ink2));
      case 'code':
        // Its own text, in the paragraph's one place.
        final hits = _next();
        _offset += 1;
        final style = look.mono(size: (s.fontSize ?? TextSize.callout) - 2, color: s.color);
        final shown = hits.where((h) => h.n == _marks?.shown).firstOrNull;
        final Widget text = hits.isEmpty ? Text(n.textContent, style: style) : Text.rich(markSpan(look, TextSpan(text: n.textContent), hits, _marks!.shown), style: style);
        return WidgetSpan(
          alignment: PlaceholderAlignment.baseline,
          baseline: TextBaseline.alphabetic,
          child: Container(
            padding: const EdgeInsets.symmetric(horizontal: 5, vertical: 1),
            decoration: BoxDecoration(color: look.wash, borderRadius: BorderRadius.circular(4)),
            child: shown == null ? text : FoundMark(at: (source: _marks!.source, n: shown.n), range: TextRange(start: shown.start, end: shown.end), child: text),
          ),
        );
      default:
        return TextSpan(children: kids(s, tap: tap));
    }
  }
}

// A link a reply may open, in the phone's browser or mail: http, https and
// mailto only, so that what a host sends cannot open the phone's other
// apps; null for anything else, which shows as a link and does nothing.
Uri? openable(String? href) {
  final uri = Uri.tryParse(href ?? '');
  return uri != null && const {'http', 'https', 'mailto'}.contains(uri.scheme.toLowerCase()) ? uri : null;
}

// A table on a card, as the web page's Table.tsx: its head on the grey,
// its first column heavier, each column a readable width, and sideways
// when wider than the reply. Then its first column stays in view while the
// rest scroll under it, the edge that hides more fades what is under it,
// and under it are how many columns are out of sight to the right, which
// scrolls to them, and Full screen, which opens it on a page of its own,
// where a phone turned sideways shows more.
class _Table extends StatelessWidget {
  const _Table(this.look, this.table);
  final Look look;
  final md.Element table;

  @override
  Widget build(BuildContext context) => WideBlock(
        builder: (context, _) => Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
          TableView(look, table, onWide: (context) => FullScreen.open(context, look, Selectable(child: TableView(look, table)))),
        ]),
      );
}

class TableView extends StatefulWidget {
  const TableView(this.look, this.table, {super.key, this.onWide});
  final Look look;
  final md.Element table;
  // Full screen, offered while the table is wider than its place.
  final void Function(BuildContext context)? onWide;

  @override
  State<TableView> createState() => _TableViewState();
}

class _TableViewState extends State<TableView> {
  final _scroll = ScrollController();
  final _first = GlobalKey();
  final _table = GlobalKey();
  // The head row's cells, to tell which columns are out of sight.
  final _heads = <GlobalKey>[];
  // A drag begun on the held first column, passed to the rest's scroll.
  Drag? _drag;
  // The first column's width, once laid out, while the table is wide.
  double? _pinned;
  var _wide = false;

  @override
  void dispose() {
    _scroll.dispose();
    super.dispose();
  }

  // Whether it is wider than its place, and how wide its first column is:
  // after each layout, since a table still streaming in grows.
  void _measure() {
    if (!mounted || !_scroll.hasClients) return;
    final wide = _scroll.position.maxScrollExtent > 1;
    final box = _first.currentContext?.findRenderObject() as RenderBox?;
    final pinned = wide && box != null && box.hasSize ? box.size.width : null;
    if (wide != _wide || pinned != _pinned) {
      setState(() {
        _wide = wide;
        _pinned = pinned;
      });
    }
  }

  // The columns whose end is out of sight to the right, and where the
  // first of them starts.
  (int, double) _hidden() {
    final table = _table.currentContext?.findRenderObject() as RenderBox?;
    if (table == null || !_scroll.hasClients) return (0, 0);
    final edge = _scroll.offset + _scroll.position.viewportDimension;
    var count = 0;
    var first = double.infinity;
    for (final k in _heads) {
      final box = k.currentContext?.findRenderObject() as RenderBox?;
      if (box == null || !box.hasSize) continue;
      final at = box.localToGlobal(Offset.zero, ancestor: table).dx;
      if (at + box.size.width > edge + 1) {
        count++;
        if (at < first) first = at;
      }
    }
    return (count, first);
  }

  // To the first column out of sight, next to the first column held, a
  // little of the one before it under the fade.
  void _more() {
    final (_, first) = _hidden();
    if (!first.isFinite) return;
    final to = math.min(_scroll.position.maxScrollExtent, math.max(0.0, first - (_pinned ?? 0) - 16));
    if (MediaQuery.disableAnimationsOf(context)) {
      _scroll.jumpTo(to);
    } else {
      _scroll.animateTo(to, duration: const Duration(milliseconds: 300), curve: Curves.easeOutCubic);
    }
  }

  Widget _grid(List<(bool, List<md.Element>)> rows, int cols, double width, {required bool copy}) {
    final look = widget.look;
    final cell = look.text(size: TextSize.callout, height: 1.45);
    if (!copy) {
      while (_heads.length < cols) {
        _heads.add(GlobalKey());
      }
    }
    return Table(
      key: copy ? null : _table,
      defaultColumnWidth: MaxColumnWidth(const IntrinsicColumnWidth(), FixedColumnWidth(width / (cols == 0 ? 1 : cols))),
      defaultVerticalAlignment: TableCellVerticalAlignment.top,
      children: [
        for (final (i, (head, cells)) in rows.indexed)
          TableRow(
            decoration: BoxDecoration(
              color: head ? look.wash : null,
              border: i == rows.length - 1 ? null : Border(bottom: BorderSide(color: look.rule)),
            ),
            children: [
              for (var c = 0; c < cols; c++)
                Padding(
                  key: copy || i != 0 ? null : c == 0 ? _first : _heads[c],
                  padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 7),
                  child: ConstrainedBox(
                    constraints: BoxConstraints(maxWidth: c == 0 ? 160 : 256),
                    // An empty cell a space, so that a selection copies
                    // its tab and the columns after it stay in place.
                    child: c < cells.length && cells[c].textContent.trim().isNotEmpty
                        ? _Inline(look, cells[c].children ?? const [],
                            head ? cell.copyWith(fontSize: TextSize.footnote, fontWeight: FontWeight.w600, color: look.ink2) : c == 0 ? cell.copyWith(fontWeight: FontWeight.w600) : cell)
                        : Text(' ', style: cell),
                  ),
                ),
            ],
          ),
      ],
    );
  }

  @override
  Widget build(BuildContext context) {
    final look = widget.look;
    final rows = _rows(widget.table);
    final cols = rows.fold(0, (n, r) => r.$2.length > n ? r.$2.length : n);
    WidgetsBinding.instance.addPostFrameCallback((_) => _measure());
    // Fading what is under it into the card, so that the column cut
    // there reads as going on.
    Widget edge(bool left) => IgnorePointer(
          child: Container(
            width: left ? 16 : 44,
            decoration: BoxDecoration(
              gradient: LinearGradient(
                begin: left ? Alignment.centerLeft : Alignment.centerRight,
                end: left ? Alignment.centerRight : Alignment.centerLeft,
                colors: [look.card, look.card.withValues(alpha: 0)],
                stops: [left ? 0 : 0.15, 1],
              ),
            ),
          ),
        );
    final pinned = _pinned;
    return Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
      Container(
        decoration: BoxDecoration(color: look.card, borderRadius: BorderRadius.circular(12), border: Border.all(color: look.rule)),
        clipBehavior: Clip.antiAlias,
        // At least as wide as the reply, each column its share or more.
        child: LayoutBuilder(
          builder: (context, box) => NotificationListener<ScrollMetricsNotification>(
            onNotification: (_) {
              _measure();
              return false;
            },
            child: Stack(children: [
              SingleChildScrollView(controller: _scroll, scrollDirection: Axis.horizontal, child: Lines(beside: '\t', child: _grid(rows, cols, box.maxWidth, copy: false))),
              if (pinned != null) ...[
                // The first column, held: the same table again, so that its
                // rows are as tall, clipped to that column, with a rule.
                Positioned(
                  left: 0,
                  top: 0,
                  bottom: 0,
                  width: pinned + 1,
                  // A copy for the eye, left out of a selection as of
                  // the screen reader.
                  child: ExcludeSemantics(
                    child: SelectionContainer.disabled(
                      child: GestureDetector(
                        onHorizontalDragStart: (d) => _drag = _scroll.position.drag(d, () => _drag = null),
                        onHorizontalDragUpdate: (d) => _drag?.update(d),
                        onHorizontalDragEnd: (d) => _drag?.end(d),
                        onHorizontalDragCancel: () => _drag?.cancel(),
                        child: DecoratedBox(
                          position: DecorationPosition.foreground,
                          decoration: BoxDecoration(border: Border(right: BorderSide(color: look.rule))),
                          child: ClipRect(
                            child: OverflowBox(
                              alignment: Alignment.topLeft,
                              minWidth: 0,
                              maxWidth: double.infinity,
                              // On the card, opaque, so that the rest scroll
                              // under it.
                              child: ColoredBox(color: look.card, child: _grid(rows, cols, box.maxWidth, copy: true)),
                            ),
                          ),
                        ),
                      ),
                    ),
                  ),
                ),
                // The edges that hide more, faded.
                ListenableBuilder(
                  listenable: _scroll,
                  builder: (context, _) {
                    final at = _scroll.hasClients ? _scroll.offset : 0.0;
                    final end = _scroll.hasClients ? _scroll.position.maxScrollExtent : 0.0;
                    return Positioned.fill(
                      child: Row(children: [
                        SizedBox(width: pinned + 1),
                        if (at > 1) edge(true),
                        const Spacer(),
                        if (at < end - 1) edge(false),
                      ]),
                    );
                  },
                ),
              ],
            ]),
          ),
        ),
      ),
      if (_wide && widget.onWide != null)
        SelectionContainer.disabled(
          child: Padding(
            padding: const EdgeInsets.only(top: 6),
            child: ListenableBuilder(
              listenable: _scroll,
              builder: (context, _) {
                final (hidden, _) = _hidden();
                Widget link(String label, IconData? lead, IconData? trail, VoidCallback tap, {FontWeight weight = FontWeight.w400}) => Semantics(
                      button: true,
                      label: label,
                      excludeSemantics: true,
                      onTap: tap,
                      child: GestureDetector(
                        behavior: HitTestBehavior.opaque,
                        onTap: tap,
                        child: ConstrainedBox(
                          constraints: const BoxConstraints(minHeight: 32, minWidth: 44),
                          child: Row(mainAxisSize: MainAxisSize.min, spacing: 5, children: [
                            if (lead != null) Icon(lead, size: 15, color: look.ink),
                            Text(label, style: look.text(size: TextSize.callout, weight: weight, color: look.ink)),
                            if (trail != null) Icon(trail, size: 13, color: look.ink),
                          ]),
                        ),
                      ),
                    );
                return Wrap(spacing: 20, crossAxisAlignment: WrapCrossAlignment.center, children: [
                  if (hidden > 0) link(hidden == 1 ? '1 more column' : '$hidden more columns', null, CupertinoIcons.chevron_right, _more, weight: FontWeight.w500),
                  link('Full screen', CupertinoIcons.arrow_up_left_arrow_down_right, null, () => widget.onWide!(context)),
                ]);
              },
            ),
          ),
        ),
    ]);
  }
}

// A table's rows, each whether it is its head and its cells.
List<(bool, List<md.Element>)> _rows(md.Element table) {
  final rows = <(bool, List<md.Element>)>[];
  void walk(md.Element e) {
    for (final c in (e.children ?? const <md.Node>[]).whereType<md.Element>()) {
      if (c.tag == 'tr') {
        rows.add((c.children!.whereType<md.Element>().any((x) => x.tag == 'th'), c.children!.whereType<md.Element>().toList()));
      } else {
        walk(c);
      }
    }
  }

  walk(table);
  return rows;
}

// A reply in plain words, for a peek at it in a few lines: its marks gone,
// each block on a line, a table's rows with their cells apart, a code
// block's code as written.
String plainOf(String text) {
  final lines = <String>[];
  void block(md.Node n) {
    if (n is! md.Element) {
      final t = n.textContent.trim();
      if (t.isNotEmpty) lines.add(t);
      return;
    }
    switch (n.tag) {
      case 'table':
        for (final (_, cells) in _rows(n)) {
          lines.add(cells.map((c) => c.textContent.trim()).join(' · '));
        }
      case 'pre':
        lines.add(_codeText(n));
      case 'ul' || 'ol' || 'blockquote':
        for (final c in n.children ?? const <md.Node>[]) {
          block(c);
        }
      case 'li' when (n.children ?? const []).any((c) => c is md.Element && const {'p', 'ul', 'ol', 'pre', 'table', 'blockquote'}.contains(c.tag)):
        for (final c in n.children!) {
          block(c);
        }
      case 'hr':
        break;
      default:
        final t = n.textContent.trim();
        if (t.isNotEmpty) lines.add(t);
    }
  }

  for (final n in _parse(text)) {
    block(n);
  }
  return lines.join('\n');
}

// A code block's code, as drawn.
String _codeText(md.Element pre) => (pre.children?.whereType<md.Element>().firstOrNull?.textContent ?? pre.textContent).replaceFirst(RegExp(r'\n$'), '');

// --- Words found (find.dart) ---------------------------------------------
//
// What a reader sees of Markdown, in the order it reads, as _Blocks,
// _Inline and TableView draw it: each paragraph's inline nodes (a
// heading's, a list item's, a table cell's), known by the first of them,
// and each code block's code, by its pre. A list's numbers and a code
// block's language, file and Copy are not what was written.
typedef _Unit = ({md.Node key, List<md.Node>? inline, String? code});

List<_Unit> _units(List<md.Node> nodes) {
  final out = <_Unit>[];
  void inline(List<md.Node> ns) {
    if (ns.isNotEmpty) out.add((key: ns.first, inline: ns, code: null));
  }

  void blocks(List<md.Node> ns) {
    for (final n in ns) {
      if (n is md.Text) {
        if (n.text.trim().isNotEmpty) inline([n]);
        continue;
      }
      if (n is! md.Element) continue;
      switch (n.tag) {
        case 'p' || 'h1' || 'h2' || 'h3' || 'h4' || 'h5' || 'h6':
          inline(n.children ?? const []);
        case 'ul' || 'ol':
          for (final li in (n.children ?? const []).whereType<md.Element>().where((e) => e.tag == 'li')) {
            if ((li.children ?? const []).any((c) => c is md.Element && const {'p', 'ul', 'ol', 'pre', 'blockquote', 'table'}.contains(c.tag))) {
              blocks(li.children!);
            } else {
              inline(li.children ?? const []);
            }
          }
        case 'blockquote':
          blocks(n.children ?? const []);
        case 'pre':
          out.add((key: n, inline: null, code: _codeText(n)));
        case 'table':
          for (final (_, cells) in _rows(n)) {
            for (final c in cells) {
              if (c.textContent.trim().isNotEmpty) inline(c.children ?? const []);
            }
          }
        case 'hr':
          break;
        default:
          inline([n]);
      }
    }
  }

  blocks(nodes);
  return out;
}

// The pieces of text inline nodes are drawn as, in the order _Inline makes
// their spans; inline code is a piece of its own, drawn apart.
typedef _Leaf = ({String text, bool code});

List<_Leaf> _leaves(List<md.Node> nodes) {
  final out = <_Leaf>[];
  void walk(md.Node n) {
    if (n is md.Text) out.add((text: n.text, code: false));
    if (n is! md.Element) return;
    switch (n.tag) {
      case 'br':
        out.add((text: '\n', code: false));
      case 'img':
        out.add((text: n.attributes['alt'] ?? '', code: false));
      case 'code':
        out.add((text: n.textContent, code: true));
      default:
        for (final c in n.children ?? const <md.Node>[]) {
          walk(c);
        }
    }
  }

  for (final n in nodes) {
    walk(n);
  }
  return out;
}

// Each piece's matches, numbered from [first], and how many there are. The
// text between two inline codes is searched as one, so a match may run
// across bold or a link; each inline code alone.
(List<List<Hit>>, int) _inlineHits(List<_Leaf> leaves, String needle, int first) {
  final per = [for (final _ in leaves) <Hit>[]];
  var n = first;
  var i = 0;
  while (i < leaves.length) {
    if (leaves[i].code) {
      final hits = hitsIn(leaves[i].text, needle, first: n);
      per[i].addAll(hits);
      n += hits.length;
      i++;
      continue;
    }
    final from = i;
    final text = StringBuffer();
    final starts = <int>[];
    while (i < leaves.length && !leaves[i].code) {
      starts.add(text.length);
      text.write(leaves[i].text);
      i++;
    }
    for (final h in hitsIn(text.toString(), needle, first: n)) {
      n = h.n + 1;
      for (var j = from; j < i; j++) {
        final o = starts[j - from];
        final start = math.max(h.start, o), end = math.min(h.end, o + leaves[j].text.length);
        if (end > start) per[j].add((start: start - o, end: end - o, n: h.n));
      }
    }
  }
  return (per, n - first);
}

int _count(_Unit u, String needle) => u.code != null ? hitsIn(u.code!, needle).length : _inlineHits(_leaves(u.inline!), needle, 0).$2;

// Markdown as parsed for finding words, by its text: emptied when it grows
// large.
final _unitsOf = <String, List<_Unit>>{};

// How many matches of [needle] (needleOf) Markdown [text] has, as drawn.
int countInMarkdown(String text, String needle) {
  if (needle.isEmpty) return 0;
  var units = _unitsOf[text];
  if (units == null) {
    if (_unitsOf.length > 400) _unitsOf.clear();
    units = _unitsOf[text] = _units(md.Document(extensionSet: md.ExtensionSet.gitHubFlavored, encodeHtml: false).parse(text));
  }
  return units.fold(0, (n, u) => n + _count(u, needle));
}

// The words found in a reply, for the text drawn under its blocks: the
// first match's number in each paragraph and code block (_units' keys),
// and the one shown, if it is in this reply's block.
class _Marks extends InheritedWidget {
  const _Marks({required this.needle, required this.bases, required this.source, required this.shown, required super.child});
  final String needle;
  final Map<md.Node, int> bases;
  final String source;
  final int? shown;

  static _Marks? of(BuildContext context) => context.dependOnInheritedWidgetOfExactType<_Marks>();

  @override
  bool updateShouldNotify(_Marks old) => old.needle != needle || old.shown != shown || !identical(old.bases, bases);
}

// Copy, then Copied for a moment; a control, left out of a selection.
class CopyButton extends StatefulWidget {
  const CopyButton({super.key, required this.text, required this.label});
  final String text;
  final String label;

  @override
  State<CopyButton> createState() => _CopyButtonState();
}

class _CopyButtonState extends State<CopyButton> {
  var _copied = false;

  @override
  Widget build(BuildContext context) {
    final look = Look.of(context);
    return SelectionContainer.disabled(
      child: Semantics(
        button: true,
        label: widget.label,
        child: GestureDetector(
          behavior: HitTestBehavior.opaque,
          onTap: () async {
            await Clipboard.setData(ClipboardData(text: widget.text));
            if (!mounted) return;
            setState(() => _copied = true);
            await Future<void>.delayed(const Duration(milliseconds: 1500));
            if (mounted) setState(() => _copied = false);
          },
          child: ConstrainedBox(
            constraints: const BoxConstraints(minHeight: 32),
            child: Padding(
              padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 8),
              child: Text(_copied ? 'Copied' : 'Copy', style: look.text(size: TextSize.footnote, weight: FontWeight.w500, color: look.ink3)),
            ),
          ),
        ),
      ),
    );
  }
}

// A line under a chat's header in Markdown, as the web's .notice: small,
// its paragraphs close together, its figures in ink.
class NoticeText extends StatelessWidget {
  const NoticeText(this.text, {super.key, required this.color});
  final String text;
  final Color color;

  @override
  Widget build(BuildContext context) {
    final look = Look.of(context);
    final style = look.text(size: TextSize.footnote, height: 1.45, color: color);
    final nodes = md.Document(extensionSet: md.ExtensionSet.gitHubFlavored, encodeHtml: false).parse(text);
    return Column(crossAxisAlignment: CrossAxisAlignment.stretch, spacing: 2, children: [
      for (final n in nodes)
        _Inline(look, n is md.Element && n.tag == 'p' ? n.children ?? const [] : [n], style, strong: look.ink),
    ]);
  }
}

// The cursor of a reply still streaming, as Native's (index.css's cards
// .cursor): a block in the accent, as tall as a line of its text,
// blinking as the web's does (steps(2) over each half second: full, half,
// none, half); steady when the phone asks for less motion.
class Cursor extends StatefulWidget {
  const Cursor({super.key});

  @override
  State<Cursor> createState() => _CursorState();
}

class _CursorState extends State<Cursor> {
  static const _blink = [1.0, 0.5, 0.0, 0.5];
  // A quarter second each; four frames a second.
  Timer? _tick;
  var _step = 0;

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    _tick?.cancel();
    _step = 0;
    _tick = MediaQuery.disableAnimationsOf(context) ? null : Timer.periodic(const Duration(milliseconds: 250), (_) => setState(() => _step = (_step + 1) % 4));
  }

  @override
  void dispose() {
    _tick?.cancel();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) => Opacity(
        opacity: _blink[_step],
        child: Container(width: 9, height: 17.6, decoration: BoxDecoration(color: Look.of(context).accent, borderRadius: BorderRadius.circular(2))),
      );
}
