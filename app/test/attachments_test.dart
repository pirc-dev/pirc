// Files sent with a message: their chunks, in order and paced, then the
// Prompt naming them; refused where the session does not take them.
import 'dart:async';
import 'dart:typed_data';

import 'package:fixnum/fixnum.dart';
import 'package:flutter/widgets.dart' show FileImage, MemoryImage, SizedBox;
import 'package:flutter_test/flutter_test.dart';
import 'package:pirc/ui/chat_screen.dart';
import 'package:pirc/ui/sessions_screen.dart';
import 'package:pirc/app/model.dart';
import 'package:pirc/core/attachments.dart';
import 'package:pirc/core/client.dart' show endGraceMs, relayLost;
import 'package:pirc/core/protocol.dart';
import 'package:pirc/core/view.dart';
import 'package:pirc/ui/files.dart';
import 'package:pirc/ui/images.dart' show videoName;

import 'screens_test.dart' as screens show frame, phone;

final hostKey = List<int>.filled(32, 1);
final ref = SessionRef(hostKey: hostKey, sessionId: 's-1', instanceId: 'i1');

// A model with one session that lists requests, its frames kept in sent;
// backlog as the connection's.
(PircModel, List<SessionMessage>) model(List<String> requests, {int Function(SessionRef)? backlog}) {
  final sent = <SessionMessage>[];
  var n = 0;
  final m = PircModel(
    send: (f) {
      if (f.hasRouted()) sent.add(SessionMessage.fromBuffer(f.routed.payload));
      return true;
    },
    newId: () => 'id-${++n}',
    backlog: backlog,
  );
  m.client.onState(const RelayView(state: 'ready'));
  m.client.onFrame(Frame(sessionList: SessionList(sessions: [
    SessionEntry(session: ref, hostLabel: 'laptop', payload: SessionAnnouncement(cwd: '/src', requests: requests).writeToBuffer()),
  ])));
  // Its history asked for: none yet.
  final asked = sent.where((s) => s.hasHistoryRequest()).single.historyRequest.requestId;
  m.client.onFrame(Frame(routed: Routed(session: ref, payload: SessionMessage(history: History(requestId: asked, seq: Int64(1))).writeToBuffer())));
  sent.clear();
  return (m, sent);
}

String idOf(PircModel m) => m.sessions.single.id;

void answer(PircModel m, String requestId) =>
    m.client.onFrame(Frame(routed: Routed(session: ref, payload: SessionMessage(accepted: Accepted(requestId: requestId)).writeToBuffer())));

Uint8List bytes(int n) => Uint8List.fromList([for (var i = 0; i < n; i++) i & 0xff]);

