// Every case in cases/v2alpha1/client-channel/, as
// relay-client/test/client-channel-cases.test.ts runs them against the
// TypeScript: a client's channel to a computer (hosted/channel.dart), after
// a real IK handshake and its list, played by the computer's side here: the
// computer's frames in, the client saying v2's hello, and what the client
// was told and whether the channel ended.
import 'dart:convert';
import 'dart:io';
import 'dart:typed_data';

import 'package:fixnum/fixnum.dart';
import 'package:flutter_test/flutter_test.dart';

import 'package:pirc/e2e/list.dart';
import 'package:pirc/e2e/noise.dart';
import 'package:pirc/gen/pirc/v1alpha2/channel.pb.dart';
import 'package:pirc/gen/pirc/v1alpha2/relay.pb.dart' as v2;
import 'package:pirc/hosted/channel.dart';
import 'package:pirc/hosted/keys.dart';

Uint8List seed(int n) => Uint8List.fromList(List.generate(32, (i) => (i * 31 + n) & 0xff));

class _Events extends ChannelEvents {
  final got = <String>[];
  var ended = false;
  @override
  void listState(HostedChannel ch, Int64 counter, Uint8List? newer) => got.add('listState');
  @override
  void session(HostedChannel ch, SessionFrame s) => got.add('session ${s.sessionId}');
  @override
  void v2Frame(HostedChannel ch, Uint8List frame) => got.add('v2');
  @override
  void closed(HostedChannel ch, String why) => ended = true;
}

void main() {
  late E2e e2e;
  setUpAll(() async => e2e = await E2e.load());

  final files = Directory('../cases/v2alpha1/client-channel').listSync().whereType<File>().where((f) => f.path.endsWith('.json')).toList()
    ..sort((a, b) => a.path.compareTo(b.path));
  for (final f in files) {
    final c = jsonDecode(f.readAsStringSync()) as Map<String, Object?>;
    final name = f.uri.pathSegments.last;
    test('client channel case $name: ${c['about']}', () {
      final sodium = e2e.sodium;
      final main = MainKeys.fromSeed(sodium, seed(1));
      final computerChannel = sodium.crypto.box.keyPair();
      final accountId = Uint8List(32);
      final sent = <v2.Frame>[];
      final events = _Events();
      final ch = HostedChannel(
        e2e: e2e,
        channelKey: main.channel.secretKey,
        hostKey: Uint8List(32),
        hostChannelKey: computerChannel.publicKey,
        instanceId: 'i',
        accountId: accountId,
        list: Uint8List.fromList([1]),
        send: (fr) {
          sent.add(fr);
          return true;
        },
        events: events,
      );
      expect(ch.open(), isTrue);
      final r = e2e.noise.ikResponder(staticKey: computerChannel.secretKey, accountId: accountId);
      expect(r.readMessage(Uint8List.fromList(sent.single.openChannel.message)).ok, isTrue);
      final m2 = r.writeMessage();
      ch.opened(Int64(7));
      ch.message(m2.message!);
      final t = m2.transport!;
      // The client's list, the first message after the handshake.
      for (final fr in sent.where((x) => x.hasChannelMessage())) {
        expect(t.receive(Uint8List.fromList(fr.channelMessage.message)).ok, isTrue);
      }
      Uint8List piece(ChannelFrame fr) => t.send(pieces(fr.writeToBuffer()).single).message!;

      final steps = (c['steps'] as List).cast<Map<String, Object?>>();
      for (var i = 0; i < steps.length; i++) {
        final st = steps[i];
        final at = '$name step $i';
        if (st['in'] != null) {
          ch.message(piece(ChannelFrame()..mergeFromProto3Json(st['in'])));
        } else if (st.containsKey('hello')) {
          expect(ch.sendV2(Uint8List(0)), st['hello'], reason: '$at: hello');
        } else if (st['got'] != null) {
          expect(List.of(events.got), st['got'], reason: '$at: got');
          events.got.clear();
        } else if (st.containsKey('closed')) {
          expect(events.ended || ch.over, st['closed'], reason: '$at: closed');
        } else {
          fail('$at: unknown step');
        }
      }
      expect(events.got, isEmpty, reason: '$name: told the client what no check saw');
    });
  }
}
