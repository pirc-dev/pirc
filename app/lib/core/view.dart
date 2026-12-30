// What the app shows, shaped for the screen: the sessions and their chats,
// and the changes to them. A port of web/core/view.ts; each type's JSON is
// the TypeScript's, absent fields left out, so that both pass the shared
// cases (cases/README.md).

typedef Json = Map<String, Object?>;

// Builds a JSON object, leaving out the fields that are null.
Json _json(Map<String, Object?> fields) => {
      for (final e in fields.entries)
        if (e.value != null) e.key: e.value,
    };

int? _int(Object? v) => v == null ? null : (v as num).toInt();
List<T>? _list<T>(Object? v, T Function(Json) f) => v == null ? null : [for (final x in v as List) f(x as Json)];

// One pi process's session. The ID stays the same when the process moves
// to another session (/new, resume, fork): the chat is reset instead.
/// An agent a computer has (Computer.agents): whether it can be started
/// there, and why not.
typedef AgentHere = ({String id, String name, bool launch, String why});

/// A launch waiting at startup (computer.proto, PendingLaunch): its agent
/// has not connected, and the computer shows its pane's screen, untrusted
/// text shown as it is in a monospace block. state: 1 waiting, 2 ended,
/// 3 given up; `why` says why its screen cannot be read or keys sent.
typedef PendingLaunchView = ({String launchId, String agent, String folder, String name, int state, String screen, int openedAt, int screenAt, String why});

/// A Rex session, tmux session or herdr workspace an agent can move to
/// (computer.proto, Group).
typedef GroupHere = ({String id, String kind, String name});

/// A thinking level a session takes: its ID ("low", "max") and label.
typedef ThinkingLevel2 = ({String id, String label});

class SessionView {
  const SessionView({
    required this.id,
    required this.sessionId,
    required this.hostLabel,
    required this.hostname,
    required this.name,
    this.first,
    required this.cwd,
    this.model,
    this.thinking,
    required this.working,
    required this.compacting,
    this.startedAt,
    required this.piVersion,
    required this.extensionVersion,
    this.requests,
    this.place,
    this.launcher,
    this.launchId,
    this.startsAgents,
    this.launcherLabel,
    this.launcherDescription,
    this.launcherUnavailable,
    this.updateAvailable,
    this.notificationsMuted,
    this.pinned,
    this.hidden,
    this.readAt,
    this.last,
    this.questions,
    this.notice,
    this.usage,
    this.agent,
    this.agentName,
    this.doing,
    this.replaces,
  });

  final String id;
  // pi's ID for the session the process has now.
  final String sessionId;
  // The label the host's key is registered under on the relay.
  final String hostLabel;
  // The host's own name for itself.
  final String hostname;
  // pi's session name; empty when it has none.
  final String name;
  // The first line of the user's first message; absent before one.
  final String? first;
  final String cwd;
  final ModelView? model;
  // "off", "minimal", "low", "medium", "high", "xhigh" or "max".
  final String? thinking;
  final bool working;
  final bool compacting;
  // Milliseconds since the epoch.
  final int? startedAt;
  final String piVersion;
  final String extensionVersion;
  // The requests the session takes; absent when its extension does not say.
  final List<String>? requests;
  final PlaceView? place;
  final String? launcher;
  final String? launchId;
  // This process only starts agents (pi --pirc-launcher): not a session but
  // its machine's way to start them, with no conversation (docs/design.md,
  // section 4). Lists leave it out and keep its machine listed. True or
  // absent.
  final bool? startsAgents;
  // How a new agent opens through launcher, in words for the person ("new
  // tmux window", "a window in tmux session pirc"); absent where unsaid.
  final String? launcherLabel;
  final String? launcherDescription;
  // Why this machine's launcher cannot start an agent, for the person
  // ("tmux is not installed"); absent when it can.
  final String? launcherUnavailable;
  // A newer release of the extension than this process runs, said by a
  // launcher.
  final String? updateAvailable;
  // The person muted the session's notifications, on every client: none
  // is shown for it (notices.dart). True or absent.
  final bool? notificationsMuted;
  // The session's place among the pinned ones, on every client: ascending,
  // a new pin taking the time it was pinned (Unix ms); absent when not
  // pinned.
  final double? pinned;
  // The person hid the session, on every client: lists fold it into its
  // computer's hidden ones. True or absent.
  final bool? hidden;
  // How far the person has read it, on any device: the time of the latest
  // message they read (LastView.at). Absent where the computer keeps no
  // read marks: the app keeps its own (app/model.dart).
  final int? readAt;
  // The chat's latest message, for the session list; absent before one.
  final LastView? last;
  // The dialogs pi shows in its terminal, oldest first; absent when none.
  final List<QuestionView>? questions;
  // The latest notice the host raised; absent before the first.
  final NoticeView? notice;
  // What the session has cost and how full its context is (session.proto,
  // SessionAnnouncement); absent from extensions before 0.3.3.
  final SessionUsageView? usage;
  // The agent it runs, by its id ("pi", "claude-code", ...) and name, as a
  // computer serving it on v2 says (session.proto, Agent); null, pi.
  final String? agent;
  final String? agentName;
  // What it is doing now: its newest tool call still running, by kind and
  // in a line (session.proto, Doing); null when nothing runs, or from a
  // computer that does not say.
  final DoingView? doing;
  // The view ID of the session this one took the place of (a clear or New
  // chat that started another process's session), so that a chat showing
  // that one follows; null otherwise.
  final String? replaces;

