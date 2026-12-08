// Whether the list's rows and the chat's header show a session's context
// and cost (web/page/src/spendshown.ts): off unless turned on in Settings,
// kept on this phone (PhoneSettings). They are always in the session's
// actions.
import 'package:flutter/foundation.dart';

final spendShown = ValueNotifier<bool>(false);
