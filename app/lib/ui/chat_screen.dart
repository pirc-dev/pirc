// A session's chat, as the web page (web/page/src/Chat.tsx,
// Tool.tsx, Composer.tsx, Ask.tsx): a header with its status, title and
// where it runs; its items as runs (core/chat.dart), replies in Markdown,
// a run of tool calls as one line that opens it out of the chat
// (tools.dart), messages sent and not yet shown; and the composer, with
// pi's question above it, and while pi works how long and Stop, Send
// steering and, held, offering to queue instead. One of the user's
// messages, once pi has saved it, offers going back or a fork from there.
// Words are found in it from its actions or ⌘F (find.dart).
import 'dart:async';
import 'dart:math' as math;

import 'package:flutter/cupertino.dart';
import 'package:flutter/material.dart' show Icons;
import 'package:flutter/gestures.dart' show PointerDeviceKind, kTouchSlop;
import 'package:flutter/rendering.dart' show RenderAbstractViewport, RenderParagraph, RenderViewport;
import 'package:flutter/services.dart';

import '../app/drafts.dart';
import '../app/model.dart';
import '../core/chat.dart';
import '../core/commands.dart';
import '../core/conversation.dart';
import '../core/attachments.dart';
import '../core/images.dart';
import '../core/names.dart';
import 'agent_mark.dart';
import '../core/pending.dart';
import '../core/said.dart';
import '../core/tools.dart';
import '../core/protocol.dart';
import '../core/results.dart';
import '../core/view.dart';
import 'actions.dart';
import 'fresh.dart';
import 'line_icons.dart';
import 'sessions_screen.dart' show day;
import 'look.dart';
import 'extension_ui.dart';
import 'running.dart';
import 'fold.dart';
import 'files.dart';
import 'file_view.dart';
import 'find.dart';
import 'herald.dart';
import 'images.dart';
import 'markdown.dart';
import 'user_text.dart';
import 'question.dart';
import 'selectable.dart';
import 'sheet.dart';
import 'tools.dart';
import 'swipe.dart';
import 'uploads.dart';
import 'usage.dart';
import 'side.dart';
import 'wide.dart';
import 'keys.dart';
import 'keyboard_drag.dart';
import 'launch.dart';
import 'adaptive.dart';
import 'thinking_open.dart';

part 'subagent_screen.dart';

class ChatScreen extends StatefulWidget {
  const ChatScreen({super.key, required this.model, required this.id, this.drafts, this.open, this.show, this.openChild, this.wide = false});

  final PircModel model;
  final String id;
  // Where what is being written is kept, as the web page keeps it.
  final Drafts? drafts;
  // Opens a session's chat: a new agent's, from the session's actions.
  final void Function(String id)? open;
  // Beside the list (a wide screen): no way back, the list being there.
  final bool wide;
  // Shows a host's list, or a group's of it: the header's path tapped.
  final void Function(String host, String? group)? show;
  // Opens one of its subagents' own chat, from the background tasks.
  final void Function(String childId)? openChild;

  @override
  State<ChatScreen> createState() => _ChatScreenState();
}

class _ChatScreenState extends State<ChatScreen> with ScreenKeys {
  // Esc stops the turn, as in its terminal; not while it asks a question, which
  // has its own answers, nor from the box (Esc leaves it first).
  @override
  bool onKey(KeyEvent e) {
    if (_tools != null && !anyModifier && _toolsKey(e.logicalKey)) return true;
    if (e.logicalKey != LogicalKeyboardKey.escape || anyModifier) return false;
    final s = widget.model.session(widget.id);
    if (s == null || !(s.working || s.compacting) || (s.questions ?? const []).isNotEmpty) return false;
    widget.model.stop(s.id);
    return true;
  }

  // The composer's text, here so that Edit on an unsent message can put it
  // back.
  final _text = TextEditingController();
  // Images to send with it; not kept with the draft, as the web's are not.
  final _images = ValueNotifier<List<StoredImage>>(const []);
  final _files = ValueNotifier<List<OutgoingFile>>(const []);
  // The chat keeps a reader's place as the web page's does: two lists about
  // a centre, the rows before [_split] running up from it and the rest
  // down. While the reader is at the end, the centre is kept above the last
  // run (the reply being written and what follows it), and where it sits on
  // the screen ([_anchor]) is set so that the end is at the bottom: a short
  // chat does not scroll, and the end stays there as the reply grows. Away
  // from the end, neither changes, so what grows grows downward, under
  // what is being read; they change on coming back. Until first laid out,
  // every row is above the centre at the bottom: the end, unmeasured.
  final _scroll = ScrollController();
  final _rowKeys = <String, GlobalKey>{};
  var _ids = const <String>[];
  var _lastRun = 0;
  int? _split;
  var _anchor = 1.0;
  var _atEnd = true;
  // Scrolled up, away from the end, a button goes back, and says when more
  // has come there since: another item, more of a reply, a tool's result
  // (Chat.tsx).
  var _more = false;
  var _lastSeen = '';
  var _sent = 0;
  // The conversation as last seen while its session was there, kept once
  // it has ended; and whether it was there at all, so that a chat opened
  // before the list came is still loading, not ended.
  ChatView? _kept;
  var _wasThere = false;
  // The session as last seen, for where it ran once it has ended.
  SessionView? _seen;
  // Gone to its conversation in another process (conversation.dart).
  var _following = false;
  // What an action answered, or why it failed, under the header.
  ({String text, bool bad})? _notice;
  // The header's cost and context, asked of pi when the chat opens, after
  // each reply, and when the model changes (Chat.tsx's useSpend).
  Spend? _spend;
  String? _spendFor;
  // A screen reader hears what changes, as it changes (said.dart).
  final _herald = GlobalKey<HeraldState>();
  final _folds = <String, bool>{};
  Heard? _heard;

  // What is written is kept a moment after it changes, and on leaving.
  Timer? _keepDraft;
  // Loaded: until then, nothing written is kept over the draft.
  var _drafted = false;

  // Finding words in the chat (find.dart): whether the bar is open, its
  // field, what was searched for and in which items, the matches in the
  // order they read (each with the item it is in), and the one shown.
  // Searched again a moment after the last key, and as the chat changes.
  var _finding = false;
  final _findText = TextEditingController();
  late final _findFocus = FocusNode(onKeyEvent: _findKey);
  var _typed = '';
  var _needle = '';
  List<ChatItem>? _searched;
  var _matches = const <({FoundAt at, String item})>[];
  var _shown = -1;
  Timer? _findSoon;
  final _target = FindTarget();
  // The row each item is drawn in, by the item's ID.
  var _itemRows = const <String, String>{};

  // A run of tool calls opened out of the chat (tools.dart), by its first
  // call, and the call shown in it. The run is found again in the chat on
  // each build, so it shows the calls as they change; gone from the chat,
  // the view closes.
  ({String first, String? at})? _tools;
  // The run's calls as last built, for the keys.
  var _toolRun = const <ToolItem>[];

  void _openTools(String first, String? at) => setState(() => _tools = (first: first, at: at));
  void _closeTools() => setState(() => _tools = null);

  // Esc closes the run's view; ← and → step through its calls.
  bool _toolsKey(LogicalKeyboardKey key) {
    final open = _tools!;
    if (key == LogicalKeyboardKey.escape) {
      _closeTools();
      return true;
    }
    final i = open.at == null ? -1 : _toolRun.indexWhere((t) => t.id == open.at);
    if (i < 0) return false;
    final to = key == LogicalKeyboardKey.arrowLeft ? i - 1 : key == LogicalKeyboardKey.arrowRight ? i + 1 : -1;
    if (to < 0 || to >= _toolRun.length) return false;
    setState(() => _tools = (first: open.first, at: _toolRun[to].id));
    return true;
  }

  // A run's calls, from its parts.
  static List<ToolItem> _toolsOf(List<Part> run) => [
        for (final p in run) ...switch (p) { ToolsPart(:final tools) => tools, ItemPart(:final item) => [if (item is ToolItem) item] },
      ];

  @override
  void initState() {
    super.initState();
    widget.model.opened(widget.id);
    _scroll.addListener(_scrolled);
    _findText.addListener(_findTyped);
    HardwareKeyboard.instance.addHandler(_findKeys);
    _loadDraft();
  }

  Future<void> _loadDraft() async {
    final key = widget.model.markKeyOf(widget.id);
    var draft = await widget.drafts?.load(key) ?? '';
    // One kept by the chat's ID, before drafts were kept by conversation:
    // moved to its conversation.
    if (draft.isEmpty && key != widget.id) {
      draft = await widget.drafts?.load(widget.id) ?? '';
      if (draft.isNotEmpty) {
        await widget.drafts?.save(widget.id, '');
        await widget.drafts?.save(key, draft);
      }
    }
    if (!mounted) return;
    // Something written meanwhile wins.
    if (draft.isNotEmpty && _text.text.isEmpty) _text.text = draft;
    _drafted = true;
    _text.addListener(_written);
    if (_text.text != draft) _written();
  }

  void _written() {
    _keepDraft?.cancel();
    _keepDraft = Timer(const Duration(milliseconds: 400), _saveDraft);
  }

  void _saveDraft() {
    _keepDraft?.cancel();
    if (_drafted) widget.drafts?.save(widget.model.markKeyOf(widget.id), _text.text);
  }

  @override
  void dispose() {
    _noticeGoes?.cancel();
    widget.model.left(widget.id);
    if (_keepDraft?.isActive ?? false) _saveDraft();
    _text.dispose();
    _images.dispose();
    _files.dispose();
    _scroll.dispose();
    HardwareKeyboard.instance.removeHandler(_findKeys);
    _findSoon?.cancel();
    _findText.dispose();
    _findFocus.dispose();
    super.dispose();
  }

  // ⌘F (Ctrl+F), from anywhere in the chat, the message box too, while
  // nothing is over it.
  bool _findKeys(KeyEvent e) {
    if (!isFind(e) || !mounted || !frontmost(context)) return false;
    _find();
    return true;
  }

