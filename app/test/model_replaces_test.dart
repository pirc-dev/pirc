// A session that took another's place (SessionGone.replaced_by: a clear or
// New chat that started another process's session) is given with its view
// as `replaces`, the ended one's view ID, so that a chat showing that one
// can follow: the v2 link (lib/hosted/model_link.dart) keeps it for the new
// session whether it came before or after the gone, and the Client keeps
// it on the view while the process runs that session. The web's
// counterpart is web/test/replaces.test.ts.
import 'dart:async';
import 'dart:typed_data';

import 'package:flutter_test/flutter_test.dart';

import 'package:pirc/core/client.dart';
import 'package:pirc/core/protocol.dart' as v1;
import 'package:pirc/core/view.dart' show SessionView;
import 'package:pirc/gen/pirc/v1alpha1/common.pb.dart' as common;
import 'package:pirc/gen/pirc/v2alpha1/channel.pb.dart';
import 'package:pirc/gen/pirc/v2alpha1/session.pb.dart';
import 'package:pirc/hosted/model_chat.dart';
import 'package:pirc/hosted/model_link.dart';

class _Channel implements V2Channel {
  @override
  bool sendV2(Uint8List frame) => true;

  @override
  void fault(String why) {}
}

final hostKey = Uint8List.fromList(List.filled(32, 7));
const was = '0707070707070707-codex-a';
const now = '0707070707070707-codex-b';

void main() {
  late ModelLink link;
  late Client client;
  late ModelChats chats;
  late List<String> changed;
  void host(HostFrame f) => link.receive(f.writeToBuffer());
  void session(String instance, String session) =>
      host(HostFrame(session: SessionEntry(ref: SessionRef(instance: instance, session: session), info: SessionInfo(agent: Agent(id: 'codex', name: 'Codex')))));
  void gone(String instance, String session, [SessionRef? by]) =>
      host(HostFrame(gone: SessionGone(ref: SessionRef(instance: instance, session: session), reason: 1, replacedBy: by)));
  void announce(String instance, String session, [String cwd = '/work']) => client.onFrame(v1.Frame(
      sessionUpdated: v1.SessionUpdated(
          entry: v1.SessionEntry(
              session: common.SessionRef(hostKey: hostKey, instanceId: instance, sessionId: session),
              hostLabel: 'laptop',
              payload: v1.SessionAnnouncement(cwd: cwd).writeToBuffer()))));
  SessionView? view(String id) => client.snapshot().sessions.where((s) => s.id == id).firstOrNull;

  setUp(() {
    changed = [];
    link = ModelLink(_Channel(), changed: (instance, session) {
      changed.add('$instance $session');
      chats.changed(hostKey, link, instance, session);
    });
    client = Client(send: (_) => true, onEvent: (_) {});
    chats = ModelChats(client, wait: Duration.zero);
    link.start();
  });

  test('a session already held when the gone comes replaces the ended one, and its view says so', () {
    announce('codex-a', 't1');
    announce('codex-b', 't2');
    session('codex-a', 't1');
    session('codex-b', 't2');
    changed.clear();
    gone('codex-a', 't1', SessionRef(instance: 'codex-b', session: 't2'));
    expect(link.replaces('codex-b', 't2'), 'codex-a');
    expect(changed, contains('codex-b t2'));
    expect(view(now)?.replaces, was);
    // Announced again (its folder changed): still the one it replaces.
    announce('codex-b', 't2', '/other');
    expect(view(now)?.cwd, '/other');
    expect(view(now)?.replaces, was);
    // Kept through the view's JSON.
    expect(SessionView.fromJson(view(now)!.toJson()).replaces, was);
  });

  test('a session that comes after the gone replaces the ended one once it comes, listed or not yet', () {
    session('codex-a', 't1');
    gone('codex-a', 't1', SessionRef(instance: 'codex-b', session: 't2'));
    expect(link.replaces('codex-b', 't2'), isNull);
    session('codex-b', 't2');
    expect(link.replaces('codex-b', 't2'), 'codex-a');
    // Listed after the link told it.
    announce('codex-b', 't2');
    expect(view(now)?.replaces, was);
    // Another session of that process is not it.
    session('codex-b', 't3');
    expect(link.replaces('codex-b', 't3'), isNull);
  });

  test('a gone without replaced_by, or replaced in the same process, replaces nothing', () {
    announce('codex-b', 't2');
    session('codex-a', 't1');
    session('codex-b', 't2');
    gone('codex-a', 't1');
    expect(link.replaces('codex-b', 't2'), isNull);
    expect(view(now)?.replaces, isNull);
    // pi's /new: the same process, whose chat follows already.
    session('pi-a', 's1');
    session('pi-a', 's2');
    gone('pi-a', 's1', SessionRef(instance: 'pi-a', session: 's2'));
    expect(link.replaces('pi-a', 's2'), isNull);
  });

  test('an action asked of a session that ended goes to the one in its place (a rename opened before an Antigravity /clear); a prompt does not', () async {
    final sent = <String>[];
    final c = Client(send: (f) { sent.add(f.toString()); return true; }, onEvent: (_) {});
    void announceTo(String instance, String session) => c.onFrame(v1.Frame(
        sessionUpdated: v1.SessionUpdated(
            entry: v1.SessionEntry(
                session: common.SessionRef(hostKey: hostKey, instanceId: instance, sessionId: session),
                hostLabel: 'laptop',
                payload: v1.SessionAnnouncement(cwd: '/work').writeToBuffer()))));
    announceTo('agy-a', 'c1');
    announceTo('agy-b', 'c2');
    c.modelReplaces(common.SessionRef(hostKey: hostKey, instanceId: 'agy-b', sessionId: 'c2'), 'agy-a');
    c.onFrame(v1.Frame(sessionEnded: v1.SessionEnded(session: common.SessionRef(hostKey: hostKey, instanceId: 'agy-a', sessionId: 'c1'))));
    sent.clear();
    unawaited(c.ask('0707070707070707-agy-a', v1.SessionMessage(rename: v1.Rename(requestId: 'r1', name: 'worms'))));
    expect(sent, hasLength(1));
    expect(sent.single, allOf(contains('agy-b'), contains('c2')));
    sent.clear();
    final r = await c.ask('0707070707070707-agy-a', v1.SessionMessage(prompt: v1.Prompt(requestId: 'p1', text: 'hi')));
    expect(sent, isEmpty);
    expect(r.error.message, 'the session has ended');
  });
}
