// A session's actions, as the web page has them (Chat.tsx's
// "…", SessionSheets.tsx's Actions, Resume, Branches and MessageSheet,
// ModelPicker.tsx): its model and thinking level; its cost and context;
// compacting, renaming, reloading; cloning it, switching to another of its
// branches, resuming a session pi has saved, a new session; and stopping
// pi. From one of the user's messages, going back to before it or forking
// from it. What an action answers, or why it failed, shows under the
// chat's header. A new agent beside it, from launch.dart.
import 'package:flutter/cupertino.dart';
import 'package:flutter/services.dart';

import '../app/model.dart';
import '../core/fuzzy.dart';
import '../core/names.dart';
import '../core/protocol.dart';
import '../core/results.dart';
import '../core/view.dart';
import 'launch.dart';
import 'relocate.dart';
import 'look.dart';
import 'sessions_screen.dart' show day;
import 'sheet.dart';
import 'usage.dart';
import 'adaptive.dart';
import 'agent_mark.dart';

// Runs one of the session's actions; what it answers, or why it failed,
// is said under the header by the chat.
typedef Run = Future<Outcome> Function(SessionMessage Function(String requestId) request, {bool compacts});

// The short names of two thinking levels, which would not fit.
const _short = {'minimal': 'min', 'medium': 'med'};

// Whether the session's extension takes a request; one that lists none
// is asked anyway, and says if it cannot.
bool takes(SessionView s, String request) => s.requests == null || s.requests!.contains(request);

// The session's agent by name, and pi's slash command for the same: other
// agents' differ.
String _agent(SessionView s) => agentNameOf(s.agent, s.agentName);
String _hint(SessionView s, String command) => (s.agent ?? 'pi') == 'pi' ? ' ($command)' : '';

// Whether the session's extension mutes its notifications: only one that
// lists set_muted, since one that lists none is older than it.
bool mutes(SessionView s) => s.requests?.contains('set_muted') ?? false;

// Whether its agent takes pinning and hiding (set_pinned, set_hidden).
bool pins(SessionView s) => s.requests?.contains('set_pinned') ?? false;
bool hides(SessionView s) => s.requests?.contains('set_hidden') ?? false;

// Whether the session's extension moves in pi's tree.
bool movesInTree(SessionView s) => takes(s, 'navigate_tree');

// 1,234,567.
String _thousands(int n) => n.toString().replaceAllMapped(RegExp(r'\B(?=(\d{3})+(?!\d))'), (_) => ',');

// The full figures, for the line under the header, in Markdown.
String? stats(Outcome r) {
  final st = r.result;
  if (!r.ok || st?['kind'] != 'stats') return null;
  final window = st!['contextWindow'] as int;
  final tokens = st['contextTokens'] as int?;
  final ctx = window == 0
      ? 'unknown'
      : tokens == null
          ? 'unknown until the next reply, of ${_thousands(window)} tokens'
          : '**${(tokens / window * 100).toStringAsFixed(1)}%**, ${_thousands(tokens)} of ${_thousands(window)} tokens';
  final cost = st['cost'] as num?;
  if (cost == null) return 'Context $ctx';
  return '**\$${cost < 0.1 ? cost.toStringAsFixed(4) : cost.toStringAsFixed(2)}** so far · '
      '${_thousands(st['input'] as int)} in, ${_thousands(st['output'] as int)} out, ${_thousands(st['cacheRead'] as int)} cached\n\nContext $ctx';
}

// The menu, and the sheets it leads to.

/// The last models picked here with each agent, by its id, newest first,
/// for the model sheet: kept while the app runs.
@visibleForTesting
final recentModels = <String, List<ModelView>>{};

class SessionActions extends StatefulWidget {
  const SessionActions({super.key, required this.model, required this.id, required this.run, required this.say, this.open, this.start, this.find});
  final PircModel model;
  final String id;
  final Run run;
  final void Function(String text) say;
  // Opens a session's chat: a new agent's, once it has connected.
  final void Function(String id)? open;
  // Straight to one of its sheets, from the list's menu of the session's
  // row: Cancel there closes it, rather than going back to this menu.
  final ActionStart? start;
  // Finding words in the chat, once the sheet has closed.
  final VoidCallback? find;

  @override
  State<SessionActions> createState() => _ActionsState();
}

enum ActionStart { rename, stop, launch, model, resume, branches }

enum _Mode { menu, rename, resume, branches, fresh, launch, stop, model, restart, move }

class _ActionsState extends State<SessionActions> {
  late var _mode = switch (widget.start) {
    null => _Mode.menu,
    ActionStart.rename => _Mode.rename,
    ActionStart.stop => _Mode.stop,
    ActionStart.launch => _Mode.launch,
    ActionStart.model => _Mode.model,
    ActionStart.resume => _Mode.resume,
    ActionStart.branches => _Mode.branches,
  };

  void _back() => widget.start != null ? _close() : setState(() => _mode = _Mode.menu);
  List<Json>? _models;
  String? _cost;
  final _name = TextEditingController();