  // The bar opened, its field focused; open already, its words selected,
  // to type others.
  void _find() {
    if (_finding) {
      _findText.selection = TextSelection(baseOffset: 0, extentOffset: _findText.text.length);
      _findFocus.requestFocus();
      return;
    }
    setState(() => _finding = true);
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (mounted && _finding) _findFocus.requestFocus();
    });
  }

  void _findDone() {
    _findSoon?.cancel();
    _target.clear();
    setState(() {
      _finding = false;
      _needle = '';
      _matches = const [];
      _shown = -1;
      _searched = null;
    });
    _findText.clear();
    _typed = '';
  }

  void _findTyped() {
    if (_findText.text == _typed) return;
    _typed = _findText.text;
    _findSoon?.cancel();
    _findSoon = Timer(const Duration(milliseconds: 120), _search);
  }

  // In the field: Return shows the match before, Shift+Return the one
  // after, as the web page's; Esc closes the bar. Not while an input
  // method is composing.
  KeyEventResult _findKey(FocusNode node, KeyEvent e) {
    if (e is! KeyDownEvent) return KeyEventResult.ignored;
    if (e.logicalKey == LogicalKeyboardKey.escape) {
      _findDone();
      return KeyEventResult.handled;
    }
    final composing = _findText.value.composing;
    if (!isReturn(e) || (composing.isValid && !composing.isCollapsed)) return KeyEventResult.ignored;
    _move(HardwareKeyboard.instance.isShiftPressed ? 1 : -1);
    return KeyEventResult.handled;
  }

  // The matches in the chat's messages and replies (not their thoughts, nor
  // tool calls), as their text is drawn: the newest shown when what is
  // searched for changes, and the same one as the chat does, while there.
  void _search() {
    _findSoon?.cancel();
    if (!mounted || !_finding) return;
    final items = (widget.model.chat(widget.id) ?? _kept)?.items ?? const <ChatItem>[];
    final needle = needleOf(_findText.text);
    final found = <({FoundAt at, String item})>[];
    void add(String source, String item, int n) => found.addAll([for (var i = 0; i < n; i++) (at: (source: source, n: i), item: item)]);
    if (needle.isNotEmpty) {
      for (final it in items) {
        switch (it) {
          case UserItem():
            add('user ${it.id}', it.id, countInUserText(it.text, needle));
          case AssistantItem():
            for (final (i, b) in it.blocks.indexed) {
              if (b.kind != 'thinking' && b.text.trim().isNotEmpty) add('reply ${it.id} $i', it.id, countInMarkdown(b.text, needle));
            }
          default:
        }
      }
    }
    final changed = needle != _needle;
    _target.clear();
    setState(() {
      _needle = needle;
      _searched = items;
      _matches = found;
      _shown = found.isEmpty ? -1 : changed || _shown < 0 || _shown >= found.length ? found.length - 1 : _shown;
    });
    if (changed) _reveal();
  }

  void _move(int by) {
    if (_matches.isEmpty) return;
    _target.clear();
    setState(() => _shown = (_shown + by) % _matches.length);
    _reveal();
  }

  // The match shown scrolled to the middle of the chat (and of a code block
  // or table it is in). Its row may not be laid out: the chat is moved
  // towards it by the rows between, at the height of those laid out, until
  // it is; then the match placed, once drawn, until it stays.
  Future<void> _reveal() async {
    if (_shown < 0) return;
    final want = _matches[_shown];
    var rowShown = false;
    for (var step = 0; step < 100; step++) {
      await WidgetsBinding.instance.endOfFrame;
      if (!mounted || !_finding || _shown < 0 || _shown >= _matches.length || _matches[_shown] != want || !_scroll.hasClients) return;
      final at = _target.context;
      if (at != null && at.mounted && _target.at == want.at) {
        if (!_centre(at, _target.range)) return;
        continue;
      }
      final row = _ids.indexOf(_itemRows[want.item] ?? '');
      if (row < 0) return;
      final rowAt = _rowKeys[_ids[row]]?.currentContext;
      if (rowAt != null && rowAt.mounted) {
        // Laid out, and its match not drawn: the row is all there is.
        if (rowShown || !_centre(rowAt, TextRange.empty)) return;
        rowShown = true;
        continue;
      }
      final built = <int>[];
      var height = 0.0;
      for (final (i, id) in _ids.indexed) {
        final box = _rowKeys[id]?.currentContext?.findRenderObject();
        if (box is RenderBox && box.hasSize) {
          built.add(i);
          height += box.size.height;
        }
      }
      if (built.isEmpty) return;
      final p = _scroll.position;
      final by = row < built.first ? row - built.first : row - built.last;
      final to = (p.pixels + by * math.max(height / built.length, 40)).clamp(p.minScrollExtent, p.maxScrollExtent);
      if (to == p.pixels) return;
      p.jumpTo(to);
    }
  }

  // [range] of the text drawn at [at] placed in the middle of each
  // scrolling thing it is in, from the nearest out; whether any moved.
  bool _centre(BuildContext at, TextRange range) {
    // The text's paragraph, under what Text puts around it.
    RenderObject? paragraph(RenderObject o) {
      if (o is RenderParagraph) return o;
      RenderObject? found;
      o.visitChildren((c) => found ??= paragraph(c));
      return found;
    }

    final outer = at.findRenderObject();
    final box = outer == null || range.isCollapsed ? outer : paragraph(outer) ?? outer;
    if (box is! RenderBox || !box.attached || !box.hasSize) return false;
    var rect = Offset.zero & box.size;
    if (box is RenderParagraph && range.isValid && !range.isCollapsed) {
      final boxes = box.getBoxesForSelection(TextSelection(baseOffset: range.start, extentOffset: range.end));
      if (boxes.isNotEmpty) rect = boxes.map((b) => b.toRect()).reduce((a, b) => a.expandToInclude(b));
    }
    var moved = false;
    RenderObject? from = box;
    var scrollable = Scrollable.maybeOf(at);
    while (scrollable != null && from != null) {
      final viewport = RenderAbstractViewport.maybeOf(from);
      if (viewport == null) break;
      final p = scrollable.position;
      // The chat's centre is [_anchor] down its height (its list's
      // anchor), which the offset to reveal leaves out.
      final anchor = viewport is RenderViewport ? viewport.anchor * p.viewportDimension : 0.0;
      final to = (viewport.getOffsetToReveal(box, 0.5, rect: rect, axis: p.axis).offset + anchor).clamp(p.minScrollExtent, p.maxScrollExtent);
      if ((to - p.pixels).abs() > 0.5) {
        p.jumpTo(to);
        moved = true;
      }
      from = viewport.parent;
      scrollable = Scrollable.maybeOf(scrollable.context);
    }
    return moved;
  }

  void _scrolled() {
    final p = _scroll.position;
    final atEnd = p.maxScrollExtent - p.pixels < 80;
    if (atEnd == _atEnd && (!atEnd || !_more)) return;
    setState(() {
      _atEnd = atEnd;
      if (atEnd) {
        _more = false;
        _lastSeen = signature(widget.model.chat(widget.id)?.items.lastOrNull);
      }
    });
    if (atEnd) _later();
  }

  void _toEnd() {
    if (!_scroll.hasClients) return;
    _atEnd = true;
    _scroll.jumpTo(_scroll.position.maxScrollExtent);
    _scrolled();
    _later();
  }

  // One of the session's actions, its failure said under the header.
  Future<Outcome> _run(SessionMessage Function(String requestId) request, {bool compacts = false}) async {
    final r = await widget.model.act(widget.id, request, compacts: compacts);
    if (!r.ok && mounted) _tell((text: '${r.code}: ${r.message}', bad: true));
    return r;
  }

  void _say(String text) {
    if (mounted) _tell((text: text, bad: false));
  }

  // pi's /copy, here: the latest reply this chat shows, to the clipboard.
  void _copyLatest() {
    final t = latestReplyText(widget.model.chat(widget.id)?.items ?? const []);
    if (t == null) return _say('There is no reply to copy yet');
    Clipboard.setData(ClipboardData(text: t)).then((_) => _say('Copied the last reply'), onError: (Object _) => _tell((text: 'The reply could not be copied', bad: true)));
  }

  // What a command said back to this device alone (/session, /export), in
  // a sheet; a refusal as any other.
  Future<void> _answered(String typed, Future<Outcome> reply) async {
    final o = await reply;
    final Object? text = o.ok ? (o.result ?? const <String, Object?>{})['text'] : null;
    if (text is! String || text.isEmpty || !mounted) return;
    final title = typed.trim().split(RegExp(r'\s')).first;
    await showSheet<void>(context, (_) => SaidSheet(title: title, text: text));
  }

  // A word on what an action did goes after a few seconds; a failure stays
  // until dismissed.
  void _tell(({String text, bool bad}) notice) {
    setState(() => _notice = notice);
    _herald.currentState?.say(notice.text);
    _noticeGoes?.cancel();
    if (!notice.bad) {
      _noticeGoes = Timer(const Duration(seconds: 6), () {
        if (mounted && identical(_notice, notice)) setState(() => _notice = null);
      });
    }
  }
  Timer? _noticeGoes;

  void _actions() => showSheet<void>(context, (_) => SessionActions(model: widget.model, id: widget.id, run: _run, say: _say, open: widget.open, find: _find));
  void _pickModel() => showSheet<void>(context, (_) => SessionActions(model: widget.model, id: widget.id, run: _run, say: _say, start: ActionStart.model));

  // A command chosen from the composer's "/" menu: its arguments to write,
  // sent as it is, or the sheet that picks what it takes.
  void _command(CommandView c) {
    switch (choiceOf(c)) {
      case Terminal():
        _say('/${c.name} runs only in the terminal');
      case Fill():
        _text.value = TextEditingValue(text: '/${c.name} ', selection: TextSelection.collapsed(offset: c.name.length + 2));
      case SendIt():
        _text.clear();
        if (c.action == 'copy') return _copyLatest();
        _answered('/${c.name}', widget.model.prompt(widget.id, '/${c.name}'));
      case Pick(:final takes):
        _text.clear();
        if (c.action == 'fork') return _say('Tap one of your messages to fork from it');
        showSheet<void>(context, (_) => SessionActions(model: widget.model, id: widget.id, run: _run, say: _say, start: takes == 3 ? ActionStart.resume : ActionStart.branches));
      case OpenSetting(:final id):
        _text.clear();
        showSheet<void>(context, (_) => SessionActions(model: widget.model, id: widget.id, run: _run, say: _say, open: widget.open, find: _find, start: id == 'model' ? ActionStart.model : null));
    }
  }

  static const _done = {
    FromMessage.back: 'Went back to before the message; it is back in the box below',
    FromMessage.summary: 'Went back to before the message, with a summary of what came after; the message is back in the box below',
    FromMessage.fork: 'Forked into a new session; the message is back in the box below',
  };

  // Going back or forking from one of the user's messages, which pi has
  // saved (its entry): as pi's /tree and /fork, the message comes back, to
  // edit and send.
  Future<void> _from(UserItem it) async {
    final entry = it.entryId;
    if (entry == null) return;
    final how = await showSheet<FromMessage>(context, (_) => MessageSheet(model: widget.model, id: widget.id, text: it.text));
    if (how == null || !mounted) return;
    final r = how == FromMessage.fork
        ? await _run((r) => SessionMessage(fork: Fork(requestId: r, entryId: entry)))
        // Summarising the branch left is compacting, to pi.
        : await _run((r) => SessionMessage(navigateTree: NavigateTree(requestId: r, entryId: entry, summarize: how == FromMessage.summary)), compacts: true);
    if (!r.ok || !mounted) return;
    _text.text = _text.text.trim().isEmpty ? it.text : '${it.text}\n\n${_text.text}';
    _say(_done[how]!);
  }

  // Quietly: the header works without it.
  void _askSpend(SessionView? s, List<ChatItem> items) {
    if (s == null) return;
    final m = s.model;
    final now = '${s.id} ${m?.provider}/${m?.id} ${s.working || s.compacting} ${items.whereType<AssistantItem>().length}';
    if (now == _spendFor) return;
    _spendFor = now;
    widget.model.act(widget.id, (r) => SessionMessage(statsRequest: StatsRequest(requestId: r))).then((r) {
      final u = Spend.fromStats(r, agent: agentNameOf(s.agent, s.agentName));
      if (mounted && _spendFor == now && u != null) setState(() => _spend = u.text.isEmpty ? null : u);
    });
  }

  void _later() => WidgetsBinding.instance.addPostFrameCallback((_) => _recentre());

  // At the end, and still: the centre above the last run, placed so that
  // the end is at the bottom, from the newest rows' heights as laid out.
  // The end itself is held by [_PinnedEnd] meanwhile, in the same frame.
  void _recentre() {
    if (!mounted || !_atEnd || !_scroll.hasClients || _scroll.position.isScrollingNotifier.value) return;
    final split = _lastRun;
    var newest = 0.0;
    for (final id in _ids.skip(split)) {
      final box = _rowKeys[id]?.currentContext?.findRenderObject();
      if (box is! RenderBox || !box.hasSize) return;
      newest += box.size.height;
    }
    final screen = _scroll.position.viewportDimension;
    final anchor = screen <= 0 ? 1.0 : (1 - newest / screen).clamp(0.0, 1.0);
    if (split == _split && (anchor - _anchor).abs() * screen < 0.5) return;
    setState(() {
      _split = split;
      _anchor = anchor;
    });
  }

  // Away from the end, a chat with nothing to scroll is at its end, as the
  // web page has it (Chat.tsx): a short one, or one made short by going
  // back in pi's tree or by a new session. Measured by its rows, since a
  // centre left where a longer chat had it leaves room to scroll. Not while
  // the reader scrolls, which a jump would cut short; once a frame.
  var _fitting = false;
  void _fitted() {
    if (_fitting) return;
    _fitting = true;
    WidgetsBinding.instance.addPostFrameCallback((_) {
      _fitting = false;
      if (!mounted || _atEnd || !_scroll.hasClients || _scroll.position.isScrollingNotifier.value) return;
      var height = 0.0;
      for (final id in _ids) {
        final box = _rowKeys[id]?.currentContext?.findRenderObject();
        // A row not laid out: more than a screen's worth.
        if (box is! RenderBox || !box.hasSize) return;
        height += box.size.height;
      }
      // Within 80 of the screen, as the web page's and as _scrolled's end.
      if (height - _scroll.position.viewportDimension < 80) _toEnd();
    });
  }

  // A fold about to open or close in a row above the centre, away from the
  // end: that row moved to just below the centre first, where it is on the
  // screen, so that it grows or shrinks downward and nothing on the screen
  // above it moves. Above the centre it would push what is above it up.
  void _unfolding(String id) {
    final i = _ids.indexOf(id);
    final box = _rowKeys[id]?.currentContext?.findRenderObject();
    if (_atEnd || i < 0 || i >= (_split ?? _ids.length) || !_scroll.hasClients || box is! RenderBox || !box.attached) return;
    final top = box.localToGlobal(Offset.zero, ancestor: RenderAbstractViewport.of(box)).dy;
    final p = _scroll.position;
    // The centre is at anchor × the screen's height less the offset.
    p.correctPixels(_anchor * p.viewportDimension - top);
    setState(() => _split = i);
  }

  @override
  Widget build(BuildContext context) {
    final look = Look.of(context);
    final model = widget.model;
    // Links in replies to files on the computer, opened from there.
    return FileLinks(open: _openFile, child: KeyboardDrag(child: ListenableBuilder(
      listenable: model,
      builder: (context, _) {
        final s = model.session(widget.id);
        if (s != null) {
          _wasThere = true;
          _seen = s;
        }
        // Its conversation resumed in a new process, or running in a newer
        // one: the chat goes there, however long it was gone.
        if (_seen case final was? when !_following && widget.open != null) {
          if (followed(was, model.client.snapshot().sessions) case final next?) {
            _following = true;
            WidgetsBinding.instance.addPostFrameCallback((_) {
              if (mounted) widget.open!(next.id);
            });
          }
        }
        final ended = s == null && _wasThere;
        final live = model.chat(widget.id);
        if (live != null) _kept = live;
        final chat = live ?? (ended ? _kept : null);
        final items = chat?.items ?? const <ChatItem>[];
        final working = s != null && (s.working || s.compacting);
        _askSpend(s, items);
        if (chat != null && !(chat.loading && items.isEmpty)) {
          final r = said(_heard, s, items, model.pending(widget.id));
          _heard = r.heard;
          // Together: a live region keeps only its latest words.
          final words = [for (final x in r.say) x.text].join('\n');
          if (words.isNotEmpty) WidgetsBinding.instance.addPostFrameCallback((_) => _herald.currentState?.say(words));
        }
        final last = signature(items.lastOrNull);
        if (_atEnd) {
          _lastSeen = last;
        } else if (last != _lastSeen) {
          _more = true;
        }
        // A message sent goes to the end, to show it.
        final sent = model.pending(widget.id).length;
        if (sent > _sent && !_atEnd) WidgetsBinding.instance.addPostFrameCallback((_) => _toEnd());
        _sent = sent;
        final chatRuns = runs(items);
        _itemRows = {
          for (final run in chatRuns)
            for (final p in run)
              if (p is ItemPart) p.item.id: run.first.key,
        };
        if (_finding && _needle.isNotEmpty && !identical(items, _searched) && !(_findSoon?.isActive ?? false)) {
          _findSoon = Timer(const Duration(milliseconds: 120), _search);
        }
        final rows = <(String, Widget)>[
          if (chat?.truncated ?? false) ('note', const InColumn(child: _Note('Earlier messages are not shown'))),
          if (!ended && (chat == null || (chat.loading && items.isEmpty))) ('loading', const InColumn(child: _Loading())),
          if (!ended && s != null && chat != null && !chat.loading && !chat.truncated && items.isEmpty && !working && model.pending(widget.id).isEmpty)
            ('fresh', InColumn(child: Fresh(
              model: model,
              session: s,
              more: () => showSheet<void>(context, (_) => SessionActions(model: widget.model, id: widget.id, run: _run, say: _say, start: ActionStart.resume)),
              resume: (x) async {
                final r = await _run((r) => SessionMessage(resume: Resume(requestId: r, path: x['path'] as String)));
                if (r.ok) _say('Resumed ${pastTitle(x)}');
              },
            ))),
          for (final run in chatRuns)
            // A run of tool calls is one line, "Called 3 tools".
            if (run.length > 1 || run.first is ToolsPart || ((run.first as ItemPart).item is ToolItem && !alone((run.first as ItemPart).item)))
              (run.first.key, _Called(_toolsOf(run), waiting: _waiting, open: _openTools))
            else
              (run.first.key, _part(run.first)),
          if (working && quiet(items)) ('dots', InColumn(child: _Dots(s.compacting ? 'Compacting' : null))),
          for (final p in model.pending(widget.id))
            ('unsent ${p.key}', InColumn(child: _Unsent(p, asking: (s?.questions ?? const []).isNotEmpty, compacting: s?.compacting ?? false, agent: agentNameOf(s?.agent, s?.agentName), model: model, id: widget.id, edit: () {
              model.dismiss(widget.id, p);
              if (p.images != null) _images.value = [...p.images!, ..._images.value].take(imagesMax).toList();
              if (p.files != null) _files.value = fitTogether([...p.files!, ..._files.value]);
              _text.text = _text.text.trim().isEmpty ? p.text : '${p.text}\n\n${_text.text}';
            }))),
          if (ended && items.isEmpty) ('ended', const InColumn(child: _Note('This session ended before its conversation came'))),
        ];
        _ids = [for (final r in rows) r.$1];
        // Each row's key and its index, kept for the rows still here: once
        // a build, as a chat may hold thousands.
        final keys = {for (final id in _ids) id: _rowKeys[id] ?? GlobalKey()};
        _rowKeys
          ..clear()
          ..addAll(keys);
        final index = {for (final (i, id) in _ids.indexed) keys[id]!: i};
        _lastRun = chatRuns.isEmpty ? rows.length : index[keys[chatRuns.last.first.key]]!;
        final split = (_split ?? rows.length).clamp(0, rows.length);
        // A row, 16 below the one before it, and the last 16 above the end;
        // beside the list, its words in a column of 640 at most, as the web
        // page's, and code, tool calls and tables free to grow beside it,
        // to the row's width (wide.dart).
        var side = 14.0;
        double? column;
        Widget row(int i) => Padding(
              key: keys[rows[i].$1],
              padding: EdgeInsets.fromLTRB(side, 16, side, i == rows.length - 1 ? 16 : 0),
              child: NotificationListener<_Unfolding>(
                onNotification: (_) {
                  _unfolding(rows[i].$1);
                  return true;
                },
                child: Measure(column: column, child: rows[i].$2),
              ),
            );
        int? at(Key key, int from, int to) => switch (index[key]) { final i? when i >= from && i < to => i, _ => null };
        _later();
        // The height above the keyboard, read here: the scaffold makes room
        // for the keyboard and takes it out of what it passes down.
        final room = MediaQuery.sizeOf(context).height - MediaQuery.viewInsetsOf(context).bottom - MediaQuery.paddingOf(context).top;
        return CupertinoPageScaffold(
          backgroundColor: look.page,
          child: Herald(
            key: _herald,
            child: _withTools(chatRuns, _Opened(
              _folds,
              child: Finding(
                needle: _finding ? _needle : '',
                at: _finding && _shown >= 0 && _shown < _matches.length ? _matches[_shown].at : null,
                target: _target,
                child: Column(
                children: [
                  _Header(session: s, ended: ended ? _seen : null, news: model.news, spend: _spend, actions: s == null ? null : _actions, back: !widget.wide, show: widget.show, pirc: model),
                  if (_notice != null) _Notice(_notice!, dismiss: () => setState(() => _notice = null)),
                  if (_finding)
                    FindBar(
                      controller: _findText,
                      focus: _findFocus,
                      count: _needle.isEmpty ? '' : _matches.isEmpty ? 'No matches' : '${_shown + 1} of ${_matches.length}',
                      earlier: _matches.length < 2 ? null : () => _move(-1),
                      later: _matches.length < 2 ? null : () => _move(1),
                      done: _findDone,
                      onSubmitted: (_) => _move(-1),
                      partial: chat?.truncated ?? false,
                    ),
                  Expanded(
                    child: Stack(children: [
                      LayoutBuilder(builder: (context, c) {
                        // Read by row as the lists lay their rows out, after this.
                        // Clear of a phone's notch, on its side.
                        final pad = MediaQuery.paddingOf(context);
                        side = widget.wide ? math.max(14, (c.maxWidth - widest) / 2) : 14 + math.max(pad.left, pad.right);
                        column = widget.wide ? math.min(640, c.maxWidth - 28) : null;
                        return NotificationListener<ScrollNotification>(
                          // The screen's height changed (the keyboard, turning
                          // the phone), or a scroll ended: placed again.
                          onNotification: (n) {
                            if (n is ScrollEndNotification) {
                              _later();
                              _fitted();
                            }
                            return false;
                          },
                          child: NotificationListener<ScrollMetricsNotification>(
                            onNotification: (_) {
                              _later();
                              _fitted();
                              return false;
                            },
                            child: CustomScrollView(
                              controller: _scroll,
                              physics: _PinnedEnd(() => _atEnd),
                              // Dragged, the chat puts the keyboard away: on an
                              // iPhone, as in Messages, by taking it down with
                              // the finger (KeyboardDrag); elsewhere, at once.
                              keyboardDismissBehavior: dragDismisses,
                              // Each split laid out anew: a row that changes list
                              // would keep where it was in the other.
                              center: ValueKey('newer $split'),
                              anchor: _anchor,
                              slivers: [
                                SliverList(
                                  key: ValueKey('older $split'),
                                  delegate: SliverChildBuilderDelegate(
                                    (_, i) => row(split - 1 - i),
                                    childCount: split,
                                    findChildIndexCallback: (k) => switch (at(k, 0, split)) { final i? => split - 1 - i, null => null },
                                  ),
                                ),
                                SliverList(
                                  key: ValueKey('newer $split'),
                                  delegate: SliverChildBuilderDelegate(
                                    (_, i) => row(split + i),
                                    childCount: rows.length - split,
                                    findChildIndexCallback: (k) => switch (at(k, split, rows.length)) { final i? => i - split, null => null },
                                  ),
                                ),
                              ],
                            ),
                          ),
                        );
                      }),
                      if (!_atEnd) Positioned(right: 16 + MediaQuery.paddingOf(context).right, bottom: 12, child: _ToEnd(more: _more, onTap: _toEnd)),
                    ]),
                  ),
                  if (s != null) _KeyboardAway(child: _Composer(model: model, session: s, text: _text, images: _images, files: _files, wide: widget.wide, room: room, ui: chat?.ui, running: [for (final c in chat?.children ?? const <ChildView>[]) if (c.running || c.failed) c], openChild: _openChild, pickModel: _pickModel, command: _command, copy: _copyLatest, answered: _answered)),
                  if (ended) _Ended(model: model, was: _seen, wide: widget.wide, open: widget.open),
                ],
              ),
              ),
            )),
          ),
        );
      },
    )));
  }

  void _openFile(String path) => openFile(context, (p, offset) => widget.model.client.readFileOf(widget.id, p, offset), path);

  // The chat, and the run of tool calls opened out of it: beside it on a
  // wide screen, about min(440, 42%) across; over it from the bottom on a
  // phone. The chat stays the first child either way, so that it keeps its
  // place and its box's focus as the view opens and closes.
  Widget _withTools(List<List<Part>> chatRuns, Widget chat) {
    final open = _tools;
    final run = open == null ? const <ToolItem>[] : _toolsOf(chatRuns.firstWhere((r) => r.first.key == open.first, orElse: () => const []));
    _toolRun = run;
    if (open != null && run.isEmpty) WidgetsBinding.instance.addPostFrameCallback((_) => mounted && identical(_tools, open) ? _closeTools() : null);
    final shown = open != null && run.isNotEmpty;
    Widget view() => ToolsView(
          tools: run,
          at: open!.at,
          setAt: (at) => setState(() => _tools = (first: open.first, at: at)),
          waiting: _waiting,
          wide: widget.wide,
          close: _closeTools,
          image: _image,
          now: widget.model.now,
        );
    return PopScope(
      canPop: !shown,
      onPopInvokedWithResult: (popped, _) {
        if (!popped && _tools != null) _closeTools();
      },
      child: LayoutBuilder(
        builder: (context, c) => Row(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
          Expanded(child: Stack(fit: StackFit.expand, children: [chat, if (shown && !widget.wide) view()])),
          if (shown && widget.wide) SizedBox(width: math.min(440, c.maxWidth * 0.42), child: view()),
        ]),
      ),
    );
  }

  // Whether pi waits for an answer on this tool call: the chat's last one,
  // unfinished, while an answerable question waits.
  bool _waiting(ToolItem t) {
    if (t.result != null || !(widget.model.session(widget.id)?.questions ?? const []).any((q) => q.answerable)) return false;
    return identical(widget.model.chat(widget.id)?.items.whereType<ToolItem>().lastOrNull, t);
  }

  final _replies = Expando<Widget>();

  // An image's data by its key; null for a placeholder, or one no longer kept.
  Uint8List? _image(String? key) => key == null ? null : widget.model.client.image(key)?.data;

  Widget _part(Part p) => switch (p) {
        ToolsPart(:final tools) => _Called(tools, waiting: _waiting, open: _openTools),
        ItemPart(item: UserItem item) => InColumn(child: _Bubble(
            text: item.text,
            source: 'user ${item.id}',
            // One not here yet (a photo being fetched), as this app sent it.
            images: [for (final (n, i) in item.images.indexed) (i.key == null ? null : widget.model.client.image(i.key!)?.data) ?? widget.model.sentImage(item.requestId, n)],
            files: [for (final a in item.attachments) (name: a.name, size: a.size)],
            // Not where pi cannot: a message it has not saved, a session ended.
            offer: item.entryId == null || widget.model.session(widget.id) == null ? null : () => _from(item),
          )),
        // A reply is the same object until it changes: its widget too, so
        // that it is not built again for each word of another.
        ItemPart(item: AssistantItem item) => _replies[item] ??= _Reply(item, agent: agentNameOf(widget.model.session(widget.id)?.agent, widget.model.session(widget.id)?.agentName)),
        ItemPart(item: ToolItem item) when isPlan(item) => _Plan(item),
        ItemPart(item: ToolItem item) when messageOf(item) != null => _Messaged(item, messageOf(item)!),
        ItemPart(item: ToolItem item) => _Called([item], waiting: _waiting, open: _openTools),
        ItemPart(item: CompactionItem item) => InColumn(child: _Summary('Context compacted', item.summary, fold: item.id)),
        ItemPart(item: BranchSummaryItem item) => InColumn(child: _Summary('Went back · what came after, summarised', item.summary, fold: item.id)),
        ItemPart(item: NotificationItem item) => InColumn(child: _Notified(item)),
        ItemPart(item: ExtensionItem item) => _FromExtension(item, image: _image, chatOf: _chatOfChild),
      };

  // Opens a subagent's own chat, where this app shows its log: over this
  // one, which it goes back to.
  void Function(String childId)? get _openChild {
    if (widget.openChild case final open?) return open;
    if (!widget.model.client.showsChildren(widget.id)) return null;
    return (childId) => Navigator.of(context).push(pageRoute<void>(builder: (_) => LiveSubagentScreen(model: widget.model, id: widget.id, childId: childId, wide: widget.wide)));
  }

  VoidCallback? _chatOfChild(String childId) {
    final open = _openChild;
    final c = (widget.model.chat(widget.id)?.children ?? const <ChildView>[]).where((c) => c.id == childId).firstOrNull;
    return open == null || c == null || !opensAsChat(c) ? null : () => open(c.id);
  }
}

