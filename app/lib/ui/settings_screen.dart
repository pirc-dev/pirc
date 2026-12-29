// Settings, over the session list from its button, as the web page's
// Settings.tsx has it: this phone's settings, kept on it (the
// lock, how long it holds, notifications, light or dark), its
// subscription, the relay's address, then the hosts and the clients registered with the relay, and
// last the licences of what the app is built from. The web page's look and keys have nothing to set here.
import 'package:flutter/cupertino.dart';
import 'package:flutter/foundation.dart';
// Only for the licences: Flutter's page of them is Material's.
import 'package:flutter/material.dart' show ButtonSegment, ButtonStyle, LicensePage, SegmentedButton, Theme, ThemeData, VisualDensity, WidgetStatePropertyAll;
import 'package:flutter/services.dart';

import '../app/model.dart';
import '../app/settings.dart';
import '../app/store.dart';
import '../hosted/try_stores.dart';
import '../join.dart';
import '../push/push.dart';
import 'side.dart';
import 'keys.dart';
import 'devices.dart';
import 'hosted_account_screens.dart';
import 'hosted_devices.dart';
import 'look.dart';
import 'leave.dart';
import 'relay_address.dart';
import 'adaptive.dart';

class SettingsScreen extends StatefulWidget {
  const SettingsScreen({super.key, required this.settings, this.model, this.subscription, this.manage, this.follow, this.leave, this.version = appVersion, this.wide = false, this.hosted, this.hostedAccount});
  final PhoneSettings settings;
  // The relay's, for its hosts and clients; none before joining.
  final PircModel? model;
  // What the store says of the subscription, and its page for managing
  // it; none where there is no store.
  final ValueListenable<StoreStatus?>? subscription;
  final Future<void> Function()? manage;
  // Follows the relay to a new address (RelayAddressScreen); none before
  // joining.
  final Future<String?> Function(String to)? follow;
  // Leaves the relay (leave.dart); none before joining.
  final Future<LeaveFailed?> Function({bool phoneOnly})? leave;
  // The app's version as the build gave it, for the licences.
  final Future<String?> Function() version;
  // Beside the list (a wide screen): no way back, as the web page's.
  final bool wide;
  // A hosted account's devices, in place of the relay's address, hosts and
  // clients.
  final HostedDevices? hosted;
  // A hosted account's subscriptions and deleting it, in place of this
  // phone's own subscription.
  final HostedAccountControls? hostedAccount;

  @override
  State<SettingsScreen> createState() => _SettingsScreenState();
}