  @override
  void initState() {
    super.initState();
    _name.text = widget.model.session(widget.id)?.name ?? '';
    // From the list, none of the menu is shown; from the model button, the
    // models only.
    if (widget.start != null && widget.start != ActionStart.model) return;
    // Quietly: the sheet works without either.
    widget.model.act(widget.id, (r) => SessionMessage(listModels: ListModels(requestId: r))).then((o) {
      if (mounted && o.ok && o.result?['kind'] == 'models') setState(() => _models = (o.result!['models'] as List).cast<Json>());
    });
    widget.model.act(widget.id, (r) => SessionMessage(statsRequest: StatsRequest(requestId: r))).then((o) {
      final u = Spend.fromStats(o);
      if (mounted && u != null) setState(() => _cost = u.text);
    });
  }

  @override
  void dispose() {
    _name.dispose();
    super.dispose();
  }


  // The levels the session takes, by ID and label: its own on the session
  // model, else every one of today's.
  List<(String, String)> _levels(SessionView s) =>
      [for (final l in widget.model.client.thinkingLevelsOf(s.id) ?? [for (final n in thinkingNames) (id: n, label: n)]) (l.id, l.label)];

  // The thinking levels, one tapped to set it.
  Widget _thinking(Look look, SessionView s) =>
    Padding(
        padding: const EdgeInsets.fromLTRB(14, 12, 14, 12),
        child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, spacing: 8, children: [
          Text('Thinking', style: look.text(size: TextSize.callout)),
          Container(
            padding: const EdgeInsets.all(3),
            decoration: BoxDecoration(color: look.wash, borderRadius: BorderRadius.circular(10)),
            child: Row(spacing: 2, children: [
              for (final (l, label) in _levels(s))
                Expanded(
                  child: Semantics(
                    button: true,
                    selected: s.thinking == l,
                    label: l,
                    excludeSemantics: true,
                    onTap: () => _think(s, l),
                    child: GestureDetector(
                      onTap: () => _think(s, l),
                      child: Container(
                        height: 36,
                        alignment: Alignment.center,
                        decoration: BoxDecoration(color: s.thinking == l ? look.ink : null, borderRadius: BorderRadius.circular(7)),
                        child: Text(_short[label] ?? label,
                            style: look.text(size: TextSize.footnote, weight: s.thinking == l ? FontWeight.w600 : FontWeight.w400, color: s.thinking == l ? look.page : look.ink2)),
                      ),
                    ),
                  ),
                ),
            ]),
          ),
        ]),
      );

  void _remember(String agent, ModelView m) {
    final list = recentModels.putIfAbsent(agent, () => []);
    list.removeWhere((x) => x.provider == m.provider && x.id == m.id);
    list.insert(0, m);
    if (list.length > 3) list.removeLast();
  }

  // From the message box's model button, as the web page's on a phone: the
  // thinking level, the last three models used with this agent that this
  // session offers, then all of them.
  Widget _modelSheet(BuildContext context, SessionView s) {
    final look = Look.of(context);
    final m = s.model;
    final agent = s.agent ?? 'pi';
    if (m != null && !(recentModels[agent] ?? []).any((x) => x.provider == m.provider && x.id == m.id)) _remember(agent, m);
    bool same(ModelView x, Json c) => (c['model'] as Json)['provider'] == x.provider && (c['model'] as Json)['id'] == x.id;
    // The current one, and those the session offers: until its models
    // come, only the current one.
    final offered = [
      for (final x in recentModels[agent] ?? <ModelView>[])
        if ((m != null && x.provider == m.provider && x.id == m.id) || (_models?.any((c) => same(x, c)) ?? false)) x,
    ];
    void pick(ModelView x) {
      _remember(agent, x);
      if (x.provider == m?.provider && x.id == m?.id) return _close();
      _act((r) => SessionMessage(setModel: SetModel(requestId: r, model: Model(provider: x.provider, id: x.id))));
    }

    return Sheet(title: 'Model', done: 'Done', children: [
      if (s.thinking != null) SheetGroup(children: [_thinking(look, s)]),
      SheetGroup(children: [
        for (final x in offered)
          SheetRow(label: x.name.isNotEmpty ? x.name : x.id, sub: x.provider.isEmpty ? null : x.provider, checked: m != null && x.provider == m.provider && x.id == m.id, onTap: () => pick(x)),
        SheetRow(
          label: 'All models',
          value: Icon(CupertinoIcons.chevron_forward, size: 14, color: look.ink3),
          onTap: () async {
            final picked = await Navigator.of(context).push(pageRoute<ModelView>(fullscreenDialog: true, builder: (_) => ModelPicker(models: _models, current: m)));
            if (!mounted || picked == null) return;
            pick(picked);
          },
        ),
      ]),
    ]);
  }

  void _close() => Navigator.of(context).pop();

  // Closes the sheet, then runs the action; [done], said once it is done.
  Future<Outcome> _act(SessionMessage Function(String requestId) request, {bool compacts = false, String? done}) async {
    _close();
    final r = await widget.run(request, compacts: compacts);
    if (r.ok && done != null) widget.say(done);
    return r;
  }

  @override
  Widget build(BuildContext context) => ListenableBuilder(
        listenable: widget.model,
        builder: (context, _) {
          final s = widget.model.session(widget.id);
          // The session gone (pi quit, its host dropped): its menu goes too.
          if (s == null) {
            WidgetsBinding.instance.addPostFrameCallback((_) {
              if (mounted && ModalRoute.of(context)?.isCurrent == true) _close();
            });
            return const SizedBox.shrink();
          }
          return switch (_mode) {
            _Mode.menu => _menu(context, s),
            _Mode.model => _modelSheet(context, s),
            _Mode.rename => _rename(context, s),
            _Mode.resume => _Resume(model: widget.model, session: s, go: (x) {
                final name = pastTitle(x);
                _act((r) => SessionMessage(resume: Resume(requestId: r, path: x['path'] as String)), done: 'Resumed $name');
              }),
            _Mode.branches => _Branches(model: widget.model, session: s, go: (x, summarize) {
                final name = branchTitle(x);
                _act((r) => SessionMessage(navigateTree: NavigateTree(requestId: r, entryId: x['leafId'] as String, summarize: summarize)), compacts: true, done: 'Switched to the branch $name');
              }),
            _Mode.launch => LaunchSheet(model: widget.model, beside: s, open: widget.open!),
            _Mode.restart || _Mode.move => RelocateSheet(model: widget.model, session: s, move: _mode == _Mode.move, back: _back, close: _close, open: (id) => widget.open?.call(id), say: widget.say),
            // What PiRC does, and pi's command for it; what pi does then is
            // pi's to say (docs/design.md).
            _Mode.fresh => _confirm(context, s, 'Clear the conversation?', [
                TextSpan(text: "PiRC asks this ${_agent(s)} for a new session${_agent(s) == 'pi' ? ", the action of pi's /new command" : ''}. The chat here then starts empty."),
              ], 'Clear', () => _act((r) => SessionMessage(newSession: NewSession(requestId: r)))),
            _Mode.stop => _confirm(context, s, 'Quit ${_agent(s)}?', [
                TextSpan(text: "PiRC asks this ${_agent(s)} to quit${_agent(s) == 'pi' ? ", the action of pi's /quit command" : ''}. The session then leaves PiRC's list."),
              ], 'Quit ${_agent(s)}', () async {
                _close();
                final r = await widget.model.act(widget.id, (r) => SessionMessage(stop: Stop(requestId: r)));
                // An answer lost as pi exits is still a stop.
                widget.say(r.ok || r.code == 'SESSION_GONE' ? '${_agent(s)} has quit' : '${r.code.isEmpty ? '' : '${r.code}: '}${r.message}');
              }, busyNote: '${_agent(s)} is working; stop the turn first.'),
          };
        },
      );

  // A thinking level picked, with the selection's tick: the one it has
  // closes the menu.
  void _think(SessionView s, String l) {
    final i = thinkingNames.indexOf(l);
    if (s.thinking == l || i < 0) return _close();
    HapticFeedback.selectionClick();
    _act((r) => SessionMessage(setThinkingLevel: SetThinkingLevel(requestId: r, level: ThinkingLevel.valueOf(ThinkingLevel.THINKING_LEVEL_OFF.value + i))));
  }

  Widget _menu(BuildContext context, SessionView s) {
    final look = Look.of(context);
    final busy = s.working || s.compacting;
    final model = s.model;
    final find = widget.find;
    return Sheet(title: title(s), sub: [where(s), s.cwd].where((x) => x.isNotEmpty).join(' · '), done: 'Done', children: [
      if (find != null)
        SheetGroup(children: [
          SheetRow(
            label: 'Find in chat',
            onTap: () {
              _close();
              find();
            },
          ),
        ]),
      SheetGroup(children: [
        SheetRow(
          label: 'Model',
          value: Row(mainAxisSize: MainAxisSize.min, spacing: 6, children: [
            ConstrainedBox(
              constraints: const BoxConstraints(maxWidth: 180),
              child: Text(model == null ? '—' : [model.name.isNotEmpty ? model.name : model.id, if (model.provider.isNotEmpty) model.provider].join(' · '), style: look.text(size: TextSize.callout, color: look.ink2), maxLines: 1, overflow: TextOverflow.ellipsis),
            ),
            Icon(CupertinoIcons.chevron_forward, size: 14, color: look.ink3),
          ]),
          onTap: () async {
            final picked = await Navigator.of(context).push(pageRoute<ModelView>(fullscreenDialog: true, builder: (_) => ModelPicker(models: _models, current: model)));
            if (!mounted || picked == null) return;
            if (picked.provider == model?.provider && picked.id == model?.id) return _close();
            _act((r) => SessionMessage(setModel: SetModel(requestId: r, model: Model(provider: picked.provider, id: picked.id))));
          },
        ),
        _thinking(look, s),
      ]),
      SheetGroup(children: [
        SheetRow(
          label: 'Cost and context',
          value: _cost == null ? null : Text(_cost!, style: look.text(size: TextSize.callout, color: look.ink2).copyWith(fontFeatures: const [FontFeature.tabularFigures()])),
          onTap: () async {
            final r = await _act((r) => SessionMessage(statsRequest: StatsRequest(requestId: r)));
            final text = stats(r);
            if (text != null) widget.say(text);
          },
        ),
        SheetRow(label: 'Compact', sub: 'Asks ${_agent(s)} to compact the conversation${_hint(s, '/compact')}', disabled: busy, onTap: () => _act((r) => SessionMessage(compact: Compact(requestId: r)), compacts: true)),
        SheetRow(label: 'Rename', onTap: () => setState(() => _mode = _Mode.rename)),
        if (mutes(s))
          SheetRow(
            label: s.notificationsMuted == true ? 'Unmute notifications' : 'Mute notifications',
            sub: s.notificationsMuted == true ? 'None are shown for this session, on any device' : 'On every device, until unmuted',
            onTap: () => _act((r) => SessionMessage(setMuted: SetMuted(requestId: r, muted: s.notificationsMuted != true))),
          ),
        if (pins(s))
          SheetRow(
            label: s.pinned != null ? 'Unpin' : 'Pin',
            sub: s.pinned != null ? null : 'First in the list, on every device',
            onTap: () => _act((r) => SessionMessage(setPinned: SetPinned(requestId: r, pinned: s.pinned != null ? 0 : DateTime.now().millisecondsSinceEpoch.toDouble()))),
          ),
        if (hides(s))
          SheetRow(
            label: s.hidden == true ? 'Show in the list' : 'Hide',
            sub: s.hidden == true ? null : "Folded at the end of its computer's, on every device",
            onTap: () => _act((r) => SessionMessage(setHidden: SetHidden(requestId: r, hidden: s.hidden != true))),
          ),
        if (takes(s, 'reload'))
          SheetRow(
            label: 'Reload',
            sub: 'Asks ${_agent(s)} to reload${_hint(s, '/reload')}',
            disabled: busy,
            onTap: () => _act((r) => SessionMessage(reload: Reload(requestId: r)), done: '${_agent(s)} is reloading'),
          ),
      ]),
      SheetGroup(children: [
        if (takes(s, 'clone'))
          SheetRow(
            label: 'Clone',
            sub: 'Asks ${_agent(s)} to clone the session${_hint(s, '/clone')}',
            disabled: busy,
            onTap: () => _act((r) => SessionMessage(clone_20: Clone(requestId: r)), done: '${_agent(s)} cloned the session'),
          ),
        if (movesInTree(s)) SheetRow(label: 'Branches', sub: 'The branches ${_agent(s)} lists for /tree', disabled: busy, onTap: () => setState(() => _mode = _Mode.branches)),
        if (takes(s, 'list_past_sessions')) SheetRow(label: 'Resume', sub: 'The sessions ${_agent(s)} lists for /resume', disabled: busy, onTap: () => setState(() => _mode = _Mode.resume)),
        if (takes(s, 'new_session')) SheetRow(label: 'Clear conversation', sub: 'Asks ${_agent(s)} for a new session${_hint(s, '/new')}', danger: true, disabled: busy, onTap: () => setState(() => _mode = _Mode.fresh)),
      ]),
      if (widget.model.client.relocates(s.id))
        SheetGroup(children: [
          SheetRow(label: 'Restart ${_agent(s)}', sub: 'Stops it and starts it again on this session, in its terminal', onTap: () => setState(() => _mode = _Mode.restart)),
          SheetRow(label: 'Move to…', sub: 'Another Rex, tmux or zellij session, or herdr or cmux workspace', onTap: () => setState(() => _mode = _Mode.move)),
        ]),
      if (takes(s, 'stop') || (s.launcher != null && widget.open != null))
        SheetGroup(children: [
          if (s.launcher != null && widget.open != null)
            SheetRow(label: 'New agent', sub: 'Another ${_agent(s)} beside this one, in ${besideWhere(s)}', onTap: () => setState(() => _mode = _Mode.launch)),
          if (takes(s, 'stop')) SheetRow(label: 'Quit ${_agent(s)}', sub: busy ? 'Stop the turn first' : _agent(s) == 'pi' ? 'Ends this pi, as /quit does' : 'Ends this ${_agent(s)}', danger: true, disabled: busy, onTap: () => setState(() => _mode = _Mode.stop)),
        ]),
    ]);
  }

  Widget _confirm(BuildContext context, SessionView s, String heading, List<InlineSpan> what, String label, VoidCallback go, {String? busyNote}) {
    final look = Look.of(context);
    final busy = s.working || s.compacting;
    return Sheet(title: heading, children: [
      Padding(
        padding: const EdgeInsets.symmetric(horizontal: 20),
        child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, spacing: 14, children: [
          SheetText(what),
          if (busy && busyNote != null) Text(busyNote, style: look.text(size: TextSize.callout, color: look.ink2)),
          Answers(cancel: _back, label: label, danger: true, disabled: busy, go: go),
        ]),
      ),
    ]);
  }

  Widget _rename(BuildContext context, SessionView s) {
    final look = Look.of(context);
    void go() {
      final name = _name.text.trim();
      if (name.isNotEmpty) _act((r) => SessionMessage(rename: Rename(requestId: r, name: name)));
    }

    return Sheet(title: 'Rename', sub: "${_agent(s)}'s name for the session, which the list shows", children: [
      Padding(
        padding: const EdgeInsets.symmetric(horizontal: 20),
        child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, spacing: 14, children: [
          CupertinoTextField(selectionControls: fieldHandles, contextMenuBuilder: fieldMenu, magnifierConfiguration: fieldMagnifier, 
            controller: _name,
            autofocus: true,
            placeholder: title(s),
            textInputAction: TextInputAction.done,
            onSubmitted: (_) => go(),
            style: look.text(size: TextSize.callout),
            placeholderStyle: look.text(size: TextSize.callout, color: look.ink3),
            padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 13),
            decoration: BoxDecoration(color: look.sheetCard, borderRadius: BorderRadius.circular(12), border: Border.all(color: look.rule)),
          ),
          ListenableBuilder(
            listenable: _name,
            builder: (context, _) => Answers(cancel: _back, label: 'Rename', disabled: _name.text.trim().isEmpty, go: go),
          ),
        ]),
      ),
    ]);
  }
}

