// Beside the list before a session is chosen, as the web page's
// (web/page/src/App.tsx, Choose; title.ts): the sessions waiting for the
// reader, those asking first, then those finished since last opened, each
// the most recent first and opening its chat; with none, a word on what to
// do.
import 'package:flutter/cupertino.dart';

import '../app/model.dart';
import '../core/names.dart';
import '../core/view.dart';
import 'look.dart';

// The sessions waiting, in the pane's order.
List<SessionView> waitingList(Iterable<SessionView> sessions, Set<String> news) {
  int recent(SessionView a, SessionView b) => (b.last?.at ?? 0).compareTo(a.last?.at ?? 0);
  final asking = [for (final s in sessions) if ((s.questions ?? const []).isNotEmpty) s]..sort(recent);
  final done = [for (final s in sessions) if ((s.questions ?? const []).isEmpty && news.contains(s.id)) s]..sort(recent);
  return [...asking, ...done];
}

// "2 sessions are waiting for you".
String waitingSaid(int n) => n == 1 ? '1 session is waiting for you' : '$n sessions are waiting for you';

class WaitingPane extends StatelessWidget {
  const WaitingPane({super.key, required this.model, required this.open});
  final PircModel model;
  final void Function(String id) open;

  static const _shown = 6;

  @override
  Widget build(BuildContext context) {
    final look = Look.of(context);
    return ListenableBuilder(
      listenable: model.lists,
      builder: (context, _) {
        final list = waitingList(model.sessions, model.news);
        if (list.isEmpty) return Center(child: Text('Choose a session to see its chat.', style: look.text(size: TextSize.callout, color: look.ink2)));
        return Center(
          child: ConstrainedBox(
            constraints: const BoxConstraints(maxWidth: 420),
            child: Padding(
              padding: const EdgeInsets.symmetric(horizontal: 32),
              child: Column(mainAxisSize: MainAxisSize.min, crossAxisAlignment: CrossAxisAlignment.stretch, spacing: 12, children: [
                Semantics(header: true, child: Text(waitingSaid(list.length), style: look.text(size: TextSize.body, weight: FontWeight.w600))),
                Container(
                  clipBehavior: Clip.antiAlias,
                  decoration: BoxDecoration(color: look.page, borderRadius: BorderRadius.circular(12)),
                  child: Column(children: [
                    for (final (i, s) in list.take(_shown).indexed)
                      Semantics(
                        button: true,
                        label: '${title(s)}, ${(s.questions ?? const []).isNotEmpty ? 'asks you something' : 'finished'}, ${s.hostLabel.isNotEmpty ? s.hostLabel : s.hostname}',
                        excludeSemantics: true,
                        onTap: () => open(s.id),
                        child: GestureDetector(
                          behavior: HitTestBehavior.opaque,
                          onTap: () => open(s.id),
                          child: Container(
                            constraints: const BoxConstraints(minHeight: 52),
                            padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 8),
                            decoration: BoxDecoration(border: i == 0 ? null : Border(top: BorderSide(color: look.rule, width: 0.5))),
                            child: Row(spacing: 12, children: [
                              StatusBadge(statusOf(s, model.news), size: 28),
                              Expanded(
                                child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                                  Text(title(s), maxLines: 1, overflow: TextOverflow.ellipsis, style: look.text(size: TextSize.callout, weight: FontWeight.w500)),
                                  Text('${(s.questions ?? const []).isNotEmpty ? 'Asks you something' : 'Finished'} · ${s.hostLabel.isNotEmpty ? s.hostLabel : s.hostname}',
                                      maxLines: 1, overflow: TextOverflow.ellipsis, style: look.text(size: TextSize.footnote, color: look.ink2)),
                                ]),
                              ),
                            ]),
                          ),
                        ),
                      ),
                  ]),
                ),
                if (list.length > _shown) Text('And ${list.length - _shown} more in the list.', style: look.text(size: TextSize.footnote, color: look.ink2)),
              ]),
            ),
          ),
        );
      },
    );
  }
}