class _SettingsScreenState extends State<SettingsScreen> with WidgetsBindingObserver {
  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    widget.settings.checkPermission();
  }

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    super.dispose();
  }

  // Back from the phone's Settings, where notifications may have changed.
  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    if (state == AppLifecycleState.resumed) widget.settings.checkPermission();
  }

  @override
  Widget build(BuildContext context) {
    final look = Look.of(context);
    final s = widget.settings;
    return CupertinoPageScaffold(
      backgroundColor: look.page,
      // Clear of a phone's notch, on its side.
      child: SafeArea(
        top: false,
        bottom: false,
        child: ListenableBuilder(
            listenable: Listenable.merge([s, ?widget.subscription]),
            builder: (context, _) => ListView(
              padding: EdgeInsets.only(top: MediaQuery.paddingOf(context).top, bottom: MediaQuery.paddingOf(context).bottom + 40),
              children: [
                // Beside the list, the button that hides it, at the start of
                // the pane as in a chat.
                if (widget.wide)
                  const Padding(
                    padding: EdgeInsets.fromLTRB(4, 4, 20, 0),
                    child: Align(alignment: Alignment.centerLeft, child: SideToggle()),
                  ),
                if (!widget.wide)
                  Padding(
                    padding: const EdgeInsets.fromLTRB(12, 4, 20, 0),
                    child: Align(
                      alignment: Alignment.centerLeft,
                      child: BackLink(label: 'Sessions', onPressed: () => Navigator.of(context).maybePop()),
                    ),
                  ),
                Padding(
                  padding: const EdgeInsets.fromLTRB(20, 0, 20, 6),
                  child: Semantics(header: true, child: Text('Settings', style: look.text(size: TextSize.large, weight: FontWeight.w700, spacing: 0.34, height: 1.25))),
                ),
                _Section(title: 'This phone', sub: 'Kept here: each phone has its own.', rows: [
                  _Row(
                    label: 'Lock with ${s.lockWith}',
                    sub: s.lock ? 'Asked for when PiRC opens.' : 'Off: PiRC opens without asking.',
                    end: _Switch(on: s.lock, disabled: s.busy || s.key == null, set: s.setLock),
                    problem: s.lockProblem,
                  ),
                  if (s.lock)
                    _Row(
                      label: 'Ask again after',
                      below: _Choice(
                        values: holds,
                        chosen: s.hold,
                        set: s.setHold,
                        name: _holdName,
                        said: (d) => d == Duration.zero ? 'Every time' : d.inMinutes < 60 ? '${d.inMinutes} minutes' : '${d.inHours} ${d.inHours == 1 ? 'hour' : 'hours'}',
                        flex: (d) => d == Duration.zero ? 5 : 3,
                      ),
                    ),
                  if (s.push != null) ...[
                    _Row(
                      label: 'Notifications',
                      sub: s.permission == Permission.denied ? "Off for PiRC in the phone's Settings." : 'When a turn ends or an agent asks.',
                      // Refused by the phone: turned on only in its Settings.
                      end: _Switch(on: s.notifying, disabled: s.busy || s.permission == null || s.permission == Permission.denied, set: s.setNotify),
                    ),
                    if (s.permission == Permission.denied) _Link(label: "Open the phone's Settings", onTap: s.openPhoneSettings),
                  ],
                  _Row(
                    label: 'Light or dark',
                    below: _Choice(values: Scheme.values, chosen: s.scheme, set: s.setScheme, name: (x) => '${x.name[0].toUpperCase()}${x.name.substring(1)}'),
                  ),
                  _Row(
                    label: 'Show thinking',
                    sub: s.thinking ? 'Open on every reply.' : 'Off: folded under Thinking.',
                    end: _Switch(on: s.thinking, set: s.setThinking),
                  ),
                  _Row(
                    label: 'Context and cost in the list',
                    sub: s.spend ? 'On each session in the list.' : "Off: in the chat, under the session's name.",
                    end: _Switch(on: s.spend, set: s.setSpend),
                  ),
                  // Beside the list, a tablet's: what a keyboard's keys do.
                  if (widget.wide) _Row(label: 'Keyboard shortcuts', sub: keysSaid(apple: !onAndroid)),
                ]),
                if (widget.hostedAccount case final a?)
                  _Section(title: 'Account', sub: 'Its subscription covers every phone and browser on it.', rows: [HostedAccountRows(controls: a)])
                else if (widget.subscription?.value case final sub?) _Section(title: 'Subscription', sub: 'Through your ${_store()}.', rows: [
                  // The stores' reviewers, who may not subscribe; the store's own
                  // answer, beside it, is shown only when it allows the phone.
                  if (s.relay == reviewRelay) const _Row(label: 'Review access', sub: "Joined to PiRC's app review relay, which works without a subscription."),
                  if (sub.access == Access.allowed) _Row(label: _subscribed(sub), sub: _until(sub), problem: sub.graceEnds != null ? _grace(sub) : null),
                  if (widget.manage != null) _Link(label: 'Manage subscription', onTap: () => widget.manage!()),
                ]),
                if (s.relay case final relay? when widget.follow != null && widget.hosted == null)
                  _Section(title: 'Relay', sub: 'Where this phone reaches your hosts.', rows: [
                    _Row(label: relay),
                    _Link(
                      label: 'Change address',
                      onTap: () => Navigator.of(context).push(pageRoute<void>(builder: (_) => RelayAddressScreen(relay: relay, follow: widget.follow!))),
                    ),
                    if (widget.leave != null)
                      _Link(
                        label: 'Leave this relay',
                        danger: true,
                        onTap: () => leaveRelay(context, relay: relay, leave: widget.leave!, onlyClient: widget.model != null && onlyClient(widget.model!)),
                      ),
                  ]),
                if (widget.model != null && widget.hosted != null) ...[
                  _Section(title: 'Computers', sub: 'Running pi or Claude Code, their sessions shown here. Each has its own keys: none can read another\'s sessions.', rows: [
                    HostedDeviceList(model: widget.model!, role: 'host', devices: widget.hosted!),
                  ]),
                  _Section(title: 'Phones and browsers', sub: 'Each reaches every computer. Only the account\'s phone adds devices.', rows: [
                    HostedDeviceList(model: widget.model!, role: 'client', devices: widget.hosted!),
                  ]),
                ] else if (widget.model != null) ...[
                  _Section(title: 'Hosts', sub: 'Computers running PiRC, whose sessions show here.', rows: [DeviceList(model: widget.model!, role: 'host', relay: s.relay)]),
                  _Section(title: 'Clients', sub: 'This phone, the web app and the other phones, each reaching every host.', rows: [DeviceList(model: widget.model!, role: 'client', relay: s.relay)]),
                ],
                if (hostedBuild)
                  _Section(title: 'Hosted relay', sub: 'A test build: tries what the stores say of this phone.', rows: [
                    _Link(label: "Try the stores' checks", onTap: () => Navigator.of(context).push(pageRoute<void>(builder: (_) => const TryStoresScreen()))),
                  ]),
                _Section(title: 'About', sub: 'PiRC and what it is built from.', rows: [_Link(label: 'Licences', onTap: _licences)]),
              ],
            ),
          ),
      ),
    );
  }
}