  SessionView withLast(LastView? last) => SessionView(
        id: id, sessionId: sessionId, hostLabel: hostLabel, hostname: hostname, name: name, first: first, cwd: cwd,
        model: model, thinking: thinking, working: working, compacting: compacting, startedAt: startedAt,
        piVersion: piVersion, extensionVersion: extensionVersion, requests: requests, place: place,
        launcher: launcher, launchId: launchId, startsAgents: startsAgents, launcherLabel: launcherLabel,
        launcherDescription: launcherDescription, launcherUnavailable: launcherUnavailable, updateAvailable: updateAvailable, notificationsMuted: notificationsMuted, pinned: pinned, hidden: hidden, readAt: readAt, last: last, questions: questions, notice: notice, usage: usage,
        agent: agent, agentName: agentName, doing: doing, replaces: replaces,
      );

  SessionView withAgent(String? agent, String? agentName) => SessionView(
        id: id, sessionId: sessionId, hostLabel: hostLabel, hostname: hostname, name: name, first: first, cwd: cwd,
        model: model, thinking: thinking, working: working, compacting: compacting, startedAt: startedAt,
        piVersion: piVersion, extensionVersion: extensionVersion, requests: requests, place: place,
        launcher: launcher, launchId: launchId, startsAgents: startsAgents, launcherLabel: launcherLabel,
        launcherDescription: launcherDescription, launcherUnavailable: launcherUnavailable, updateAvailable: updateAvailable, notificationsMuted: notificationsMuted, pinned: pinned, hidden: hidden, readAt: readAt, last: last, questions: questions, notice: notice, usage: usage,
        agent: agent, agentName: agentName, doing: doing, replaces: replaces,
      );

  SessionView withAsks(bool working, List<QuestionView>? questions, [NoticeView? notice]) => SessionView(
        id: id, sessionId: sessionId, hostLabel: hostLabel, hostname: hostname, name: name, first: first, cwd: cwd,
        model: model, thinking: thinking, working: working, compacting: compacting, startedAt: startedAt,
        piVersion: piVersion, extensionVersion: extensionVersion, requests: requests, place: place,
        launcher: launcher, launchId: launchId, startsAgents: startsAgents, launcherLabel: launcherLabel,
        launcherDescription: launcherDescription, launcherUnavailable: launcherUnavailable, updateAvailable: updateAvailable, notificationsMuted: notificationsMuted, pinned: pinned, hidden: hidden, readAt: readAt, last: last, questions: questions, notice: notice ?? this.notice, usage: usage,
        agent: agent, agentName: agentName, doing: doing, replaces: replaces,
      );

  SessionView withReplaces(String? replaces) => SessionView(
        id: id, sessionId: sessionId, hostLabel: hostLabel, hostname: hostname, name: name, first: first, cwd: cwd,
        model: model, thinking: thinking, working: working, compacting: compacting, startedAt: startedAt,
        piVersion: piVersion, extensionVersion: extensionVersion, requests: requests, place: place,
        launcher: launcher, launchId: launchId, startsAgents: startsAgents, launcherLabel: launcherLabel,
        launcherDescription: launcherDescription, launcherUnavailable: launcherUnavailable, updateAvailable: updateAvailable, notificationsMuted: notificationsMuted, pinned: pinned, hidden: hidden, readAt: readAt, last: last, questions: questions, notice: notice, usage: usage,
        agent: agent, agentName: agentName, doing: doing, replaces: replaces,
      );

  factory SessionView.fromJson(Json j) => SessionView(
        id: j['id'] as String,
        sessionId: j['sessionId'] as String,
        hostLabel: j['hostLabel'] as String,
        hostname: j['hostname'] as String,
        name: j['name'] as String,
        first: j['first'] as String?,
        cwd: j['cwd'] as String,
        model: j['model'] == null ? null : ModelView.fromJson(j['model'] as Json),
        thinking: j['thinking'] as String?,
        working: j['working'] as bool,
        compacting: j['compacting'] as bool,
        startedAt: _int(j['startedAt']),
        piVersion: j['piVersion'] as String,
        extensionVersion: j['extensionVersion'] as String,
        requests: (j['requests'] as List?)?.cast<String>(),
        place: j['place'] == null ? null : PlaceView.fromJson(j['place'] as Json),
        launcher: j['launcher'] as String?,
        launchId: j['launchId'] as String?,
        startsAgents: j['startsAgents'] == true ? true : null,
        launcherLabel: j['launcherLabel'] as String?,
        launcherDescription: j['launcherDescription'] as String?,
        launcherUnavailable: j['launcherUnavailable'] as String?,
        updateAvailable: j['updateAvailable'] as String?,
        notificationsMuted: j['notificationsMuted'] == true ? true : null,
        pinned: (j['pinned'] as num?)?.toDouble(),
        hidden: j['hidden'] == true ? true : null,
        readAt: _int(j['readAt']),
        last: j['last'] == null ? null : LastView.fromJson(j['last'] as Json),
        questions: _list(j['questions'], QuestionView.fromJson),
        notice: j['notice'] == null ? null : NoticeView.fromJson(j['notice'] as Json),
        usage: j['usage'] == null ? null : SessionUsageView.fromJson(j['usage'] as Json),
        agent: j['agent'] as String?,
        agentName: j['agentName'] as String?,
        doing: j['doing'] == null ? null : DoingView.fromJson(j['doing'] as Json),
        replaces: j['replaces'] as String?,
      );

  Json toJson() => _json({
        'id': id,
        'sessionId': sessionId,
        'hostLabel': hostLabel,
        'hostname': hostname,
        'name': name,
        'first': first,
        'cwd': cwd,
        'model': model?.toJson(),
        'thinking': thinking,
        'working': working,
        'compacting': compacting,
        'startedAt': startedAt,
        'piVersion': piVersion,
        'extensionVersion': extensionVersion,
        'requests': requests,
        'place': place?.toJson(),
        'launcher': launcher,
        'launchId': launchId,
        'startsAgents': startsAgents,
        'launcherLabel': launcherLabel,
        'launcherDescription': launcherDescription,
        'launcherUnavailable': launcherUnavailable,
        'updateAvailable': updateAvailable,
        'notificationsMuted': notificationsMuted,
        'pinned': pinned,
        'hidden': hidden,
        'readAt': readAt,
        'last': last?.toJson(),
        'questions': questions?.map((q) => q.toJson()).toList(),
        'notice': notice?.toJson(),
        'usage': usage?.toJson(),
        'agent': agent,
        'agentName': agentName,
        'doing': doing?.toJson(),
        'replaces': replaces,
      });
}