// Sent by a fold as it is tapped, before it opens or closes.
class _Unfolding extends Notification {
  const _Unfolding();
}

// At the end, and not being scrolled, the chat stays at its end as it grows
// or as the screen changes height, in the same frame.
class _PinnedEnd extends ScrollPhysics {
  const _PinnedEnd(this.pinned, {super.parent});
  final bool Function() pinned;

  @override
  _PinnedEnd applyTo(ScrollPhysics? ancestor) => _PinnedEnd(pinned, parent: buildParent(ancestor));

  @override
  double adjustPositionForNewDimensions({required ScrollMetrics oldPosition, required ScrollMetrics newPosition, required bool isScrolling, required double velocity}) =>
      pinned() && !isScrolling
          ? newPosition.maxScrollExtent
          : super.adjustPositionForNewDimensions(oldPosition: oldPosition, newPosition: newPosition, isScrolling: isScrolling, velocity: velocity);
}

// Back to the end, on a dark pill; "New messages" when more has come.
class _ToEnd extends StatelessWidget {
  const _ToEnd({required this.more, required this.onTap});
  final bool more;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final look = Look.of(context);
    return Semantics(
      button: true,
      label: more ? 'New messages: go to the end' : 'Go to the end',
      excludeSemantics: true,
      onTap: onTap,
      child: Reach(
        onTap: onTap,
        child: Container(
          height: 36,
          padding: const EdgeInsets.symmetric(horizontal: 14),
          decoration: BoxDecoration(
            color: look.ink,
            borderRadius: BorderRadius.circular(18),
            boxShadow: const [BoxShadow(color: Color(0x2E000000), offset: Offset(0, 6), blurRadius: 20)],
          ),
          child: Row(mainAxisSize: MainAxisSize.min, mainAxisAlignment: MainAxisAlignment.center, spacing: 6, children: [
            Icon(CupertinoIcons.arrow_down, size: 16, color: look.page),
            if (more) Text('New messages', style: look.text(size: TextSize.footnote, weight: FontWeight.w600, color: look.page)),
          ]),
        ),
      ),
    );
  }
}

// Back, the status and the title; under it, where it runs, then the model
// with the context and cost at the right.
class _Header extends StatelessWidget {
  const _Header({required this.session, this.ended, required this.news, this.spend, this.actions, this.back = true, this.show, this.pirc});
  // For the turn's start and the clock, in the state under the title.
  final PircModel? pirc;
  final SessionView? session;
  // The session as last seen, once it has ended: its name kept, marked
  // Ended.
  final SessionView? ended;
  final Set<String> news;
  // How full the context is and the cost so far, when known; a tap
  // explains them (usage.dart).
  final Spend? spend;
  // Opens the session's actions; none once it has ended.
  final VoidCallback? actions;

  // The way back to the list, when it is not beside the chat.
  final bool back;
  // The host and the group, drawn as a path, are links to their lists.
  final void Function(String host, String? group)? show;

  @override
  Widget build(BuildContext context) {
    final look = Look.of(context);
    final s = session;
    final m = s?.model;
    // The last part of the folder only: the whole of it is in the actions.
    final place = s == null ? '' : [where(s), s.cwd.isEmpty ? '' : folder(s.cwd)].where((x) => x.isNotEmpty).join(' · ');
    final model = [m == null ? '' : (m.name.isNotEmpty ? m.name : m.id), m?.provider ?? '', s?.thinking ?? ''].where((x) => x.isNotEmpty).join(' · ');
    final small = look.text(size: TextSize.caption, color: look.ink3);
    final more = actions == null
        ? null
        : Semantics(
            button: true,
            label: 'Session actions',
            excludeSemantics: true,
            onTap: actions,
            child: Press(
              padding: EdgeInsets.zero,
              minimumSize: const Size(44, 44),
              onPressed: actions,
              child: Icon(CupertinoIcons.ellipsis, size: 22, color: look.ink),
            ),
          );
    // Its words grow with the text size only so far, as a navigation bar's
    // do: its lines are cut to one each, and its way back has a fixed
    // height; the chat under it grows in full.
    final pad = MediaQuery.paddingOf(context);
    // On a phone on its side, one line: the way back, the title and the
    // actions, as the web page's folded header.
    if (back && isShort(MediaQuery.sizeOf(context))) {
      return MediaQuery.withClampedTextScaling(maxScaleFactor: 1.3, child: Container(
        decoration: BoxDecoration(color: look.card, border: Border(bottom: BorderSide(color: look.rule, width: 0.5))),
        padding: EdgeInsets.fromLTRB(pad.left + 4, pad.top, pad.right + 8, 0),
        height: pad.top + 44,
        child: Row(children: [
          _Back(),
          const SizedBox(width: 8),
          if (s != null) ...[StatusBadge(statusOf(s, news), compacting: s.compacting), const SizedBox(width: 8)],
          if (s == null && ended != null) ...[
            Flexible(child: Text(title(ended!), style: look.text(size: TextSize.body, weight: FontWeight.w600), maxLines: 1, overflow: TextOverflow.ellipsis)),
            const SizedBox(width: 8),
            _EndedMark(),
            const Spacer(),
          ] else
            Expanded(child: Row(children: [
              if (s != null) ...[_AgentOf(s), const SizedBox(width: 6)],
              Flexible(child: Text(s == null ? 'Session ended' : title(s), style: look.text(size: TextSize.body, weight: FontWeight.w600), maxLines: 1, overflow: TextOverflow.ellipsis)),
            ])),
          if (spend != null) ...[const SizedBox(width: 8), SpendButton(spend!, style: small)],
          ?more,
        ]),
      ));
    }
    final badge = s == null ? null : StatusBadge(statusOf(s, news), compacting: s.compacting);
    final named = Text(s != null ? title(s) : ended != null ? title(ended!) : 'Session ended', style: look.text(size: TextSize.body, weight: FontWeight.w600), maxLines: 1, overflow: TextOverflow.ellipsis);
    final name = s == null && ended != null ? Row(children: [Flexible(child: named), const SizedBox(width: 8), _EndedMark()]) : s == null ? named : Row(children: [_AgentOf(s), const SizedBox(width: 6), Flexible(child: named)]);
    final placeLine = place.isEmpty ? null : _Place(session: s!, show: show);
    final modelLine = s == null || (model.isEmpty && spend == null)
        ? null
        : Row(crossAxisAlignment: CrossAxisAlignment.baseline, textBaseline: TextBaseline.alphabetic, children: [
            Expanded(child: Text(model, style: small, maxLines: 1, overflow: TextOverflow.ellipsis)),
            if (spend != null) ...[
              const SizedBox(width: 8),
              SpendButton(spend!, style: small),
            ],
          ]);
    // Beside the list, the title and its lines in the messages' column (640
    // in the middle), the list's button and the actions in gutters of one
    // width either side of it, as the web page's.
    if (!back) {
      return MediaQuery.withClampedTextScaling(maxScaleFactor: 1.5, child: LayoutBuilder(builder: (context, box) {
        final gutter = math.max(52.0, (box.maxWidth - 640) / 2);
        return Container(
          decoration: BoxDecoration(color: look.card, border: Border(bottom: BorderSide(color: look.rule, width: 0.5))),
          padding: EdgeInsets.only(top: pad.top + 8, bottom: 10),
          child: Row(crossAxisAlignment: CrossAxisAlignment.start, children: [
            SizedBox(width: gutter, child: const Align(alignment: Alignment.topLeft, child: Padding(padding: EdgeInsets.only(left: 4), child: SideToggle()))),
            Expanded(child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
              SizedBox(height: 44, child: Row(children: [if (badge != null) ...[badge, const SizedBox(width: 8)], Expanded(child: name)])),
              if (placeLine != null) Padding(padding: const EdgeInsets.only(left: 40), child: placeLine),
              if (modelLine != null) Padding(padding: const EdgeInsets.only(left: 40, top: 2), child: modelLine),
            ])),
            SizedBox(width: gutter, child: Align(alignment: Alignment.topRight, child: Padding(padding: const EdgeInsets.only(right: 8), child: more))),
          ]),
        );
      }));
    }
    // On a phone, as the web page's New: a round way back and actions
    // either side of the title on a pill, what pi is doing under it (and,
    // when chosen in Settings, the context and cost).
    final round = BoxDecoration(color: look.card, shape: BoxShape.circle, boxShadow: const [BoxShadow(color: Color(0x1F141428), blurRadius: 12, offset: Offset(0, 2))]);
    Widget button(String label, Widget icon, VoidCallback onTap) => Semantics(
          button: true,
          label: label,
          excludeSemantics: true,
          onTap: onTap,
          child: GestureDetector(onTap: onTap, child: Container(width: 44, height: 44, alignment: Alignment.center, decoration: round, child: icon)),
        );
    final stateLine = s == null ? null : _HeaderState(session: s, model: pirc, spend: spend);
    return MediaQuery.withClampedTextScaling(maxScaleFactor: 1.3, child: Container(
      color: look.page,
      padding: EdgeInsets.fromLTRB(pad.left + 12, pad.top + 4, pad.right + 12, 8),
      child: Row(children: [
        button('Sessions', onAndroid ? Icon(Icons.arrow_back, size: 22, color: look.ink) : LineIcon('back', size: 20, color: look.ink), () => Navigator.of(context).maybePop()),
        const SizedBox(width: 10),
        Expanded(
          child: Center(
            child: Container(
              padding: const EdgeInsets.fromLTRB(16, 4, 16, 6),
              decoration: BoxDecoration(color: look.card, borderRadius: BorderRadius.circular(22), boxShadow: const [BoxShadow(color: Color(0x14141428), blurRadius: 12, offset: Offset(0, 2))]),
              child: Column(mainAxisSize: MainAxisSize.min, children: [
                Row(mainAxisSize: MainAxisSize.min, children: [
                  if (s != null) ...[_AgentOf(s), const SizedBox(width: 6)],
                  Flexible(child: Text(s != null ? title(s) : ended != null ? title(ended!) : 'Session ended', style: look.text(size: TextSize.callout, weight: FontWeight.w600), maxLines: 1, overflow: TextOverflow.ellipsis)),
                  if (s == null && ended != null) ...[const SizedBox(width: 6), _EndedMark()],
                ]),
                ?stateLine,
                if (s != null) const GroupDots(),
              ]),
            ),
          ),
        ),
        const SizedBox(width: 10),
        if (actions != null) button('Session actions', LineIcon('more', size: 22, color: look.ink), actions!) else const SizedBox(width: 44),
      ]),
    ));
  }
}