String pastTitle(Json x) {
  final name = x['name'] as String? ?? '';
  final prompt = x['firstPrompt'] as String? ?? '';
  return name.isNotEmpty ? name : prompt.isNotEmpty ? prompt : 'An empty session';
}

// The sessions pi has saved, to go back to one: those of the session's
// folder, or of every folder. pi moves to the folder of the one picked.
class _Resume extends StatefulWidget {
  const _Resume({required this.model, required this.session, required this.go});
  final PircModel model;
  final SessionView session;
  final void Function(Json x) go;

  @override
  State<_Resume> createState() => _ResumeState();
}

class _ResumeState extends State<_Resume> {
  var _all = false;
  // Listed for which scope: the sessions and whether some were left out, or
  // why pi could not list them.
  ({bool all, List<Json>? sessions, bool truncated, String? error})? _listed;

  @override
  void initState() {
    super.initState();
    _list();
  }

  Future<void> _list() async {
    final all = _all;
    final r = await widget.model.act(widget.session.id, (id) => SessionMessage(listPastSessions: ListPastSessions(requestId: id, allFolders: all)));
    if (!mounted || all != _all) return;
    setState(() => _listed = r.ok && r.result?['kind'] == 'pastSessions'
        ? (all: all, sessions: (r.result!['sessions'] as List).cast<Json>(), truncated: r.result!['truncated'] as bool, error: null)
        : (all: all, sessions: null, truncated: false, error: r.ok ? 'an unexpected answer' : r.message));
  }