class SessionUsageView {
  const SessionUsageView({required this.cost, this.contextTokens, required this.contextWindow});

  // In US dollars, the session's whole total.
  final double cost;
  // Absent when pi does not know it, as right after a compaction.
  final int? contextTokens;
  // 0 when there is no model.
  final int contextWindow;

  factory SessionUsageView.fromJson(Json j) =>
      SessionUsageView(cost: (j['cost'] as num).toDouble(), contextTokens: _int(j['contextTokens']), contextWindow: _int(j['contextWindow'])!);

  Json toJson() => _json({'cost': cost, 'contextTokens': contextTokens, 'contextWindow': contextWindow});
}

// A dialog pi shows for an extension. select, confirm and input can be
// answered from the app; an editor or a custom dialog only in pi's terminal.
class QuestionView {
  const QuestionView({
    required this.id,
    required this.kind,
    required this.title,
    this.message,
    this.options,
    this.placeholder,
    required this.answerable,
    required this.askedAt,
    this.items,
  });

  final String id;
  // "select", "confirm", "input", "editor", "questionnaire" or "custom".
  final String kind;
  final String title;
  final String? message;
  final List<String>? options;
  final String? placeholder;
  final bool answerable;
  // Milliseconds since the epoch, by the host's clock.
  final int askedAt;
  // A questionnaire's questions, in order.
  final List<QuestionnaireItemView>? items;

  factory QuestionView.fromJson(Json j) => QuestionView(
        id: j['id'] as String,
        kind: j['kind'] as String,
        title: j['title'] as String,
        message: j['message'] as String?,
        options: (j['options'] as List?)?.cast<String>(),
        placeholder: j['placeholder'] as String?,
        answerable: j['answerable'] as bool,
        askedAt: _int(j['askedAt'])!,
        items: _list(j['items'], QuestionnaireItemView.fromJson),
      );

  Json toJson() => _json({
        'id': id,
        'kind': kind,
        'title': title,
        'message': message,
        'options': options,
        'placeholder': placeholder,
        'answerable': answerable,
        'askedAt': askedAt,
        'items': items?.map((x) => x.toJson()).toList(),
      });
}

// One question of a questionnaire, with the options the model wrote, each
// with a line on it. Any number of them may be picked when multiSelect.
class QuestionnaireItemView {
  const QuestionnaireItemView({required this.header, required this.question, required this.options, required this.multiSelect});

  final String header;
  final String question;
  final List<OptionView> options;
  final bool multiSelect;

  factory QuestionnaireItemView.fromJson(Json j) => QuestionnaireItemView(
        header: j['header'] as String,
        question: j['question'] as String,
        options: _list(j['options'], OptionView.fromJson)!,
        multiSelect: j['multiSelect'] as bool,
      );

  Json toJson() => {'header': header, 'question': question, 'options': options.map((o) => o.toJson()).toList(), 'multiSelect': multiSelect};
}

class OptionView {
  const OptionView({required this.label, this.description});

  final String label;
  final String? description;

  factory OptionView.fromJson(Json j) => OptionView(label: j['label'] as String, description: j['description'] as String?);

  Json toJson() => _json({'label': label, 'description': description});
}

// What other pi extensions show around pi's input, as it stands: widgets
// (a todo list, running agents) as lines of text, and short status texts.
class ExtensionUiView {
  const ExtensionUiView({required this.widgets, required this.statuses});

  final List<WidgetView> widgets;
  final List<StatusView> statuses;

  bool get isEmpty => widgets.isEmpty && statuses.isEmpty;

  factory ExtensionUiView.fromJson(Json j) =>
      ExtensionUiView(widgets: _list(j['widgets'], WidgetView.fromJson)!, statuses: _list(j['statuses'], StatusView.fromJson)!);

  Json toJson() => {'widgets': widgets.map((w) => w.toJson()).toList(), 'statuses': statuses.map((x) => x.toJson()).toList()};
}

class WidgetView {
  const WidgetView({required this.key, required this.lines, required this.belowEditor});

  final String key;
  final List<String> lines;
  final bool belowEditor;

  factory WidgetView.fromJson(Json j) =>
      WidgetView(key: j['key'] as String, lines: (j['lines'] as List).cast<String>(), belowEditor: j['belowEditor'] as bool);

  Json toJson() => {'key': key, 'lines': lines, 'belowEditor': belowEditor};
}

class StatusView {
  const StatusView({required this.key, required this.text});

  final String key;
  final String text;

  factory StatusView.fromJson(Json j) => StatusView(key: j['key'] as String, text: j['text'] as String);

  Json toJson() => {'key': key, 'text': text};
}

// session.proto, Notice: the latest thing worth a notification.
class DoingView {
  const DoingView({required this.kind, required this.summary});

  // ToolCall.kind: 1 read, 2 edit, 3 delete, 4 move, 5 search, 6 execute,
  // 7 think, 8 fetch, 9 switch mode, 10 other, 11 ask, 12 start an agent.
  final int kind;
  final String summary;

  factory DoingView.fromJson(Json j) => DoingView(kind: _int(j['kind']) ?? 0, summary: j['summary'] as String);

  Json toJson() => {'kind': kind, 'summary': summary};
}

class NoticeView {
  const NoticeView({required this.number, required this.kind, required this.text});

  // Goes up with each notice of the session: the time it was raised in
  // milliseconds since the epoch, by the host's clock, or one past the last.
  final int number;
  // "finished", "failed" or "question".
  final String kind;
  final String text;

