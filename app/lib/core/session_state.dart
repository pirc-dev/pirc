// A session's state from its events (pirc.v2alpha1, session.proto): the
// Dart port of protocol/session.ts, the one reducer pircd, the apps and
// the adapters' tests share, so that every holder of the same events holds
// the same state. cases/v2alpha1/session/ is what it must give
// (test/session_state_test.dart).
//
// The conversation is a log: entries kept by id, never changed or removed
// by an event (but ChildRemoved, which takes a child's), and a leaf per
// log. A field set to its default is cleared, not set: Dart's messages
// count a field set to its default as present.
import 'dart:convert';

import '../gen/pirc/v2alpha1/session.pb.dart';

// An agent message's caps (session.proto, "Size"), in UTF-8 bytes.
const blockMax = 64 * 1024;
const blocksMax = 8;

int _bytes(String s) => utf8.encode(s).length;

// The entries by id, so that a long session is not read through for every
// entry. A list changed elsewhere has another length, and is indexed afresh.
final _index = Expando<Map<String, Entry>>();

Map<String, Entry> _ids(SessionState s) {
  var m = _index[s.entries];
  if (m == null || m.length != s.entries.length) {
    m = {for (final e in s.entries) e.id: e};
    _index[s.entries] = m;
  }
  return m;
}

/// The entry of [id], of the session's log or a child's.
Entry? findEntry(SessionState s, String id) => _ids(s)[id];

// Whether the holder keeps the entries of this log. pircd holds every
// child's entries ([allChildren]); a client only those it expanded.
bool _holds(SessionState s, String childId, bool allChildren) =>
    childId.isEmpty || allChildren || s.childLeaves.containsKey(childId);

void _put(SessionState s, Entry e, bool allChildren) {
  final m = _ids(s);
  if (m.containsKey(e.id) || !_holds(s, e.childId, allChildren)) return;
  final c = e.deepCopy();
  s.entries.add(c);
  m[c.id] = c;
}

void _setLeaf(SessionState s, String childId, String leaf) {
  if (childId.isNotEmpty) {
    s.childLeaves[childId] = leaf;
  } else if (leaf.isEmpty) {
    s.clearLeaf();
  } else {
    s.leaf = leaf;
  }
}

void _removeChild(SessionState s, String id) {
  final sub = [for (final c in s.children) if (c.parentId == id) c.id];
  s.children.removeWhere((c) => c.id == id);
  s.childLeaves.remove(id);
  s.entries.removeWhere((e) => e.childId == id);
  for (final c in sub) {
    _removeChild(s, c);
  }
}

void _replyText(SessionState s, ReplyText t) {
  if (!s.hasLive()) return;
  final r = s.live.replies.where((r) => r.id == t.replyId).firstOrNull;
  if (r == null || !r.hasAgent() || r.cut) return;
  final blocks = r.agent.blocks;
  if (t.block > blocks.length) return;
  if (t.block == blocks.length) {
    if (blocks.length >= blocksMax) {
      r.cut = true;
      return;
    }
    blocks.add(AgentMessage_Block()..kind = t.kind == 0 ? 1 : t.kind);
  }
  final b = blocks[t.block];
  if (_bytes(b.text) + _bytes(t.text) > blockMax) {
    r.cut = true;
    return;
  }
  if (t.text.isNotEmpty) b.text += t.text;
}

/// Applies one event to [s], in place. An Ended event, and Moved's composer
/// text, are for the client to act on, not state.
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
    case SessionEvent_Body.appended:
      final a = e.appended;
      if (a.hasLive()) s.live = a.live.deepCopy();
      if (!_holds(s, a.childId, allChildren)) return;
      for (final x in a.entries) {
        _put(s, x, allChildren);
      }
      final leaf = a.leaf.isNotEmpty ? a.leaf : (a.entries.isEmpty ? '' : a.entries.last.id);
      if (leaf.isNotEmpty) _setLeaf(s, a.childId, leaf);
    case SessionEvent_Body.moved:
      if (_holds(s, e.moved.childId, allChildren)) _setLeaf(s, e.moved.childId, e.moved.leaf);
    case SessionEvent_Body.live:
      s.live = e.live.deepCopy();
    case SessionEvent_Body.replyText:
      _replyText(s, e.replyText);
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
      if (allChildren && c.hasEntries && !s.childLeaves.containsKey(c.id)) s.childLeaves[c.id] = '';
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

