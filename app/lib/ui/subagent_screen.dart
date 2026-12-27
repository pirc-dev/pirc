part of 'chat_screen.dart';

// A subagent's own chat (the session model's child with a log of its own),
// as the web page's (Subagent.tsx): what its parent asked it, then what it
// read, ran and said, drawn as a session's chat draws them; under a header
// that names the parent, which it goes back to, and how it stands. Its box
// talks to it: while it runs, a message it reads after the step it is on;
// once it has ended, one that carries it on from where it stopped, where
// its agent can; else a line that says it has ended.

/// The log split for drawing: its first message, what the parent asked it,
/// apart; the rest as they are. Not when older entries were left out.
({UserItem? asked, List<ChatItem> rest}) splitLog(ChatView? chat) {
  final items = chat?.items ?? const <ChatItem>[];
  if (chat == null || chat.truncated || items.isEmpty || items.first is! UserItem) return (asked: null, rest: items);
  return (asked: items.first as UserItem, rest: items.sublist(1));
}

class SubagentScreen extends StatefulWidget {
  const SubagentScreen({super.key, required this.model, required this.parent, required this.child, required this.chat, required this.send, required this.stop, this.wide = false});

  final PircModel model;
  final SessionView parent;
  final ChildView child;
  // Its log; null while it comes.
  final ChatView? chat;
  // Each resolves with why it was refused, or null once taken.
  final Future<String?> Function(String text) send;
  final Future<String?> Function() stop;
  final bool wide;

  @override
  State<SubagentScreen> createState() => _SubagentScreenState();
}

class _SubagentScreenState extends State<SubagentScreen> {
  final _text = TextEditingController();
  // Sent from here, not in its log yet; and why one was refused.
  final _sent = <({int key, String text, String? refused})>[];
  var _stopping = false;
  String? _notStopped;
  ({String first, String? at})? _tools;
  final _replies = Expando<Widget>();

  @override
  void initState() {
    super.initState();
    _text.addListener(() => setState(() {}));
  }

  @override
  void dispose() {
    _text.dispose();
    super.dispose();
  }

  Future<void> _send() async {
    final t = _text.text.trim();
    if (t.isEmpty) return;
    final key = DateTime.now().microsecondsSinceEpoch;
    setState(() => _sent.add((key: key, text: t, refused: null)));
    _text.clear();
    final why = await widget.send(t);
    if (!mounted || why == null) return;
    setState(() {
      final i = _sent.indexWhere((x) => x.key == key);
      if (i >= 0) _sent[i] = (key: key, text: t, refused: why);
    });
  }

  Future<void> _stop() async {
    setState(() {
      _stopping = true;
      _notStopped = null;
    });
    final why = await widget.stop();
    if (!mounted) return;
    setState(() {
      _stopping = false;
      _notStopped = why;
    });
  }

  Uint8List? _image(String? key) => key == null ? null : widget.model.client.image(key)?.data;

  Widget _part(Part p, String agent) => switch (p) {
        ToolsPart(:final tools) => _Called(tools, waiting: (_) => false, open: _openTools),
        ItemPart(item: UserItem item) => InColumn(child: _Bubble(
            text: item.text,
            source: 'user ${item.id}',
            images: [for (final i in item.images) _image(i.key)],
            files: [for (final a in item.attachments) (name: a.name, size: a.size)],
          )),
        ItemPart(item: AssistantItem item) => _replies[item] ??= _Reply(item, agent: agent),
        ItemPart(item: ToolItem item) => _Called([item], waiting: (_) => false, open: _openTools),
        ItemPart(item: CompactionItem item) => InColumn(child: _Summary('Context compacted', item.summary, fold: item.id)),
        ItemPart(item: BranchSummaryItem item) => InColumn(child: _Summary('Went back · what came after, summarised', item.summary, fold: item.id)),
        ItemPart(item: NotificationItem item) => InColumn(child: _Notified(item)),
        ItemPart(item: ExtensionItem item) => _FromExtension(item, image: _image),
      };

  void _openTools(String first, String? at) => setState(() => _tools = (first: first, at: at));