const _months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

String _date(DateTime d) {
  final l = d.toLocal();
  return '${l.day} ${_months[l.month - 1]} ${l.year}';
}

String _store() => defaultTargetPlatform == TargetPlatform.android ? 'Google Play account' : 'Apple Account';

String _subscribed(StoreStatus s) => s.trial ? 'Free trial' : 'PiRC yearly';

// When it renews or ends, as far as the store said: offline, whether it
// renews is not known; Google Play gives the phone no dates.
String? _until(StoreStatus s) {
  final ends = s.ends;
  if (ends == null) {
    if (defaultTargetPlatform != TargetPlatform.android) return null;
    return switch (s.renews) {
      true => 'Renews every year',
      false => "Won't renew",
      null => null,
    };
  }
  return switch (s.renews) {
    true => s.trial ? 'Until ${_date(ends)}, then renews yearly' : 'Renews ${_date(ends)}',
    false => 'Ends ${_date(ends)}',
    null => 'Until ${_date(ends)}',
  };
}

String _grace(StoreStatus s) => "There's a problem with your payment. Fix it by ${_date(s.graceEnds!)} to keep using PiRC.";

extension on _SettingsScreenState {
  // Flutter's page of every package's licence, from the NOTICES file each
  // build carries, in the app's light or dark.
  Future<void> _licences() async {
    String? version;
    try {
      version = await widget.version();
    } on Object {
      version = null;
    }
    if (!mounted) return;
    final brightness = MediaQuery.platformBrightnessOf(context);
    await Navigator.of(context).push(pageRoute<void>(
      builder: (_) => Theme(data: ThemeData(brightness: brightness), child: LicensePage(applicationName: 'PiRC', applicationVersion: version)),
    ));
  }
}

// The app's version, "1.0.0 (3)", from the platform.
Future<String?> appVersion() => const MethodChannel('dev.pirc.app/about').invokeMethod<String>('version');

class _Section extends StatelessWidget {
  const _Section({required this.title, required this.sub, required this.rows});
  final String title;
  final String sub;
  final List<Widget> rows;

  @override
  Widget build(BuildContext context) {
    final look = Look.of(context);
    return Padding(
      padding: const EdgeInsets.only(top: 20),
      child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
        Padding(
          padding: const EdgeInsets.symmetric(horizontal: 32),
          // On Android a list section's title, as its own settings set
          // one: in the accent, as written; on iOS a grouped list's, in
          // capitals.
          child: Semantics(header: true, child: onAndroid
              ? Text(title, style: look.text(size: TextSize.callout, weight: FontWeight.w600, color: look.ink, spacing: 0.1))
              : Text(title.toUpperCase(), style: look.text(size: TextSize.footnote, color: look.ink2, spacing: 0.4))),
        ),
        Padding(padding: const EdgeInsets.fromLTRB(32, 4, 32, 10), child: Text(sub, style: look.text(size: TextSize.footnote, color: look.ink3))),
        Container(
          margin: const EdgeInsets.symmetric(horizontal: 16),
          clipBehavior: Clip.antiAlias,
          decoration: BoxDecoration(color: look.card, borderRadius: BorderRadius.circular(14)),
          child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
            for (final (i, r) in rows.indexed) ...[if (i > 0) Container(height: 0.5, color: look.rule), r],
          ]),
        ),
      ]),
    );
  }
}

// A row: a label, a line under it, and its control at the end; or, with
// below, a control under the label.
class _Row extends StatelessWidget {
  const _Row({required this.label, this.sub, this.end, this.below, this.problem});
  final String label;
  final String? sub;
  final Widget? end;
  final Widget? below;
  final String? problem;

  @override
  Widget build(BuildContext context) {
    final look = Look.of(context);
    return Padding(
      padding: const EdgeInsets.symmetric(horizontal: 16, vertical: 12),
      child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
        ConstrainedBox(
          constraints: const BoxConstraints(minHeight: 32),
          child: Row(spacing: 12, children: [
            Expanded(
              child: MergeSemantics(
                child: Column(crossAxisAlignment: CrossAxisAlignment.start, mainAxisSize: MainAxisSize.min, children: [
                  Text(label, style: look.text(size: TextSize.callout)),
                  if (sub != null)
                    Padding(
                      padding: const EdgeInsets.only(top: 2),
                      child: Semantics(liveRegion: true, child: Text(sub!, style: look.text(size: TextSize.footnote, color: look.ink2))),
                    ),
                ]),
              ),
            ),
            ?end,
          ]),
        ),
        if (below != null) Padding(padding: const EdgeInsets.only(top: 10), child: below),
        if (problem != null)
          Padding(
            padding: const EdgeInsets.only(top: 8),
            child: Semantics(liveRegion: true, child: Text(problem!, style: look.text(size: TextSize.footnote, color: look.block))),
          ),
      ]),
    );
  }
}

