// A session with no messages yet, as the web shows it (Fresh.tsx): where
// it runs, and what its agent can pick up instead of starting afresh. The
// latest conversation it saved in this folder (the one a New or /clear
// left, when there was one) resumes in one tap; the rest are in the resume
// sheet. Gone with the first message.
import 'package:flutter/widgets.dart';

import '../app/model.dart';
import '../core/names.dart';
import '../core/protocol.dart';
import '../core/view.dart';
import 'actions.dart' show pastTitle, takes;
import 'agent_mark.dart';
import 'look.dart';
import 'sessions_screen.dart' show day;
import 'sheet.dart';

class Fresh extends StatefulWidget {
  const Fresh({super.key, required this.model, required this.session, required this.resume, required this.more});
  final PircModel model;
  final SessionView session;
  final void Function(Json x) resume;
  final VoidCallback more;

  @override
  State<Fresh> createState() => _FreshState();
}

class _FreshState extends State<Fresh> {
  List<Json>? _past;

  @override
  void initState() {
    super.initState();
    _list();
  }

  @override
  void didUpdateWidget(Fresh old) {
    super.didUpdateWidget(old);
    if (old.session.id != widget.session.id) _list();
  }

  // Quietly: without the list, the lines that need it are left out.
  Future<void> _list() async {
    if (!takes(widget.session, 'list_past_sessions')) return;
    final id = widget.session.id;
    final r = await widget.model.act(id, (r) => SessionMessage(listPastSessions: ListPastSessions(requestId: r, allFolders: false)));
    if (!mounted || id != widget.session.id || !r.ok || r.result?['kind'] != 'pastSessions') return;
    setState(() => _past = [...(r.result!['sessions'] as List).cast<Json>()]..sort((a, b) => (b['modified'] as int) - (a['modified'] as int)));
  }

  @override
  Widget build(BuildContext context) {
    final look = Look.of(context);
    final s = widget.session;
    final agent = agentNameOf(s.agent, s.agentName);
    final window = s.place?.display ?? s.place?.window;
    final past = _past ?? const <Json>[];
    final now = widget.model.now();
    final colour = agentColour(s.agent);
    return Semantics(
      container: true,
      label: 'A new session',
      child: ConstrainedBox(
        constraints: BoxConstraints(minHeight: MediaQuery.sizeOf(context).height * 0.5),
        child: Column(mainAxisAlignment: MainAxisAlignment.center, children: [
          Container(
            width: 44,
            height: 44,
            margin: const EdgeInsets.only(bottom: 12),
            alignment: Alignment.center,
            decoration: BoxDecoration(color: colour ?? look.ink, borderRadius: BorderRadius.circular(11)),
            child: AgentMark(s.agent ?? 'pi', color: colour != null ? const Color(0xFFFFFFFF) : look.page, size: s.agent == null || s.agent == 'pi' ? 20 : 24),
          ),
          Semantics(header: true, child: Text('$agent on ${s.hostLabel.isNotEmpty ? s.hostLabel : s.hostname}', textAlign: TextAlign.center, style: look.text(size: TextSize.title, weight: FontWeight.w600))),
          if (s.cwd.isNotEmpty || (window ?? '').isNotEmpty)
            Padding(
              padding: const EdgeInsets.only(top: 4),
              child: Text.rich(
                TextSpan(children: [
                  if (s.cwd.isNotEmpty) TextSpan(text: s.cwd, style: look.mono(color: look.ink)),
                  if (s.cwd.isNotEmpty && (window ?? '').isNotEmpty) const TextSpan(text: ' · '),
                  if ((window ?? '').isNotEmpty) TextSpan(text: window),
                ]),
                textAlign: TextAlign.center,
                style: look.text(size: TextSize.footnote, color: look.ink2),
              ),
            ),
          if (past.isNotEmpty)
            Padding(
              padding: const EdgeInsets.only(top: 20),
              child: ConstrainedBox(
                constraints: const BoxConstraints(maxWidth: 420),
                child: SheetGroup(children: [
                  SheetRow(
                    label: pastTitle(past.first),
                    sub: 'Latest in this folder · ${ago(past.first['modified'] as int, now, day)}',
                    disabled: s.working,
                    onTap: () => widget.resume(past.first),
                  ),
                  if (past.length > 1) SheetRow(label: 'Resume an earlier conversation', sub: '$agent has ${past.length} in this folder', onTap: widget.more),
                ]),
              ),
            ),
          Padding(
            padding: EdgeInsets.only(top: past.isNotEmpty ? 0 : 14),
            child: Text('Type / for $agent’s commands', textAlign: TextAlign.center, style: look.text(size: TextSize.footnote, color: look.ink3)),
          ),
        ]),
      ),
    );
  }
}
