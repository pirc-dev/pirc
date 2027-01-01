// A launch waiting at startup (computer.proto, PendingLaunch), as the web
// page's PendingLaunch.tsx: an agent whose session has not announced
// itself, its pane's screen as the computer read it, and keys for it. The
// screen is a program's output, untrusted: shown as plain text in a
// monospace block, never as Markdown.
import 'dart:math';

import 'package:flutter/cupertino.dart';
import 'package:flutter/services.dart';

import '../app/model.dart';
import '../core/view.dart';
import 'adaptive.dart';
import 'look.dart';

const _waiting = 1;
const _ended = 2;

// AnswerLaunch.key's values, with their labels.
const _keys = [
  (key: 3, label: '↑', name: 'Up'),
  (key: 4, label: '↓', name: 'Down'),
  (key: 5, label: '←', name: 'Left'),
  (key: 6, label: '→', name: 'Right'),
  (key: 1, label: 'Enter', name: 'Enter'),
  (key: 2, label: 'Esc', name: 'Escape'),
  (key: 7, label: 'Tab', name: 'Tab'),
  (key: 8, label: '⌫', name: 'Backspace'),
];
// Typed as they are, without Enter: a menu's number, a yes or no.
const _typed = ['1', '2', '3', 'y', 'n'];

/// How long a launch waits at startup before a list shows its card: pircd
/// reads a new pane early, and most launches are connected before this.
const pendingQuietMs = 10000;

/// The launches waiting at startup on the computer of the sessions in
/// [list], each once, with the session a request for it goes through. One
/// waiting less than [pendingQuietMs] is left out unless [young] (a screen
/// opened for that launch), and [later] told in how long it is due.
List<({PendingLaunchView launch, String via})> pendingOn(PircModel model, Iterable<SessionView> list, {bool young = false, void Function(int ms)? later, int Function()? now}) {
  final out = <String, ({PendingLaunchView launch, String via})>{};
  final at = (now ?? () => DateTime.now().millisecondsSinceEpoch)();
  for (final s in list) {
    for (final l in model.client.pendingLaunches(s.id)) {
      // Its age by either clock: the phone's, or the computer's last read.
      final age = max(at - l.openedAt, l.screenAt - l.openedAt);
      if (!young && l.state == _waiting && age < pendingQuietMs) {
        later?.call(pendingQuietMs - age);
        continue;
      }
      out.putIfAbsent(l.launchId, () => (launch: l, via: s.id));
    }
  }
  return out.values.toList()..sort((a, b) => a.launch.openedAt.compareTo(b.launch.openedAt));
}

/// The launch under [launchId] waiting on the computer of the session [via], if shown.
PendingLaunchView? pendingFor(PircModel model, String via, String? launchId) =>
    launchId == null ? null : model.client.pendingLaunches(via).where((l) => l.launchId == launchId).firstOrNull;

class PendingLaunchCard extends StatefulWidget {
  const PendingLaunchCard({super.key, required this.model, required this.launch, required this.via});
  final PircModel model;
  final PendingLaunchView launch;
  // A session of its computer, which requests for it go through.
  final String via;

  @override
  State<PendingLaunchCard> createState() => _PendingLaunchCardState();
}

class _PendingLaunchCardState extends State<PendingLaunchCard> {
  final _text = TextEditingController();
  var _busy = false;
  String? _error;

  @override
  void dispose() {
    _text.dispose();
    super.dispose();
  }

  Future<void> _send({int key = 0, String text = '', bool enter = false, bool forget = false}) async {
    setState(() {
      _busy = true;
      _error = null;
    });
    final why = await widget.model.client.answerLaunchOn(widget.via, widget.launch.launchId, key: key, text: text, enter: enter, forget: forget);
    if (!mounted) return;
    setState(() {
      _busy = false;
      _error = why == null ? null : '${why.substring(0, 1).toUpperCase()}${why.substring(1)}';
      if (why == null && enter) _text.clear();
    });
  }

  String get _agentName {
    final l = widget.launch;
    final a = widget.model.client.agentsHere(widget.via).where((a) => a.id == l.agent).firstOrNull;
    return a != null && a.name.isNotEmpty ? a.name : l.agent.isNotEmpty ? l.agent : 'The agent';
  }

