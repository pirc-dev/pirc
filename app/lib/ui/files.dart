// Files for a message (docs/design.md, "A client's files"): any the person
// picks with the phone's document picker, or a video from the photos,
// within what is left of the message's files, sent as they are and read
// from disk as they go; shown as chips by name and size.
import 'dart:io';

import 'package:flutter/cupertino.dart';
import 'package:flutter/services.dart';
import 'package:path_provider/path_provider.dart';

import '../app/outside.dart';
import '../core/attachments.dart';
import 'look.dart';
import 'uploads.dart' show UploadFile;
import 'adaptive.dart';

const pickChannel = MethodChannel('dev.pirc.app/pick');

// The folder of the app's caches where the picker leaves its copies
// (Picker.swift, Picker.kt).
const copiesFolder = 'pirc-uploads';

// The files picked, those that fit in room bytes together; with why any
// were left out.
Future<({List<OutgoingFile> files, String? problem})> pickFiles(int room, {int max = attachmentsMax}) async {
  final List<Object?>? got;
  try {
    got = await goingOutside(() => pickChannel.invokeListMethod<Object?>('files', {'max': max}));
  } on PlatformException catch (e) {
    return (files: const <OutgoingFile>[], problem: e.message ?? 'The files could not be opened.');
  }
  final r = fitFiles([for (final f in got ?? const []) f as Map<Object?, Object?>], room, max: max);
  return (files: await withPreviews(r.files), problem: r.problem);
}

// Each video given a picture of its frame (Picker.swift, Picker.kt), where
// the phone can make one.
Future<List<OutgoingFile>> withPreviews(List<OutgoingFile> files) async => [
      for (final f in files)
        if (f.mimeType.startsWith('video/') && f.path != null && f.preview == null) f.withPreview(await _thumbnail(f.path!)) else f,
    ];

Future<String?> _thumbnail(String path) async {
  try {
    return await pickChannel.invokeMethod<String>('thumbnail', {'path': path});
  } on Object {
    return null;
  }
}

// A file as a message's files on their way show it (uploads.dart).
UploadFile uploadFileOf(OutgoingFile f) => (name: f.name, mimeType: f.mimeType, size: f.size, preview: filePreview(f));

// What a file's place in a message shows of it: a video's frame, an
// image's own bytes; null for any other.
ImageProvider? filePreview(OutgoingFile f) {
  final p = f.preview;
  if (p != null) return FileImage(File(p));
  final d = f.data;
  if (d != null && f.mimeType.startsWith('image/')) return MemoryImage(d);
  return null;
}

// A file on disk, read a range at a time.
OutgoingFile diskFile(String path, {required String name, required String mimeType, int? size}) =>
    OutgoingFile(name: name, mimeType: mimeType, path: path, size: size ?? File(path).lengthSync(), read: (offset, length) => readRange(path, offset, length));

Future<Uint8List> readRange(String path, int offset, int length) async {
  final f = await File(path).open();
  try {
    await f.setPosition(offset);
    return await f.read(length);
  } finally {
    await f.close();
  }
}

// A picked file's copy and its picture removed, once sent or given up.
Future<void> removeCopy(OutgoingFile f) async {
  for (final p in [f.path, f.preview]) {
    if (p == null) continue;
    try {
      await File(p).delete();
    } catch (_) {}
  }
}

// The picker's copies from before this start, none of which a message
// still needs: every message waiting to go was in the app that ended.
Future<void> removeOldCopies() async {
  try {
    final d = Directory('${(await getApplicationCacheDirectory()).path}/$copiesFolder');
    if (await d.exists()) await d.delete(recursive: true);
  } catch (_) {}
}

// The picker's files, in order, while they fit in room together: each a
// name, a type, a size, and its path or its bytes. One that does not fit
// has its copy removed.
({List<OutgoingFile> files, String? problem}) fitFiles(List<Map<Object?, Object?>> got, int room, {int max = attachmentsMax}) {
  final files = <OutgoingFile>[];
  final left = <(String, int)>[];
  for (final f in got) {
    final name = f['name'] as String? ?? 'file';
    final mime = f['mimeType'] as String? ?? 'application/octet-stream';
    final data = f['data'] as Uint8List?;
    final path = f['path'] as String?;
    final size = data?.length ?? (f['size'] as num?)?.toInt() ?? 0;
    final file = data != null
        ? OutgoingFile(name: name, mimeType: mime, data: data)
        : path != null
            ? diskFile(path, name: name, mimeType: mime, size: size)
            : null;
    if (file == null || size > room) {
      left.add((name, size));
      if (file != null) removeCopy(file);
      continue;
    }
    room -= size;
    files.add(file);
  }
  final most = sizeText(max);
  final problem = left.isEmpty
      ? null
      : left.length == 1
          ? "${left.single.$1} is ${sizeText(left.single.$2)}. A message's files go up to $most."
          : "${left.length} files are too large. A message's files go up to $most.";
  return (files: files, problem: problem);
}

// Files in order, each kept while they come to max together.
List<OutgoingFile> fitTogether(List<OutgoingFile> files, {int max = attachmentsMax}) {
  var room = max;
  final kept = <OutgoingFile>[];
  for (final f in files) {
    if (f.size > room) continue;
    room -= f.size;
    kept.add(f);
  }
  return kept;
}

// Files as chips: each one's name and size, with a button to take it out
// when onRemove is given.
class FileChips extends StatelessWidget {
  const FileChips({super.key, required this.files, this.onRemove, this.onAccent = false});

  final List<({String name, int size})> files;
  final void Function(int index)? onRemove;
  // In a sent message's bubble, on the accent.
  final bool onAccent;

  @override
  Widget build(BuildContext context) {
    final look = Look.of(context);
    final ink = onAccent ? look.onAccent : look.ink;
    final ink2 = onAccent ? look.onAccent.withValues(alpha: 0.8) : look.ink3;
    return Wrap(
      spacing: 6,
      runSpacing: 6,
      children: [
        for (final (i, f) in files.indexed)
          Semantics(
            label: '${f.name}, ${sizeText(f.size)}',
            excludeSemantics: onRemove == null,
            child: Container(
              constraints: const BoxConstraints(maxWidth: 240),
              padding: EdgeInsets.fromLTRB(8, 5, onRemove == null ? 10 : 2, 5),
              decoration: onAccent
                  ? BoxDecoration(color: look.onAccent.withValues(alpha: 0.16), borderRadius: BorderRadius.circular(8))
                  : BoxDecoration(color: look.wash, borderRadius: BorderRadius.circular(8), border: Border.all(color: look.rule)),
              child: Row(mainAxisSize: MainAxisSize.min, children: [
                Icon(CupertinoIcons.doc, size: 16, color: ink2),
                const SizedBox(width: 6),
                Flexible(child: Text(f.name, maxLines: 1, overflow: TextOverflow.ellipsis, style: look.text(size: TextSize.callout, color: ink))),
                const SizedBox(width: 6),
                Text(sizeText(f.size), style: look.text(size: TextSize.footnote, color: ink2)),
                if (onRemove != null)
                  Press(
                    padding: const EdgeInsets.symmetric(horizontal: 6),
                    minimumSize: const Size(32, 28),
                    onPressed: () => onRemove!(i),
                    child: Icon(CupertinoIcons.xmark_circle_fill, size: 18, color: look.ink3, semanticLabel: 'Remove ${f.name}'),
                  ),
              ]),
            ),
          ),
      ],
    );
  }
}