// Under the title on a phone, what pi is doing, as the web page's
// HeaderState: asking you, working and for how long, or done and when;
// then the context and cost when shown.
// The session's agent's mark beside its title, named for a screen reader.
class _AgentOf extends StatelessWidget {
  const _AgentOf(this.session);
  final SessionView session;

  @override
  Widget build(BuildContext context) => Semantics(
        label: agentNameOf(session.agent, session.agentName),
        excludeSemantics: true,
        child: AgentMark(session.agent, color: agentColour(session.agent) ?? Look.of(context).ink2, size: session.agent == null || session.agent == 'pi' ? 11 : 13),
      );
}

class _HeaderState extends StatefulWidget {
  const _HeaderState({required this.session, required this.model, this.spend});
  final SessionView session;
  final PircModel? model;
  final Spend? spend;

  @override
  State<_HeaderState> createState() => _HeaderStateState();
}

class _HeaderStateState extends State<_HeaderState> {
  Timer? _tick;

  @override
  void dispose() {
    _tick?.cancel();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final look = Look.of(context);
    final s = widget.session;
    final busy = s.working || s.compacting;
    _tick?.cancel();
    _tick = Timer(Duration(seconds: busy ? 1 : 60), () {
      if (mounted) setState(() {});
    });
    final now = widget.model?.now() ?? DateTime.now().millisecondsSinceEpoch;
    final small = look.text(size: TextSize.caption, color: look.ink3).copyWith(fontFeatures: const [FontFeature.tabularFigures()]);
    final Widget state;
    if ((s.questions ?? const []).isNotEmpty) {
      state = Row(mainAxisSize: MainAxisSize.min, children: [
        Container(width: 6, height: 6, decoration: BoxDecoration(color: look.asks, shape: BoxShape.circle)),
        const SizedBox(width: 4),
        Flexible(child: Text('Asking you', style: small.copyWith(color: look.asks, fontWeight: FontWeight.w600))),
      ]);
    } else if (busy) {
      final start = widget.model?.turnStart(s.id);
      final t = start == null ? -1 : (now - start) ~/ 1000;
      final took = t < 0 || t > 24 * 3600 ? '' : t >= 3600 ? ' · ${t ~/ 3600}h ${(t ~/ 60) % 60}m' : t >= 60 ? ' · ${t ~/ 60}m' : ' · ${t}s';
      state = Row(mainAxisSize: MainAxisSize.min, children: [
        StatusGlyph(Status.working, size: 8),
        const SizedBox(width: 4),
        Flexible(child: Text('${s.compacting ? 'Compacting' : 'Working'}$took', style: small.copyWith(color: look.ink2))),
      ]);
    } else {
      final at = s.last?.at;
      state = Text(at != null ? 'Done · ${clockOf(context, at, now)}' : (where(s).isNotEmpty ? where(s) : 'Idle'), style: small);
    }
    return Row(mainAxisSize: MainAxisSize.min, children: [
      Flexible(child: DefaultTextStyle.merge(maxLines: 1, overflow: TextOverflow.ellipsis, child: state)),
      if (widget.spend case final spend?) ...[Text(' · ', style: small), SpendButton(spend, style: small)],
    ]);
  }
}

// When something happened, as the web page's clockOf: the time today, the
// weekday and time this past week, else the date and time.
String clockOf(BuildContext context, int at, int now) {
  final d = DateTime.fromMillisecondsSinceEpoch(at);
  final n = DateTime.fromMillisecondsSinceEpoch(now);
  final mm = d.minute.toString().padLeft(2, '0');
  final time = MediaQuery.alwaysUse24HourFormatOf(context) ? '${d.hour.toString().padLeft(2, '0')}:$mm' : '${(d.hour + 11) % 12 + 1}:$mm ${d.hour < 12 ? 'AM' : 'PM'}';
  if (d.year == n.year && d.month == n.month && d.day == n.day) return time;
  if (now - at < 6 * 24 * 3600 * 1000) return '${day(at, true)} $time';
  return '${day(at, false)} $time';
}

// Where a session runs, under its title: the host and its group as a path
// ("studio › work"), each a link to its list when there is a way to show
// it, then the window and the last part of the folder after dots. Cut at
// its end. Each link's target is the line's height and a little more.
class _Place extends StatelessWidget {
  const _Place({required this.session, this.show});
  final SessionView session;
  final void Function(String host, String? group)? show;

  @override
  Widget build(BuildContext context) {
    final look = Look.of(context);
    final s = session;
    final style = look.text(size: TextSize.footnote, color: look.ink2);
    final host = s.hostLabel.isNotEmpty ? s.hostLabel : s.hostname;
    final display = s.place?.display ?? '';
    final group = display.isNotEmpty ? '' : s.place?.group ?? '';
    final rest = [display.isNotEmpty ? display : s.place?.window ?? '', s.cwd.isEmpty ? '' : folder(s.cwd)].where((x) => x.isNotEmpty).join(' · ');
    Widget link(String label, String? g) {
      final text = Text(label, style: style, maxLines: 1, overflow: TextOverflow.ellipsis);
      final go = show;
      if (go == null) return text;
      return Semantics(
        link: true,
        label: g == null ? 'Sessions on $label' : 'Sessions in $label',
        excludeSemantics: true,
        onTap: () => go(host, g),
        child: GestureDetector(
          behavior: HitTestBehavior.opaque,
          onTap: () => go(host, g),
          child: Padding(padding: const EdgeInsets.symmetric(vertical: 5), child: text),
        ),
      );
    }

    final parts = <Widget>[
      if (host.isNotEmpty) Flexible(child: link(host, null)),
      if (group.isNotEmpty) ...[Text(' › ', style: style), Flexible(child: link(group, group))],
      if (rest.isNotEmpty) Flexible(flex: 2, child: Text('${host.isNotEmpty || group.isNotEmpty ? ' · ' : ''}$rest', style: style, maxLines: 1, overflow: TextOverflow.ellipsis)),
    ];
    return Row(crossAxisAlignment: CrossAxisAlignment.center, children: parts);
  }
}

// A line under the header: what an action answered, or why it failed, in
// Markdown; dismissed by its ×.
class _Notice extends StatelessWidget {
  const _Notice(this.notice, {required this.dismiss});
  final ({String text, bool bad}) notice;
  final VoidCallback dismiss;

  @override
  Widget build(BuildContext context) {
    final look = Look.of(context);
    final ink = notice.bad ? look.block : look.ink2;
    // Said as it comes (the chat's herald).
    return Container(
      decoration: BoxDecoration(color: notice.bad ? look.blockWash : look.wash, border: Border(bottom: BorderSide(color: look.rule, width: 0.5))),
      padding: EdgeInsets.fromLTRB(20 + MediaQuery.paddingOf(context).left, 6, 8 + MediaQuery.paddingOf(context).right, 6),
      child: Row(children: [
        Expanded(child: NoticeText(notice.text, color: ink)),
        Semantics(
          container: true,
          button: true,
          label: 'Dismiss',
          excludeSemantics: true,
          onTap: dismiss,
          child: Press(padding: EdgeInsets.zero, minimumSize: const Size(44, 44), onPressed: dismiss, child: Icon(CupertinoIcons.xmark, size: 16, color: ink)),
        ),
      ]),
    );
  }
}

// Back to the list, "‹ Sessions" (an arrow on Android); iOS's edge swipe
// and Android's back work too, but are not enough alone.
class _Back extends StatelessWidget {
  @override
  Widget build(BuildContext context) {
    return BackLink(label: 'Sessions', onPressed: () => Navigator.of(context).maybePop());
  }
}

// A line between messages.
// In the composer's place once the session has ended (Chat.tsx's Ended):
// where it ran, and its conversation resumed in a new pi in its folder,
// beside one still running there (launch.dart). Without one, or for
// another agent, which cannot list and resume a saved conversation through
// PiRC, how to start it there again.
class _Ended extends StatelessWidget {
  const _Ended({required this.model, required this.was, required this.wide, this.open});
  final PircModel model;
  final SessionView? was;
  final bool wide;
  final void Function(String id)? open;

  @override
  Widget build(BuildContext context) {
    final look = Look.of(context);
    final was = this.was;
    final open = this.open;
    final beside = was == null || open == null || (was.agent ?? 'pi') != 'pi' ? null : besideEnded(was, model.sessions);
    final pad = MediaQuery.paddingOf(context);
    final host = was == null ? '' : (was.hostLabel.isNotEmpty ? was.hostLabel : was.hostname);
    return LayoutBuilder(
      builder: (context, c) => Container(
        decoration: BoxDecoration(color: look.page, border: Border(top: BorderSide(color: look.rule, width: 0.5))),
        padding: EdgeInsets.fromLTRB(wide ? math.max(16, (c.maxWidth - 640) / 2) : 16 + pad.left, 12, wide ? math.max(16, (c.maxWidth - 640) / 2) : 16 + pad.right, 12 + pad.bottom),
        child: Column(mainAxisSize: MainAxisSize.min, crossAxisAlignment: CrossAxisAlignment.start, spacing: 8, children: [
          Column(crossAxisAlignment: CrossAxisAlignment.start, spacing: 2, children: [
            Semantics(header: true, child: Text('This session has ended', style: look.text(size: TextSize.callout, weight: FontWeight.w600))),
            if (was != null)
              Text([where(was), was.cwd].where((x) => x.isNotEmpty).join(' · '), maxLines: 1, overflow: TextOverflow.ellipsis, style: look.text(size: TextSize.footnote, color: look.ink3)),
          ]),
          if (beside != null) ...[
            Press.filled(
              padding: const EdgeInsets.symmetric(horizontal: 16),
              minimumSize: const Size(44, 44),
              borderRadius: BorderRadius.circular(99),
              color: look.accent,
              onPressed: () => showSheet<void>(context, (_) => LaunchSheet(model: model, beside: beside, cwd: was!.cwd, resume: was, open: open!)),
              child: Text('Resume in a new agent', style: look.text(size: TextSize.callout, weight: FontWeight.w600, color: look.onAccent)),
            ),
          ] else if (was != null)
            Text('To go on, start ${agentNameOf(was.agent, was.agentName)} again on $host${was.cwd.isNotEmpty ? ', in ${was.cwd}' : ''}, and use /resume.', style: look.text(size: TextSize.footnote, color: look.ink2)),
        ]),
      ),
    );
  }
}

// Beside an ended session's name.
class _EndedMark extends StatelessWidget {
  @override
  Widget build(BuildContext context) {
    final look = Look.of(context);
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 2),
      decoration: BoxDecoration(color: look.wash, borderRadius: BorderRadius.circular(99)),
      child: Text('Ended', style: look.text(size: TextSize.footnote, weight: FontWeight.w600, color: look.ink2)),
    );
  }
}

class _Note extends StatelessWidget {
  const _Note(this.text);
  final String text;

  @override
  Widget build(BuildContext context) {
    final look = Look.of(context);
    return Text(text, textAlign: TextAlign.center, style: look.text(size: TextSize.footnote, color: look.ink2));
  }
}

// Grey lines where the conversation will be, while its history loads.
class _Loading extends StatelessWidget {
  const _Loading();

  @override
  Widget build(BuildContext context) {
    final look = Look.of(context);
    Widget line(double w) => FractionallySizedBox(
          alignment: Alignment.centerLeft,
          widthFactor: w,
          child: Container(height: 12, decoration: BoxDecoration(color: look.wash, borderRadius: BorderRadius.circular(3))),
        );
    return Semantics(
      label: 'Loading the conversation',
      child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, spacing: 12, children: [
        Align(alignment: Alignment.centerRight, child: FractionallySizedBox(widthFactor: 0.55, child: Container(height: 36, decoration: BoxDecoration(color: look.wash, borderRadius: BorderRadius.circular(18))))),
        for (final w in [0.92, 0.97, 0.88, 0.6]) line(w),
        Container(height: 80, decoration: BoxDecoration(color: look.wash, borderRadius: BorderRadius.circular(12))),
        for (final w in [0.94, 0.7]) line(w),
        const _Note('Loading the conversation'),
      ]),
    );
  }
}

// The user's message, on the right, in the accent: faded while unsent,
// ringed in red when it was not. Tapped, it offers going back or a fork.
class _Bubble extends StatelessWidget {
  const _Bubble({required this.text, this.images = const [], this.files = const [], this.sending, this.faded = false, this.refused = false, this.offer, this.source});
  final String text;
  // What the chat calls it, for the words found in it (find.dart).
  final String? source;
  // Each image's data; null for one that came without it.
  final List<Uint8List?> images;
  final List<({String name, int size})> files;
  // The files on their way, in place of their chips.
  final Widget? sending;
  final bool faded;
  final bool refused;
  final VoidCallback? offer;