  @override
  Widget build(BuildContext context) {
    final look = Look.of(context);
    final s = widget.session;
    final busy = s.working || s.compacting;
    final shown = _listed?.all == _all ? _listed : null;
    final now = widget.model.now();
    Widget say(String text) => Padding(padding: const EdgeInsets.fromLTRB(14, 12, 14, 12), child: Text(text, style: look.text(size: TextSize.callout, color: look.ink2)));
    Widget scope(bool value, String label) => Expanded(
          child: Semantics(
            button: true,
            selected: _all == value,
            child: GestureDetector(
              onTap: () {
                if (_all == value) return;
                setState(() => _all = value);
                _list();
              },
              child: Container(
                height: 36,
                alignment: Alignment.center,
                decoration: BoxDecoration(color: _all == value ? look.ink : null, borderRadius: BorderRadius.circular(7)),
                child: Text(label, style: look.text(size: TextSize.footnote, weight: _all == value ? FontWeight.w600 : FontWeight.w400, color: _all == value ? look.page : look.ink2)),
              ),
            ),
          ),
        );
    return Sheet(title: 'Resume', sub: _all ? 'The sessions ${_agent(s)} lists for /resume, in every folder' : s.cwd, done: 'Done', children: [
      Container(
        margin: const EdgeInsets.fromLTRB(12, 0, 12, 12),
        padding: const EdgeInsets.all(3),
        decoration: BoxDecoration(color: look.wash, borderRadius: BorderRadius.circular(10)),
        child: Row(spacing: 2, children: [scope(false, 'This folder'), scope(true, 'All folders')]),
      ),
      if (busy) say('${_agent(s)} is working; stop it first.'),
      if (shown == null)
        say('Loading…')
      else if (shown.error != null)
        say('${_agent(s)} could not list its sessions: ${shown.error}')
      else if (shown.sessions!.isEmpty)
        say(_all ? '${_agent(s)} has no other saved sessions.' : '${_agent(s)} has no other saved sessions in this folder.')
      else
        SheetGroup(children: [
          for (final x in shown.sessions!)
            SheetRow(
              label: pastTitle(x),
              sub: [
                ago(x['modified'] as int, now, day),
                x['messages'] == 1 ? '1 message' : '${x['messages']} messages',
                if (_all && x['cwd'] != s.cwd) x['cwd'] as String,
              ].where((t) => t.isNotEmpty).join(' · '),
              disabled: busy,
              onTap: () => widget.go(x),
            ),
        ]),
      if (shown != null && shown.truncated) say('Older sessions are left out.'),
    ]);
  }
}