void main() {
  test('a file in 512 KiB chunks from offset 0, then the Prompt naming it', () async {
    final (m, sent) = model(['prompt', 'attachment_chunk', 'history_request']);
    final data = bytes(chunkBytes * 2 + 100);
    final done = m.prompt(idOf(m), '', files: [OutgoingFile(name: 'notes.pdf', mimeType: 'application/pdf', data: data), OutgoingFile(name: 'empty.txt', mimeType: 'text/plain', data: Uint8List(0))]);
    await pumpEventQueue();
    final chunks = sent.where((s) => s.hasAttachmentChunk()).map((s) => s.attachmentChunk).toList();
    final p = sent.last.prompt;
    final (a, b) = (p.attachments[0].id, p.attachments[1].id);
    expect(a == b, isFalse);
    expect([for (final c in chunks) (c.id, c.offset.toInt(), c.data.length)], [
      (a, 0, chunkBytes),
      (a, chunkBytes, chunkBytes),
      (a, 2 * chunkBytes, 100),
      (b, 0, 0),
    ]);
    expect(chunks.expand((c) => c.data).take(data.length).toList(), data, reason: 'the bytes as they were');
    expect([for (final x in p.attachments) (x.name, x.mimeType, x.size)], [
      ('notes.pdf', 'application/pdf', Int64(data.length)),
      ('empty.txt', 'text/plain', Int64(0)),
    ]);
    expect(p.text, '');
    answer(m, p.requestId);
    expect((await done).ok, isTrue);
    expect(m.pending(idOf(m)).single.state, 'sent', reason: 'shown until pi\'s copy comes');
  });

  test('a session that does not list attachment_chunk: refused here, nothing sent', () async {
    final (m, sent) = model(['prompt', 'history_request']);
    final o = await m.prompt(idOf(m), 'see this', files: [OutgoingFile(name: 'a.txt', mimeType: 'text/plain', data: bytes(10))]);
    expect((o.ok, o.message), (false, "this session's extension does not take files; update it"));
    expect(sent, isEmpty);
    expect(m.pending(idOf(m)).single.state, 'failed');
    expect(m.pending(idOf(m)).single.files!.single.name, 'a.txt', reason: 'kept, to send again');
  });

  test('chunks wait while the connection holds back more than backlogMax', () async {
    var held = backlogMax + 1;
    final (m, sent) = model(['prompt', 'attachment_chunk', 'history_request'], backlog: (_) => held);
    final done = m.prompt(idOf(m), 'two', files: [OutgoingFile(name: 'a.bin', mimeType: 'application/octet-stream', data: bytes(10))]);
    await Future<void>.delayed(const Duration(milliseconds: 120));
    expect(sent, isEmpty);
    held = 0;
    await Future<void>.delayed(const Duration(milliseconds: 120));
    expect(sent.map((s) => s.whichBody()), [SessionMessage_Body.attachmentChunk, SessionMessage_Body.prompt]);
    answer(m, sent.last.prompt.requestId);
    expect((await done).ok, isTrue);
  });

  test('a message sent while files upload waits for their Prompt; a second message of files waits too', () async {
    var held = backlogMax + 1;
    final (m, sent) = model(['prompt', 'attachment_chunk', 'history_request'], backlog: (_) => held);
    final id = idOf(m);
    final a = m.prompt(id, 'A', files: [OutgoingFile(name: 'a.bin', mimeType: 'application/octet-stream', data: bytes(10))]);
    final b = m.prompt(id, 'B');
    final c = m.prompt(id, 'C', files: [OutgoingFile(name: 'c.bin', mimeType: 'application/octet-stream', data: bytes(10))]);
    await Future<void>.delayed(const Duration(milliseconds: 120));
    expect(sent, isEmpty, reason: 'B waits behind A\'s files');
    held = 0;
    await Future<void>.delayed(const Duration(milliseconds: 200));
    expect([for (final x in sent) x.hasPrompt() ? x.prompt.text : 'chunk'], ['chunk', 'A', 'B', 'chunk', 'C']);
    for (final x in sent.where((x) => x.hasPrompt())) {
      answer(m, x.prompt.requestId);
    }
    expect([for (final o in await Future.wait([a, b, c])) o.ok], [true, true, true]);
  });

  test('files over the cap together are refused before any chunk goes', () async {
    final (m, sent) = model(['prompt', 'attachment_chunk', 'history_request']);
    final o = await m.prompt(idOf(m), 'big', files: [
      OutgoingFile(name: 'a', mimeType: 'application/octet-stream', data: Uint8List(6000000)),
      OutgoingFile(name: 'b', mimeType: 'application/octet-stream', data: Uint8List(6000000)),
    ]);
    expect((o.ok, o.message), (false, "The files come to 12 MB. A message's files go up to 10 MB."));
    expect(sent, isEmpty);
    expect(fitTogether(m.pending(idOf(m)).single.files!, max: chunkedAttachmentsMax).length, 1, reason: 'Edit puts back what fits');
  });

  test('a retry sends the chunks again from offset 0', () async {
    final (m, sent) = model(['prompt', 'attachment_chunk', 'history_request']);
    final id = idOf(m);
    final first = m.prompt(id, '/look', files: [OutgoingFile(name: 'a.txt', mimeType: 'text/plain', data: bytes(10))]);
    await pumpEventQueue();
    final firstId = sent.first.attachmentChunk.id;
    m.client.onFrame(Frame(routed: Routed(session: ref, payload: SessionMessage(error: Error(requestId: sent.last.prompt.requestId, code: ErrorCode.ERROR_CODE_INVALID, message: 'a.txt is short')).writeToBuffer())));
    expect((await first).message, 'a.txt is short');
    sent.clear();
    final again = m.retry(id, m.pending(id).single);
    await pumpEventQueue();
    expect([for (final s in sent.where((s) => s.hasAttachmentChunk())) s.attachmentChunk.offset.toInt()], [0]);
    expect(sent.firstWhere((s) => s.hasAttachmentChunk()).attachmentChunk.id, firstId, reason: 'the same upload, started afresh');
    answer(m, sent.last.prompt.requestId);
    expect((await again).ok, isTrue);
    expect(m.pending(id).single.state, 'sent', reason: 'with files, "/" is no command: its copy comes');
  });

  test('history: the files by name, type and size; a message of files alone named so', () async {
    final (m, _) = model(['prompt', 'attachment_chunk', 'history_request']);
    await pumpEventQueue();
    final h = SessionMessage(event: SessionEvent(seq: Int64(2), item: ConversationItem(entryId: 'e1', turnId: 't', userMessage: UserMessage(attachments: [Attachment(name: 'notes.pdf', mimeType: 'application/pdf', size: Int64(2048))]))));
    m.client.onFrame(Frame(routed: Routed(session: ref, payload: h.writeToBuffer())));
    final u = m.chat(idOf(m))!.items.whereType<UserItem>().single;
    expect([for (final a in u.attachments) (a.name, a.mimeType, a.size)], [('notes.pdf', 'application/pdf', 2048)]);
    expect(UserItem.fromJson(u.toJson()).attachments.single.name, 'notes.pdf');
    expect(lastOf([u])?.text, 'notes.pdf');
    final plain = UserItem(id: 'u', turnId: 't', at: 0, text: 'hi', images: const []);
    expect(plain.toJson().containsKey('attachments'), isFalse, reason: 'left out when none, as the web has it');
  });

  test("a tool's images come into its result, kept by key; a placeholder has none", () async {
    final (m, _) = model(['prompt', 'history_request']);
    await pumpEventQueue();
    void ev(int seq, ConversationItem item) =>
        m.client.onFrame(Frame(routed: Routed(session: ref, payload: SessionMessage(event: SessionEvent(seq: Int64(seq), item: item)).writeToBuffer())));
    ev(2, ConversationItem(turnId: 't', toolCall: ToolCall(toolCallId: 'c1', toolName: 'read', argumentsJson: '{}')));
    ev(3, ConversationItem(turnId: 't', toolResult: ToolResult(toolCallId: 'c1', text: 'Read image', images: [Image(mimeType: 'image/png', data: [1, 2, 3]), Image(mimeType: 'image/jpeg')])));
    final r = m.chat(idOf(m))!.items.whereType<ToolItem>().single.result!;
    expect([for (final i in r.images) (i.mimeType, i.key != null)], [('image/png', true), ('image/jpeg', false)]);
    expect(m.client.image(r.images.first.key!)!.data, [1, 2, 3]);
    expect(ToolResultView.fromJson(r.toJson()).images.length, 2);
    expect(const ToolResultView(text: '', isError: false).toJson().containsKey('images'), isFalse);
  });

  test('picked files kept while they fit in what is left; the others said', () {
    final r = fitFiles([
      {'name': 'a.txt', 'mimeType': 'text/plain', 'size': 6, 'data': bytes(6)},
      {'name': 'big.mov', 'mimeType': 'video/quicktime', 'size': 50 << 20},
      {'name': 'b.txt', 'size': 5, 'data': bytes(5)},
    ], 10);
    expect([for (final f in r.files) (f.name, f.mimeType, f.size)], [('a.txt', 'text/plain', 6)]);
    expect(r.problem, "2 files are too large. A message's files go up to 512 MB.");
    expect(sizeText(820), '820 bytes');
    expect(sizeText(14 * 1000), '14 KB');
    expect(sizeText(3200 * 1000), '3.2 MB');
    expect(sizeText(3100 * 1000 * 1000), '3.1 GB');
    expect(sizeText(attachmentsMax), '512 MB');
  });

  test("a video from the photos named by when it was picked, not the picker's copy; its type kept, several numbered", () {
    final at = DateTime(2026, 12, 29, 14, 2);
    expect(videoName('image_picker_4ACE0B1C.MOV', at), 'video-2026-12-29-1402.mov');
    expect(videoName('25.mp4', at, 2), 'video-2026-12-29-1402-2.mp4');
    expect(videoName('25', at), 'video-2026-12-29-1402.mp4');
  });

  group('to a v2 computer', () {
    // A session whose chat its v2 link gives: its files go as the link's
    // uploads (hosted/model_requests.dart), which this test plays.
    (PircModel, List<SessionMessage>) v2() {
      final (m, sent) = model(['prompt', 'attachment_chunk', 'history_request']);
      m.client.modelChat(ref, const ChatView(items: [], truncated: false, loading: false));
      return (m, sent);
    }

    OutgoingFile big(String name, int size, List<(int, int)> reads) => OutgoingFile(
          name: name,
          mimeType: 'video/quicktime',
          size: size,
          read: (offset, length) async {
            reads.add((offset, length));
            return Uint8List(length);
          },
        );

    test('no chunks: the Prompt names its files, which wait for the link by their IDs; progress told as parts are taken; sent, they are let go', () async {
      final (m, sent) = v2();
      final id = idOf(m);
      final reads = <(int, int)>[];
      final f = big('clip.mov', 300 << 20, reads);
      final done = m.prompt(id, 'look', files: [f]);
      await pumpEventQueue();
      expect(sent.map((s) => s.whichBody()), [SessionMessage_Body.prompt]);
      final a = sent.single.prompt.attachments.single;
      expect((a.name, a.size.toInt()), ('clip.mov', 300 << 20));
      final u = uploads[a.id]!;
      expect(identical(u.file, f), isTrue);
      expect(reads, isEmpty, reason: 'read as the link sends, not before');
      expect((m.pending(id).single.upload, m.pending(id).single.sent, m.pending(id).single.total), ('sending', 0, 300 << 20));
      u.acked = 100 << 20;
      u.onPart!();
      expect(m.pending(id).single.sent, 100 << 20);
      u.acked = f.size;
      u.complete = true;
      answer(m, sent.single.prompt.requestId);
      expect((await done).ok, isTrue);
      expect((m.pending(id).single.upload, m.pending(id).single.sent), ('sent', 300 << 20));
      expect(uploads[a.id], isNull);
    });

    test('over 512 MB together: refused, as the person reads it; nothing sent', () async {
      final (m, sent) = v2();
      final o = await m.prompt(idOf(m), '', files: [big('ubuntu.iso', 3100 * 1000 * 1000, [])]);
      expect(o.message, "ubuntu.iso is 3.1 GB. A message's files go up to 512 MB.");
      expect(sent, isEmpty);
    });

    test('the connection gone while its files go: paused, not failed; tried again by itself, carrying on under the same IDs', () async {
      final (m, sent) = v2();
      final id = idOf(m);
      final done = m.prompt(id, 'clip', files: [big('clip.mov', 10 << 20, [])]);
      await pumpEventQueue();
      final first = sent.single.prompt;
      final u = uploads[first.attachments.single.id]!;
      u.acked = 4 << 20;
      u.cut = true;
      m.client.onFrame(Frame(routed: Routed(session: ref, payload: SessionMessage(error: Error(requestId: first.requestId, code: ErrorCode.ERROR_CODE_SESSION_GONE, message: 'the connection to the computer dropped before it answered')).writeToBuffer())));
      await done;
      final p = m.pending(id).single;
      expect((p.state, p.upload, p.sent), ('sending', 'paused', 4 << 20));
      sent.clear();
      m.resumeUploads();
      await pumpEventQueue();
      final again = sent.single.prompt;
      expect(again.attachments.single.id, first.attachments.single.id, reason: 'the same upload, to carry on from what was taken');
      expect(identical(uploads[again.attachments.single.id], u), isTrue);
      expect((u.acked, u.cut, m.pending(id).single.upload), (4 << 20, false, 'sending'));
    });

    test('the relay connection gone while its files go (the app away): paused, not failed', () async {
      final (m, sent) = v2();
      final id = idOf(m);
      final done = m.prompt(id, 'clip', files: [big('clip.mov', 10 << 20, [])]);
      await pumpEventQueue();
      uploads[sent.single.prompt.attachments.single.id]!.acked = 4 << 20;
      m.client.onFrame(Frame(routed: Routed(session: ref, payload: SessionMessage(error: Error(requestId: sent.single.prompt.requestId, code: ErrorCode.ERROR_CODE_SESSION_GONE, message: relayLost)).writeToBuffer())));
      await done;
      final p = m.pending(id).single;
      expect((p.state, p.upload, p.sent), ('sending', 'paused', 4 << 20));
    });

    test("a message whose answer never came (the relay connection gone): unconfirmed, never \"Not sent\"; its retry under the same request ID", () async {
      final (m, sent) = v2();
      final id = idOf(m);
      final done = m.prompt(id, 'hello');
      await pumpEventQueue();
      final first = sent.single.prompt;
      m.client.onFrame(Frame(routed: Routed(session: ref, payload: SessionMessage(error: Error(requestId: first.requestId, code: ErrorCode.ERROR_CODE_SESSION_GONE, message: relayLost)).writeToBuffer())));
      await done;
      expect(m.pending(id).single.state, 'unconfirmed');
      sent.clear();
      unawaited(m.retry(id, m.pending(id).single));
      await pumpEventQueue();
      expect(sent.single.prompt.requestId, first.requestId, reason: 'the agent runs it at most once');
    });

    test('an unconfirmed message outlives its session leaving the list a while (a relay back before the computer), as on the web', () async {
      final (m, sent) = v2();
      final id = idOf(m);
      final done = m.prompt(id, 'hello');
      await pumpEventQueue();
      final first = sent.single.prompt;
      m.client.onFrame(Frame(routed: Routed(session: ref, payload: SessionMessage(error: Error(requestId: first.requestId, code: ErrorCode.ERROR_CODE_SESSION_GONE, message: relayLost)).writeToBuffer())));
      await done;
      // The relay's list, before the computer is back: the session ends.
      m.client.onFrame(Frame(sessionList: SessionList()));
      await Future<void>.delayed(const Duration(milliseconds: endGraceMs + 200));
      expect(m.sessions, isEmpty);
      // The computer back: the same session, its message still there.
      m.client.onFrame(Frame(sessionUpdated: SessionUpdated(entry: SessionEntry(session: ref, hostLabel: 'laptop', payload: SessionAnnouncement(cwd: '/src', requests: ['prompt', 'attachment_chunk', 'history_request']).writeToBuffer()))));
      expect(idOf(m), id);
      expect(m.pending(id).single.state, 'unconfirmed');
      sent.clear();
      unawaited(m.retry(id, m.pending(id).single));
      await pumpEventQueue();
      expect(sent.where((s) => s.hasPrompt()).single.prompt.requestId, first.requestId);
    });

    test('a refusal that is not the connection fails it, with why', () async {
      final (m, sent) = v2();
      final id = idOf(m);
      final done = m.prompt(id, 'clip', files: [big('clip.mov', 10 << 20, [])]);
      await pumpEventQueue();
      m.client.onFrame(Frame(routed: Routed(session: ref, payload: SessionMessage(error: Error(requestId: sent.single.prompt.requestId, code: ErrorCode.ERROR_CODE_INVALID, message: 'no room on the disk')).writeToBuffer())));
      expect((await done).message, 'no room on the disk');
      expect((m.pending(id).single.state, m.pending(id).single.upload, m.pending(id).single.error), ('failed', 'failed', 'no room on the disk'));
    });

    test('the computer busy with them (another prompt names them): paused, to try again later, even with all taken', () async {
      final (m, sent) = v2();
      final id = idOf(m);
      final done = m.prompt(id, 'clip', files: [big('clip.mov', 10 << 20, [])]);
      await pumpEventQueue();
      final u = uploads[sent.single.prompt.attachments.single.id]!
        ..acked = 10 << 20
        ..complete = true;
      m.client.onFrame(Frame(routed: Routed(session: ref, payload: SessionMessage(error: Error(requestId: sent.single.prompt.requestId, code: ErrorCode.ERROR_CODE_BUSY, message: 'a prompt naming this upload is with the agent')).writeToBuffer())));
      await done;
      expect((m.pending(id).single.upload, u.complete), ('paused', true));
    });

    test('no room on the computer (7): failed, with its words', () async {
      final (m, sent) = v2();
      final id = idOf(m);
      final done = m.prompt(id, 'clip', files: [big('clip.mov', 10 << 20, [])]);
      await pumpEventQueue();
      m.client.onFrame(Frame(routed: Routed(session: ref, payload: SessionMessage(error: Error(requestId: sent.single.prompt.requestId, code: ErrorCode.ERROR_CODE_RATE_LIMITED, message: 'too many uploads held')).writeToBuffer())));
      await done;
      expect((m.pending(id).single.upload, m.pending(id).single.error), ('failed', 'too many uploads held'));
    });

    testWidgets("on their way: in the chat a card with its ✕ and the line under it, on its row Sending and how far; the ✕ stops it", (tester) async {
      await screens.phone(tester);
      final (m, _) = v2();
      final id = idOf(m);
      // Sent outside the test's clock: its waits are the model's own.
      await tester.runAsync(() async {
        unawaited(m.prompt(id, 'clip', files: [big('clip.mov', 10 << 20, [])]));
        await pumpEventQueue();
      });
      expect(m.pending(id).single.upload, 'sending');
      await tester.pumpWidget(screens.frame(SessionsScreen(model: m, open: (_) {}, settings: () {})));
      await tester.pump();
      expect(find.textContaining('Sending clip.mov · ', findRichText: true), findsOneWidget);
      await tester.pumpWidget(screens.frame(ChatScreen(model: m, id: id)));
      await tester.pump();
      expect(find.text('MOV'), findsOneWidget, reason: 'no picture of it: a card');
      expect(find.textContaining('Keep PiRC open'), findsOneWidget);
      final said = tester.ensureSemantics();
      await tester.pump();
      await tester.tap(find.bySemanticsLabel('Stop sending clip.mov'));
      said.dispose();
      await tester.pump();
      expect(m.pending(id), isEmpty);
      await tester.pumpWidget(const SizedBox());
      m.dispose();
    });

    test('stopped by the person: the message goes, its upload told to stop', () async {
      final (m, sent) = v2();
      final id = idOf(m);
      unawaited(m.prompt(id, 'clip', files: [big('clip.mov', 10 << 20, [])]));
      await pumpEventQueue();
      final u = uploads[sent.single.prompt.attachments.single.id]!;
      m.cancelUpload(id, m.pending(id).single.key);
      expect(m.pending(id), isEmpty);
      expect(u.cancelled, isTrue);
      expect(uploads[sent.single.prompt.attachments.single.id], isNull);
    });
  });

  test("a file's chunks read in ranges as they go, never whole", () async {
    final reads = <(int, int)>[];
    final f = OutgoingFile(name: 'a', mimeType: 'x', size: chunkBytes * 2 + 3, read: (o, n) async {
      reads.add((o, n));
      return Uint8List(n);
    });
    final chunks = await chunksOf('f', f).toList();
    expect([for (final c in chunks) (c.offset.toInt(), c.data.length)], [(0, chunkBytes), (chunkBytes, chunkBytes), (2 * chunkBytes, 3)]);
    expect(reads, [(0, chunkBytes), (chunkBytes, chunkBytes), (2 * chunkBytes, 3)]);
  });

  test("a file as the views take it: a video's picture from its preview, a held image's own bytes, else none", () {
    final video = OutgoingFile(name: 'clip.mov', mimeType: 'video/quicktime', size: 9, read: (o, n) async => Uint8List(n), path: '/tmp/x/clip.mov', preview: '/tmp/x/.preview-1.jpg');
    final v = uploadFileOf(video);
    expect((v.name, v.mimeType, v.size), ('clip.mov', 'video/quicktime', 9));
    expect((v.preview as FileImage).file.path, '/tmp/x/.preview-1.jpg');
    expect(uploadFileOf(OutgoingFile(name: 'a.png', mimeType: 'image/png', data: bytes(4))).preview, isA<MemoryImage>());
    expect(uploadFileOf(OutgoingFile(name: 'a.zip', mimeType: 'application/zip', data: bytes(4))).preview, isNull);
    expect(video.withPreview(null).preview, isNull);
  });
}