  @override
  Widget build(BuildContext context) {
    final look = Look.of(context);
    final style = look.text(size: TextSize.callout, height: 1.42, color: look.ink);
    final words = UserText(text, style: style, source: source);
    // On the right, in a faint wash of the accent: it says whose the words
    // are without drawing the eye from pi's. A refused one's in red.
    final bubble = ConstrainedBox(
      constraints: BoxConstraints(maxWidth: MediaQuery.sizeOf(context).width * 0.82),
      child: Opacity(
        opacity: faded ? 0.5 : 1,
        child: Container(
          padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 8),
          decoration: BoxDecoration(
            color: refused ? look.blockWash : look.mine,
            border: refused ? Border.all(color: look.block) : null,
            borderRadius: const BorderRadius.only(topLeft: Radius.circular(18), topRight: Radius.circular(18), bottomLeft: Radius.circular(18), bottomRight: Radius.circular(4)),
          ),
          child: Column(crossAxisAlignment: CrossAxisAlignment.start, mainAxisSize: MainAxisSize.min, children: [
            if (images.isNotEmpty) Padding(padding: EdgeInsets.only(bottom: text.isEmpty && files.isEmpty ? 0 : 6), child: Thumbs(images: images)),
            if (files.isNotEmpty) Padding(padding: EdgeInsets.only(bottom: text.isEmpty ? 0 : 6), child: sending ?? FileChips(files: files, onAccent: false)),
            if (text.isNotEmpty) words,
          ]),
        ),
      ),
    );
    // To a screen reader, said as the user's.
    return Align(
      alignment: Alignment.centerRight,
      child: offer == null
          ? Semantics(container: true, label: 'You', child: Selectable(child: bubble))
          : Semantics(container: true, label: 'You', button: true, hint: 'Go back or fork from here', child: Selectable(onTap: offer, child: bubble)),
    );
  }
}

// pi is working, and nothing in the chat shows it. The dots pulse one
// after another, as the web app's do (its animate-pulse: two seconds, half
// way down to half opacity, the dots 200 ms apart); still if the phone
// asks for less motion.
class _Dots extends StatefulWidget {
  const _Dots(this.label);
  final String? label;

  @override
  State<_Dots> createState() => _DotsState();
}

class _DotsState extends State<_Dots> with SingleTickerProviderStateMixin {
  static const _period = 2000;
  static const _curve = Cubic(0.4, 0, 0.6, 1);
  late final _pulse = AnimationController(vsync: this, duration: const Duration(milliseconds: _period));

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    if (MediaQuery.disableAnimationsOf(context)) {
      _pulse.reset();
    } else if (!_pulse.isAnimating) {
      _pulse.repeat();
    }
  }

  @override
  void dispose() {
    _pulse.dispose();
    super.dispose();
  }

  // Down to half by mid-way, back to whole by the end.
  static double _opacity(double t) => t < 0.5 ? 1 - 0.5 * _curve.transform(t * 2) : 0.5 + 0.5 * _curve.transform(t * 2 - 1);

  @override
  Widget build(BuildContext context) {
    final look = Look.of(context);
    final label = widget.label;
    return Semantics(
      label: label ?? 'Working',
      child: Row(children: [
        for (var i = 0; i < 3; i++)
          AnimatedBuilder(
            animation: _pulse,
            builder: (context, dot) => Opacity(opacity: _pulse.isAnimating ? _opacity((_pulse.value - i * 200 / _period) % 1) : 1, child: dot),
            child: Container(margin: const EdgeInsets.only(right: 6), width: 6, height: 6, decoration: BoxDecoration(color: look.ink2, shape: BoxShape.circle)),
          ),
        if (label != null) Text(label, style: look.text(size: TextSize.callout, color: look.ink2)),
      ]),
    );
  }
}

// A message sent from here that pi's chat does not show yet; one sent while
// pi asks a question waits for the answer.
class _Unsent extends StatelessWidget {
  const _Unsent(this.p, {required this.asking, required this.compacting, required this.agent, required this.model, required this.id, required this.edit});
  // Its name, for what the line says.
  final String agent;
  final Pending<StoredImage> p;
  final bool asking;
  final bool compacting;
  final PircModel model;
  final String id;
  final VoidCallback edit;

  @override
  Widget build(BuildContext context) {
    final look = Look.of(context);
    final trouble = p.state == 'failed' || p.state == 'lost';
    // No answer came: it may have arrived, and its copy settles it. A retry
    // goes under the same request ID, so the agent runs it at most once.
    final unconfirmed = p.state == 'unconfirmed' && p.upload != 'failed';
    // Its files on their way (uploads.dart).
    final uploading = p.upload == 'sending' || p.upload == 'paused';
    final files = p.files ?? const <OutgoingFile>[];
    final (state, why) = p.upload == 'failed' ? ('', "Couldn't send: ${p.error ?? 'the upload stopped'}") : switch (p.state) {
      'sending' => asking ? ('Waiting', '$agent asks something first') : ('Sending', ''),
      'sent' => ('Sent', ''),
      'queued' => compacting
          ? ('Queued', 'sends when $agent finishes compacting')
          : p.delivery == 'steer'
              ? ('Steering', '$agent reads it after the current step')
              : ('Queued', 'sends when this turn ends'),
      'unconfirmed' => ('', 'Not confirmed yet: it may have arrived'),
      'failed' => ('', 'Not sent: ${p.error ?? 'no answer'}'),
      _ => ('', 'Not sent: $agent stopped first, and put it back in its own input box'),
    };
    Widget link(String label, VoidCallback f, {bool quiet = false}) => Press(
          padding: const EdgeInsets.symmetric(horizontal: 10),
          minimumSize: const Size(0, 44),
          onPressed: f,
          child: Text(label, style: look.text(size: TextSize.callout, weight: quiet ? FontWeight.w400 : FontWeight.w600, color: quiet ? look.ink2 : look.ink).copyWith(decoration: TextDecoration.underline, decorationColor: look.ink3)),
        );
    return Column(crossAxisAlignment: CrossAxisAlignment.end, spacing: 6, children: [
      _Bubble(
        text: p.text,
        images: [for (final i in p.images ?? const <StoredImage>[]) i.data],
        files: [for (final f in files) (name: f.name, size: f.size)],
        sending: p.upload == null || p.upload == 'sent' || files.isEmpty
            ? null
            : UploadFiles(files: [for (final f in files) uploadFileOf(f)], uploads: p.uploads ?? const [], state: p.upload!, onStop: () => model.cancelUpload(id, p.key)),
        faded: !trouble && !uploading,
        refused: trouble,
      ),
      if (trouble || unconfirmed) ...[
        Text(why, textAlign: TextAlign.right, style: look.text(size: TextSize.footnote, color: trouble ? look.block : look.ink2)),
        Row(mainAxisSize: MainAxisSize.min, children: [
          link('Retry', () => model.retry(id, p)),
          link('Edit', edit),
          link('Dismiss', () => model.dismiss(id, p), quiet: true),
        ]),
      ] else if (uploading)
        _UploadLine(p)
      else
        Row(mainAxisSize: MainAxisSize.min, children: [
          if (p.state == 'sending') ...[const Spinner(radius: 5), const SizedBox(width: 6)],
          // A long reason wraps under the message rather than past the screen.
          Flexible(
            child: Text.rich(textAlign: TextAlign.right, TextSpan(children: [
              TextSpan(text: state, style: look.text(size: TextSize.footnote, weight: FontWeight.w500, color: look.ink3)),
              if (why.isNotEmpty) TextSpan(text: ' · $why', style: look.text(size: TextSize.footnote, color: look.ink3)),
            ])),
          ),
        ]),
    ]);
  }
}

// Under a message whose files are on their way: sent of the whole, the
// time left, to keep PiRC open; or paused.
class _UploadLine extends StatefulWidget {
  const _UploadLine(this.p);
  final Pending<StoredImage> p;

  @override
  State<_UploadLine> createState() => _UploadLineState();
}

class _UploadLineState extends State<_UploadLine> {
  final _rate = UploadRate();

  @override
  Widget build(BuildContext context) {
    final look = Look.of(context);
    final p = widget.p;
    final paused = p.upload == 'paused';
    final rate = _rate.sample(p.sent, DateTime.now(), running: !paused);
    return Text(uploadLine(sent: p.sent, total: p.total, paused: paused, rate: rate), textAlign: TextAlign.right, style: look.text(size: TextSize.footnote, color: look.ink3).copyWith(fontFeatures: const [FontFeature.tabularFigures()]));
  }
}

// A reply: its thoughts folded under "Thinking", its text in Markdown, a
// cursor while it streams (after its last word, or under its thoughts),
// and Copy and its time once it ends its turn.
class _Reply extends StatelessWidget {
  const _Reply(this.item, {required this.agent});
  final AssistantItem item;
  final String agent;

  @override
  Widget build(BuildContext context) {
    final look = Look.of(context);
    final text = item.blocks.where((b) => b.kind == 'text' && b.text.isNotEmpty).map((b) => b.text).join('\n\n');
    final done = !item.streaming && (item.stop == 'stop' || item.stop == 'length') && text.trim().isNotEmpty;
    final last = item.blocks.lastOrNull;
    final writing = item.streaming && last != null && last.kind == 'text' && last.text.trim().isNotEmpty;
    final parts = <Widget>[
      for (final b in item.blocks)
        if (b.text.trim().isNotEmpty) b.kind == 'thinking' ? InColumn(child: _Thinking(b.text.trim(), fold: 'thinking ${item.id} ${item.blocks.indexOf(b)}')) : Markdown(b.text, writing: writing && identical(b, last), source: 'reply ${item.id} ${item.blocks.indexOf(b)}'),
      if (item.streaming && !writing) const InColumn(loose: true, child: Cursor()),
      if (item.stop == 'error') InColumn(child: Text('⚠ The model failed: ${item.error ?? 'no reason given'}', style: look.text(size: TextSize.callout, color: look.block))),
      if (item.stop == 'aborted') const InColumn(child: _Note('Stopped')),
    ];
    if (parts.isEmpty) return const SizedBox.shrink();
    // To a screen reader, said as the agent's.
    return Semantics(
      container: true,
      label: agent,
      child: Selectable(
        child: Column(crossAxisAlignment: CrossAxisAlignment.start, spacing: 12, children: [
          ...parts,
          // Copy, and when it was written, as a message of the user's says when it was sent.
          if (done)
            InColumn(
              loose: true,
              child: Transform.translate(
                offset: const Offset(-6, -8),
                child: Row(mainAxisSize: MainAxisSize.min, children: [
                  CopyButton(text: text, label: 'Copy reply'),
                  Flexible(child: SelectionContainer.disabled(child: Text(clockOf(context, item.at, DateTime.now().millisecondsSinceEpoch), maxLines: 1, overflow: TextOverflow.ellipsis, style: look.text(size: TextSize.footnote, color: look.ink3).copyWith(fontFeatures: const [FontFeature.tabularFigures()])))),
                ]),
              ),
            ),
        ]),
      ),
    );
  }
}

// A fold's line as a grey pill: an icon, its words (each in its colour,
// or grey), and a chevron that turns as it opens. A control, not text: the
// reply around it selects.
class _Pill extends StatelessWidget {
  const _Pill({required this.icon, required this.open, required this.words});
  final Widget icon;
  final bool open;
  final List<(String, Color?)> words;

  @override
  Widget build(BuildContext context) {
    final look = Look.of(context);
    return SelectionContainer.disabled(
      child: Container(
        height: 30,
        padding: const EdgeInsets.symmetric(horizontal: 12),
        decoration: BoxDecoration(color: look.wash, borderRadius: BorderRadius.circular(15)),
        child: Row(mainAxisSize: MainAxisSize.min, children: [
          icon,
          const SizedBox(width: 6),
          for (final (text, color) in words)
            Flexible(child: Text(text, maxLines: 1, overflow: TextOverflow.ellipsis, style: look.text(size: TextSize.footnote, weight: color == look.asks ? FontWeight.w600 : FontWeight.w500, color: color ?? look.ink3))),
          const SizedBox(width: 6),
          AnimatedRotation(turns: open ? 0.25 : 0, duration: const Duration(milliseconds: 150), child: LineIcon('chevron', size: 12, color: look.ink3)),
        ]),
      ),
    );
  }
}

// pi's thoughts, on a grey pill that opens to them.
// The folds the reader opened or closed, by key, for as long as the chat
// is open: the chat's rows are made again as they scroll back into view,
// and a run of tools folds into one line once they finish, and each fold
// is as the reader left it.
class _Opened extends InheritedWidget {
  const _Opened(this.folds, {required super.child});
  final Map<String, bool> folds;

  static final _none = <String, bool>{};
  static Map<String, bool> of(BuildContext context) => context.getInheritedWidgetOfExactType<_Opened>()?.folds ?? _none;

  @override
  bool updateShouldNotify(_Opened old) => old.folds != folds;
}

// A fold's open state, kept by the chat (_Opened) under [fold]: as the
// reader left it, or else [auto].
mixin _Remembered<T extends StatefulWidget> on State<T> {
  String get fold;
  bool get auto => false;
  bool get _open => _Opened.of(context)[fold] ?? auto;
  set _open(bool open) => _Opened.of(context)[fold] = open;
}

// A line that opens and closes what is under it: to a screen reader, a
// button that is open or closed, its words its label. [onTap], where the
// line's own gestures leave the screen reader none.
class _Fold extends StatelessWidget {
  const _Fold({required this.open, this.onTap, required this.child});
  final bool open;
  final VoidCallback? onTap;
  final Widget child;

  @override
  Widget build(BuildContext context) => Semantics(container: true, button: true, expanded: open, onTap: onTap, child: child);
}

class _Thinking extends StatefulWidget {
  const _Thinking(this.text, {required this.fold});
  final String text;
  // Its reply's ID and its place in it (_Opened).
  final String fold;

  @override
  State<_Thinking> createState() => _ThinkingState();
}

class _ThinkingState extends State<_Thinking> with _Remembered {
  @override
  String get fold => widget.fold;

  @override
  bool get auto => thinkingOpen.value;

  @override
  Widget build(BuildContext context) {
    final look = Look.of(context);
    return Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
      _Fold(
        open: _open,
        child: GestureDetector(
          behavior: HitTestBehavior.opaque,
          onTap: () {
            const _Unfolding().dispatch(context);
            setState(() => _open = !_open);
          },
          // A control, not text: the reply around it selects.
          child: _Pill(icon: LineIcon('think', size: 14, color: look.ink3), open: _open, words: const [('Thinking', null)]),
        ),
      ),
      if (_open)
        Container(
          margin: const EdgeInsets.only(top: 10),
          padding: const EdgeInsets.only(left: 12),
          decoration: BoxDecoration(border: Border(left: BorderSide(color: look.wash2, width: 2))),
          child: Text(widget.text, style: look.text(size: TextSize.footnote, height: 1.5, color: look.ink2)),
        ),
    ]);
  }
}

// One of pi's notifications, where it was shown: a quiet line for info,
// in the work colour for a warning, the block colour for an error.
// A message another pi extension put in the conversation, such as a
// background agent's result: under the extension's name for its kind, its
// text as markdown, its images.
class _FromExtension extends StatefulWidget {
  const _FromExtension(this.item, {required this.image, this.chatOf});
  final ExtensionItem item;
  final Uint8List? Function(String? key) image;
  // Opens the chat of the child a line is about, where it has one: null
  // where it has none.
  final VoidCallback? Function(String childId)? chatOf;

  @override
  State<_FromExtension> createState() => _FromExtensionState();
}

// What Claude Code sends the person (its SendUserFile), as its plugin
// labels the entry.
const sentToYou = 'Sent to you';

// pi-subagents' notice that agents ended (convert.ts, SUBAGENT_NOTICE).
const subagentNotice = 'subagent-notification';

// A card apart from pi's own replies, under the extension's name for its
// kind, its text as markdown, its images; a long one folded to its start,
// with Show all (fold.dart), as the web page's.
class _FromExtensionState extends State<_FromExtension> {
  var _all = false;