String branchTitle(Json x) {
  final prompt = x['prompt'] as String? ?? '';
  return prompt.isNotEmpty ? '“$prompt”' : (x['messages'] as int? ?? 0) > 0 ? 'with no prompt' : 'before the first message';
}

// The conversation's branches, to switch to one: the current one first,
// then the others, the newest first, each by its first prompt after it
// leaves this one. Switching asks whether pi should summarise the branch
// left, as going back from a message does.
class _Branches extends StatefulWidget {
  const _Branches({required this.model, required this.session, required this.go});
  final PircModel model;
  final SessionView session;
  final void Function(Json x, bool summarize) go;

  @override
  State<_Branches> createState() => _BranchesState();
}

class _BranchesState extends State<_Branches> {
  // The branches and whether some were left out, or why pi could not list
  // them.
  ({List<Json>? branches, bool truncated, String? error})? _listed;
  Json? _picked;

  @override
  void initState() {
    super.initState();
    widget.model.act(widget.session.id, (id) => SessionMessage(listTree: ListTree(requestId: id))).then((r) {
      if (!mounted) return;
      setState(() => _listed = r.ok && r.result?['kind'] == 'tree'
          ? (branches: (r.result!['branches'] as List).cast<Json>(), truncated: r.result!['truncated'] as bool, error: null)
          : (branches: null, truncated: false, error: r.ok ? 'an unexpected answer' : r.message));
    });
  }

