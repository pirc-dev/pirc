// A session's state from its events (pirc.v2alpha1, session.proto): the
// Dart port of protocol/session.ts, the one reducer pircd, the apps and
// the adapters' tests share, so that every holder of the same events holds
// the same state. cases/v2alpha1/session/ is what it must give
// (test/session_state_test.dart).
import 'dart:convert';

import 'package:fixnum/fixnum.dart';

import '../gen/pirc/v2alpha1/channel.pb.dart' show OlderPage;
import '../gen/pirc/v2alpha1/session.pb.dart';

// An agent message's caps (session.proto, "Size"), in UTF-8 bytes.
const blockMax = 64 * 1024;
const blocksMax = 8;

int _bytes(String s) => utf8.encode(s).length;

// Sorted by order, then by id bytewise (session.proto, "Item order").
bool _before(Item a, Item b) {
  if (a.order != b.order) return a.order < b.order;
  final x = utf8.encode(a.id), y = utf8.encode(b.id);
  for (var i = 0; i < x.length && i < y.length; i++) {
    if (x[i] != y[i]) return x[i] < y[i];
  }
  return x.length < y.length;
}

// A list of items with its floor: the session's own (SessionState) or a
// child's (ItemList), alike. A default is cleared, not set: Dart's
// messages count a field set to its default as present.
abstract class _List {
  List<Item> get items;
  bool get moreBefore;
  set moreBefore(bool v);
  Int64 get floorOrder;
  set floorOrder(Int64 v);
}

class _Own implements _List {
  _Own(this.s);
  final SessionState s;
  @override
  List<Item> get items => s.items;
  @override
  bool get moreBefore => s.moreBefore;
  @override
  set moreBefore(bool v) => v ? s.moreBefore = true : s.clearMoreBefore();
  @override
  Int64 get floorOrder => s.floorOrder;
  @override
  set floorOrder(Int64 v) => v == Int64.ZERO ? s.clearFloorOrder() : s.floorOrder = v;
}

class _Child implements _List {
  _Child(this.l);
  final ItemList l;
  @override
  List<Item> get items => l.items;
  @override
  bool get moreBefore => l.moreBefore;
  @override
  set moreBefore(bool v) => v ? l.moreBefore = true : l.clearMoreBefore();
  @override
  Int64 get floorOrder => l.floorOrder;
  @override
  set floorOrder(Int64 v) => v == Int64.ZERO ? l.clearFloorOrder() : l.floorOrder = v;
}

List<_List> _lists(SessionState s) => [_Own(s), for (final l in s.childItems.values) _Child(l)];

