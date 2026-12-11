# Today's protocol from the model

pircd hosts every session on the model (`pirc.v2alpha1`) and serves
today's protocol (`pirc.v1alpha1` session messages) to clients that send
no v2 hello, until v1alpha1 leaves pircd. Adapters then speak only local
link version 4: the Claude Code and Codex bridges lose their stand-in pi,
and the pi extension its v1alpha1 code, with old clients still served.
This is the mapping, one way for what a session tells, the other for
what an old client asks. Cases in this folder hold model events in, and
the v1alpha1 messages out (and back).

## The announcement, from SessionState and the computer

| v1alpha1 `SessionAnnouncement` | from |
|---|---|
| name | `info.name` |
| cwd | `info.folder` |
| hostname | `Computer.hostname` |
| model | `Model{id: settings["model"].current, name: its value's label}`; unset when there is no model setting |
| thinking_level | `settings` of category 2 (effort): its current value by name, when one of pi's (`off` ... `max`); else unset |
| working | `info.state.status` 2 |
| compacting | `info.state.status` 4 |
| started_at | `info.started_at` |
| replaces_session_id | `info.replaces` |
| origin | from `Ended.reason` of the session it replaced, which pircd holds |
| pi_version, extension_version | `info.agent.version`, `info.agent.adapter_version` |
| place | `info.place` |
| first_prompt | `info.first_prompt` |
| requests | what pircd can translate for this session, from its actions, settings and commands (the table below) |
| launcher, launcher_label, launcher_description, launcher_unavailable | the computer's default launcher, as today's launcher pi says them |
| launch_id | `info.launch_id` |
| questions | `requests`, each as a Question (below), its id `<request id>#<revision>` |
| notice | `info.notice`, kinds 1 and 2 as FINISHED and FAILED, 3, 4 and 5 as QUESTION |
| cost, context_tokens, context_window | `usage.cost` (when `currency` is USD), `usage.context_tokens`, `usage.context_window` |
| starts_agents | only pircd's own launcher session, which it announces to old clients as today |
| update_available | the computer's parts: the adapter's status 2 or 3, with its version |
| notifications_muted | `info.muted` |
| latest_message | `info.latest`: `from_user` when its `from` is not 0, its text and time |
| models | `[2]` |

The sealed `details` on a hosted relay keep this shape for good; pircd
fills them from this announcement, cut as `details()` cuts today.

## Requests as Questions

| model request | v1alpha1 Question |
|---|---|
| Permission | SELECT of the options not `at_computer`, by label; answerable when any is left. Answer.option is the index among those shown. A written reply, which v1alpha1 cannot send, is not offered |
| PlanReview | SELECT as Permission; Claude Code's (approvals `at_computer`) leaves "Tell Claude what to change" only as an INPUT when `takes_reply`, else not answerable |
| Form, one yes-or-no question | CONFIRM |
| Form, one text question | INPUT (a secret one too: old clients show it unmasked, so a secret is **not** offered to them: not answerable) |
| Form, otherwise | QUESTIONNAIRE: each question an item, options by label, `multi_select` for kind 5; a question of kind 1, 2 or 3 inside one is not expressible, so the request is not answerable |
| Picker | SELECT when its entries fit today's limit, else not answerable |
| OpenUrl | CUSTOM (not answerable), the title and the link in `message` |
| unknown kind, or `at_computer` | CUSTOM, not answerable, from Request.title and text |

`Answer.dismissed` is Answer `dismiss`. An answer from an old client
carries its client as every command does, so first answer wins across
old and new clients alike.

## Events