  factory NoticeView.fromJson(Json j) =>
      NoticeView(number: _int(j['number'])!, kind: j['kind'] as String, text: j['text'] as String);

  Json toJson() => {'number': number, 'kind': kind, 'text': text};
}

class LastView {
  const LastView({required this.who, required this.text, required this.at});

  // "user" or "assistant".
  final String who;
  // Its first line, cut short.
  final String text;
  // Milliseconds since the epoch, by the host's clock.
  final int at;

  factory LastView.fromJson(Json j) => LastView(who: j['who'] as String, text: j['text'] as String, at: _int(j['at'])!);

  Json toJson() => {'who': who, 'text': text, 'at': at};

  @override
  bool operator ==(Object other) => other is LastView && other.who == who && other.text == text && other.at == at;

  @override
  int get hashCode => Object.hash(who, text, at);
}

// The terminal pi runs in: its tmux or herdr names, or an extension's.
class PlaceView {
  const PlaceView({required this.kind, this.group, this.groupNumber, this.window, this.windowNumber, this.pane, this.display});

  final String kind;
  final String? group;
  final int? groupNumber;
  final String? window;
  final int? windowNumber;
  final String? pane;
  // Shown as it is, in place of the names, when given.
  final String? display;

  factory PlaceView.fromJson(Json j) => PlaceView(
        kind: j['kind'] as String,
        group: j['group'] as String?,
        groupNumber: _int(j['groupNumber']),
        window: j['window'] as String?,
        windowNumber: _int(j['windowNumber']),
        pane: j['pane'] as String?,
        display: j['display'] as String?,
      );

  Json toJson() => _json({
        'kind': kind,
        'group': group,
        'groupNumber': groupNumber,
        'window': window,
        'windowNumber': windowNumber,
        'pane': pane,
        'display': display,
      });
}

class ModelView {
  const ModelView({required this.provider, required this.id, required this.name});

  final String provider;
  final String id;
  final String name;

  factory ModelView.fromJson(Json j) => ModelView(provider: j['provider'] as String, id: j['id'] as String, name: j['name'] as String);

  Json toJson() => {'provider': provider, 'id': id, 'name': name};
}

// An item of a chat. Each kind's JSON has its "kind".
sealed class ChatItem {
  const ChatItem({required this.id, this.entryId, required this.turnId, required this.at});

  final String id;
  // pi's ID for the entry, when it has saved one.
  final String? entryId;
  final String turnId;
  // Milliseconds since the epoch, by the host's clock.
  final int at;

  static ChatItem fromJson(Json j) => switch (j['kind']) {
        'user' => UserItem.fromJson(j),
        'assistant' => AssistantItem.fromJson(j),
        'tool' => ToolItem.fromJson(j),
        'compaction' => CompactionItem.fromJson(j),
        'branchSummary' => BranchSummaryItem.fromJson(j),
        'notification' => NotificationItem.fromJson(j),
        'extension' => ExtensionItem.fromJson(j),
        _ => throw FormatException('unknown chat item kind ${j['kind']}'),
      };

  Json toJson();

  Json _base(String kind) => _json({'kind': kind, 'id': id, 'entryId': entryId, 'turnId': turnId, 'at': at});
}

class UserItem extends ChatItem {
  const UserItem({required super.id, super.entryId, required super.turnId, required super.at, required this.text, this.requestId, required this.images, this.attachments = const []});

  final String text;
  // The request that sent it, when a client did.
  final String? requestId;
  final List<ImageView> images;
  // The files sent with it, by name.
  final List<AttachmentView> attachments;

  factory UserItem.fromJson(Json j) => UserItem(
        id: j['id'] as String,
        entryId: j['entryId'] as String?,
        turnId: j['turnId'] as String,
        at: _int(j['at'])!,
        text: j['text'] as String,
        requestId: j['requestId'] as String?,
        images: _list(j['images'], ImageView.fromJson)!,
        attachments: _list(j['attachments'], AttachmentView.fromJson) ?? const [],
      );

  @override
  Json toJson() => {
        ..._base('user'),
        'text': text,
        if (requestId != null) 'requestId': requestId,
        'images': images.map((i) => i.toJson()).toList(),
        if (attachments.isNotEmpty) 'attachments': attachments.map((a) => a.toJson()).toList(),
      };
}

// A file sent with a user message: its name, type and size, not its bytes.
class AttachmentView {
  const AttachmentView({required this.name, required this.mimeType, required this.size});

  final String name;
  final String mimeType;
  final int size;

  factory AttachmentView.fromJson(Json j) => AttachmentView(name: j['name'] as String, mimeType: j['mimeType'] as String, size: _int(j['size'])!);

  Json toJson() => {'name': name, 'mimeType': mimeType, 'size': size};
}

class ImageView {
  const ImageView({required this.mimeType, this.key});

  final String mimeType;
  // Its key in the client's images; absent when it came without its data.
  final String? key;

  factory ImageView.fromJson(Json j) => ImageView(mimeType: j['mimeType'] as String, key: j['key'] as String?);

  Json toJson() => _json({'mimeType': mimeType, 'key': key});
}

class Block {
  const Block({required this.kind, required this.text});

  // "text" or "thinking".
  final String kind;
  final String text;

  factory Block.fromJson(Json j) => Block(kind: j['kind'] as String, text: j['text'] as String);

  Json toJson() => {'kind': kind, 'text': text};
}

class AssistantItem extends ChatItem {
  const AssistantItem({
    required super.id,
    super.entryId,
    required super.turnId,
    required super.at,
    required this.blocks,
    required this.streaming,
    this.stop,
    this.error,
    this.model,
    this.usage,
  });