  @override
  Widget build(BuildContext context) {
    final look = Look.of(context);
    final item = widget.item;
    if (item.type == subagentNotice) return _agentsEnded(look, item);
    final kind = item.type.isNotEmpty ? item.type : 'extension';
    // What the agent sent the person: a card of its own, under who sent it.
    final sent = item.type == sentToYou;
    final folded = foldText(item.text);
    final text = folded != null && !_all ? folded.head : item.text;
    return Semantics(
      container: true,
      label: sent ? sentToYou : 'From an extension, $kind',
      child: InColumn(
        child: Container(
          padding: const EdgeInsets.fromLTRB(14, 11, 14, 12),
          decoration: BoxDecoration(color: sent ? look.wash : null, border: Border.all(color: look.rule), borderRadius: BorderRadius.circular(14)),
          child: Selectable(
            child: Column(crossAxisAlignment: CrossAxisAlignment.start, spacing: 8, children: [
              if (sent)
                Row(spacing: 6, children: [
                  Icon(CupertinoIcons.arrow_down_to_line, size: 13, color: look.ink2),
                  Text(sentToYou, style: look.text(size: TextSize.footnote, weight: FontWeight.w500, color: look.ink2)),
                ])
              else
                Row(spacing: 6, children: [
                  Icon(CupertinoIcons.square_stack_3d_up, size: 13, color: look.ink3),
                  Flexible(child: Text(kind, maxLines: 1, overflow: TextOverflow.ellipsis, style: look.mono(size: TextSize.footnote, color: look.ink3))),
                ]),
              if (text.trim().isNotEmpty) Markdown(text, writing: false, source: 'extension ${item.id}'),
              if (folded != null)
                Semantics(
                  button: true,
                  expanded: _all,
                  label: _all ? 'Show less' : 'Show all, ${folded.more} more ${folded.more == 1 ? 'line' : 'lines'}',
                  excludeSemantics: true,
                  onTap: () => setState(() => _all = !_all),
                  child: GestureDetector(
                    behavior: HitTestBehavior.opaque,
                    onTap: () => setState(() => _all = !_all),
                    child: Padding(
                      padding: const EdgeInsets.symmetric(vertical: 6),
                      child: Text(_all ? 'Show less' : 'Show all · ${folded.more} more ${folded.more == 1 ? 'line' : 'lines'}',
                          style: look.text(size: TextSize.callout, weight: FontWeight.w500, color: look.ink)),
                    ),
                  ),
                ),
              if (item.images.isNotEmpty) Align(alignment: Alignment.centerLeft, child: Thumbs(images: [for (final i in item.images) widget.image(i.key)])),
            ]),
          ),
        ),
      ),
    );
  }

  // pi-subagents' notice that agents ended, as the extension words it
  // (convert.ts, subagentNotice): a line for each agent, its result below
  // on a tap, as the web page's.
  Widget _agentsEnded(Look look, ExtensionItem item) {
    final at = item.text.indexOf('\n\n');
    final lines = (at < 0 ? item.text : item.text.substring(0, at)).split('\n').where((l) => l.trim().isNotEmpty).toList();
    final rest = at < 0 ? '' : item.text.substring(at + 2).trim();
    // Before the extension worded it: pi-subagents' XML, never shown.
    if (lines.isEmpty || !RegExp(r'^[✓✗] ').hasMatch(lines.first)) {
      return InColumn(child: Text('An agent ended', style: look.text(size: TextSize.footnote, color: look.ink3)));
    }
    Widget line(String l) => Row(mainAxisSize: MainAxisSize.min, spacing: 6, children: [
          Icon(l.startsWith('✗') ? CupertinoIcons.xmark : CupertinoIcons.checkmark, size: 13, color: l.startsWith('✗') ? look.block : look.ink3),
          Flexible(child: Text(l.substring(2), style: look.text(size: TextSize.callout, color: l.startsWith('✗') ? look.block : look.ink2))),
        ]);
    // A line about a subagent whose log is kept opens its chat.
    final opens = [for (final (i, _) in lines.indexed) i < item.childIds.length && item.childIds[i].isNotEmpty ? widget.chatOf?.call(item.childIds[i]) : null];
    if (opens.any((o) => o != null)) {
      return InColumn(
        child: Column(crossAxisAlignment: CrossAxisAlignment.start, spacing: 2, children: [
          for (final (i, l) in lines.indexed)
            if (opens[i] case final open?)
              Semantics(
                button: true,
                label: '${l.substring(2)}. Open its chat',
                excludeSemantics: true,
                onTap: open,
                child: GestureDetector(
                  behavior: HitTestBehavior.opaque,
                  onTap: open,
                  child: ConstrainedBox(
                    constraints: const BoxConstraints(minHeight: 36),
                    child: Row(mainAxisSize: MainAxisSize.min, spacing: 4, children: [Flexible(child: line(l)), Icon(CupertinoIcons.chevron_right, size: 12, color: look.ink3)]),
                  ),
                ),
              )
            else
              Padding(padding: const EdgeInsets.symmetric(vertical: 8), child: line(l)),
        ]),
      );
    }
    final words = Column(crossAxisAlignment: CrossAxisAlignment.start, spacing: 2, children: [for (final l in lines) line(l)]);
    return InColumn(
      child: Column(crossAxisAlignment: CrossAxisAlignment.start, spacing: 6, children: [
        if (rest.isEmpty)
          Semantics(container: true, label: 'Agents ended', child: words)
        else
          Semantics(
            button: true,
            expanded: _all,
            label: lines.join('. '),
            excludeSemantics: true,
            onTap: () => setState(() => _all = !_all),
            child: GestureDetector(behavior: HitTestBehavior.opaque, onTap: () => setState(() => _all = !_all), child: Padding(padding: const EdgeInsets.symmetric(vertical: 4), child: words)),
          ),
        if (_all && rest.isNotEmpty)
          Container(
            padding: const EdgeInsets.fromLTRB(14, 11, 14, 12),
            decoration: BoxDecoration(border: Border.all(color: look.rule), borderRadius: BorderRadius.circular(14)),
            child: Selectable(child: Markdown(rest, writing: false, source: 'extension ${item.id}')),
          ),
      ]),
    );
  }
}

// The plan plan mode proposes (chat.dart, isPlan): whole and in Markdown,
// in a card of its own, as the web page's, so that what is about to be
// approved is read before its question below.
class _Plan extends StatelessWidget {
  const _Plan(this.item);
  final ToolItem item;

  @override
  Widget build(BuildContext context) {
    final look = Look.of(context);
    return Semantics(
      container: true,
      label: 'Proposed plan',
      child: InColumn(
        child: ClipRRect(
          borderRadius: BorderRadius.circular(14),
          child: Container(
            padding: const EdgeInsets.fromLTRB(14, 11, 14, 12),
            decoration: BoxDecoration(color: look.wash, border: Border(left: BorderSide(color: look.ink, width: 3))),
            child: Selectable(
              child: Column(crossAxisAlignment: CrossAxisAlignment.start, spacing: 8, children: [
                Text('PROPOSED PLAN', style: look.text(size: TextSize.footnote, weight: FontWeight.w600, color: look.ink, spacing: 0.5)),
                Markdown(item.result!.text, writing: false, source: 'plan ${item.id}'),
              ]),
            ),
          ),
        ),
      ),
    );
  }
}

class _Notified extends StatelessWidget {
  const _Notified(this.item);
  final NotificationItem item;

  @override
  Widget build(BuildContext context) {
    final look = Look.of(context);
    final color = switch (item.level) { 'warning' => look.work, 'error' => look.block, _ => look.ink3 };
    final line = Row(crossAxisAlignment: CrossAxisAlignment.start, spacing: 8, children: [
      // Drawn, as the other marks are: · info, ⚠ warning, ✕ error.
      Padding(
        padding: const EdgeInsets.only(top: 2),
        child: Semantics(
          label: switch (item.level) { 'warning' => 'Warning', 'error' => 'Error', _ => 'Note' },
          child: SizedBox(width: 14, height: 14, child: CustomPaint(painter: _NotifiedMark(item.level, color))),
        ),
      ),
      Expanded(child: Text(item.text, style: look.text(size: TextSize.footnote, color: color))),
    ]);
    return line;
  }
}

class _NotifiedMark extends CustomPainter {
  _NotifiedMark(this.level, this.color);
  final String level;
  final Color color;

  @override
  void paint(Canvas canvas, Size size) {
    final c = size.center(Offset.zero);
    final r = size.shortestSide * 0.32;
    final line = Paint()
      ..color = color
      ..style = PaintingStyle.stroke
      ..strokeWidth = 1.6
      ..strokeCap = StrokeCap.round
      ..strokeJoin = StrokeJoin.round;
    switch (level) {
      case 'warning':
        canvas.drawPath(Path()..moveTo(c.dx, c.dy - r * 1.15)..lineTo(c.dx + r * 1.2, c.dy + r * 0.95)..lineTo(c.dx - r * 1.2, c.dy + r * 0.95)..close(), line);
        canvas.drawLine(Offset(c.dx, c.dy - r * 0.35), Offset(c.dx, c.dy + r * 0.2), line);
        canvas.drawCircle(Offset(c.dx, c.dy + r * 0.6), 0.9, Paint()..color = color);
      case 'error':
        canvas.drawLine(c + Offset(-r, -r), c + Offset(r, r), line);
        canvas.drawLine(c + Offset(r, -r), c + Offset(-r, r), line);
      default:
        canvas.drawCircle(c, 1.6, Paint()..color = color);
    }
  }

  @override
  bool shouldRepaint(_NotifiedMark old) => old.level != level || old.color != color;
}

// A summary pi wrote, folded under a line.
class _Summary extends StatefulWidget {
  const _Summary(this.label, this.text, {required this.fold});
  final String label;
  final String text;
  final String fold;

  @override
  State<_Summary> createState() => _SummaryState();
}

class _SummaryState extends State<_Summary> with _Remembered {
  @override
  String get fold => widget.fold;

  @override
  Widget build(BuildContext context) {
    final look = Look.of(context);
    void toggle() {
      const _Unfolding().dispatch(context);
      setState(() => _open = !_open);
    }

    // A tap anywhere on it, its text too, folds it; to a screen reader,
    // its line is the button.
    return GestureDetector(
      excludeFromSemantics: true,
      onTap: toggle,
      child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
        _Fold(open: _open, onTap: toggle, child: _Note(widget.label)),
        if (_open)
          Container(
            margin: const EdgeInsets.only(top: 8),
            padding: const EdgeInsets.only(left: 14),
            decoration: BoxDecoration(border: Border(left: BorderSide(color: look.rule))),
            child: Selectable(
              onTap: () {
                const _Unfolding().dispatch(context);
                setState(() => _open = false);
              },
              child: Text(widget.text, style: look.text(size: TextSize.footnote, height: 1.5, color: look.ink2)),
            ),
          ),
      ]),
    );
  }
}

// A run of tool calls (chat.dart, runs) as one line, "Called 3 tools",
// that opens the run beside the chat or over it (tools.dart); a run of one
// opens at its call (web/page/src/Tool.tsx, Called). While one runs,
// "Calling", its wrench pulsing; a failure counted on it, and the call pi's
// question holds up.
class _Called extends StatefulWidget {
  const _Called(this.tools, {required this.waiting, required this.open});
  final List<ToolItem> tools;
  final bool Function(ToolItem) waiting;
  // Opens the run by its first call, at the call given.
  final void Function(String first, String? at) open;

  @override
  State<_Called> createState() => _CalledState();
}

class _CalledState extends State<_Called> with SingleTickerProviderStateMixin {
  late final _pulse = AnimationController(vsync: this, duration: const Duration(milliseconds: 2000));

  @override
  void dispose() {
    _pulse.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final look = Look.of(context);
    final tools = widget.tools;
    final n = tools.length;
    final running = tools.any((t) => t.result == null);
    final failed = tools.where(failedOf).length;
    final waiting = tools.any(widget.waiting);
    final pulse = running && !waiting && !MediaQuery.disableAnimationsOf(context);
    if (pulse && !_pulse.isAnimating) {
      _pulse.repeat(reverse: true);
    } else if (!pulse && _pulse.isAnimating) {
      _pulse.reset();
    }
    void open() => widget.open(tools.first.id, n == 1 ? tools.first.id : null);
    return InColumn(
      child: Align(
        alignment: Alignment.centerLeft,
        child: Semantics(
          container: true,
          button: true,
          child: GestureDetector(
            behavior: HitTestBehavior.opaque,
            onTap: open,
            child: _Pill(
              icon: FadeTransition(opacity: Tween(begin: 1.0, end: 0.4).animate(_pulse), child: LineIcon('tool', size: 14, color: look.ink3)),
              open: false,
              words: [
                ('${running ? 'Calling' : 'Called'} ${toolsSaid(n)}', null),
                if (failed > 0) (' · $failed failed', look.del),
                if (waiting) (' · Waiting for you', look.asks),
              ],
            ),
          ),
        ),
      ),
    );
  }
}

// A message the agent sent another session (chat.dart, messageOf), as the
// Claude app has it: one line, "Messaged @name" and its summary, that
// opens to the whole message; one not sent says so
// (web/page/src/Tool.tsx, Messaged).
class _Messaged extends StatefulWidget {
  const _Messaged(this.item, this.message);
  final ToolItem item;
  final Message message;

  @override
  State<_Messaged> createState() => _MessagedState();
}

class _MessagedState extends State<_Messaged> {
  var _open = false;

  @override
  Widget build(BuildContext context) {
    final look = Look.of(context);
    final m = widget.message;
    final r = widget.item.result;
    final who = m.to.isEmpty ? 'another session' : '@${m.to}';
    final failed = r?.isError ?? false;
    final verb = r == null ? 'Messaging' : failed ? 'Not sent to' : 'Messaged';
    return InColumn(
      child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
        Semantics(
          button: true,
          expanded: _open,
          child: GestureDetector(
            behavior: HitTestBehavior.opaque,
            onTap: () => setState(() => _open = !_open),
            child: ConstrainedBox(
              constraints: const BoxConstraints(minHeight: 32),
              child: Row(children: [
                Icon(CupertinoIcons.paperplane, size: 14, color: look.ink3),
                const SizedBox(width: 6),
                Flexible(
                  child: Text.rich(
                    TextSpan(children: [
                      TextSpan(text: '$verb $who', style: look.text(size: TextSize.footnote, weight: FontWeight.w600, color: failed ? look.del : look.ink2)),
                      if (m.summary.isNotEmpty) TextSpan(text: ' ${m.summary}', style: look.text(size: TextSize.footnote, color: look.ink3)),
                    ]),
                    // Opened, the whole summary.
                    maxLines: _open ? null : 1,
                    overflow: _open ? null : TextOverflow.ellipsis,
                  ),
                ),
                const SizedBox(width: 4),
                AnimatedRotation(turns: _open ? 0.25 : 0, duration: const Duration(milliseconds: 150), child: Icon(CupertinoIcons.chevron_right, size: 11, color: look.ink3)),
              ]),
            ),
          ),
        ),
        if (_open)
          Container(
            margin: const EdgeInsets.only(top: 4),
            padding: const EdgeInsets.fromLTRB(12, 10, 12, 10),
            decoration: BoxDecoration(color: look.wash, borderRadius: BorderRadius.circular(12)),
            child: Column(crossAxisAlignment: CrossAxisAlignment.start, spacing: 10, children: [
              if (m.message.isNotEmpty) Markdown(m.message, writing: false, source: 'message ${widget.item.id}'),
              if (failed)
                Container(
                  width: double.infinity,
                  padding: EdgeInsets.only(top: m.message.isNotEmpty ? 8 : 0),
                  decoration: m.message.isNotEmpty ? BoxDecoration(border: Border(top: BorderSide(color: look.rule))) : null,
                  child: Text(r!.text, style: look.text(size: TextSize.footnote, color: look.del)),
                ),
            ]),
          ),
      ]),
    );
  }
}

