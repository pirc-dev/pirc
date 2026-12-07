// While a join is open, time in the background for it, where the platform
// gives some (iOS: a background task, packages/pirc_platform's
// Awake.swift): the person leaves this app for the account's phone app to
// add it, and this one has to answer meanwhile.
import 'dart:async';

import 'package:flutter/foundation.dart';
import 'package:flutter/services.dart';

const _channel = MethodChannel('dev.pirc.app/awake');

/// How many steps run kept awake: while any does, going to the background
/// leaves the account's connection open.
final awake = ValueNotifier<int>(0);

/// Runs [step] with the app kept awake in the background while it does.
/// The platform is told, not waited for: [step] is not held up by it.
Future<T> keptAwake<T>(Future<T> Function() step) async {
  if (awake.value++ == 0) unawaited(_call('begin'));
  try {
    return await step();
  } finally {
    if (--awake.value == 0) unawaited(_call('end'));
  }
}

Future<void> _call(String method) async {
  if (defaultTargetPlatform != TargetPlatform.iOS) return;
  try {
    await _channel.invokeMethod<void>(method);
  } on MissingPluginException {
    // Android and the tests: nothing to ask for.
  } on PlatformException {
    // Not given: the join runs as before.
  }
}