  final List<Block> blocks;
  // Still being written.
  final bool streaming;
  // pi's stop reason: "stop", "length", "tool_use", "aborted", "error" or
  // "deferred".
  final String? stop;
  final String? error;
  final ModelView? model;
  final UsageView? usage;

  AssistantItem copyWith({List<Block>? blocks, bool? streaming}) => AssistantItem(
        id: id, entryId: entryId, turnId: turnId, at: at, blocks: blocks ?? this.blocks,
        streaming: streaming ?? this.streaming, stop: stop, error: error, model: model, usage: usage,
      );

  factory AssistantItem.fromJson(Json j) => AssistantItem(
        id: j['id'] as String,
        entryId: j['entryId'] as String?,
        turnId: j['turnId'] as String,
        at: _int(j['at'])!,
        blocks: _list(j['blocks'], Block.fromJson)!,
        streaming: j['streaming'] as bool,
        stop: j['stop'] as String?,
        error: j['error'] as String?,
        model: j['model'] == null ? null : ModelView.fromJson(j['model'] as Json),
        usage: j['usage'] == null ? null : UsageView.fromJson(j['usage'] as Json),
      );

  @override
  Json toJson() => {
        ..._base('assistant'),
        'blocks': blocks.map((b) => b.toJson()).toList(),
        'streaming': streaming,
        ..._json({'stop': stop, 'error': error, 'model': model?.toJson(), 'usage': usage?.toJson()}),
      };
}

class ToolResultView {
  const ToolResultView({required this.text, required this.isError, this.durationMs, this.exitCode, this.diff, this.images = const []});

  final String text;
  final bool isError;
  final int? durationMs;
  final int? exitCode;
  final String? diff;
  // The images in the result, as pi shrank them.
  final List<ImageView> images;

  factory ToolResultView.fromJson(Json j) => ToolResultView(
        text: j['text'] as String,
        isError: j['isError'] as bool,
        durationMs: _int(j['durationMs']),
        exitCode: _int(j['exitCode']),
        diff: j['diff'] as String?,
        images: _list(j['images'], ImageView.fromJson) ?? const [],
      );

  Json toJson() => _json({
        'text': text,
        'isError': isError,
        'durationMs': durationMs,
        'exitCode': exitCode,
        'diff': diff,
        if (images.isNotEmpty) 'images': images.map((i) => i.toJson()).toList(),
      });
}

class ToolItem extends ChatItem {
  const ToolItem({required super.id, super.entryId, required super.turnId, required super.at, required this.name, required this.args, this.progress, this.result});

  final String name;
  // Its arguments, as JSON.
  final String args;
  // A running tool's output so far.
  final String? progress;
  final ToolResultView? result;

  ToolItem withProgress(String? progress) =>
      ToolItem(id: id, entryId: entryId, turnId: turnId, at: at, name: name, args: args, progress: progress, result: result);

  ToolItem withResult(ToolResultView result) =>
      ToolItem(id: id, entryId: entryId, turnId: turnId, at: at, name: name, args: args, result: result);

  factory ToolItem.fromJson(Json j) => ToolItem(
        id: j['id'] as String,
        entryId: j['entryId'] as String?,
        turnId: j['turnId'] as String,
        at: _int(j['at'])!,
        name: j['name'] as String,
        args: j['args'] as String,
        progress: j['progress'] as String?,
        result: j['result'] == null ? null : ToolResultView.fromJson(j['result'] as Json),
      );

  @override
  Json toJson() => {
        ..._base('tool'),
        'name': name,
        'args': args,
        ..._json({'progress': progress, 'result': result?.toJson()}),
      };
}

class CompactionItem extends ChatItem {
  const CompactionItem({required super.id, super.entryId, required super.turnId, required super.at, required this.summary, required this.tokensBefore});

  final String summary;
  final int tokensBefore;

  factory CompactionItem.fromJson(Json j) => CompactionItem(
        id: j['id'] as String,
        entryId: j['entryId'] as String?,
        turnId: j['turnId'] as String,
        at: _int(j['at'])!,
        summary: j['summary'] as String,
        tokensBefore: _int(j['tokensBefore'])!,
      );

  @override
  Json toJson() => {..._base('compaction'), 'summary': summary, 'tokensBefore': tokensBefore};
}

class BranchSummaryItem extends ChatItem {
  const BranchSummaryItem({required super.id, super.entryId, required super.turnId, required super.at, required this.summary});

  final String summary;

  factory BranchSummaryItem.fromJson(Json j) => BranchSummaryItem(
        id: j['id'] as String,
        entryId: j['entryId'] as String?,
        turnId: j['turnId'] as String,
        at: _int(j['at'])!,
        summary: j['summary'] as String,
      );

  @override
  Json toJson() => {..._base('branchSummary'), 'summary': summary};
}

// One of pi's notifications, where it was shown: "info", "warning" or
// "error". pi does not keep them, so there is no entry.
class NotificationItem extends ChatItem {
  const NotificationItem({required super.id, required super.turnId, required super.at, required this.level, required this.text});

  final String level;
  final String text;

  factory NotificationItem.fromJson(Json j) => NotificationItem(
        id: j['id'] as String,
        turnId: j['turnId'] as String,
        at: _int(j['at'])!,
        level: j['level'] as String,
        text: j['text'] as String,
      );

  @override
  Json toJson() => {..._base('notification'), 'level': level, 'text': text};
}

// A message another pi extension put in the conversation, such as a
// background agent's result: its kind as the extension names it (pi's
// customType), its text, its images.
class ExtensionItem extends ChatItem {
  const ExtensionItem({required super.id, super.entryId, required super.turnId, required super.at, required this.type, required this.text, required this.images, this.childIds = const []});

  final String type;
  final String text;
  final List<ImageView> images;
  // The session's children it is about, by the order of its lines (a
  // subagent's "finished"); '' for a line about none held.
  final List<String> childIds;