  @override
  Widget build(BuildContext context) {
    final look = Look.of(context);
    final c = widget.child;
    final name = taskName(c);
    final call = callOf(c, name);
    final cap = call[0].toUpperCase() + call.substring(1);
    final parent = agentNameOf(widget.parent.agent, widget.parent.agentName);
    final state = childState(c, DateTime.fromMillisecondsSinceEpoch(widget.model.now()));
    final words = boxWords(c, call);
    final (:asked, :rest) = splitLog(widget.chat);
    // A message is read once its log shows it.
    final said = {for (final x in widget.chat?.items ?? const <ChatItem>[]) if (x is UserItem) x.text.trim()};
    _sent.removeWhere((x) => x.refused == null && said.contains(x.text.trim()));
    final chatRuns = runs(rest);
    final facts = [if (c.model.isNotEmpty) c.model, if (c.cost case final cost?) '\$${cost.toStringAsFixed(2)}'].join(' · ');
    final stateStyle = look.text(size: TextSize.caption, color: state.running ? look.accent : state.bad ? look.block : look.ink3);
    final small = look.text(size: TextSize.caption, color: look.ink3);
    final rows = <Widget>[
      if (asked != null)
        InColumn(child: Semantics(
          container: true,
          label: '$parent asked $call',
          child: Container(
            padding: const EdgeInsets.fromLTRB(14, 10, 14, 12),
            decoration: BoxDecoration(color: look.card, borderRadius: BorderRadius.circular(14), border: Border.all(color: look.rule)),
            child: Column(crossAxisAlignment: CrossAxisAlignment.start, spacing: 4, children: [
              ExcludeSemantics(child: Text('$parent asked $call'.toUpperCase(), style: look.text(size: TextSize.caption, weight: FontWeight.w600, color: look.ink3, spacing: 0.5))),
              Text(asked.text, style: look.text(size: TextSize.callout, height: 1.4, color: look.ink)),
            ]),
          ),
        )),
      if (widget.chat == null) const InColumn(child: _Loading()),
      for (final run in chatRuns)
        if (run.length > 1 || run.first is ToolsPart || ((run.first as ItemPart).item is ToolItem && !alone((run.first as ItemPart).item)))
          _Called(_ChatScreenState._toolsOf(run), waiting: (_) => false, open: _openTools)
        else
          _part(run.first, call),
      if (c.running && quiet(rest)) const InColumn(child: _Dots(null)),
      for (final x in _sent)
        InColumn(child: Column(crossAxisAlignment: CrossAxisAlignment.end, spacing: 4, children: [
          _Bubble(text: x.text, source: 'sent ${x.key}', images: const [], files: const []),
          Text(x.refused != null ? 'Not sent: ${x.refused}' : c.running ? '$cap reads it after its current step' : 'Sending', style: look.text(size: TextSize.caption, color: x.refused != null ? look.block : look.ink3)),
        ])),
      if (!c.running)
        InColumn(child: Semantics(
          container: true,
          child: Row(spacing: 10, children: [
            Expanded(child: Container(height: 1, color: look.rule)),
            Text(c.failed ? 'Failed · $parent was told' : c.stopped ? 'Stopped · $parent was told' : 'Finished · its answer went to $parent', style: small),
            Expanded(child: Container(height: 1, color: look.rule)),
          ]),
        )),
    ];
    final pad = MediaQuery.paddingOf(context);
    final header = Container(
      color: widget.wide ? look.card : look.page,
      padding: EdgeInsets.fromLTRB(pad.left + 12, pad.top + 4, pad.right + 12, 8),
      child: Row(children: [
        Semantics(
          button: true,
          label: 'Back to ${title(widget.parent)}',
          excludeSemantics: true,
          onTap: () => Navigator.of(context).maybePop(),
          child: GestureDetector(
            onTap: () => Navigator.of(context).maybePop(),
            child: Container(
              width: 44,
              height: 44,
              alignment: Alignment.center,
              decoration: BoxDecoration(color: look.card, shape: BoxShape.circle, boxShadow: const [BoxShadow(color: Color(0x1F141428), blurRadius: 12, offset: Offset(0, 2))]),
              child: onAndroid ? Icon(Icons.arrow_back, size: 22, color: look.ink) : LineIcon('back', size: 20, color: look.ink),
            ),
          ),
        ),
        const SizedBox(width: 10),
        Expanded(
          child: Center(
            child: Container(
              padding: const EdgeInsets.fromLTRB(16, 4, 16, 6),
              decoration: BoxDecoration(color: look.card, borderRadius: BorderRadius.circular(22), boxShadow: const [BoxShadow(color: Color(0x14141428), blurRadius: 12, offset: Offset(0, 2))]),
              child: Column(mainAxisSize: MainAxisSize.min, children: [
                Text('${title(widget.parent)} ›', style: small, maxLines: 1, overflow: TextOverflow.ellipsis),
                Text(name, style: look.text(size: TextSize.callout, weight: FontWeight.w600), maxLines: 1, overflow: TextOverflow.ellipsis),
                Text.rich(TextSpan(children: [TextSpan(text: state.text, style: stateStyle), if (facts.isNotEmpty) TextSpan(text: ' · $facts', style: small)]), maxLines: 1, overflow: TextOverflow.ellipsis),
              ]),
            ),
          ),
        ),
        const SizedBox(width: 54),
      ]),
    );
    final box = words == null
        ? Padding(
            padding: const EdgeInsets.symmetric(vertical: 12),
            child: Text('$cap has ${c.failed ? 'failed' : c.stopped ? 'stopped' : 'finished'}. Its answer went to $parent.', textAlign: TextAlign.center, style: look.text(size: TextSize.footnote, color: look.ink3)),
          )
        : Container(
            padding: const EdgeInsets.fromLTRB(14, 8, 8, 8),
            decoration: BoxDecoration(color: look.card, borderRadius: BorderRadius.circular(22), boxShadow: const [BoxShadow(color: Color(0x14141428), blurRadius: 12, offset: Offset(0, 2))]),
            child: Row(crossAxisAlignment: CrossAxisAlignment.end, spacing: 8, children: [
              Expanded(
                child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, mainAxisSize: MainAxisSize.min, children: [
                  CupertinoTextField.borderless(
                    controller: _text,
                    placeholder: words.placeholder,
                    placeholderStyle: look.text(size: TextSize.body, color: look.ink3),
                    style: look.text(size: TextSize.body, color: look.ink),
                    padding: const EdgeInsets.symmetric(vertical: 6),
                    minLines: 1,
                    maxLines: 6,
                    onSubmitted: (_) => _send(),
                  ),
                  Text(words.hint, style: small),
                ]),
              ),
              if (_text.text.trim().isNotEmpty)
                Semantics(
                  button: true,
                  label: 'Send to $call',
                  excludeSemantics: true,
                  onTap: _send,
                  child: GestureDetector(onTap: _send, child: Container(width: 36, height: 36, alignment: Alignment.center, decoration: BoxDecoration(color: look.accent, shape: BoxShape.circle), child: Icon(CupertinoIcons.arrow_up, size: 18, color: look.card))),
                )
              else if (c.running && c.canStop)
                Semantics(
                  button: true,
                  label: 'Stop $call',
                  excludeSemantics: true,
                  onTap: _stopping ? null : _stop,
                  child: GestureDetector(onTap: _stopping ? null : _stop, child: Container(width: 36, height: 36, alignment: Alignment.center, decoration: BoxDecoration(color: _stopping ? look.ink3 : look.ink, shape: BoxShape.circle), child: Container(width: 11, height: 11, decoration: BoxDecoration(color: look.card, borderRadius: BorderRadius.circular(2))))),
                ),
            ]),
          );
    final open = _tools;
    final toolRun = open == null ? const <ToolItem>[] : _ChatScreenState._toolsOf(chatRuns.firstWhere((r) => r.first.key == open.first, orElse: () => const []));
    final chat = Column(children: [
      header,
      Expanded(
        child: ListView(
          reverse: true,
          padding: EdgeInsets.fromLTRB(pad.left + 14, 12, pad.right + 14, 12),
          children: [
            for (final w in rows.reversed) Padding(padding: const EdgeInsets.only(bottom: 14), child: w),
          ],
        ),
      ),
      Padding(
        padding: EdgeInsets.fromLTRB(pad.left + 12, 4, pad.right + 12, math.max(pad.bottom, 12)),
        child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, mainAxisSize: MainAxisSize.min, spacing: 4, children: [
          if (_notStopped case final why?) Text('Not stopped: $why', style: look.text(size: TextSize.footnote, color: look.block)),
          box,
        ]),
      ),
    ]);
    final shown = open != null && toolRun.isNotEmpty;
    return ColoredBox(
      color: look.page,
      child: Stack(fit: StackFit.expand, children: [
        chat,
        if (shown)
          ToolsView(
            tools: toolRun,
            at: open.at,
            setAt: (at) => setState(() => _tools = (first: open.first, at: at)),
            waiting: (_) => false,
            wide: false,
            close: () => setState(() => _tools = null),
            image: _image,
            now: widget.model.now,
          ),
      ]),
    );
  }
}