  @override
  Widget build(BuildContext context) {
    final look = Look.of(context);
    final l = widget.launch;
    final name = _agentName;
    final waiting = l.state == _waiting;
    final head = waiting ? '$name is waiting at startup' : l.state == _ended ? '$name ended at startup' : 'PiRC stopped waiting for $name';
    final sub = l.why.isNotEmpty
        ? l.why
        : waiting
            ? 'It has not connected to PiRC yet. Its terminal shows this; answer it here.'
            : l.state == _ended
                ? 'It closed before connecting to PiRC. Its terminal last showed this.'
                : 'It did not connect to PiRC within 15 minutes. Its terminal last showed this.';
    final where = [if (l.name.isNotEmpty && l.name != l.folder) l.name, l.folder].join(' · ');
    Widget key(String label, String semantics, VoidCallback go) => Semantics(
          button: true,
          label: semantics,
          excludeSemantics: true,
          child: CupertinoButton(
            minimumSize: const Size(44, 40),
            padding: const EdgeInsets.symmetric(horizontal: 10),
            color: look.card,
            borderRadius: BorderRadius.circular(10),
            onPressed: _busy ? null : go,
            child: Text(label, style: look.text(size: TextSize.callout, weight: FontWeight.w500)),
          ),
        );
    return Container(
      margin: const EdgeInsets.symmetric(horizontal: 16, vertical: 8),
      padding: const EdgeInsets.all(12),
      decoration: BoxDecoration(color: look.page, borderRadius: BorderRadius.circular(14), border: Border.all(color: look.rule)),
      child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
        Semantics(header: true, child: Text(head, style: look.text(size: TextSize.callout, weight: FontWeight.w600))),
        if (where.isNotEmpty) Padding(padding: const EdgeInsets.only(top: 2), child: Text(where, style: look.text(size: TextSize.footnote, color: look.ink2))),
        Padding(padding: const EdgeInsets.only(top: 6, bottom: 8), child: Text(sub, style: look.text(size: TextSize.footnote, color: look.ink2))),
        if (l.screen.isNotEmpty)
          Semantics(
            label: "$name's terminal",
            child: Container(
              constraints: const BoxConstraints(maxHeight: 320),
              decoration: BoxDecoration(color: look.wash, borderRadius: BorderRadius.circular(10)),
              child: SingleChildScrollView(
                reverse: true,
                padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 8),
                child: SingleChildScrollView(
                  scrollDirection: Axis.horizontal,
                  child: Text(l.screen, softWrap: false, style: look.mono(size: TextSize.caption, color: look.ink).copyWith(height: 1.4)),
                ),
              ),
            ),
          ),
        if (waiting && l.why.isEmpty) ...[
          Padding(
            padding: const EdgeInsets.only(top: 10),
            child: Wrap(spacing: 6, runSpacing: 6, children: [
              for (final k in _keys) key(k.label, k.name, () => _send(key: k.key)),
              for (final t in _typed) key(t, 'Type $t', () => _send(text: t)),
            ]),
          ),
          Padding(
            padding: const EdgeInsets.only(top: 8),
            child: Row(spacing: 6, children: [
              Expanded(
                child: CupertinoTextField(
                  selectionControls: fieldHandles,
                  contextMenuBuilder: fieldMenu,
                  magnifierConfiguration: fieldMagnifier,
                  controller: _text,
                  placeholder: 'Type a line, then Enter',
                  autocorrect: false,
                  enableSuggestions: false,
                  smartDashesType: SmartDashesType.disabled,
                  smartQuotesType: SmartQuotesType.disabled,
                  maxLength: 1000,
                  inputFormatters: [FilteringTextInputFormatter.deny(RegExp(r'[\x00-\x1f\x7f]'))],
                  textInputAction: TextInputAction.send,
                  onSubmitted: (t) {
                    if (t.isNotEmpty) _send(text: t, enter: true);
                  },
                  style: look.text(size: TextSize.callout),
                  placeholderStyle: look.text(size: TextSize.callout).copyWith(color: look.ink3),
                  padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 10),
                  decoration: BoxDecoration(color: look.sheetCard, borderRadius: BorderRadius.circular(10), border: Border.all(color: look.rule)),
                ),
              ),
              key('Send', 'Send the line', () {
                if (_text.text.isNotEmpty) _send(text: _text.text, enter: true);
              }),
            ]),
          ),
        ],
        if (!waiting) Padding(padding: const EdgeInsets.only(top: 10), child: Align(alignment: Alignment.centerLeft, child: key('Dismiss', 'Dismiss', () => _send(forget: true)))),
        if (_error != null) Padding(padding: const EdgeInsets.only(top: 8), child: Semantics(liveRegion: true, child: Text(_error!, style: look.text(size: TextSize.footnote, color: look.block)))),
      ]),
    );
  }
}