// How long the turn has run, by the host's clock: "Working · 2m 05s", the
// time alone on a phone's width. Ticks each second.
class _TurnTime extends StatefulWidget {
  const _TurnTime({required this.model, required this.id, required this.compacting});
  final PircModel model;
  final String id;
  final bool compacting;

  @override
  State<_TurnTime> createState() => _TurnTimeState();
}

class _TurnTimeState extends State<_TurnTime> {
  Timer? _tick;

  @override
  void initState() {
    super.initState();
    _tick = Timer.periodic(const Duration(seconds: 1), (_) => setState(() {}));
  }

  @override
  void dispose() {
    _tick?.cancel();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final look = Look.of(context);
    final start = widget.model.turnStart(widget.id);
    final s = start == null ? -1 : (widget.model.now() - start) ~/ 1000;
    final elapsed = s < 0 || s > 24 * 3600 ? null : s >= 60 ? '${s ~/ 60}m ${'${s % 60}'.padLeft(2, '0')}s' : '${s}s';
    final narrow = MediaQuery.sizeOf(context).width < 384;
    final word = widget.compacting ? 'Compacting' : 'Working';
    return Text(
      elapsed == null ? word : narrow && !widget.compacting ? elapsed : '$word · $elapsed',
      style: look.text(size: TextSize.footnote, color: look.ink2).copyWith(fontFeatures: const [FontFeature.tabularFigures()]),
    );
  }
}

// The composer. Idle, the message and a round send. While pi works, on its
// own line: how long, the switch choosing whether pi reads the message
// after the step it is on (Steer, the default, as Enter in pi) or when the
// whole task is done (Queue, as Alt+Enter in pi), and Stop, the only one
// that interrupts pi; the send button says which.
class _Composer extends StatefulWidget {
  const _Composer({required this.model, required this.session, required this.text, required this.images, required this.files, this.wide = false, this.room, this.ui, this.running = const [], this.openChild, this.pickModel, this.command, this.copy, this.answered});
  // pi's /copy, typed: done here, not sent.
  final VoidCallback? copy;
  // A message sent: what it said back, if anything (/session).
  final void Function(String text, Future<Outcome> reply)? answered;
  // A command chosen from the "/" menu.
  final void Function(CommandView)? command;
  // Opens the sheet of the model and thinking level.
  final VoidCallback? pickModel;
  // Other extensions' widgets, around the box as pi's terminal has them
  // around its input, and their status texts under it (extension_ui.dart).
  final ExtensionUiView? ui;
  // What runs beside the session (the session model's), running or failed.
  final List<ChildView> running;
  // Opens a subagent's own chat, from the sheet of them.
  final void Function(String childId)? openChild;
  // Beside the list: in the conversation's column.
  final bool wide;
  // The screen's height above the keyboard, for pi's question.
  final double? room;
  final PircModel model;
  final SessionView session;
  final TextEditingController text;
  final ValueNotifier<List<StoredImage>> images;
  final ValueNotifier<List<OutgoingFile>> files;

  @override
  State<_Composer> createState() => _ComposerState();
}

class _ComposerState extends State<_Composer> with WidgetsBindingObserver {
  // Each turn starts on Steer.
  // Why an image could not be added.
  String? _problem;
  // Whether the session's model is known not to take images, asked of pi
  // once images are attached, and again when the model changes.
  bool _blind = false;
  String? _askedFor;
  // Whether the clipboard holds an image, for Paste in the box's menu: asked
  // as the box is focused, as the app comes back, and as the clipboard
  // changes, since the menu itself cannot wait for an answer.
  late final _focus = FocusNode(onKeyEvent: _key);
  // The "/" menu: while a slash starts the box and no space follows, the
  // session's commands matching what follows it, asked for each time it
  // opens, as an agent's list grows while it runs. Esc closes it until the
  // name typed changes.
  List<CommandView>? _commands;
  String? _shut;
  var _at = 0;
  String? _was;
  List<CommandView> get _found {
    final q = slashQuery(widget.text.text);
    if (q == null || q == _shut || widget.command == null) return const [];
    return commandMenu(_commands ?? const [], q);
  }

  void _askCommands() {
    final id = widget.session.id;
    widget.model.act(id, (r) => SessionMessage(listCommands: ListCommands(requestId: r, all: true))).then((o) {
      if (!mounted || !o.ok || o.result?['kind'] != 'commands') return;
      setState(() => _commands = [for (final c in (o.result!['commands'] as List).cast<Json>()) CommandView.fromJson(c)]);
    });
  }

  void _choose(CommandView c) {
    _shut = null;
    widget.command?.call(c);
  }
  var _clipImages = false;
  StreamSubscription<void>? _clip;
  StreamSubscription<List<Uint8List>>? _pasted;

  @override
  void initState() {
    super.initState();
    widget.text.addListener(_changed);
    widget.images.addListener(_changed);
    widget.files.addListener(_changed);
    WidgetsBinding.instance.addObserver(this);
    _focus.addListener(() {
      if (_focus.hasFocus) _askClipboard();
    });
    listenToClipboard();
    _clip = clipboardChanged.stream.listen((_) => _askClipboard());
    _pasted = clipboardPasted.stream.listen((found) {
      if (_focus.hasFocus) _put((room) => pastedImages(found, room));
    });
    _askClipboard();
  }

  @override
  void dispose() {
    widget.text.removeListener(_changed);
    widget.images.removeListener(_changed);
    widget.files.removeListener(_changed);
    WidgetsBinding.instance.removeObserver(this);
    _clip?.cancel();
    _pasted?.cancel();
    _focus.dispose();
    super.dispose();
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    if (state == AppLifecycleState.resumed) _askClipboard();
  }

  // A hardware keyboard's keys in the box (keys.dart): Return sends, unless
  // the screen's own keyboard is up, whose return key makes a new line, as
  // Shift+Return does; ⌘ (Ctrl)+Return sends either way, and Option
  // (Alt)+Return queues, as in pi. Esc leaves the box. Not while an input
  // method is composing: its Return picks the word.
  KeyEventResult _key(FocusNode node, KeyEvent e) {
    if (e is! KeyDownEvent && e is! KeyRepeatEvent) return KeyEventResult.ignored;
    final found = _found;
    if (found.isNotEmpty) {
      final k = e.logicalKey;
      if (k == LogicalKeyboardKey.arrowDown || k == LogicalKeyboardKey.arrowUp) {
        setState(() => _at = (_at + (k == LogicalKeyboardKey.arrowDown ? 1 : found.length - 1)) % found.length);
        return KeyEventResult.handled;
      }
      // Tab completes the name and runs nothing, as in a shell; Return runs
      // the command.
      if (k == LogicalKeyboardKey.tab) {
        final name = '/${found[math.min(_at, found.length - 1)].name} ';
        _shut = null;
        widget.text.value = TextEditingValue(text: name, selection: TextSelection.collapsed(offset: name.length));
        return KeyEventResult.handled;
      }
      if (isReturn(e) && !HardwareKeyboard.instance.isShiftPressed) {
        _choose(found[math.min(_at, found.length - 1)]);
        return KeyEventResult.handled;
      }
      if (k == LogicalKeyboardKey.escape) {
        setState(() => _shut = slashQuery(widget.text.text));
        return KeyEventResult.handled;
      }
    }
    if (e is! KeyDownEvent) return KeyEventResult.ignored;
    if (e.logicalKey == LogicalKeyboardKey.escape) {
      _focus.unfocus();
      return KeyEventResult.handled;
    }
    final composing = widget.text.value.composing;
    if (!isReturn(e) || HardwareKeyboard.instance.isShiftPressed || (composing.isValid && !composing.isCollapsed)) return KeyEventResult.ignored;
    if (HardwareKeyboard.instance.isAltPressed) {
      _send(queue: true);
      return KeyEventResult.handled;
    }
    if (command || !screenKeyboard(context)) {
      _send();
      return KeyEventResult.handled;
    }
    return KeyEventResult.ignored;
  }

  // Sends what is in the box: while pi works, as the switch says, or queued.
  // Stop, felt more firmly than a message sent: it interrupts pi.
  void _stop(String id) {
    HapticFeedback.mediumImpact();
    widget.model.stop(id);
  }

  void _send({bool queue = false}) {
    final s = widget.session;
    final busy = s.working || s.compacting;
    final images = widget.images.value;
    final files = widget.files.value;
    if (widget.text.text.trim().isEmpty && images.isEmpty && files.isEmpty) return;
    // Felt as it goes, as a phone's messaging apps do.
    HapticFeedback.lightImpact();
    final text = widget.text.text;
    widget.text.clear();
    widget.images.value = const [];
    widget.files.value = const [];
    setState(() => _problem = null);
    if (images.isEmpty && files.isEmpty && widget.copy != null && runsHere(text, [for (final c in _commands ?? const <CommandView>[]) if (c.action != null) c.action!]) != null) return widget.copy!();
    final reply = widget.model.prompt(s.id, text, images: images, files: files, delivery: busy ? (queue ? 'followUp' : 'steer') : null);
    widget.answered?.call(text, reply);
  }

  // Send held while pi works: to steer, or to queue for when the whole task
  // is done, as a messaging app offers other ways to send.
  Future<void> _sendHow() async {
    final agent = agentNameOf(widget.session.agent, widget.session.agentName);
    HapticFeedback.mediumImpact();
    final queue = await showSheet<bool>(
      context,
      (context) => Sheet(title: 'Send', done: 'Cancel', children: [
        SheetGroup(children: [
          SheetRow(label: 'Send now', sub: '$agent reads it after the step it is on', onTap: () => Navigator.of(context).pop(false)),
          SheetRow(label: 'Queue', sub: '$agent reads it when the whole task is done', onTap: () => Navigator.of(context).pop(true)),
        ]),
      ]),
    );
    if (queue == null || !mounted) return;
    _send(queue: queue);
  }

  Future<void> _askClipboard() async {
    final has = await clipboardHasImages();
    if (mounted && has != _clipImages) setState(() => _clipImages = has);
  }

  // Images pasted, or put in by the keyboard: in the box, as chosen ones are.
  Future<void> _put(Future<({List<StoredImage> images, String? problem})> Function(int room) get) async {
    final room = imagesMax - widget.images.value.length;
    if (room <= 0) return setState(() => _problem = 'At most $imagesMax images in a message.');
    setState(() => _problem = null);
    final r = await get(room);
    if (!mounted) return;
    final all = [...widget.images.value, ...r.images];
    widget.images.value = all.take(imagesMax).toList();
    final problem = r.problem ?? (all.length > imagesMax ? 'At most $imagesMax images in a message.' : null);
    if (problem != null) setState(() => _problem = problem);
  }

  // The box's menu, with Paste for an image when the clipboard has one:
  // "Paste Image" beside the text's own Paste when it has both.
  Widget _menu(BuildContext context, EditableTextState state) {
    final items = [...state.contextMenuButtonItems];
    if (_clipImages) {
      final text = items.indexWhere((i) => i.type == ContextMenuButtonType.paste);
      final image = ContextMenuButtonItem(
        label: text < 0 ? 'Paste' : onAndroid ? 'Paste image' : 'Paste Image',
        onPressed: () {
          ContextMenuController.removeAny();
          _put(pasteImages);
        },
      );
      if (text < 0) {
        items.insert(0, image);
      } else {
        items.insert(text + 1, image);
      }
    }
    return menuOf(state.contextMenuAnchors, items);
  }

  void _changed() {
    final q = slashQuery(widget.text.text);
    if (q != null && _was == null) _askCommands();
    if (q != _was) _at = 0;
    _was = q;
    setState(() {});
  }

  // The most a message's files come to for this session's computer.
  int get _fileMax => widget.model.client.onModel(widget.session.id) ? attachmentsMax : chunkedAttachmentsMax;

  // The bytes of files still free in the message.
  int get _fileRoom => _fileMax - widget.files.value.fold(0, (n, f) => n + f.size);

  // Where it comes from: the camera, the photos, or, for a session that
  // takes them, a file.
  Future<void> _add() async {
    final room = imagesMax - widget.images.value.length;
    final files = widget.model.client.takes(widget.session.id, takesFiles);
    if (room <= 0 && !files) return;
    final from = await showSheet<String>(
      context,
      (context) => Sheet(title: files ? 'Add to the message' : 'Add an image', done: 'Cancel', children: [
        SheetGroup(children: [
          if (room > 0) SheetRow(label: 'Take a photo', onTap: () => Navigator.of(context).pop('camera')),
          if (room > 0 || files) SheetRow(label: 'Choose from your photos', onTap: () => Navigator.of(context).pop('photos')),
          if (files) SheetRow(label: 'Choose a file', onTap: () => Navigator.of(context).pop('file')),
        ]),
      ]),
    );
    if (from == null || !mounted) return;
    setState(() => _problem = null);
    if (from == 'file') {
      final left = _fileRoom;
      if (left <= 0) return setState(() => _problem = "A message's files go up to ${sizeText(_fileMax)}.");
      final r = await pickFiles(left, max: _fileMax);
      if (!mounted) return;
      widget.files.value = [...widget.files.value, ...r.files];
      if (r.problem != null) setState(() => _problem = r.problem);
      return;
    }
    final camera = from == 'camera';
    try {
      if (!camera && files) {
        final r = await pickMedia(room, _fileRoom);
        if (!mounted) return;
        widget.images.value = [...widget.images.value, ...r.images].take(imagesMax).toList();
        widget.files.value = [...widget.files.value, ...r.files];
        if (r.problem != null) setState(() => _problem = r.problem);
        return;
      }
      final r = camera ? await takePhoto() : await pickImages(room);
      if (!mounted) return;
      widget.images.value = [...widget.images.value, ...r.images].take(imagesMax).toList();
      if (r.problem != null) setState(() => _problem = r.problem);
    } on Object catch (e) {
      if (mounted) setState(() => _problem = '${camera ? 'The camera' : 'The photos'} could not be opened: $e');
    }
  }

  void _askBlind(SessionView s) {
    final m = s.model;
    final model = m == null ? null : '${m.provider}/${m.id}';
    if (widget.images.value.isEmpty || model == null || model == _askedFor) return;
    _askedFor = model;
    // Quietly: unknown is not blind.
    widget.model.act(s.id, (r) => SessionMessage(listModels: ListModels(requestId: r))).then((o) {
      if (!mounted || _askedFor != model || !o.ok || o.result?['kind'] != 'models') return;
      final mine = (o.result!['models'] as List).cast<Json>().where((c) => '${(c['model'] as Json)['provider']}/${(c['model'] as Json)['id']}' == model).firstOrNull;
      setState(() => _blind = mine != null && mine['images'] == false);
    });
  }

