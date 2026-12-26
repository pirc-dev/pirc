// A file on a session's computer, for a link to it in a reply, as the web
// page's (web/core/files.ts): read from pircd (session.proto, ItemDetail
// part 6) a piece at a time, a few pieces on their way at once, the pieces
// after the first at the first's stride, and what is still missing then
// asked for in order. A size or a time of change that differs between
// pieces means the file changed while it was read: it is read again from
// the start, once. A computer busy reading other files is asked again for
// a while.
import 'dart:convert';
import 'dart:math' as math;
import 'dart:typed_data';

/// A piece's answer: its bytes, or session.proto's rejection code and why.
class FilePiece {
  const FilePiece(this.data, this.size, this.mediaType, this.more, {this.modifiedAt = 0}) : code = 0, message = '';
  const FilePiece.refused(this.code, this.message) : data = null, size = 0, mediaType = '', more = false, modifiedAt = 0;
  final Uint8List? data;
  /// When the file last changed, in milliseconds (0 from an older computer).
  final int modifiedAt;
  final int size;
  final String mediaType;
  final bool more;
  final int code;
  final String message;
  bool get ok => data != null;
}

/// Pieces asked for before the first of them is answered, at most.
const fileFlight = 2;

/// How long a busy computer is asked again, and how often.
const busyTries = 40;
const busyWait = Duration(milliseconds: 250);

/// Why a file is not read: only pircd reads them, for a computer connected now.
const noFiles = "opening a file needs the computer connected, with PiRC's pircd running there";

/// The words for a refusal of a file: an older computer does not read them.
String fileRefusal(int code, String message) {
  if (code == 8) return "The computer's PiRC is older than file links: update it to open files from here.";
  return message.isEmpty ? 'The computer did not give the file.' : message[0].toUpperCase() + message.substring(1);
}

/// The file whole, or why not.
typedef FileRead = ({Uint8List? data, String mediaType, String? why});

/// [stopped] says the reading is no longer wanted: it stops asking.
Future<FileRead> readFile(Future<FilePiece> Function(int offset) asked, {FilePiece? first, required int max, void Function(int got, int size)? got, int flight = fileFlight, bool Function()? stopped, Duration busy = busyWait}) async {
  final stop = stopped ?? () => false;
  Future<FilePiece> read(int at) async {
    for (var i = 0; ; i++) {
      final p = await asked(at);
      if (p.ok || p.code != 2 || i >= busyTries || stop()) return p;
      await Future<void>.delayed(busy);
    }
  }

  var head0 = first;
  for (var attempt = 0; attempt < 2; attempt++) {
    final head = head0 ?? await read(0);
    head0 = null;
    if (!head.ok) return (data: null, mediaType: '', why: fileRefusal(head.code, head.message));
    final size = head.size;
    final when = head.modifiedAt;
    bool same(FilePiece p) => p.size == size && p.modifiedAt == when;
    if (size > max) return (data: null, mediaType: '', why: 'It is ${sizeText(size)}; a file is ${sizeText(max)} at most here.');
    final out = Uint8List(size);
    final have = <(int, int)>[];
    void put(int at, Uint8List data) {
      final n = math.max(0, math.min(data.length, size - at));
      out.setRange(at, at + n, data);
      have.add((at, at + n));
    }

    put(0, head.data!);
    var changed = false;
    String? failed;
    final stride = head.data!.length;
    if (head.more && stride > 0) {
      final offsets = [for (var at = stride; at < size; at += stride) at];
      var next = 0;
      Future<void> worker() async {
        while (next < offsets.length && !changed && failed == null && !stop()) {
          final at = offsets[next++];
          final p = await read(at);
          if (!p.ok) {
            failed ??= fileRefusal(p.code, p.message);
          } else if (!same(p)) {
            changed = true;
          } else {
            put(at, p.data!);
            got?.call(_covered(have), size);
          }
        }
      }

      await Future.wait([for (var i = 0; i < math.min(flight, offsets.length); i++) worker()]);
    }
    if (stop()) return (data: null, mediaType: '', why: 'Stopped.');
    if (failed != null) return (data: null, mediaType: '', why: failed);
    while (!changed && _covered(have) < size && !stop()) {
      final at = _covered(have);
      final p = await read(at);
      if (!p.ok) return (data: null, mediaType: '', why: fileRefusal(p.code, p.message));
      if (!same(p)) {
        changed = true;
      } else if (p.data!.isEmpty) {
        return (data: null, mediaType: '', why: 'The file ended before its size.');
      } else {
        put(at, p.data!);
      }
      got?.call(_covered(have), size);
    }
    if (stop()) return (data: null, mediaType: '', why: 'Stopped.');
    if (!changed) return (data: out, mediaType: head.mediaType, why: null);
  }
  return (data: null, mediaType: '', why: 'The file changed while it was read.');
}

// The bytes from the start held without a gap.
int _covered(List<(int, int)> have) {
  final sorted = [...have]..sort((a, b) => a.$1.compareTo(b.$1));
  var end = 0;
  for (final (s, e) in sorted) {
    if (s > end) break;
    end = math.max(end, e);
  }
  return end;
}

