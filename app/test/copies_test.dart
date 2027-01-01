// The copies kept on the phone (lib/hosted/copies.dart): a link's copy read
// back as it was written, a new link subscribing from it; the files
// forgotten after a week and on clear, a clear after a save not undone.
import 'dart:io';
import 'dart:typed_data';

import 'package:fixnum/fixnum.dart';
import 'package:flutter_test/flutter_test.dart';

import 'package:pirc/core/session_state.dart';
import 'package:pirc/gen/pirc/v2alpha1/channel.pb.dart';
import 'package:pirc/gen/pirc/v2alpha1/session.pb.dart';
import 'package:pirc/hosted/copies.dart';
import 'package:pirc/hosted/model_link.dart';

class _Channel implements V2Channel {
  final sent = <ClientFrame>[];
  @override
  bool sendV2(Uint8List frame) {
    sent.add(ClientFrame.fromBuffer(frame));
    return true;
  }

  @override
  void fault(String why) {}
}

final ref = SessionRef(instance: 'pi-a', session: 's1');

Carried held() {
  final link = ModelLink(_Channel());
  void host(HostFrame f) => link.receive(f.writeToBuffer());
  host(HostFrame(session: SessionEntry(ref: ref, info: SessionInfo(title: 'one'))));
  link.watch('pi-a', 's1');
  host(HostFrame(snapshot: Snapshot(ref: ref, epoch: 'e1', seq: Int64(9), state: SessionState(leaf: 'u1', info: SessionInfo(title: 'one'), entries: [Entry(id: 'u1', user: UserMessage(text: 'hi'))]))));
  return link.carry();
}

void main() {
  test('a copy read back from its bytes: a new link subscribes from its position and shows it at once', () {
    final back = Carried.fromBytes(held().toBytes());
    final ch = _Channel();
    final link = ModelLink(ch, from: back);
    link.receive(HostFrame(session: SessionEntry(ref: ref)).writeToBuffer());
    link.watch('pi-a', 's1');
    final sub = ch.sent.last.send.subscribe;
    expect(sub.from.epoch, 'e1');
    expect(sub.from.seq, Int64(9));
    expect([for (final r in rows(link.state('pi-a', 's1')!).rows) r.entry.id], ['u1']);
  });

  test('a state past the largest kept is left out; bytes that do not read give none', () {
    expect(Carried.fromBytes(held().toBytes(stateMax: 4)).isEmpty, isTrue);
    expect(Carried.fromBytes([1, 2, 3]).isEmpty, isTrue);
  });

  test('files: saved and loaded by computer, the rest forgotten; a week unwritten, gone; cleared after a save, nothing left', () async {
    final dir = Directory.systemTemp.createTempSync('pirc-copies-');
    addTearDown(() => dir.existsSync() ? dir.deleteSync(recursive: true) : null);
    var now = DateTime.now().millisecondsSinceEpoch;
    final copies = FileKeptCopies(dir, now: () => now);
    await copies.save({'host a': held(), 'host b': held()});
    await copies.save({'host a': held()});
    expect((await copies.load()).keys, ['host a']);

    now += copiesKeepMs + 1000;
    expect(await copies.load(), isEmpty);
    expect(dir.listSync(), isEmpty);

    now = DateTime.now().millisecondsSinceEpoch;
    final saving = copies.save({'host a': held()});
    await copies.clear();
    await saving;
    expect(await copies.load(), isEmpty);
  });
}
