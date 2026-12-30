// Every case in cases/v2alpha1/derive/, as extension/test/derive-cases.test.ts
// runs them against derive.ts: what an old client asks, as the model
// command, computer request or reply hosted/model_requests.dart makes of
// it, over a link whose replies are as pircd sends them.
//
// A case in [drift] is one the app does not do yet: it must still differ,
// so that the fix also takes it off this list.
import 'dart:convert';
import 'dart:io';
import 'dart:typed_data';

import 'package:fixnum/fixnum.dart';
import 'package:flutter_test/flutter_test.dart';

import 'package:pirc/core/protocol.dart' as v1;
import 'package:pirc/gen/pirc/v2alpha1/channel.pb.dart';
import 'package:pirc/gen/pirc/v2alpha1/computer.pb.dart';
import 'package:pirc/gen/pirc/v2alpha1/session.pb.dart';
import 'package:pirc/hosted/model_link.dart';
import 'package:pirc/hosted/model_requests.dart';

// Known differences from derive.ts, each until the app's fix: none.
const drift = <String, String>{};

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

// Proto3 JSON as the TypeScript gives it: Dart's writes a field set to its
// default value, and an empty map, which TypeScript leaves out. (No
// expected output here holds a oneof member at its default.)
bool _unset(Object? b) => (b is Map && b.isEmpty) || b == '' || b == false || b == 0 || b == '0';
Object? bare(Object? v) => switch (v) {
      Map() => {
          for (final MapEntry(:key, :value) in v.entries)
            if (bare(value) case final b when !_unset(b)) key: b,
        },
      List() => [for (final x in v) bare(x)],
      _ => v,
    };

void main() {
  final files = Directory('../cases/v2alpha1/derive').listSync().whereType<File>().where((f) => f.path.endsWith('.json')).toList()
    ..sort((a, b) => a.path.compareTo(b.path));
  for (final f in files) {
    final file = jsonDecode(f.readAsStringSync()) as Map<String, Object?>;
    for (final c in (file['cases'] as List).cast<Map<String, Object?>>()) {
      final name = c['name'] as String;
      test('derive case ${f.uri.pathSegments.last}: $name', () async {
        final ch = _Channel();
        final link = ModelLink(ch);
        final req = ModelRequests(link);
        void host(HostFrame h) => link.receive(h.writeToBuffer());
        link.watch('pi-a', 's1');
        host(HostFrame(snapshot: Snapshot(ref: SessionRef(instance: 'pi-a', session: 's1'), epoch: 'e1', seq: Int64(1), state: SessionState()..mergeFromProto3Json(c['state'] ?? file['state']))));
        final before = ch.sent.length;
        final m = v1.SessionMessage()..mergeFromProto3Json(c['request']);
        final got = req.handle('pi-a', 's1', m);
        SessionCommand? cmd;
        ComputerRequest? comp;
        var seen = before;
        for (var i = 0; i < 20; i++) {
          await Future<void>.delayed(Duration.zero);
          for (; seen < ch.sent.length; seen++) {
            final s = ch.sent[seen];
            if (!s.hasSend()) continue;
            if (s.send.hasCommand()) {
              cmd = s.send.command;
              host(HostFrame(reply: Reply(clientSeq: s.send.clientSeq, command: SessionReply(accepted: Accepted()))));
            } else if (s.send.hasComputer()) {
              comp = s.send.computer;
              host(HostFrame(reply: Reply(clientSeq: s.send.clientSeq, done: Done())));
            }
          }
        }
        final reply = await got;

        bool same;
        String detail;
        if (c['command'] != null) {
          final want = bare((SessionCommand()..mergeFromProto3Json(c['command'])).toProto3Json());
          final have = cmd == null ? null : bare(cmd.toProto3Json());
          same = jsonEncode(have) == jsonEncode(want);
          detail = 'command: ${jsonEncode(have)}, want ${jsonEncode(want)}; reply ${reply == null ? null : jsonEncode(reply.toProto3Json())}';
        } else if (c['computer'] != null) {
          final want = bare((ComputerRequest()..mergeFromProto3Json(c['computer'])).toProto3Json()) as Map;
          final h = comp?.deepCopy();
          // The link gives a request with no key a random one.
          if (h != null && !want.containsKey('idempotencyKey')) h.clearIdempotencyKey();
          final have = h == null ? null : bare(h.toProto3Json());
          same = jsonEncode(have) == jsonEncode(want);
          detail = 'computer: ${jsonEncode(have)}, want ${jsonEncode(want)}';
        } else {
          final want = bare((v1.SessionMessage()..mergeFromProto3Json(c['reply'])).toProto3Json());
          final have = reply == null ? null : bare(reply.toProto3Json());
          same = cmd == null && comp == null && jsonEncode(have) == jsonEncode(want);
          detail = 'reply: ${jsonEncode(have)}, want ${jsonEncode(want)}; sent ${cmd ?? comp}';
        }
        final known = drift[name];
        if (known == null) {
          expect(same, isTrue, reason: detail);
        } else {
          expect(same, isFalse, reason: 'known drift "$known" is fixed: take "$name" off the drift list');
        }
      });
    }
  }
}