/// The state after [events], from a copy of [from].
SessionState reduce(SessionState from, Iterable<SessionEvent> events, {bool allChildren = true}) {
  final s = from.deepCopy();
  for (final e in events) {
    applyEvent(s, e, allChildren: allChildren);
  }
  return s;
}

/// A client taking a Snapshot's state (channel.proto): the entries it holds
/// of the logs the snapshot carries stay, the snapshot's are added after
/// them, and everything else is the snapshot's.
SessionState applySnapshot(SessionState s, SessionState snap) {
  final out = snap.deepCopy();
  final keep = [for (final e in s.entries) if (e.childId.isEmpty || out.childLeaves.containsKey(e.childId)) e.deepCopy()];
  final have = {for (final e in keep) e.id};
  final add = [for (final e in out.entries) if (!have.contains(e.id)) e];
  out.entries
    ..clear()
    ..addAll(keep)
    ..addAll(add);
  return out;
}

/// A page (session.proto Page): right whenever it comes.
void applyPage(SessionState s, Page p, {bool allChildren = false}) {
  for (final e in p.entries) {
    _put(s, e, allChildren);
  }
}

/// An expanded child's log (channel.proto ChildLog): its entries kept, its
/// leaf taken.
void applyChildLog(SessionState s, String childId, Iterable<Entry> entries, String leaf) {
  s.childLeaves[childId] = leaf;
  for (final e in entries) {
    if (e.childId == childId) _put(s, e, true);
  }
}

/// A client stops holding a child's log (Expand off).
void dropChildLog(SessionState s, String childId) {
  s.childLeaves.remove(childId);
  s.entries.removeWhere((e) => e.childId == childId);
}

/// The path that ends at [leaf], oldest first, as far back as held;
/// `missing`: the entry before the first that is not held, which an Older
/// page asks for (empty when the path reaches the first entry).
({List<Entry> entries, String missing}) path(SessionState s, String leaf) {
  final m = _ids(s);
  final out = <Entry>[];
  final seen = <String>{};
  var id = leaf;
  while (id.isNotEmpty && seen.add(id)) {
    final e = m[id];
    if (e == null) return (entries: out.reversed.toList(), missing: id);
    out.add(e);
    id = e.parent;
  }
  return (entries: out.reversed.toList(), missing: '');
}

/// The session's conversation, or a child's.
({List<Entry> entries, String missing}) conversation(SessionState s, [String childId = '']) =>
    path(s, childId.isEmpty ? s.leaf : (s.childLeaves[childId] ?? ''));

/// A row a client shows: a call with its result, or whether it runs.
class Row {
  const Row(this.entry, {this.result, this.running = false});
  final Entry entry;
  final Entry? result;
  final bool running;
}

/// What a client shows of a log: the path, each call with its result (a
/// result shown on its own only when its call is not on the path held),
/// then the live reply. `missing` as [path]'s.
({List<Row> rows, String missing}) rows(SessionState s, [String childId = '']) {
  final p = conversation(s, childId);
  final calls = <String>{};
  final results = <String, Entry>{};
  for (final e in p.entries) {
    if (e.hasCall()) {
      calls.add(e.id);
    } else if (e.hasResult()) {
      results[e.result.callId] = e;
    }
  }
  final tools = s.hasLive() ? s.live.tools : const <String, LiveTool>{};
  final out = <Row>[];
  for (final e in p.entries) {
    if (e.hasResult() && calls.contains(e.result.callId)) continue;
    if (e.hasCall()) {
      out.add(Row(e, result: results[e.id], running: !results.containsKey(e.id) && tools.containsKey(e.id)));
    } else {
      out.add(Row(e));
    }
  }
  if (s.hasLive()) {
    for (final r in s.live.replies) {
      if (r.childId == childId) out.add(Row(r, running: true));
    }
  }
  return (rows: out, missing: p.missing);
}