  factory ExtensionItem.fromJson(Json j) => ExtensionItem(
        id: j['id'] as String,
        entryId: j['entryId'] as String?,
        turnId: j['turnId'] as String,
        at: _int(j['at'])!,
        type: j['type'] as String,
        text: j['text'] as String,
        images: _list(j['images'], ImageView.fromJson)!,
        childIds: [for (final x in (j['childIds'] as List?) ?? const []) x as String],
      );

  @override
  Json toJson() => {..._base('extension'), 'type': type, 'text': text, 'images': images.map((i) => i.toJson()).toList(), if (childIds.isNotEmpty) 'childIds': childIds};
}

class UsageView {
  const UsageView({required this.input, required this.output, required this.cacheRead, required this.cacheWrite, required this.cost});

  final int input;
  final int output;
  final int cacheRead;
  final int cacheWrite;
  final double cost;

  factory UsageView.fromJson(Json j) => UsageView(
        input: _int(j['input'])!,
        output: _int(j['output'])!,
        cacheRead: _int(j['cacheRead'])!,
        cacheWrite: _int(j['cacheWrite'])!,
        cost: (j['cost'] as num).toDouble(),
      );

  Json toJson() => {'input': input, 'output': output, 'cacheRead': cacheRead, 'cacheWrite': cacheWrite, 'cost': cost};
}

/// What runs beside a session on the session model: a subagent, teammate,
/// background shell, task or monitor it started (session.proto Child),
/// running or failed.
class ChildView {
  const ChildView({required this.id, required this.kind, required this.title, this.detail = '', this.model = '', required this.status, this.stopReason = 0, this.canStop = false, this.startedAt = 0, this.endedAt = 0, this.canMessage = false, this.hasEntries = false, this.cost, this.toolUses, this.handle = '', this.error = '', this.task = '', this.resultEntry = ''});

  final String id;
  // 1 a subagent, 2 a teammate, 3 a background shell, 4 a background task, 5 a monitor.
  final int kind;
  final String title;
  final String detail;
  final String model;
  // session.proto State: 1 idle, 2 working, 3 waiting, 4 compacting, 5 starting.
  final int status;
  // When idle: 1 ended, 2 stopped, 3 failed, 4 a limit stopped it.
  final int stopReason;
  final bool canStop;
  // When it started, in ms; 0 when not known.
  final int startedAt;
  // When it ended, in ms; 0 while it runs.
  final int endedAt;
  // Whether it takes a message (ChildCommand change 2): while it runs,
  // read after its current step.
  final bool canMessage;
  // Whether its own log (its conversation) is carried: it opens as a chat
  // (ModelLink.expand, conversation(s, id)).
  final bool hasEntries;
  // What it has cost, in dollars, when known.
  final double? cost;
  // Its tools called so far.
  final int? toolUses;
  // What it is addressed by ("scout" for "@scout"); '' when none.
  final String handle;
  // Why it failed, or stopped.
  final String error;
  // The task it was given: its log's first entry (a user entry from 4).
  final String task;
  // The entry of its log whose reply went back to the session; '' when none.
  final String resultEntry;

  /// Under way: working, waiting, compacting or starting.
  bool get running => status >= 2 && status <= 5;
  bool get failed => status == 1 && stopReason == 3;
  bool get stopped => status == 1 && stopReason == 2;

  factory ChildView.fromJson(Json j) => ChildView(
        id: j['id'] as String,
        kind: _int(j['kind']) ?? 0,
        title: j['title'] as String? ?? '',
        detail: j['detail'] as String? ?? '',
        model: j['model'] as String? ?? '',
        status: _int(j['status']) ?? 0,
        stopReason: _int(j['stopReason']) ?? 0,
        canStop: j['canStop'] as bool? ?? false,
        startedAt: _int(j['startedAt']) ?? 0,
        endedAt: _int(j['endedAt']) ?? 0,
        canMessage: j['canMessage'] as bool? ?? false,
        hasEntries: j['hasEntries'] as bool? ?? false,
        cost: (j['cost'] as num?)?.toDouble(),
        toolUses: _int(j['toolUses']),
        handle: j['handle'] as String? ?? '',
        error: j['error'] as String? ?? '',
        task: j['task'] as String? ?? '',
        resultEntry: j['resultEntry'] as String? ?? '',
      );

  Json toJson() => {'id': id, 'kind': kind, 'title': title, 'detail': detail, 'model': model, 'status': status, 'stopReason': stopReason, 'canStop': canStop, if (startedAt > 0) 'startedAt': startedAt, if (endedAt > 0) 'endedAt': endedAt, if (canMessage) 'canMessage': true, if (hasEntries) 'hasEntries': true, 'cost': ?cost, 'toolUses': ?toolUses, if (handle.isNotEmpty) 'handle': handle, if (error.isNotEmpty) 'error': error, if (task.isNotEmpty) 'task': task, if (resultEntry.isNotEmpty) 'resultEntry': resultEntry};
}

class ChatView {
  const ChatView({required this.items, required this.truncated, required this.loading, this.ui, this.children = const []});

  final List<ChatItem> items;
  // What runs beside the session (the session model's), running or failed.
  final List<ChildView> children;
  // Older items were dropped.
  final bool truncated;
  // Its history is being fetched.
  final bool loading;
  // Other extensions' widgets and status texts; null for none.
  final ExtensionUiView? ui;

  ChatView copyWith({List<ChatItem>? items, bool? truncated, bool? loading}) =>
      ChatView(items: items ?? this.items, truncated: truncated ?? this.truncated, loading: loading ?? this.loading, ui: ui, children: children);

  ChatView withUi(ExtensionUiView? ui) => ChatView(items: items, truncated: truncated, loading: loading, ui: ui == null || ui.isEmpty ? null : ui, children: children);