// Where `it` stands in `items`, sorted as they are: the first not before it.
int _position(List<Item> items, Item it) {
  var lo = 0, hi = items.length;
  while (lo < hi) {
    final mid = (lo + hi) >> 1;
    if (_before(items[mid], it)) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  return lo;
}

/// The item of `id`, in the session's list or a child's.
Item? findItem(SessionState s, String id) {
  for (final l in _lists(s)) {
    for (final it in l.items) {
      if (it.id == id) return it;
    }
  }
  return null;
}

void _upsert(_List l, Item it) {
  final at = l.items.indexWhere((x) => x.id == it.id);
  if (at >= 0) {
    l.items[at] = it;
    return;
  }
  if (l.moreBefore && it.order < l.floorOrder) return;
  final pos = _position(l.items, it);
  l.items.insert(pos, it);
}

void _removeChild(SessionState s, String id) {
  s.children.removeWhere((c) => c.id == id);
  s.childItems.remove(id);
  for (final c in [...s.children.where((c) => c.parentId == id)]) {
    _removeChild(s, c.id);
  }
}

void _append(SessionState s, String itemId, int blockAt, int kind, String text) {
  final it = findItem(s, itemId);
  if (it == null || !it.hasAgent() || it.cut) return;
  final blocks = it.agent.blocks;
  if (blockAt > blocks.length) return;
  if (blockAt == blocks.length) {
    if (blocks.length >= blocksMax) {
      it.cut = true;
      return;
    }
    blocks.add(AgentMessage_Block(kind: kind == 0 ? 1 : kind, text: ''));
  }
  final b = blocks[blockAt];
  if (_bytes(b.text) + _bytes(text) > blockMax) {
    it.cut = true;
    return;
  }
  b.text += text;
}

/// Applies one event to `s`, in place. An Ended event, and Replace's and
/// Truncate's composer text, are for the client to act on, not state.
/// `allChildren`: pircd holds every child's items; a client holds only
/// the children it expanded (their lists come from ChildItems).
void applyEvent(SessionState s, SessionEvent e, {bool allChildren = true}) {
  switch (e.whichBody()) {
    case SessionEvent_Body.info:
      s.info = e.info;
    case SessionEvent_Body.settings:
      s.settings = e.settings;
    case SessionEvent_Body.queue:
      s.queue = e.queue;
    case SessionEvent_Body.actions:
      s.actions = e.actions;
    case SessionEvent_Body.panels:
      s.panels = e.panels;
    case SessionEvent_Body.commands:
      s.commands = e.commands;
    case SessionEvent_Body.usage:
      s.usage = e.usage;
    case SessionEvent_Body.item:
      // A copy: appends change the held item, never the event.
      final it = e.item.deepCopy();
      if (it.childId.isEmpty) {
        _upsert(_Own(s), it);
      } else if (s.childItems[it.childId] case final l?) {
        _upsert(_Child(l), it);
      }
    case SessionEvent_Body.append:
      _append(s, e.append.itemId, e.append.block, e.append.kind, e.append.text);
    case SessionEvent_Body.truncate:
      if (!e.truncate.hasAfterOrder()) return;
      final after = e.truncate.afterOrder;
      for (final l in _lists(s)) {
        l.items.removeWhere((it) => it.order > after);
        if (after == Int64.ZERO) {
          l.moreBefore = false;
          l.floorOrder = Int64.ZERO;
        } else if (l.moreBefore && l.items.isEmpty) {
          l.floorOrder = after + 1;
        }
      }
    case SessionEvent_Body.replace:
      final r = e.replace;
      final all = [for (final it in r.items) it.deepCopy()];
      s.items
        ..clear()
        ..addAll(all.where((it) => it.childId.isEmpty));
      final own = _Own(s);
      own.moreBefore = r.moreBefore;
      own.floorOrder = r.moreBefore ? r.floorOrder : Int64.ZERO;
      for (final id in [...s.childItems.keys]) {
        s.childItems[id] = ItemList(items: all.where((it) => it.childId == id));
      }
    case SessionEvent_Body.request:
      final at = s.requests.indexWhere((r) => r.id == e.request.id);
      if (at >= 0) {
        s.requests[at] = e.request;
      } else {
        s.requests.add(e.request);
      }
    case SessionEvent_Body.requestClosed:
      s.requests.removeWhere((r) => r.id == e.requestClosed.requestId);
    case SessionEvent_Body.child:
      final c = e.child;
      if (allChildren && c.hasItems && !s.childItems.containsKey(c.id)) s.childItems[c.id] = ItemList();
      final at = s.children.indexWhere((x) => x.id == c.id);
      if (at >= 0) {
        s.children[at] = c;
      } else {
        s.children.add(c);
      }
    case SessionEvent_Body.childRemoved:
      _removeChild(s, e.childRemoved.childId);
    case SessionEvent_Body.ended:
    case SessionEvent_Body.notSet:
      return;
  }
}

/// The state after `events`, from a copy of `from`.
SessionState reduce(SessionState from, Iterable<SessionEvent> events, {bool allChildren = true}) {
  final s = from.deepCopy();
  for (final e in events) {
    applyEvent(s, e, allChildren: allChildren);
  }
  return s;
}

/// What a client does with an Older page (channel.proto, OlderPage).
enum OlderResult {
  /// Applied.
  taken,

  /// Ignored: asked again from where the list begins now.
  again,

  /// Ignored, with nothing to ask for.
  done,
}

/// A client takes an Older page (channel.proto, OlderPage): put before the
/// list's items when it still ends where the list begins, from the same
/// run, and the client applied no Snapshot, Replace or Truncate (nor
/// ChildItems of that child) since it asked ([changed]). Not taken, it is
/// asked again while the list is held, has more_before and is of the
/// page's run; else there is nothing to ask for.
OlderResult applyOlder(SessionState s, OlderPage p, bool changed) {
  final ItemList? child = p.childId.isEmpty ? null : s.childItems[p.childId];
  if (p.childId.isNotEmpty && child == null) return OlderResult.done;
  final _List l = child == null ? _Own(s) : _Child(child);
  if (!l.moreBefore || p.run != s.run) return OlderResult.done;
  if (changed || p.beforeOrder != (l.items.isNotEmpty ? l.items.first.order : l.floorOrder)) return OlderResult.again;
  final have = {for (final it in l.items) it.id};
  l.items.insertAll(0, [for (final it in p.items) if (!have.contains(it.id) && it.order < p.beforeOrder) it.deepCopy()]);
  l.moreBefore = p.moreBefore;
  l.floorOrder = p.moreBefore ? p.floorOrder : Int64.ZERO;
  return OlderResult.taken;
}