  @override
  Widget build(BuildContext context) {
    final look = Look.of(context);
    final s = widget.session;
    final busy = s.working || s.compacting;
    final now = widget.model.now();
    Widget say(String text) => Padding(padding: const EdgeInsets.fromLTRB(20, 4, 20, 12), child: Text(text, style: look.text(size: TextSize.callout, color: look.ink2)));
    String facts(Json x) => [ago(x['modified'] as int, now, day), x['messages'] == 1 ? '1 message' : '${x['messages']} messages'].join(' · ');
    final picked = _picked;
    if (picked != null) {
      final last = picked['last'] as String? ?? '';
      return Sheet(title: 'Switch to this branch?', children: [
        Quoted(branchTitle(picked), more: last.isNotEmpty && last != picked['prompt'] ? last : null),
        if (busy) say('${_agent(s)} is working; stop it first.'),
        SheetGroup(children: [
          SheetRow(label: 'Switch', sub: 'Asks ${_agent(s)} to switch to this branch${_hint(s, '/tree')}', disabled: busy, onTap: () => widget.go(picked, false)),
          SheetRow(label: 'Switch with a summary', sub: 'Asks ${_agent(s)} to switch with a summary${_hint(s, '/tree')}', disabled: busy, onTap: () => widget.go(picked, true)),
        ]),
      ]);
    }
    final listed = _listed;
    final all = listed?.branches ?? const <Json>[];
    final current = all.where((x) => x['current'] == true).firstOrNull;
    final others = [for (final x in all) if (x['current'] != true) x];
    return Sheet(title: 'Branches', sub: 'Where the conversation went another way', done: 'Done', children: [
      if (busy) say('${_agent(s)} is working; stop it first.'),
      if (listed == null)
        say('Loading…')
      else if (listed.error != null)
        say('${_agent(s)} could not list the branches: ${listed.error}')
      else ...[
        if (current != null)
          SheetGroup(children: [
            SheetRow(label: (current['messages'] as int? ?? 0) > 0 ? branchTitle(current) : 'Before the first message', sub: 'This one · ${facts(current)}', disabled: true),
          ]),
        if (others.isEmpty)
          say('No other branches: nothing has been gone back from yet.')
        else
          SheetGroup(children: [
            for (final x in others)
              SheetRow(
                label: branchTitle(x),
                sub: [facts(x), if (x['last'] != x['prompt']) x['last'] as String? ?? ''].where((t) => t.isNotEmpty).join(' · '),
                disabled: busy,
                onTap: () => setState(() => _picked = x),
              ),
          ]),
        if (listed.truncated) say('Older branches are left out.'),
      ],
    ]);
  }
}

// What can be done from one of the user's messages: going back to before
// it, in this session, or forking a new session there. Either gives the
// message back to edit and send. Closed with the one chosen.
enum FromMessage { back, summary, fork }

class MessageSheet extends StatelessWidget {
  const MessageSheet({super.key, required this.model, required this.id, required this.text});
  final PircModel model;
  final String id;
  final String text;

  @override
  Widget build(BuildContext context) => ListenableBuilder(
        listenable: model,
        builder: (context, _) {
          final look = Look.of(context);
          final s = model.session(id);
          // The session gone: its sheet goes too.
          if (s == null) {
            WidgetsBinding.instance.addPostFrameCallback((_) {
              if (context.mounted && ModalRoute.of(context)?.isCurrent == true) Navigator.of(context).pop();
            });
            return const SizedBox.shrink();
          }
          final busy = s.working || s.compacting;
          void go(FromMessage how) => Navigator.of(context).pop(how);
          return Sheet(title: 'From this message', children: [
            Quoted(text, lines: 3),
            if (busy) Padding(padding: const EdgeInsets.fromLTRB(20, 0, 20, 12), child: Text('${_agent(s)} is working; stop it first.', style: look.text(size: TextSize.callout, color: look.ink2))),
            SheetGroup(children: [
              if (movesInTree(s)) ...[
                SheetRow(label: 'Go back to here', sub: 'Asks ${_agent(s)} to go back to before this message${_hint(s, '/tree')}', disabled: busy, onTap: () => go(FromMessage.back)),
                SheetRow(label: 'Go back with a summary', sub: 'Asks ${_agent(s)} to go back with a summary${_hint(s, '/tree')}', disabled: busy, onTap: () => go(FromMessage.summary)),
              ],
              SheetRow(label: 'Fork from here', sub: 'Asks ${_agent(s)} to fork before this message${_hint(s, '/fork')}', disabled: busy, onTap: () => go(FromMessage.fork)),
            ]),
          ]);
        },
      );
}

// A message or a branch quoted at the top of a sheet, ruled on its left;
// with a smaller line under it.
class Quoted extends StatelessWidget {
  const Quoted(this.text, {super.key, this.lines = 2, this.more});
  final String text;
  final int lines;
  final String? more;

  @override
  Widget build(BuildContext context) {
    final look = Look.of(context);
    return Container(
      margin: const EdgeInsets.fromLTRB(20, 0, 20, 12),
      padding: const EdgeInsets.only(left: 12),
      decoration: BoxDecoration(border: Border(left: BorderSide(color: look.rule, width: 2))),
      child: Column(crossAxisAlignment: CrossAxisAlignment.start, spacing: 4, children: [
        Text(text, maxLines: lines, overflow: TextOverflow.ellipsis, style: look.text(size: TextSize.callout, height: 1.375, color: look.ink2)),
        if (more != null) Text(more!, maxLines: 2, overflow: TextOverflow.ellipsis, style: look.text(size: TextSize.footnote, color: look.ink2)),
      ]),
    );
  }
}