String sizeText(int n) => n >= 1 << 20 ? '${(n / (1 << 20)).toStringAsFixed(n >= 10 << 20 ? 0 : 1)} MiB' : '${math.max(1, (n / 1024).ceil())} KiB';

/// How a file is shown: by its type and name, and for text by its bytes.
enum FileKind { markdown, text, image, pdf, other }

final _textNames = RegExp(r'\.(ts|tsx|js|jsx|mjs|cjs|json|jsonl|ya?ml|toml|ini|conf|cfg|env|sh|bash|zsh|fish|py|rb|go|rs|java|kt|kts|swift|c|h|cc|cpp|hpp|m|mm|cs|php|pl|lua|sql|dart|proto|gradle|css|scss|less|html?|xml|svg|vue|svelte|txt|log|csv|tsv|diff|patch|lock|gitignore|dockerfile|makefile)$', caseSensitive: false);
const _imageTypes = {'image/png', 'image/jpeg', 'image/gif', 'image/webp'};

FileKind fileKind(String name, String mediaType, Uint8List head) {
  if (RegExp(r'\.(md|markdown)$', caseSensitive: false).hasMatch(name) || mediaType == 'text/markdown') return FileKind.markdown;
  if (_imageTypes.contains(mediaType)) return FileKind.image;
  if (mediaType == 'application/pdf') return FileKind.pdf;
  if (mediaType.startsWith('text/') || mediaType == 'application/json' || mediaType == 'image/svg+xml' || _textNames.hasMatch(name)) return FileKind.text;
  return looksLikeText(head) ? FileKind.text : FileKind.other;
}

/// UTF-8 with no NUL in its first 8 KiB (a character cut at its end allowed).
bool looksLikeText(Uint8List head) {
  var b = head.length > 8192 ? Uint8List.sublistView(head, 0, 8192) : head;
  if (b.contains(0)) return false;
  // A character cut at the end: up to three bytes of it left off.
  for (var cut = 0; cut < 4 && cut <= b.length; cut++) {
    try {
      utf8.decode(Uint8List.sublistView(b, 0, b.length - cut));
      return true;
    } on FormatException {
      if (head.length <= 8192) return false;
    }
  }
  return false;
}

/// What each kind shows here, at most; past it, not shown.
const viewMax = {FileKind.markdown: 4 << 20, FileKind.text: 4 << 20, FileKind.image: 32 << 20, FileKind.pdf: 0, FileKind.other: 0};

/// A link's file: the path it names, or null for a web address.
String? linkedFile(String? href) {
  if (href == null || href.isEmpty) return null;
  if (RegExp(r'^file:', caseSensitive: false).hasMatch(href)) {
    final uri = Uri.tryParse(href);
    if (uri == null) return null;
    try {
      return Uri.decodeComponent(uri.path);
    } on ArgumentError {
      return uri.path;
    }
  }
  if (RegExp(r'^[a-z][a-z\d+.-]*:', caseSensitive: false).hasMatch(href) || RegExp(r'^[#?]').hasMatch(href) || href.startsWith('//')) return null;
  final path = href.replaceFirst(RegExp(r'#.*$'), '');
  if (path.isEmpty) return null;
  try {
    return Uri.decodeComponent(path);
  } on ArgumentError {
    return path;
  }
}

/// A path's last part, for a title.
String baseName(String path) {
  final parts = path.replaceFirst(RegExp(r':\d+(?:[:-]\d+)?$'), '').split('/').where((x) => x.isNotEmpty);
  return parts.isEmpty ? path : parts.last;
}

/// The language a code block of the file names, by its extension.
String? languageOf(String name) => RegExp(r'\.([A-Za-z]\w*)$').firstMatch(baseName(name))?.group(1)?.toLowerCase();

/// The file as a code block, its fence longer than any run of backticks in it.
String fenced(String text, String? lang) {
  var longest = 2;
  for (final m in RegExp('`{3,}').allMatches(text)) {
    longest = math.max(longest, m.group(0)!.length);
  }
  final fence = '`' * (longest + 1);
  return '$fence${lang ?? ''}\n$text${text.endsWith('\n') ? '' : '\n'}$fence\n';
}

/// A link in a file to another: one with no folder of its own is in the
/// file's folder.
String beside(String path, String to) {
  if (to.startsWith('/') || to == '~' || to.startsWith('~/') || RegExp(r'^file:', caseSensitive: false).hasMatch(to)) return to;
  final base = path.replaceFirst(RegExp(r':\d+(?:[:-]\d+)?$'), '');
  final slash = base.lastIndexOf('/');
  if (slash < 0) return to;
  final parts = base.substring(0, slash).split('/');
  final keep = parts.first == '' || parts.first == '~' ? 1 : 0;
  for (final x in to.split('/')) {
    if (x == '..') {
      if (parts.length > keep && parts.last != '..') {
        parts.removeLast();
      } else if (keep == 0) {
        parts.add('..');
      }
    } else if (x != '.' && x.isNotEmpty) {
      parts.add(x);
    }
  }
  final out = parts.join('/');
  return out.isEmpty ? '/' : out;
}
