// What each computer's v2 link held (ModelLink.carry), kept on the phone so
// that after the app was closed a session comes back with only what it
// missed, and keeps the entries it held across a snapshot
// (docs/design.md, "A client's copy outlives its channel"). In the
// platform's private folder, as the chats are; one file per computer's
// pi, forgotten after a week unwritten, and deleted with the relay.
import 'dart:convert';
import 'dart:io';

import 'model_link.dart';

/// How long a computer's copies are kept after they were last written.
const copiesKeepMs = 7 * 24 * 60 * 60 * 1000;

abstract class KeptCopies {
  /// Every computer's copies, by process ID.
  Future<Map<String, Carried>> load();

  /// Keeps these, and forgets the computers not among them.
  Future<void> save(Map<String, Carried> copies);
  Future<void> clear();
}

class MemoryKeptCopies implements KeptCopies {
  final kept = <String, List<int>>{};

  @override
  Future<Map<String, Carried>> load() async => kept.map((k, v) => MapEntry(k, Carried.fromBytes(v)));
  @override
  Future<void> save(Map<String, Carried> copies) async {
    kept
      ..clear()
      ..addAll(copies.map((k, v) => MapEntry(k, v.toBytes())));
  }

  @override
  Future<void> clear() async => kept.clear();
}

class FileKeptCopies implements KeptCopies {
  FileKeptCopies(this.dir, {this.protect, int Function()? now}) : _now = now ?? (() => DateTime.now().millisecondsSinceEpoch);
  final Directory dir;
  // Gives a file just written the folder's protection again.
  final Future<void> Function(String path)? protect;
  final int Function() _now;
  // One at a time, in the order asked: a clear after a save is not undone by it.
  Future<void> _last = Future.value();

  Future<T> _queue<T>(Future<T> Function() op) {
    final r = _last.then((_) => op());
    _last = r.then((_) {}, onError: (_) {});
    return r;
  }

  String _name(String id) => base64Url.encode(utf8.encode(id)).replaceAll('=', '');

  @override
  Future<Map<String, Carried>> load() => _queue(_load);

  Future<Map<String, Carried>> _load() async {
    final out = <String, Carried>{};
    try {
      if (!await dir.exists()) return out;
      await for (final f in dir.list()) {
        if (f is! File || !f.path.endsWith('.copy')) continue;
        if ((await f.lastModified()).millisecondsSinceEpoch < _now() - copiesKeepMs) {
          await f.delete();
          continue;
        }
        final String id;
        try {
          id = utf8.decode(base64Url.decode(base64Url.normalize(f.uri.pathSegments.last.replaceAll('.copy', ''))));
        } on FormatException {
          continue;
        }
        final c = Carried.fromBytes(await f.readAsBytes());
        if (!c.isEmpty) out[id] = c;
      }
    } on Object {
      // Not readable (the phone locked as the app starts): sessions come whole.
    }
    return out;
  }

  @override
  Future<void> save(Map<String, Carried> copies) => _queue(() => _save(copies));

  Future<void> _save(Map<String, Carried> copies) async {
    try {
      await dir.create(recursive: true);
      final names = <String>{};
      for (final MapEntry(key: id, value: c) in copies.entries) {
        final f = File('${dir.path}/${_name(id)}.copy');
        names.add(f.uri.pathSegments.last);
        final tmp = File('${f.path}.tmp');
        await tmp.writeAsBytes(c.toBytes());
        await tmp.rename(f.path);
        await protect?.call(f.path);
      }
      await for (final f in dir.list()) {
        if (f is File && !names.contains(f.uri.pathSegments.last)) await f.delete();
      }
    } on Object {
      // Not written (the phone locked): what was kept stays.
    }
  }

  @override
  Future<void> clear() => _queue(_clear);

  Future<void> _clear() async {
    try {
      if (await dir.exists()) await dir.delete(recursive: true);
    } on Object {
      return;
    }
  }
}