  factory ChatView.fromJson(Json j) => ChatView(
        items: _list(j['items'], ChatItem.fromJson)!,
        truncated: j['truncated'] as bool,
        loading: j['loading'] as bool,
        ui: j['ui'] == null ? null : ExtensionUiView.fromJson(j['ui'] as Json),
        children: _list(j['children'], ChildView.fromJson) ?? const [],
      );

  Json toJson() => _json({'items': items.map((i) => i.toJson()).toList(), 'truncated': truncated, 'loading': loading, 'ui': ui?.toJson(), if (children.isNotEmpty) 'children': children.map((c) => c.toJson()).toList()});
}

class RelayView {
  const RelayView({required this.state, this.reason});

  // "connecting", "ready", "offline", "refused" or "stopped".
  final String state;
  final String? reason;

  factory RelayView.fromJson(Json j) => RelayView(state: j['state'] as String, reason: j['reason'] as String?);

  Json toJson() => _json({'state': state, 'reason': reason});
}

// A device registered with the relay: a host, or a client.
class DeviceView {
  const DeviceView({required this.key, required this.role, required this.label, required this.addedAt, required this.online, required this.self, required this.push});

  // Its public key, as the relay shows it (base64url).
  final String key;
  // "host" or "client".
  final String role;
  final String label;
  final int addedAt;
  final bool online;
  // This client's own.
  final bool self;
  // A client the relay wakes through the push gateway (RegisterPush).
  final bool push;

  factory DeviceView.fromJson(Json j) => DeviceView(
        key: j['key'] as String,
        role: j['role'] as String,
        label: j['label'] as String,
        addedAt: _int(j['addedAt'])!,
        online: j['online'] as bool,
        self: j['self'] as bool,
        push: j['push'] as bool,
      );

  Json toJson() => {'key': key, 'role': role, 'label': label, 'addedAt': addedAt, 'online': online, 'self': self, 'push': push};
}

// A host asking the relay to register its key, waiting for approval.
class PendingHostView {
  const PendingHostView({required this.key, required this.label, required this.software, required this.remote, required this.firstSeen});

  final String key;
  final String label;
  final String software;
  final String remote;
  final int firstSeen;

  factory PendingHostView.fromJson(Json j) => PendingHostView(
        key: j['key'] as String,
        label: j['label'] as String,
        software: j['software'] as String,
        remote: j['remote'] as String,
        firstSeen: _int(j['firstSeen'])!,
      );

  Json toJson() => {'key': key, 'label': label, 'software': software, 'remote': remote, 'firstSeen': firstSeen};
}

// A change, in the order it happened. Each kind's JSON has its "type".
sealed class ViewEvent {
  const ViewEvent();

  static ViewEvent fromJson(Json j) => switch (j['type']) {
        'relay' => RelayChanged(RelayView.fromJson(j['relay'] as Json)),
        'pendingHosts' => PendingHostsChanged(_list(j['hosts'], PendingHostView.fromJson)!),
        'devices' => DevicesChanged(_list(j['devices'], DeviceView.fromJson)!),
        'session' => SessionChanged(SessionView.fromJson(j['session'] as Json)),
        'sessionGone' => SessionGone(j['id'] as String),
        'chatReset' => ChatReset(j['id'] as String, ChatView.fromJson(j['chat'] as Json)),
        'chatItem' => ChatItemChanged(j['id'] as String, ChatItem.fromJson(j['item'] as Json)),
        'chatDelta' => ChatDelta(
            id: j['id'] as String,
            itemId: j['itemId'] as String,
            turnId: j['turnId'] as String,
            at: _int(j['at'])!,
            block: _int(j['block'])!,
            kind: j['kind'] as String,
            text: j['text'] as String,
          ),
        'toolProgress' => ToolProgressChanged(id: j['id'] as String, itemId: j['itemId'] as String, text: j['text'] as String),
        'extensionUi' => ExtensionUiChanged(j['id'] as String, ExtensionUiView.fromJson(j['ui'] as Json)),
        'pendingLaunches' => PendingLaunchesChanged(j['host'] as String),
        _ => throw FormatException('unknown event type ${j['type']}'),
      };

  Json toJson();
}

class RelayChanged extends ViewEvent {
  const RelayChanged(this.relay);
  final RelayView relay;
  @override
  Json toJson() => {'type': 'relay', 'relay': relay.toJson()};
}

// The hosts awaiting approval, all of them, oldest first.
class PendingHostsChanged extends ViewEvent {
  const PendingHostsChanged(this.hosts);
  final List<PendingHostView> hosts;
  @override
  Json toJson() => {'type': 'pendingHosts', 'hosts': hosts.map((h) => h.toJson()).toList()};
}

class DevicesChanged extends ViewEvent {
  const DevicesChanged(this.devices);
  final List<DeviceView> devices;
  @override
  Json toJson() => {'type': 'devices', 'devices': devices.map((d) => d.toJson()).toList()};
}

// A session appeared or changed; replaces what was known of it.
class SessionChanged extends ViewEvent {
  const SessionChanged(this.session);
  final SessionView session;
  @override
  Json toJson() => {'type': 'session', 'session': session.toJson()};
}

// A computer's launches waiting at startup changed (Client.pendingLaunches).
class PendingLaunchesChanged extends ViewEvent {
  const PendingLaunchesChanged(this.host);
  // The computer's key, in hex.
  final String host;
  @override
  Json toJson() => {'type': 'pendingLaunches', 'host': host};
}

class SessionGone extends ViewEvent {
  const SessionGone(this.id);
  final String id;
  @override
  Json toJson() => {'type': 'sessionGone', 'id': id};
}

// The chat is replaced: from history, or emptied for a new session.
class ChatReset extends ViewEvent {
  const ChatReset(this.id, this.chat);
  final String id;
  final ChatView chat;
  @override
  Json toJson() => {'type': 'chatReset', 'id': id, 'chat': chat.toJson()};
}

