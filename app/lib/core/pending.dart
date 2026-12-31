// Messages sent from this client that pi has not yet shown in the chat. A
// port of web/core/pending.ts; images are the app's own kind (I).
import 'attachments.dart';
import 'view.dart';

class Pending<I> {
  const Pending({
    required this.key,
    required this.requestId,
    required this.text,
    this.images,
    this.files,
    this.fileIds,
    this.uploads,
    this.upload,
    this.delivery,
    required this.state,
    this.error,
    required this.before,
  });

  final int key;
  // Made when it is first sent and sent again with a retry; pi's copy
  // carries it.
  final String requestId;
  final String text;
  final List<I>? images;
  // Sent with it, kept to send it again.
  final List<OutgoingFile>? files;
  // Their ids, the same in a retry.
  final List<String>? fileIds;
  // How far each file has gone, in order: its name, the bytes the
  // computer has taken, and its size.
  final List<({String name, int sent, int total})>? uploads;
  // Where its files are: "sending", "paused" (to carry on by itself once
  // the computer can be reached), "failed" (why in error) or "sent".
  final String? upload;

  // The bytes of its files taken, and theirs together.
  int get sent => (uploads ?? const []).fold(0, (n, u) => n + u.sent);
  int get total => (uploads ?? const []).fold(0, (n, u) => n + u.total);
  // "steer" or "followUp".
  final String? delivery;
  // "sending": not yet answered. "sent": pi took it, to run now.
  // "queued": pi took it, to send to the model later. "unconfirmed": no
  // answer came (the connection went, or the wait ran out), so pi may have
  // it: its copy still settles it, and a retry, under the same request ID,
  // runs it at most once. "failed": refused, or it never left. "lost": pi
  // had it, then went idle without sending it.
  final String state;
  final String? error;
  // The user messages in the chat when it was sent.
  final Set<String> before;

  Pending<I> copyWith({String? state, String? error, List<({String name, int sent, int total})>? uploads, String? upload}) => Pending(
        key: key, requestId: requestId, text: text, images: images, files: files, fileIds: fileIds,
        uploads: uploads ?? this.uploads, upload: upload ?? this.upload, delivery: delivery,
        state: state ?? this.state, error: error ?? this.error, before: before,
      );
}

Set<String> userIds(List<ChatItem> items) => {for (final x in items) if (x is UserItem) x.id};

// Drops the pending messages that pi's user messages now show, each
// claiming one: the one with its request ID, else, for a copy without one,
// the same text, then one it starts with. Returns the same list when
// nothing goes.
List<Pending<I>> settle<I>(List<Pending<I>> pending, List<ChatItem> items) {
  final claimed = <String>{};
  final gone = <int>{};
  for (final how in const ['id', 'text', 'prefix']) {
    for (final p in pending) {
      if (gone.contains(p.key) || p.state == 'failed') continue;
      final echo = items.whereType<UserItem>().where((x) =>
          !p.before.contains(x.id) &&
          !claimed.contains(x.id) &&
          (how == 'id'
              ? x.requestId == p.requestId
              : x.requestId == null && (how == 'text' ? x.text == p.text : p.text.isNotEmpty && x.text.startsWith(p.text))));
      if (echo.isEmpty) continue;
      claimed.add(echo.first.id);
      gone.add(p.key);
    }
  }
  return gone.isEmpty ? pending : pending.where((p) => !gone.contains(p.key)).toList();
}

// The answers a client makes itself when none came: the relay connection
// went with the request in flight, the connection to the computer went
// before it answered, or the wait ran out. The message may have arrived.
const relayLost = 'lost the connection to the relay';
const computerDropped = 'the connection to the computer dropped before it answered';

// Whether a failed request's answer says only that none came (by its code,
// ErrorCode's name without its prefix, and message), so the session may
// have it: unconfirmed, not refused. Any other failure is the session's
// refusal, or a request that never left.
bool unanswered(String code, String message) =>
    code == 'TIMEOUT' || (code == 'SESSION_GONE' && (message == relayLost || message == computerDropped));

// pi's answer to a sent message: refused, or no answer at all (unsure:
// unconfirmed, never "not sent"). A "/" command gets no copy in the chat;
// anything else waits for its copy.
Pending<I>? answered<I>(Pending<I> p, bool ok, [String? error, bool unsure = false]) {
  if (!ok) return p.copyWith(state: unsure ? 'unconfirmed' : 'failed', error: error);
  // A message with files is never run as a command.
  if (p.text.startsWith('/') && (p.files ?? const []).isEmpty) return null;
  return p.copyWith(state: p.delivery != null ? 'queued' : 'sent');
}

// Whether the end of the chat should say that pi is working: nothing there
// is moving already, a reply being written or a tool of the current turn
// running.
bool quiet(List<ChatItem> items) {
  if (items.isEmpty) return true;
  final last = items.last;
  if (last is AssistantItem && last.streaming) return false;
  for (var i = items.length - 1; i >= 0 && items[i].turnId == last.turnId; i--) {
    final x = items[i];
    if (x is ToolItem && x.result == null) return false;
  }
  return true;
}
