// The order of sessions in the list, and the next one waiting. A port of
// web/core/order.ts.
import 'view.dart';

// When each working session's turn started, as this client saw it: the
// user's message that started it (or a later one, steering it), else its
// latest message when first seen working.
class Starts {
  var _starts = <String, int>{};

  // Called with every list of sessions; returns the working ones' starts.
  Map<String, int> update(List<SessionView> sessions) {
    final next = <String, int>{};
    for (final s in sessions) {
      final last = s.last;
      if (!(s.working || s.compacting) || last == null) continue;
      final before = _starts[s.id];
      next[s.id] = before == null
          ? last.at
          : last.who == 'user'
              ? (before > last.at ? before : last.at)
              : before;
    }
    _starts = next;
    return next;
  }
}

// The list's order: a fixed one, so that a row moves only when its session
// starts, ends or changes window, never with its activity. By window; those
// in none after, the oldest start first; then title in Dart's own order,
// which may differ from a browser's collation for titles equal in all else;
// then ID.
int Function(SessionView, SessionView) compare(String Function(SessionView) title) {
  // Numbers ascending, none last.
  int up(int? x, int? y) => x == y ? 0 : x == null ? 1 : y == null ? -1 : x - y;
  return (a, b) {
    final w = up(a.place?.windowNumber, b.place?.windowNumber);
    if (w != 0) return w;
    final t = up(a.startedAt, b.startedAt);
    if (t != 0) return t;
    final n = title(a).compareTo(title(b));
    return n != 0 ? n : a.id.compareTo(b.id);
  };
}

// The session to open next: after the one open, round to the first. Those
// asking a question come first, then those finished since last open, each
// in the list's order.
SessionView? nextWaiting(List<SessionView> sessions, Set<String> news, int Function(SessionView, SessionView) order, [String? open]) {
  bool asking(SessionView s) => (s.questions ?? const []).isNotEmpty;
  final waiting = [
    ...sessions.where(asking).toList()..sort(order),
    ...sessions.where((s) => !asking(s) && news.contains(s.id)).toList()..sort(order),
  ];
  if (waiting.isEmpty) return null;
  final at = waiting.indexWhere((s) => s.id == open);
  return waiting[(at + 1) % waiting.length];
}

// The pinned ones, in their places (view.dart, pinned).
List<SessionView> pinnedOf(List<SessionView> sessions) => [for (final s in sessions) if (s.pinned != null) s]
  ..sort((a, b) {
    final p = a.pinned!.compareTo(b.pinned!);
    return p != 0 ? p : a.id.compareTo(b.id);
  });

// The place that puts a pinned session at index [to] among the others
// ([places], the other pinned ones' places, ascending): halfway between its
// new neighbours, half the first's before them all, and a second after the
// last's after them all. Always above 0, which unpins.
double pinPlace(List<double> places, int to) {
  final before = to > 0 && to <= places.length ? places[to - 1] : null;
  final after = to < places.length ? places[to] : null;
  if (before == null && after == null) return DateTime.now().millisecondsSinceEpoch.toDouble();
  if (before == null) return after! / 2;
  if (after == null) return before + 1000;
  return (before + after) / 2;
}
