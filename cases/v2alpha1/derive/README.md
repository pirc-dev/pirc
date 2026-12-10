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
| origin | unset (*needs* the reason a session replaced another: `Ended.reason` of the one before, held by pircd) |
| pi_version, extension_version | `info.agent.version`, `info.agent.adapter_version` |
| place | *needs* `SessionInfo.place` (see "Missing" below) |
| first_prompt | `info.first_prompt` |
| requests | what pircd can translate for this session, from its actions, settings and commands (the table below) |
| launcher, launcher_label, launcher_description, launcher_unavailable | the computer's default launcher, as today's launcher pi says them |
| launch_id | `info.launch_id` |
| questions | `requests`, each as a Question (below) |
| notice | `info.notice`, kinds 1 and 2 as FINISHED and FAILED, 3, 4 and 5 as QUESTION |
| cost, context_tokens, context_window | `usage.cost` (when `currency` is USD), `usage.context_tokens`, `usage.context_window` |
| starts_agents | only pircd's own launcher session, which it announces to old clients as today |
| update_available | the computer's parts: the adapter's status 2 or 3, with its version |
| notifications_muted | *needs* the session's mute in the model |
| latest_message | `info.latest`; `from_user` and `at` *need* fields (see "Missing") |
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
| `item` UserMessage | ConversationItem.user_message; `request_id` from the command's, when a client of this protocol sent it |
| `item` AgentMessage | assistant_message: blocks kind 1 and 2 as text and thinking; stop_reason 1→STOP, 2→TOOL_USE, 3→ABORTED, 4→LENGTH, 5→ERROR; usage |
| `append` | AssistantDelta, `message_id` the item's ID |
| `item` ToolCall, first seen | tool_call: name, `arguments_json` from `input` |
| `item` ToolCall, running, output changed | ToolProgress with the output so far |
| `item` ToolCall, status 3, 4 or 5 | tool_result: `is_error` for 4 and 5, text from output, duration, exit code; `diff` fetched from the adapter (ItemDetail part 3) when `changes` is set, cut as today |
| `item` Compacted | compaction |
| `item` BranchSummary | branch_summary |
| `item` Custom, CommandRun | extension_message (`type` the label or the command's name, text the markdown or output) |
| `item` Plan | extension_message `plan`, its steps or document as text |
| `item` of a child, Child, ChildRemoved | nothing: old clients show no children |
| `truncate`, `replace` | BranchChanged (the last item's ID): today's clients fetch the history again, as on a move in pi's tree |
| `request`, `request_closed` | the announcement again, its questions changed |
| `info`, `settings`, `usage`, `queue` | the announcement again, when what it shows changed |
| `panels` | ExtensionUi: widgets and statuses as they are |
| `actions`, `commands` | the announcement again (`requests`) |
| `ended` | SessionEnd, and the next session's announcement with `replaces_session_id` |

`History` for a HistoryRequest is pircd's copy of the items mapped as
above, at the current seq; its `seq` and the events' are the model's.

## What old clients ask

| v1alpha1 request | model command |
|---|---|
| prompt | Prompt (delivery 1, or 2 and 3 by today's `deliver_as`); attachments as today's chunks |
| abort | RunAction `stop` |
| history_request | answered by pircd from its copy |
| list_models, set_model | the model setting's values; SetSetting `model` |
| set_thinking_level | SetSetting on the effort setting |
| compact | RunAction `compact` with the instructions as text |
| new_session | RunAction `clear` |
| rename | RunAction `rename` |
| stats_request | answered by pircd from `usage` |
| list_commands | answered by pircd from `commands` |
| fork, clone, resume | RunAction `fork` (the item), `clone`, `resume` |
| reload | RunAction `pi/reload` |
| navigate_tree | RunAction `navigate` (the item, summarize) |
| list_tree | ListBranches, each branch as a Tree branch: **lossy**, today's whole tree is not in the model |
| stop | RunAction `quit` |
| launch, check_folder, list_past_sessions | the computer's Launch (the session's agent), CheckFolder, ListPastSessions |
| answer | Answer, the option by the index shown (above) |
| set_muted | RunAction `mute` |

A request whose action is not listed, or not available, is answered
INVALID with `unavailable_reason`, as today's "update it".

## Missing from the model, for this mapping

- `SessionInfo.place`: where the agent runs in a terminal (Rex, tmux,
  herdr), which old and new clients both show.
- The session's mute, as state: today's `notifications_muted`.
- `SessionInfo.latest`'s author and time (`LatestMessage.from_user`,
  `at`), which today's list shows.
- The whole tree for `list_tree`: kept lossy, or the model gains a tree.
