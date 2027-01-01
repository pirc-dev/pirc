// PiRC's mobile app (docs/design.md, section 12, step 13).
import 'package:flutter/cupertino.dart';
import 'package:flutter/foundation.dart';
import 'package:flutter/services.dart';

import 'app/app.dart';
import 'app/files.dart';
import 'app/links.dart';
import 'app/notices.dart';
import 'app/store.dart';
import 'hosted/account.dart' show FolderCounter;
import 'keys/key_store.dart';
import 'push/push.dart';
import 'push/wake.dart';

Future<void> main() async {
  WidgetsFlutterBinding.ensureInitialized();
  final files = PrivateFiles();
  addAndroidNotices();
  final id = await const MethodChannel('dev.pirc.app/about').invokeMethod<String>('id');
  if (!pushes(id)) debugPrint('push: none, built as $id, not $appId');
  runApp(PircApp(store: ChannelKeyStore(), prefs: ChannelPrefs(), counter: FolderCounter(files.folder, protect: files.protect), camera: true, push: pushes(id) ? PushPlatform() : null, links: LinkPlatform(), subscription: _subscription(), cache: await keptChats(files), drafts: await keptDrafts(files), copies: await keptCopies(files)));
}

// The App Store's subscription, or Google Play's, in a store build only.
Store? _subscription() => subscriptionFor(defaultTargetPlatform);

// A push woke the phone (Android: packages/pirc_platform's WakeService
// starts an engine here): the notifications for what is new, the fixed
// text when the relay cannot be read, nothing when nothing is new.
@pragma('vm:entry-point')
Future<void> wakeMain() async {
  WidgetsFlutterBinding.ensureInitialized();
  final push = PushPlatform();
  try {
    final notes = await wake(prefs: ChannelPrefs(), store: ChannelKeyStore(), subscription: _subscription(), now: DateTime.now().millisecondsSinceEpoch);
    for (final n in notes) {
      await push.post(n.session, n.title, n.body);
    }
  } on Object {
    await push.post(null, 'PiRC', 'A session needs you');
  } finally {
    await const MethodChannel('dev.pirc.app/wake').invokeMethod('done');
  }
}
