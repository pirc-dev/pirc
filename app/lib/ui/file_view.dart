// A file on the session's computer, from a link to it in a reply, as the
// web page's (web/page/src/FileView.tsx): full screen, read from the
// computer as it opens (core/files.dart). Markdown drawn, text and code as
// a code block, an image shown; a PDF, anything else, or anything bigger
// than the app shows, said so, for the web app to download. Links in a
// Markdown file are to files beside it. Reading stops when the view
// closes; a big text is shown plain and in parts, a picture decoded no
// bigger than the screen.
import 'dart:convert';
import 'dart:typed_data';

import 'package:flutter/cupertino.dart';

import '../core/files.dart';
import 'look.dart';
import 'markdown.dart';
import 'wide.dart';

/// Opens a file a link in a reply names; absent, links to files are their words.
class FileLinks extends InheritedWidget {
  const FileLinks({super.key, required this.open, required super.child});
  final void Function(String path)? open;

  static void Function(String path)? of(BuildContext context) => context.dependOnInheritedWidgetOfExactType<FileLinks>()?.open;

  @override
  bool updateShouldNotify(FileLinks old) => old.open != open;
}

typedef ReadPiece = Future<FilePiece> Function(String path, int offset);

/// Opens [path] full screen, read with [read].
void openFile(BuildContext context, ReadPiece read, String path) {
  final look = Look.of(context);
  FullScreen.open(context, look, FileBody(path: path, read: read), title: path, wraps: true);
}

// Highlighting a big file would hold the app: past this, plain.
const _highlightMax = 256 * 1024;
// Drawing a big Markdown file would too: past this, its text, plain.
const markdownMax = 512 * 1024;
// Plain text is laid out in parts of about this many characters, each cut
// at a line's end.
const textPart = 64 * 1024;

class FileBody extends StatefulWidget {
  const FileBody({super.key, required this.path, required this.read});
  final String path;
  final ReadPiece read;

  @override
  State<FileBody> createState() => _FileBodyState();
}

class _FileBodyState extends State<FileBody> {
  var _got = 0;
  var _size = 0;
  String? _why;
  FileKind? _kind;
  Uint8List? _data;
  var _gone = false;

  @override
  void initState() {
    super.initState();
    _load();
  }

  @override
  void dispose() {
    _gone = true;
    super.dispose();
  }

  Future<FilePiece> _read(int offset) async {
    try {
      return await widget.read(widget.path, offset);
    } catch (e) {
      return FilePiece.refused(4, '$e');
    }
  }

  Future<void> _load() async {
    final first = await _read(0);
    if (_gone) return;
    if (!first.ok) return setState(() => _why = fileRefusal(first.code, first.message));
    final kind = fileKind(baseName(widget.path), first.mediaType, first.data!);
    final name = baseName(widget.path);
    if (kind == FileKind.pdf || kind == FileKind.other) {
      return setState(() => _why = '$name (${sizeText(first.size)}) is not something the app shows: open the chat in PiRC\'s web app to download it.');
    }
    if (first.size > viewMax[kind]!) {
      return setState(() => _why = '$name is ${sizeText(first.size)}, too big to show here: open the chat in PiRC\'s web app to download it.');
    }
    setState(() {
      _got = first.data!.length;
      _size = first.size;
    });
    final r = await readFile(_read, first: first, max: viewMax[kind]!, stopped: () => _gone, got: (got, size) {
      if (_gone) return;
      setState(() {
        _got = got;
        _size = size;
      });
    });
    if (_gone) return;
    setState(() {
      if (r.data == null) {
        _why = r.why;
      } else {
        _kind = kind;
        _data = r.data;
      }
    });
  }

  @override
  Widget build(BuildContext context) {
    final look = Look.of(context);
    final why = _why;
    if (why != null) return Text(why, style: look.text(color: look.ink2));
    final data = _data;
    if (data == null) {
      final pct = _size == 0 ? '' : ' ${(_got * 100 / _size).floor()}%';
      return Row(spacing: 10, children: [const CupertinoActivityIndicator(), Text('Reading ${baseName(widget.path)}…$pct', style: look.text(color: look.ink2))]);
    }
    final Widget shown;
    if (_kind == FileKind.image) {
      // Decoded no bigger than the screen, never larger than it is.
      final mq = MediaQuery.of(context);
      final px = (mq.size.longestSide * mq.devicePixelRatio).ceil();
      shown = Image(
        image: ResizeImage(MemoryImage(data), width: px, height: px, policy: ResizeImagePolicy.fit),
        semanticLabel: baseName(widget.path),
        errorBuilder: (_, _, _) => Text('The image could not be shown.', style: look.text(color: look.ink2)),
      );
    } else {
      final text = _decode(data);
      shown = _kind == FileKind.markdown && text.length <= markdownMax
          ? Markdown(text)
          : _kind == FileKind.markdown || text.length > _highlightMax
              ? Column(crossAxisAlignment: CrossAxisAlignment.start, children: [for (final part in textParts(text)) Text(part, style: look.mono(size: TextSize.footnote))])
              : Markdown(fenced(text, languageOf(widget.path)));
    }
    // A link in the file is to a file beside it, opened from the computer too.
    return FileLinks(open: (to) => openFile(context, widget.read, beside(widget.path, to)), child: shown);
  }
}

String _decode(Uint8List data) => const Utf8Decoder(allowMalformed: true).convert(data);

/// [text] in parts of about [textPart] characters, each ending at a line's
/// end where there is one, so that no one paragraph is laid out whole.
List<String> textParts(String text) {
  final out = <String>[];
  var at = 0;
  while (at < text.length) {
    var end = at + textPart;
    if (end >= text.length) {
      end = text.length;
    } else {
      final nl = text.lastIndexOf('\n', end);
      if (nl > at) end = nl;
    }
    out.add(text.substring(at, end));
    // The line's end itself starts no part.
    at = end < text.length && text.codeUnitAt(end) == 10 ? end + 1 : end;
  }
  return out;
}
