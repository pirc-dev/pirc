// What a screen reader is told as a chat's notice changes
// (lib/core/said.dart): named for the session's own agent, never pi
// for another, a neutral word when nothing says.
import 'package:flutter_test/flutter_test.dart';

import 'package:pirc/core/said.dart';
import 'package:pirc/core/view.dart';

SessionView session(String piVersion, String kind, String text) => SessionView.fromJson({
      'id': 'p', 'sessionId': 's', 'hostLabel': 'laptop', 'hostname': 'laptop.local', 'name': 'release', 'cwd': '/src/app',
      'working': false, 'compacting': false, 'piVersion': piVersion, 'extensionVersion': '',
      'notice': {'number': 5, 'kind': kind, 'text': text},
    });

void main() {
  const was = Heard(notice: 0, last: null, failed: {});
  String say(String piVersion, String kind, String text) => said(was, session(piVersion, kind, text), const [], const []).say.single.text;

  test("a notice is said with the session's agent: Claude Code's as Claude Code, pi's as pi, the agent when nothing says", () {
    expect(say('Claude Code', 'failed', 'rate limited'), 'Claude Code failed: rate limited');
    expect(say('Claude Code', 'question', ''), 'Claude Code asks: a question in its terminal');
    expect(say('Codex', 'finished', ''), 'Codex finished');
    expect(say('0.70.0', 'finished', 'done'), 'pi: done');
    expect(say('', 'failed', ''), 'The agent failed: it gave no reason');
  });
}
