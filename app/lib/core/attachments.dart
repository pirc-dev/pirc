// Files sent with a message (docs/design.md, "A client's files"): their
// bytes go first, in AttachmentChunks, and the Prompt names them.
import 'dart:math' show min;
import 'dart:typed_data';

import 'package:fixnum/fixnum.dart';

import 'protocol.dart';

// The files of one message together, as a computer on the session
// protocol v2 takes them: 512 MB, within its 512 MiB.
const attachmentsMax = 512 * 1000 * 1000;
// The same for a computer that takes them as AttachmentChunks.
const chunkedAttachmentsMax = 10 << 20;
// The bytes in one AttachmentChunk, well within a channel's frame.
const chunkBytes = 512 << 10;
// The request a session lists when it takes files.
const takesFiles = 'attachment_chunk';

// A file's bytes from offset, length of them at most.
typedef ReadRange = Future<Uint8List> Function(int offset, int length);

class OutgoingFile {
  // A file of bytes held (data), or of size bytes read where they lie
  // (read), as a picked file on disk; path names that copy, removed once
  // it is sent or given up.
  // preview: the path of a small JPEG of a video's frame, removed with
  // the copy.
  OutgoingFile({required this.name, required this.mimeType, Uint8List? data, ReadRange? read, int? size, this.path, this.preview})
      : assert(data != null || (read != null && size != null)),
        _data = data,
        _read = read,
        size = data?.length ?? size!;

  // Without a directory.
  final String name;
  final String mimeType;
  final int size;
  final String? path;
  final String? preview;
  final Uint8List? _data;
  final ReadRange? _read;

  // Held bytes, for a file given them.
  Uint8List? get data => _data;

  OutgoingFile withPreview(String? preview) =>
      OutgoingFile(name: name, mimeType: mimeType, data: _data, read: _read, size: size, path: path, preview: preview);

  // Its bytes from offset, up to length of them.
  Future<Uint8List> read(int offset, int length) async {
    final end = min(offset + length, size);
    if (end <= offset) return Uint8List(0);
    final d = _data;
    if (d != null) return Uint8List.sublistView(d, offset, end);
    return _read!(offset, end - offset);
  }
}

// A file's chunks, in order from offset 0, each read as it goes; a file of
// no bytes has one, empty.
Stream<AttachmentChunk> chunksOf(String id, OutgoingFile f) async* {
  var off = 0;
  do {
    final data = await f.read(off, chunkBytes);
    yield AttachmentChunk(id: id, offset: Int64(off), data: data);
    off += data.length;
    if (data.isEmpty) break;
  } while (off < f.size);
}

// Why files are refused for a message that takes max bytes of them
// together; null when they fit.
String? tooBig(List<OutgoingFile> files, int max) {
  final total = files.fold(0, (n, f) => n + f.size);
  if (total <= max) return null;
  final most = sizeText(max);
  return files.length == 1
      ? "${files.single.name} is ${sizeText(total)}. A message's files go up to $most."
      : "The files come to ${sizeText(total)}. A message's files go up to $most.";
}

// One file of a message on its way: how far it has gone, under which
// upload, and whether it is to stop. A retry carries on from acked under
// the same ref.
class FileUpload {
  FileUpload(this.file);

  final OutgoingFile file;
  // The computer's upload it goes under, once its first part is taken.
  String? ref;
  // Its bytes the computer has taken.
  int acked = 0;
  // Stopped by the person: no more parts go.
  bool cancelled = false;
  // The connection went while it went: to carry on, not to fail.
  bool cut = false;
  // Its parts are going now.
  bool busy = false;
  // The computer took all of it.
  bool complete = false;
  // Called as each part is taken.
  void Function()? onPart;
}

// Messages' files on their way to v2 computers, by their attachment ID:
// the model puts them here, and the link's requests read them from here.
class Uploads {
  final _byId = <String, FileUpload>{};

  FileUpload put(String id, OutgoingFile f) => _byId.putIfAbsent(id, () => FileUpload(f));
  FileUpload? operator [](String id) => _byId[id];
  void remove(String id) => _byId.remove(id);
}

final uploads = Uploads();

// The size as people read it: "820 bytes", "14 KB", "3.2 MB", "3.1 GB".
String sizeText(int n) {
  if (n < 1000) return '$n bytes';
  if (n < 1000 * 1000) return '${(n / 1000).round()} KB';
  if (n < 1000 * 1000 * 1000) {
    final mb = n / (1000 * 1000);
    return '${mb < 10 ? mb.toStringAsFixed(1) : mb.round()} MB';
  }
  final gb = n / (1000 * 1000 * 1000);
  return '${gb < 10 ? gb.toStringAsFixed(1) : gb.round()} GB';
}