| model event | v1alpha1 |
|---|---|
| `item` UserMessage | ConversationItem.user_message; `request_id` from the command's, when a client of this protocol sent it; attachments that are images with their bytes inline as `images`, the rest as `attachments` |
| `item` AgentMessage | assistant_message: blocks kind 1 and 2 as text and thinking; stop_reason 1→STOP, 2→TOOL_USE, 3→ABORTED, 4→LENGTH, 5→ERROR; usage |
| `append` | AssistantDelta, `message_id` the item's ID |
| `item` ToolCall, first seen | tool_call: name, `arguments_json` from `input` |
| `item` ToolCall, running, output changed | ToolProgress with the output so far |
| `item` ToolCall, status 3, 4 or 5 | tool_result: `is_error` for 4 and 5, text from output, duration, exit code, `images` from its images' inline bytes; `diff` empty, as the model's FileChange carries no patch |
| `item` Compacted | compaction |
| `item` BranchSummary | branch_summary |
| `item` Custom, CommandRun | extension_message (`type` the label or the command's name, text the markdown or output) |
| `item` Plan | extension_message `plan`, its steps or document as text |
| any item | cut to fit a frame as today: images left out (empty data), then texts clipped |
| `item` of a child, Child, ChildRemoved | nothing: old clients show no children |
| `truncate`, `replace` | BranchChanged (the last item's ID): today's clients fetch the history again, as on a move in pi's tree |
| `request`, `request_closed` | the announcement again, its questions changed |
| `info`, `settings`, `usage`, `queue` | the announcement again, when what it shows changed |
| `panels` | ExtensionUi: widgets and statuses as they are |
| `actions`, `commands` | the announcement again (`requests`) |
| `ended` | SessionEnd, and the next session's announcement with `replaces_session_id` |

## Sequence numbers

Today's clients need each session's event `seq` to rise by exactly one,
and drop an event whose seq is not above the last they hold. So pircd
numbers what it sends them itself, apart from the model's numbers:

- one counter per session, raised by one for each v1alpha1 event pircd
  actually sends (a model event that derives to nothing, such as a
  child's item or an unchanged announcement, raises nothing; one that
  derives to two, such as a tool call that started and ended at once,
  raises it twice);
- `History.seq` is that counter's value when the history was made from
  pircd's copy;
- the counter starts each run of pircd at pircd's start time in
  milliseconds times 1024, so that after a restart the first event a
  client gets is above everything it held: it sees a gap and asks for
  the history again, as it does today after a missed event. (A clock set
  back past the previous run's start is not covered.)

## What old clients ask

| v1alpha1 request | model command |
|---|---|
| prompt | Prompt (delivery 1, or 2 and 3 by today's `deliver_as`); attachments as today's chunks, a client's waiting at most 10 MiB together as today. Text `/name args` naming one of the session's commands not `at_computer` is Prompt `command` `name` with `args` as its text |
| abort | RunAction `stop` |
| history_request | answered by pircd from its copy, after older items from the adapter when it holds only the latest; a reply still streaming left out. With `after_entry_id`: the items after that entry, `from_entry` set, when it is found among them, no more than `limit` follow, and they fit one frame; else the latest `limit` that fit, `truncated` when any were left out |
| list_models, set_model | the values of the setting of category 1 and scope 1 (the session's); SetSetting on it. Never a saved default (scope 2): with no session-scope model setting, INVALID |
| set_thinking_level | SetSetting on the setting of category 2 and scope 1, the same way |
| compact | RunAction `compact` with the instructions as text |
| new_session | RunAction `clear` |
| rename | RunAction `rename` |
| stats_request | answered by pircd from `usage` |
| list_commands | answered by pircd from `commands` |
| fork, clone, resume | RunAction `fork` (the item), `clone`, `resume` |
| reload | RunAction `pi/reload` |
| navigate_tree | RunAction `navigate` (the item, summarize) |
| list_tree | ListBranches: each Branch as today's (`leaf_item_id` as `leaf_id`, `latest` as `last`, `items` as `message_count`, `modified_at` as a time) |
| stop | RunAction `quit` |
| launch, check_folder, list_past_sessions | the computer's Launch (the session's agent; under the request's ID as its launch ID, beside the session's pi), CheckFolder, ListPastSessions |
| answer | Answer, the option by the index among those shown, and the revision from the Question's id: a derived Question's id is the request's id and its revision (`r1#2`), so pircd checks the revision the old client was shown, not the latest. A request changed since is refused (INVALID, "the question changed") rather than answered |
| set_muted | RunAction `mute` or `unmute`, by `muted` |

A request whose action is not listed, or not available, is answered
INVALID with `unavailable_reason`, as today's "update it". That is the
same refusal as the model's: pircd and the adapters refuse such an
action with Rejection code 8 (not offered), and today's protocol has no
code 8, so pircd gives every rejection to an old client as its nearest
`ErrorCode`: 1 and 8 as INVALID, 2 BUSY, 4 SESSION_GONE, 6 CONFLICT, 7
RATE_LIMITED.

## Not carried

- `origin`: pircd holds why a session replaced another (`Ended.reason`
  of the one before) and fills it from that.
- Cost in another currency than US dollars: old clients show none.
- A child's items, children and the queue: old clients have no place
  for them.