  @override
  Widget build(BuildContext context) {
    final look = Look.of(context);
    final s = widget.session;
    final busy = s.working || s.compacting;
    final images = widget.images.value;
    final files = widget.files.value;
    final empty = widget.text.text.trim().isEmpty && images.isEmpty && files.isEmpty;
    final canAdd = images.length < imagesMax || widget.model.client.takes(s.id, takesFiles);
    _askBlind(s);
    void send() => _send();

    final questions = s.questions ?? const <QuestionView>[];
    final pad = MediaQuery.paddingOf(context);
    final short = isShort(MediaQuery.sizeOf(context));
    return LayoutBuilder(
      builder: (context, c) => Container(
        decoration: BoxDecoration(color: look.page),
        padding: EdgeInsets.fromLTRB(
            widget.wide ? math.max(12, (c.maxWidth - 640) / 2) : 12 + pad.left, questions.isNotEmpty ? 8 : 10, widget.wide ? math.max(12, (c.maxWidth - 640) / 2) : 12 + pad.right, 10 + pad.bottom),
        // While pi asks, the question in the composer's place: a message
        // could not reach pi until it is answered. The text written so far
        // waits in its controller.
        child: questions.isNotEmpty
            // A card of its own, raised over the chat: the one place on the
            // screen that waits for the person.
            ? Container(
                padding: const EdgeInsets.fromLTRB(16, 0, 16, 16),
                decoration: BoxDecoration(
                  color: look.card,
                  borderRadius: BorderRadius.circular(22),
                  border: Border.all(color: look.rule, width: 0.5),
                  boxShadow: const [BoxShadow(color: Color(0x24141428), blurRadius: 30, offset: Offset(0, 8))],
                ),
                child: QuestionDock(q: questions.first, key: ValueKey(questions.first.id), more: questions.length - 1, model: widget.model, session: s, room: widget.room),
              )
            : Column(mainAxisSize: MainAxisSize.min, crossAxisAlignment: CrossAxisAlignment.stretch, spacing: 10, children: [
                // Other extensions' widgets pi shows above its input, above
                // the box; not while pi asks, whose question takes the room.
                if (widget.running.isNotEmpty)
                  BackgroundTasksLine(
                    children: widget.running,
                    open: () => showBackgroundTasks(
                      context,
                      changes: widget.model,
                      children: () => widget.model.client.chat(s.id)?.children ?? const [],
                      agent: agentNameOf(widget.session.agent, widget.session.agentName),
                      stop: (id) => widget.model.client.stopChildOf(s.id, id),
                      open: widget.openChild,
                      session: s.id,
                    ),
                  ),
                if (widget.ui case final ui?) ExtensionWidgets(ui),
                // What pi is doing is under the title; here, once there is
                // something to send while it works, how to queue it.
                if (busy && widget.text.text.trim().isNotEmpty)
                  Padding(padding: const EdgeInsets.symmetric(horizontal: 4), child: Text('Hold Send to queue it for when the whole task is done', style: look.text(size: TextSize.footnote, color: look.ink3))),
                if (_found case final found when found.isNotEmpty) _SlashMenu(commands: found, at: math.min(_at, found.length - 1), choose: _choose),
                if (images.isNotEmpty)
                  Padding(
                    padding: const EdgeInsets.only(top: 8, right: 8),
                    child: Align(alignment: Alignment.centerLeft, child: Thumbs(images: [for (final i in images) i.data], onRemove: (i) => widget.images.value = [...images]..removeAt(i))),
                  ),
                if (files.isNotEmpty)
                  Align(
                    alignment: Alignment.centerLeft,
                    child: FileChips(files: [for (final f in files) (name: f.name, size: f.size)], onRemove: (i) {
                      removeCopy(files[i]);
                      widget.files.value = [...files]..removeAt(i);
                    }),
                  ),
                if (_problem != null || (images.isNotEmpty && _blind))
                  Semantics(
                    liveRegion: true,
                    child: Text(_problem ?? 'The current model does not take images; ${agentNameOf(widget.session.agent, widget.session.agentName)} will leave them out or the model will refuse them.', style: look.text(size: TextSize.footnote, color: look.block)),
                  ),
                // As the web page's New on a phone: one rounded box of two
                // rows, the message, then Attach, the model and thinking
                // level in one button, and Send, or Stop while pi works and
                // nothing is written.
                Container(
                  padding: const EdgeInsets.fromLTRB(8, 6, 8, 8),
                  decoration: BoxDecoration(color: look.card, borderRadius: BorderRadius.circular(24), boxShadow: const [BoxShadow(color: Color(0x1F141428), blurRadius: 12, offset: Offset(0, 2))]),
                  child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
                    LayoutBuilder(builder: (context, field) => CupertinoTextField(selectionControls: fieldHandles, magnifierConfiguration: fieldMagnifier,
                      controller: widget.text,
                      focusNode: _focus,
                      contextMenuBuilder: _menu,
                      // Android's keyboards put images in this way.
                      contentInsertionConfiguration: ContentInsertionConfiguration(
                        allowedMimeTypes: imageTypes,
                        onContentInserted: (c) {
                          final data = c.data;
                          if (data != null) _put((_) => insertedImage(data));
                        },
                      ),
                      // The longest that fits on its one line, or none.
                      placeholder: [if (busy) 'Message ${agentNameOf(widget.session.agent, widget.session.agentName)} now', 'Message'].where((p) => _fits(context, p, look.text(size: TextSize.callout), field.maxWidth - 20)).firstOrNull,
                      placeholderStyle: look.text(size: TextSize.callout, color: look.ink3),
                      style: look.text(size: TextSize.callout, height: 1.4),
                      minLines: 1,
                      // It grows with what is written, up to two fifths
                      // of the screen above the keyboard and never fewer
                      // than six lines; then it scrolls. On a phone on its
                      // side, three, leaving the chat some room.
                      maxLines: short ? 3 : _lines(context),
                      // As a phone's own message boxes: each sentence starts
                      // with a capital.
                      textCapitalization: TextCapitalization.sentences,
                      padding: const EdgeInsets.fromLTRB(10, 6, 10, 4),
                      decoration: null,
                    )),
                    const SizedBox(height: 4),
                    Row(children: [
                      Semantics(
                        button: true,
                        label: widget.model.client.takes(s.id, takesFiles) ? 'Add an image or a file' : 'Add an image',
                        excludeSemantics: true,
                        enabled: canAdd,
                        onTap: canAdd ? _add : null,
                        child: GestureDetector(
                          onTap: canAdd ? _add : null,
                          child: SizedBox.square(
                            dimension: 36,
                            child: Center(
                              child: widget.model.client.takes(s.id, takesFiles)
                                  ? LineIcon('plus', size: 22, color: canAdd ? look.ink2 : look.ink3)
                                  : Icon(CupertinoIcons.photo, size: 18, color: canAdd ? look.ink2 : look.ink3),
                            ),
                          ),
                        ),
                      ),
                      const SizedBox(width: 4),
                      Expanded(child: Align(alignment: AlignmentDirectional.centerStart, child: _compact(_ModelChip(session: s, onTap: widget.pickModel)))),
                      const SizedBox(width: 8),
                      if (busy && empty)
                        _compact(Semantics(
                          button: true,
                          label: 'Stop turn',
                          excludeSemantics: true,
                          onTap: () => _stop(s.id),
                          child: GestureDetector(
                            onTap: () => _stop(s.id),
                            child: Container(
                              width: 36,
                              height: 36,
                              alignment: Alignment.center,
                              decoration: BoxDecoration(color: look.ink, shape: BoxShape.circle),
                              child: Container(width: 11, height: 11, decoration: BoxDecoration(color: look.page, borderRadius: BorderRadius.circular(2))),
                            ),
                          ),
                        ))
                      else
                        // Send, idle or working, the same: working, it steers,
                        // and held (or a secondary click) asks whether to queue.
                        _compact(Semantics(
                          key: const ValueKey('send'),
                          button: true,
                          label: 'Send',
                          hint: busy && !empty ? '${agentNameOf(widget.session.agent, widget.session.agentName)} reads it after the step it is on' : null,
                          onLongPressHint: busy && !empty ? 'Queue it instead' : null,
                          enabled: !empty,
                          excludeSemantics: true,
                          onTap: empty ? null : send,
                          onLongPress: busy && !empty ? _sendHow : null,
                          child: GestureDetector(
                            onLongPress: busy && !empty ? _sendHow : null,
                            onSecondaryTap: busy && !empty ? _sendHow : null,
                            onTap: empty ? null : send,
                            child: Container(
                              height: 36,
                              width: 36,
                              alignment: Alignment.center,
                              decoration: BoxDecoration(color: empty ? null : look.accent, shape: BoxShape.circle),
                              child: Icon(CupertinoIcons.arrow_up, size: 18, color: empty ? look.ink3 : look.onAccent),
                            ),
                          ),
                        )),
                    ]),
                  ]),
                ),
                if (widget.ui case final ui?) ...[ExtensionWidgets(ui, below: true), ExtensionStatuses(ui)],
              ]),
      ),
    );
  }
}

// The model, then its provider and the thinking level, smaller, in one
// button, as the web page's on a phone: it opens the sheet that changes
// them. It takes the width between + and Send, on one line, or on two,
// the model above the rest, where one does not fit.
class _ModelChip extends StatelessWidget {
  const _ModelChip({required this.session, this.onTap});
  final SessionView session;
  final VoidCallback? onTap;

  @override
  Widget build(BuildContext context) {
    final look = Look.of(context);
    final m = session.model;
    final now = session.thinking;
    final name = m == null ? 'Model' : (m.name.isNotEmpty ? m.name : m.id);
    final provider = m?.provider ?? '';
    final under = [if (provider.isNotEmpty) provider, ?now].join(' · ');
    return Semantics(
      button: true,
      label: 'Model: ${m == null ? 'unknown' : name}${provider.isNotEmpty ? ', $provider' : ''}${now != null ? ', thinking $now' : ''}. Change them',
      excludeSemantics: true,
      onTap: onTap,
      child: GestureDetector(
        onTap: onTap,
        child: LayoutBuilder(builder: (context, room) {
          final top = look.text(size: TextSize.footnote, color: look.ink2);
          // The padding and the chevron take 40 of the width.
          final rest = look.text(size: TextSize.caption, color: look.ink3);
          final line = TextSpan(text: name, style: top, children: [if (under.isNotEmpty) TextSpan(text: ' · $under', style: rest)]);
          final painter = TextPainter(text: line, textDirection: TextDirection.ltr, textScaler: MediaQuery.textScalerOf(context), maxLines: 1)..layout();
          final one = under.isEmpty || painter.width <= room.maxWidth - 40;
          painter.dispose();
          return Container(
            constraints: const BoxConstraints(minHeight: 32),
            padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 4),
            decoration: BoxDecoration(color: look.wash, borderRadius: BorderRadius.circular(14)),
            child: Row(mainAxisSize: MainAxisSize.min, children: [
              Flexible(
                child: one
                    ? Text.rich(line, maxLines: 1, overflow: TextOverflow.ellipsis)
                    : Column(mainAxisSize: MainAxisSize.min, crossAxisAlignment: CrossAxisAlignment.start, children: [
                        Text(name, style: top, maxLines: 1, overflow: TextOverflow.ellipsis),
                        Text(under, style: rest, maxLines: 1, overflow: TextOverflow.ellipsis),
                      ]),
              ),
              const SizedBox(width: 4),
              Transform.rotate(angle: math.pi / 2, child: LineIcon('chevron', size: 10, color: look.ink2)),
            ]),
          );
        }),
      ),
    );
  }
}

// A tap in the chat, outside the message box, puts the screen's keyboard
// away, as a drag of the chat does: an iPhone's keyboard has no key for it.
// The box's buttons, Stop and a question over it are one region with the
// box, so a tap there leaves the keyboard up. A touch hides it when lifted
// where it went down, so that a scroll is not a tap; a mouse's click, at
// once, as on a computer.
class _KeyboardAway extends StatefulWidget {
  const _KeyboardAway({required this.child});
  final Widget child;

  @override
  State<_KeyboardAway> createState() => _KeyboardAwayState();
}

class _KeyboardAwayState extends State<_KeyboardAway> {
  Offset? _down;

  late final _actions = <Type, Action<Intent>>{
    EditableTextTapOutsideIntent: CallbackAction<EditableTextTapOutsideIntent>(onInvoke: (i) {
      final e = i.pointerDownEvent;
      _down = e.kind == PointerDeviceKind.touch ? e.position : null;
      if (e.kind != PointerDeviceKind.touch) i.focusNode.unfocus();
      return null;
    }),
    EditableTextTapUpOutsideIntent: CallbackAction<EditableTextTapUpOutsideIntent>(onInvoke: (i) {
      final down = _down;
      _down = null;
      if (down != null && (i.pointerUpEvent.position - down).distance < kTouchSlop) i.focusNode.unfocus();
      return null;
    }),
  };

  @override
  Widget build(BuildContext context) => TextFieldTapRegion(child: Actions(actions: _actions, child: widget.child));
}

// How many lines of the message box fit in two fifths of the screen above
// the keyboard, at the text size; six at least.
int _lines(BuildContext context) {
  // The screen's own: the page around the box takes the keyboard out of
  // what it is told.
  final screen = MediaQueryData.fromView(View.of(context));
  final room = screen.size.height - screen.viewInsets.bottom;
  final line = MediaQuery.textScalerOf(context).scale(16) * 1.35;
  return math.max(6, (room * 0.4 / line).floor());
}

// Whether text fits on one line of width at the text size: the box is one
// line high while empty, so a placeholder that wraps is cut.
bool _fits(BuildContext context, String text, TextStyle style, double width) {
  final painter = TextPainter(text: TextSpan(text: text, style: style), textDirection: TextDirection.ltr, textScaler: MediaQuery.textScalerOf(context), maxLines: 1)..layout();
  final fits = painter.width <= width;
  painter.dispose();
  return fits;
}

// The message box's small controls (Stop, Send): their words
// grow with the text size only so far, as the system's own compact controls
// do, so that they leave the message itself its room.
Widget _compact(Widget child) => MediaQuery.withClampedTextScaling(maxScaleFactor: 1.3, child: child);

// The commands matching what follows the "/", over the box: name, what it
// takes and what it does; those only for the terminal greyed, with why.
class _SlashMenu extends StatelessWidget {
  const _SlashMenu({required this.commands, required this.at, required this.choose});
  final List<CommandView> commands;
  final int at;
  final void Function(CommandView) choose;

  @override
  Widget build(BuildContext context) {
    final look = Look.of(context);
    return Container(
      constraints: const BoxConstraints(maxHeight: 264),
      decoration: BoxDecoration(color: look.card, borderRadius: BorderRadius.circular(16), boxShadow: const [BoxShadow(color: Color(0x1A141428), blurRadius: 18, offset: Offset(0, 4))]),
      clipBehavior: Clip.antiAlias,
      child: ListView(
        shrinkWrap: true,
        padding: const EdgeInsets.symmetric(vertical: 4),
        children: [
          for (final (i, c) in commands.indexed)
            Semantics(
              button: true,
              selected: i == at,
              enabled: !c.atComputer,
              child: GestureDetector(
                behavior: HitTestBehavior.opaque,
                onTap: () => choose(c),
                child: Container(
                  constraints: const BoxConstraints(minHeight: 44),
                  color: i == at ? look.wash : null,
                  padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 8),
                  child: Text.rich(
                    TextSpan(children: [
                      TextSpan(text: '/${c.name}', style: look.mono(size: TextSize.callout, color: c.atComputer ? look.ink3 : look.ink)),
                      if (c.hint != null && !c.atComputer) TextSpan(text: '  ${c.hint}', style: look.mono(size: TextSize.footnote, color: look.ink3)),
                      TextSpan(text: '  ${c.atComputer ? 'Runs only in the terminal' : c.description ?? ''}', style: look.text(size: TextSize.footnote, color: look.ink3)),
                    ]),
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                  ),
                ),
              ),
            ),
        ],
      ),
    );
  }
}

// What a command said back to this device alone (pi's /session, /export):
// its text as the agent wrote it, to read or copy.
class SaidSheet extends StatelessWidget {
  const SaidSheet({super.key, required this.title, required this.text});
  final String title;
  final String text;

  @override
  Widget build(BuildContext context) {
    final look = Look.of(context);
    return Sheet(title: title, children: [
      Align(alignment: Alignment.centerRight, child: Padding(padding: const EdgeInsets.symmetric(horizontal: 14), child: CopyButton(text: text, label: 'Copy $title'))),
      Container(
        margin: const EdgeInsets.fromLTRB(20, 0, 20, 16),
        padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 12),
        decoration: BoxDecoration(color: look.wash, borderRadius: BorderRadius.circular(10)),
        child: Text(text, style: look.mono(size: TextSize.footnote, color: look.ink)),
      ),
    ]);
  }
}