// Choosing a model, from those pi offers, by searching: grouped by
// provider, pi's order within each, the session's own marked. A row of
// providers under the search, each with how many models match, shows one
// provider's alone.
class ModelPicker extends StatefulWidget {
  const ModelPicker({super.key, required this.models, required this.current});
  final List<Json>? models;
  final ModelView? current;

  @override
  State<ModelPicker> createState() => _ModelPickerState();
}

class _ModelPickerState extends State<ModelPicker> {
  final _query = TextEditingController();
  // The provider shown alone; null for all of them.
  String? _only;

  static String _key(Json m) => '${m['provider']}/${m['id']}';
  static String _label(Json m) => (m['name'] as String? ?? '').isNotEmpty ? m['name'] as String : m['id'] as String;

  @override
  void initState() {
    super.initState();
    _query.addListener(() => setState(() {}));
  }

  @override
  void dispose() {
    _query.dispose();
    super.dispose();
  }

  // Where a row's ID starts, by provider: after what all that provider's
  // IDs start with, up to a "/" (Fireworks' all start "accounts/fireworks/"),
  // so that a narrow row keeps the part that tells its models apart.
  static Map<String, int> idPrefixes(Iterable<Json> models) {
    final ids = <String, List<String>>{};
    for (final m in models) {
      ids.putIfAbsent(m['provider'] as String, () => []).add(m['id'] as String);
    }
    return {
      for (final MapEntry(key: provider, value: xs) in ids.entries)
        provider: () {
          var common = xs.first;
          for (final x in xs) {
            while (!x.startsWith(common)) {
              common = common.substring(0, common.length - 1);
            }
          }
          return xs.length > 1 ? common.lastIndexOf('/') + 1 : 0;
        }(),
    };
  }

  // "200k", "1.5M".
  static String _tokens(int n) => n >= 1000000 ? '${(n / 1000000).toStringAsFixed(1).replaceFirst(RegExp(r'\.0$'), '')}M' : '${(n / 1000).round()}k';