// An on/off switch, as the phone's own; on iOS in the web page's Native green.
class _Switch extends StatelessWidget {
  const _Switch({required this.on, required this.set, this.disabled = false});
  final bool on;
  final bool disabled;
  final void Function(bool) set;

  @override
  Widget build(BuildContext context) {
    return Opacity(
      // Material's dims itself.
      opacity: disabled && !onAndroid ? 0.4 : 1,
      child: Toggle(value: on, iosColor: const Color(0xff34c759), onChanged: disabled ? null : set),
    );
  }
}

String _holdName(Duration d) => d == Duration.zero ? 'Every time' : d.inMinutes < 60 ? '${d.inMinutes} min' : '${d.inHours} h';

// One of a few, side by side, as the web page's looks are chosen: how long
// an unlocked key is held, light or dark. [said] is what a screen reader
// says of each, if not its name; [flex], its share of the width.
class _Choice<T> extends StatelessWidget {
  const _Choice({required this.values, required this.chosen, required this.set, required this.name, this.said, this.flex});
  final List<T> values;
  final T chosen;
  final void Function(T) set;
  final String Function(T) name;
  final String Function(T)? said;
  final int Function(T)? flex;

  // Another chosen, with the selection's tick.
  void pick(T v) {
    if (v == chosen) return;
    HapticFeedback.selectionClick();
    set(v);
  }

  @override
  Widget build(BuildContext context) {
    final look = Look.of(context);
    // On Android, Material's segmented button: outlined, the chosen one
    // filled and ticked.
    if (onAndroid) {
      return SegmentedButton<T>(
        segments: [
          for (final v in values)
            // Made smaller, not cut, where five share a phone's width.
            ButtonSegment(value: v, label: Semantics(label: (said ?? name)(v), excludeSemantics: true, child: FittedBox(fit: BoxFit.scaleDown, child: Text(name(v), maxLines: 1, softWrap: false)))),
        ],
        style: const ButtonStyle(padding: WidgetStatePropertyAll(EdgeInsets.symmetric(horizontal: 6)), visualDensity: VisualDensity.compact),
        selected: {chosen},
        onSelectionChanged: (s) => pick(s.first),
        expandedInsets: EdgeInsets.zero,
        showSelectedIcon: values.length <= 3,
      );
    }
    return Container(
      padding: const EdgeInsets.all(3),
      decoration: BoxDecoration(color: look.wash, borderRadius: BorderRadius.circular(99)),
      child: Row(spacing: 3, children: [
        for (final v in values)
          Expanded(
            flex: flex?.call(v) ?? 1,
            child: Semantics(
              button: true,
              selected: v == chosen,
              label: (said ?? name)(v),
              excludeSemantics: true,
              onTap: () => pick(v),
              child: GestureDetector(
                onTap: () => pick(v),
                child: Container(
                  height: 36,
                  alignment: Alignment.center,
                  decoration: v == chosen
                      ? BoxDecoration(color: look.page, borderRadius: BorderRadius.circular(99), boxShadow: const [BoxShadow(color: Color(0x1f000000), blurRadius: 3, offset: Offset(0, 1))])
                      : null,
                  child: Text(name(v),
                      maxLines: 1,
                      style: look.text(size: TextSize.callout, weight: v == chosen ? FontWeight.w600 : FontWeight.w400, color: v == chosen ? look.ink : look.ink2)),
                ),
              ),
            ),
          ),
      ]),
    );
  }
}

// A row that does something, in the accent colour.
class _Link extends StatelessWidget {
  const _Link({required this.label, required this.onTap, this.danger = false});
  final String label;
  final VoidCallback onTap;
  // In the colour of what cannot be undone.
  final bool danger;

  @override
  Widget build(BuildContext context) {
    final look = Look.of(context);
    return Semantics(
      button: true,
      container: true,
      label: label,
      excludeSemantics: true,
      onTap: onTap,
      child: GestureDetector(
        behavior: HitTestBehavior.opaque,
        onTap: onTap,
        child: Container(
          constraints: const BoxConstraints(minHeight: 48),
          padding: const EdgeInsets.symmetric(horizontal: 16),
          alignment: Alignment.centerLeft,
          child: Text(label, style: look.text(size: TextSize.callout, color: danger ? look.block : look.ink)),
        ),
      ),
    );
  }
}