// An item appeared or changed; replaces any with the same ID.
class ChatItemChanged extends ViewEvent {
  const ChatItemChanged(this.id, this.item);
  final String id;
  final ChatItem item;
  @override
  Json toJson() => {'type': 'chatItem', 'id': id, 'item': item.toJson()};
}

// Text appended to a block of an assistant item still being written, which
// is created if it is not there yet.
class ChatDelta extends ViewEvent {
  const ChatDelta({required this.id, required this.itemId, required this.turnId, required this.at, required this.block, required this.kind, required this.text});
  final String id;
  final String itemId;
  final String turnId;
  final int at;
  final int block;
  // "text" or "thinking".
  final String kind;
  final String text;
  @override
  Json toJson() => {'type': 'chatDelta', 'id': id, 'itemId': itemId, 'turnId': turnId, 'at': at, 'block': block, 'kind': kind, 'text': text};
}

// A running tool's output so far, replacing its earlier progress.
class ToolProgressChanged extends ViewEvent {
  const ToolProgressChanged({required this.id, required this.itemId, required this.text});
  final String id;
  final String itemId;
  final String text;
  @override
  Json toJson() => {'type': 'toolProgress', 'id': id, 'itemId': itemId, 'text': text};
}

// Other extensions' widgets and status texts, the whole of them now.
class ExtensionUiChanged extends ViewEvent {
  const ExtensionUiChanged(this.id, this.ui);
  final String id;
  final ExtensionUiView ui;
  @override
  Json toJson() => {'type': 'extensionUi', 'id': id, 'ui': ui.toJson()};
}

class Snapshot {
  const Snapshot({required this.relay, required this.sessions, required this.pendingHosts, required this.devices});

  final RelayView relay;
  final List<SessionView> sessions;
  final List<PendingHostView> pendingHosts;
  final List<DeviceView> devices;

  Json toJson() => {
        'relay': relay.toJson(),
        'sessions': sessions.map((s) => s.toJson()).toList(),
        'pendingHosts': pendingHosts.map((h) => h.toJson()).toList(),
        'devices': devices.map((d) => d.toJson()).toList(),
      };
}

// The most items a chat keeps; older ones are dropped, as a history fetch
// drops them, so a session that runs for days does not grow without end.
const chatLimit = 1000;

ChatView _capped(ChatView chat, List<ChatItem> items) {
  if (items.length <= chatLimit) return chat.copyWith(items: items);
  return chat.copyWith(items: items.sublist(items.length - chatLimit), truncated: true);
}

// Applies an event to a chat.
ChatView applyToChat(ChatView chat, ViewEvent e) {
  switch (e) {
    case ChatReset(:final chat):
      return chat;
    case ChatItemChanged(:final item):
      final i = chat.items.indexWhere((x) => x.id == item.id);
      return _capped(chat, i < 0 ? [...chat.items, item] : [for (final (j, x) in chat.items.indexed) j == i ? item : x]);
    case ChatDelta():
      final i = chat.items.indexWhere((x) => x.id == e.itemId);
      final old = i >= 0 ? chat.items[i] : null;
      final base = old is AssistantItem ? old : AssistantItem(id: e.itemId, turnId: e.turnId, at: e.at, blocks: const [], streaming: true);
      final blocks = [...base.blocks];
      while (blocks.length <= e.block) {
        blocks.add(Block(kind: e.kind, text: ''));
      }
      blocks[e.block] = Block(kind: e.kind, text: blocks[e.block].text + e.text);
      final item = base.copyWith(blocks: blocks, streaming: true);
      return _capped(chat, i < 0 ? [...chat.items, item] : [for (final (j, x) in chat.items.indexed) j == i ? item : x]);
    case ExtensionUiChanged(:final ui):
      return chat.withUi(ui);
    case ToolProgressChanged():
      return chat.copyWith(items: [for (final x in chat.items) x.id == e.itemId && x is ToolItem ? x.withProgress(e.text) : x]);
    default:
      return chat;
  }
}

const _lastChars = 160;
final _lineMark = RegExp(r'^\s*(#+|>|[-*]|\d+\.)\s+');
final _inlineMark = RegExp(r'\*\*|__|`');

// The latest message in a chat, the user's or a finished reply, as the
// session list shows it: its first line with text in it, without
// markdown's commonest marks, cut short.
LastView? lastOf(List<ChatItem> items) {
  for (var i = items.length - 1; i >= 0; i--) {
    final x = items[i];
    String? text;
    if (x is UserItem) {
      // A message of images or files alone says so.
      text = x.text.trim().isNotEmpty
          ? x.text
          : x.images.isNotEmpty
              ? x.images.length > 1
                  ? '${x.images.length} images'
                  : 'An image'
              : x.attachments.isNotEmpty
                  ? x.attachments.length > 1
                      ? '${x.attachments.length} files'
                      : x.attachments.single.name
                  : x.text;
    } else if (x is AssistantItem && !x.streaming) {
      final texts = x.blocks.where((b) => b.kind == 'text' && b.text.trim().isNotEmpty);
      text = texts.isNotEmpty
          ? texts.last.text
          : x.stop == 'error'
              ? '⚠ ${(x.error ?? '').isNotEmpty ? x.error : 'the model failed'}'
              : x.stop == 'aborted'
                  ? 'Stopped.'
                  : null;
    }
    if (text == null) continue;
    final line = text
        .split('\n')
        .firstWhere((l) => l.trim().isNotEmpty, orElse: () => '')
        .replaceFirst(_lineMark, '')
        .replaceAll(_inlineMark, '')
        .trim();
    return LastView(
      who: x is UserItem ? 'user' : 'assistant',
      text: line.length > _lastChars ? '${line.substring(0, _lastChars - 1)}…' : line,
      at: x.at,
    );
  }
  return null;
}