  @override
  Widget build(BuildContext context) {
    final look = Look.of(context);
    final ms = widget.models ?? const <Json>[];
    final first = <String, int>{};
    for (final (i, c) in ms.indexed) {
      first.putIfAbsent((c['model'] as Json)['provider'] as String, () => i);
    }
    final byProvider = [for (final (i, c) in ms.indexed) (i, c)]
      ..sort((a, b) {
        final pa = first[(a.$2['model'] as Json)['provider']]!, pb = first[(b.$2['model'] as Json)['provider']]!;
        return pa != pb ? pa - pb : a.$1 - b.$1;
      });
    final query = _query.text;
    String provider(Json c) => (c['model'] as Json)['provider'] as String;
    final matches = rank(query, [for (final x in byProvider) x.$2], (c) {
      final m = c['model'] as Json;
      return '${_label(m)} ${_key(m)}';
    });
    final results = _only == null ? matches : [for (final r in matches) if (provider(r.item) == _only) r];
    final providers = [...{for (final x in byProvider) provider(x.$2)}];
    final matching = <String, int>{};
    for (final r in matches) {
      matching.update(provider(r.item), (n) => n + 1, ifAbsent: () => 1);
    }
    final prefixes = idPrefixes([for (final x in byProvider) x.$2['model'] as Json]);
    final shown = _only == null ? ms.length : byProvider.where((x) => provider(x.$2) == _only).length;
    final current = widget.current == null ? null : '${widget.current!.provider}/${widget.current!.id}';
    final mono = look.mono(size: TextSize.footnote, color: look.ink2);
    return CupertinoPageScaffold(
      backgroundColor: look.page,
      child: SafeArea(
        bottom: false,
        child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
          // Android's full-screen dialog: ✕ and the title at its start.
          if (onAndroid)
            Container(
              height: 56,
              padding: const EdgeInsets.only(left: 4),
              decoration: BoxDecoration(border: Border(bottom: BorderSide(color: look.rule))),
              child: Row(spacing: 8, children: [
                BackLink(label: 'Cancel', close: true, onPressed: () => Navigator.of(context).pop()),
                Text('Model', style: look.text(size: TextSize.title, weight: FontWeight.w500)),
              ]),
            )
          else
          Container(
            height: 44,
            decoration: BoxDecoration(border: Border(bottom: BorderSide(color: look.rule))),
            child: Stack(alignment: Alignment.center, children: [
              Text('Model', style: look.text(size: TextSize.body, weight: FontWeight.w600)),
              Positioned(
                left: 8,
                top: 0,
                bottom: 0,
                child: GestureDetector(
                  behavior: HitTestBehavior.opaque,
                  onTap: () => Navigator.of(context).pop(),
                  child: Padding(padding: const EdgeInsets.symmetric(horizontal: 8), child: Center(child: Text('Cancel', style: look.text(size: TextSize.body, color: look.ink)))),
                ),
              ),
            ]),
          ),
          Padding(
            padding: const EdgeInsets.fromLTRB(16, 4, 16, 0),
            child: SearchField(
              controller: _query,
              autofocus: true,
              placeholder: widget.models == null ? 'Loading models…' : _only == null ? 'Search ${ms.length} models' : 'Search $shown $_only models',
              onSubmitted: (_) {
                if (results.isNotEmpty) _pick(results.first.item);
              },
            ),
          ),
          if (providers.length > 1)
            SingleChildScrollView(
              scrollDirection: Axis.horizontal,
              padding: const EdgeInsets.fromLTRB(16, 8, 16, 6),
              child: Row(spacing: 6, children: [
                for (final x in <String?>[null, ...providers]) _provider(look, x, x == null ? matches.length : matching[x] ?? 0),
              ]),
            ),
          Expanded(
            child: ListView(padding: EdgeInsets.only(bottom: MediaQuery.paddingOf(context).bottom), children: [
              if (widget.models != null && results.isEmpty)
                Padding(padding: const EdgeInsets.fromLTRB(20, 24, 20, 24), child: Text('No ${_only == null ? '' : '$_only '}model matches “$query”.', style: look.text(size: TextSize.callout, color: look.ink2))),
              for (final (i, r) in results.indexed) ...[
                if (query.isEmpty && _only == null && (r.item['model'] as Json)['provider'] != (i == 0 ? null : (results[i - 1].item['model'] as Json)['provider']))
                  Padding(
                    padding: const EdgeInsets.fromLTRB(20, 18, 20, 4),
                    child: Text(((r.item['model'] as Json)['provider'] as String).toUpperCase(), style: look.text(size: TextSize.footnote, color: look.ink2, spacing: 0.4)),
                  ),
                _row(look, r.item, r.match.positions.toSet(), current, mono, prefixes),
              ],
            ]),
          ),
        ]),
      ),
    );
  }

  // A provider's button, or All's (null): tapped again, it shows all.
  Widget _provider(Look look, String? x, int n) {
    final on = x == _only;
    final color = on ? look.page : look.ink;
    return Semantics(
      button: true,
      selected: on,
      label: '${x ?? 'All'}, $n',
      excludeSemantics: true,
      onTap: () => setState(() => _only = on ? null : x),
      child: Opacity(
        opacity: n == 0 && !on ? 0.45 : 1,
        child: Press(
          padding: const EdgeInsets.symmetric(horizontal: 12),
          minimumSize: const Size(0, 34),
          color: on ? look.ink : look.wash,
          borderRadius: BorderRadius.circular(99),
          onPressed: () => setState(() => _only = on ? null : x),
          child: Text.rich(TextSpan(children: [
            TextSpan(text: x ?? 'All', style: look.text(size: TextSize.footnote, color: color)),
            TextSpan(text: '  $n', style: look.text(size: TextSize.footnote, color: on ? look.page.withValues(alpha: 0.75) : look.ink2).copyWith(fontFeatures: const [FontFeature.tabularFigures()])),
          ])),
        ),
      ),
    );
  }

  void _pick(Json c) {
    final m = c['model'] as Json;
    Navigator.of(context).pop(ModelView(provider: m['provider'] as String, id: m['id'] as String, name: m['name'] as String? ?? ''));
  }

  Widget _row(Look look, Json c, Set<int> positions, String? current, TextStyle mono, Map<String, int> prefixes) {
    final m = c['model'] as Json;
    final name = _label(m);
    final key = _key(m);
    final provider = m['provider'] as String? ?? '';
    final mine = key == current;
    final cut = prefixes[provider] ?? 0;
    final window = c['contextWindow'] as int? ?? 0;
    final also = [if (c['reasoning'] == true) 'reasoning', if (c['images'] == true) 'images'];
    return GestureDetector(
      behavior: HitTestBehavior.opaque,
      onTap: () => _pick(c),
      child: Container(
        constraints: const BoxConstraints(minHeight: 50),
        padding: const EdgeInsets.fromLTRB(10, 10, 16, 10),
        decoration: BoxDecoration(border: Border(top: BorderSide(color: look.rule))),
        child: Row(crossAxisAlignment: CrossAxisAlignment.center, spacing: 8, children: [
          // The current model's check, before its name; every row keeps the place.
          SizedBox(width: 18, child: mine ? Icon(CupertinoIcons.checkmark_alt, size: 17, color: look.ink, semanticLabel: 'Current') : null),
          Expanded(
            child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
              marked(look, name, 0, positions, look.text(size: TextSize.callout)),
              Text.rich(
                TextSpan(children: [
                  if (provider.isNotEmpty && _only == null) ...[
                    markedSpan(look, provider, name.length + 1, positions, look.text(size: TextSize.footnote, weight: FontWeight.w500, color: look.ink)),
                    TextSpan(text: ' · ', style: look.text(size: TextSize.footnote, color: look.ink2)),
                  ],
                  if (cut > 0) TextSpan(text: '…/', style: mono),
                  markedSpan(look, (m['id'] as String).substring(cut), name.length + 1 + provider.length + 1 + cut, positions, mono),
                  if (also.isNotEmpty) TextSpan(text: ' · ${also.join(' · ')}', style: look.text(size: TextSize.footnote, color: look.ink3)),
                ]),
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
              ),
            ]),
          ),
          if (window > 0)
            Text(_tokens(window), style: look.text(size: TextSize.footnote, color: look.ink2).copyWith(fontFeatures: const [FontFeature.tabularFigures()])),
        ]),
      ),
    );
  }
}
