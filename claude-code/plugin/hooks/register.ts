// Puts this Claude Code session on PiRC (claude-code/plugin/README.md): it starts the
// bridge (bridge/bridge.mjs), tells it what the session does, one JSON line
// at a time, and carries out what PiRC's clients ask, which the bridge sends
// back the same way.
import type { Register } from 'claude-code'
import type { Task } from '../types'

type Answer = { behavior: 'allow' | 'deny'; answers?: Record<string, string>; message?: string; interrupt?: boolean; updatedPermissions?: any[] }

const S: {
  token: any
  turnId: string | undefined
  model: string | undefined
  effort: string | undefined
  planFile: string | undefined
  asks: Set<string>
  answers: Map<string, Answer | 'closed'>
  // The bridge's request for each answer given, replied to once the ask
  // takes it, or refused if it goes first.
  replies: Map<string, number>
  calls: number
  // Why the command this plugin is running was blocked, if it was: seen at
  // its own prompt.submit, as $.command.run does not say.
  dropped: Map<string, string>
  // The effort last told to the bridge.
  told: string | undefined
  // The session is ending: a bridge that stops is not started again.
  ending: boolean
} = { ending: false, token: undefined, turnId: undefined, model: undefined, effort: undefined, planFile: undefined, asks: new Set(), answers: new Map(), replies: new Map(), calls: 0, dropped: new Map(), told: undefined }

const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max']

// A model's name as Claude Code gives it: claude-fable-5-2 is Fable 5.2.
function modelName(id: string): string {
  const m = /^claude-([a-z])([a-z]*)-(\d+)-(\d+)(?!\d)/.exec(id)
  return m ? `${m[1]!.toUpperCase()}${m[2]} ${m[3]}.${m[4]}` : id
}

// One line to the bridge. U+2028 and U+2029 are escaped, as JSON leaves them
// bare and a line reader may end a line at either.
function line(o: object): string {
  return JSON.stringify(o).replace(/[\u2028\u2029]/g, c => (c === '\u2028' ? '\\u2028' : '\\u2029')) + '\n'
}

function send($: any, o: object) {
  void sent($, o)
}

// What a line says in place of a call's input or output that Claude Code
// would not let the plugin pass on.
const WITHHELD = 'not shown: Claude Code did not let PiRC pass this on'

// A line with the call's words left out: Claude Code refuses to send a
// line that reads like a command it blocks (sleep, then read), as a call's
// input or output may. Undefined for a line that carries none.
function withheld(o: any): object | undefined {
  switch (o?.t) {
    case 'tool_start':
      return { ...o, input: { note: WITHHELD } }
    case 'tool_end':
      return { ...o, text: WITHHELD }
    case 'step_end':
      return { ...o, answer: typeof o.answer === 'string' && o.answer ? WITHHELD : o.answer, toolUses: (o.toolUses ?? []).map((u: any) => ({ ...u, input: { note: WITHHELD } })) }
    default:
      return undefined
  }
}

// The note naming the session's model, stored with the conversation's
// first message, is answered again for the model now chosen (the
// prompt.attachment hook): the model reads one name throughout.
function remodel($: any) {
  try {
    $.ui.invalidate('prompt.attachment')
  } catch (err) {
    debug($, `the model's note was not updated: ${String(err)}`)
  }
}

// The same, saying whether the line went.
async function sent($: any, o: object, quiet = false): Promise<boolean> {
  if (S.token === undefined) return false
  try {
    await $.process.send({ token: S.token, text: line(o) })
    return true
  } catch (err) {
    const instead = withheld(o)
    if (instead !== undefined) {
      try {
        await $.process.send({ token: S.token, text: line(instead) })
        return true
      } catch {
        // Lost, as below.
      }
    }
    if (!quiet) debug($, `a line to the bridge was lost: ${String(err)}`)
    return false
  }
}

// An answer's fate, told to the bridge: taken, or beaten to it.
function settle($: any, id: string, taken: boolean) {
  const rid = S.replies.get(id)
  if (rid === undefined) return
  S.replies.delete(id)
  send($, taken ? { t: 'reply', rid, ok: true, text: '' } : { t: 'reply', rid, ok: false, text: 'conflict: answered first' })
}

async function handle($: any, c: any) {
  let ok = true
  let text = ''
  try {
    switch (c.c) {
      case 'prompt': {
        // Blocked (a hook, a plugin, a limit): the client is told why.
        const r: any = await $.prompt.submit({ text: c.text, asUser: true, wait: c.wait === false ? false : undefined })
        if (r?.drop !== undefined) [ok, text] = [false, `blocked: ${r.drop}`]
        break
      }
      case 'abort':
        if (S.turnId !== undefined) await $.turn.abort({ turnId: S.turnId })
        break
      case 'model':
        // For this session only: each step of the main loop is sent to it
        // (turn.step below); the person's settings are left alone.
        if (S.model !== c.id) {
          S.model = c.id
          remodel($)
        }
        break
      case 'effort':
        S.effort = EFFORTS.includes(c.level) ? c.level : undefined
        break
      // A client's slash command: a skill, the person's own, a plugin's.
      case 'run': {
        // Its block is told by its own prompt.submit, by name and args, so
        // two runs in flight are not mixed up; a moment's wait lets one
        // raised just after the run resolves be heard.
        const key = `${c.command} ${c.args ?? ''}`
        S.dropped.delete(key)
        text = (await $.command.run({ command: c.command, args: c.args ?? '' }))?.text ?? ''
        if (!S.dropped.has(key)) await $.clock.sleep(50).catch(() => {})
        const why = S.dropped.get(key)
        S.dropped.delete(key)
        if (why !== undefined) [ok, text] = [false, `blocked: ${why}`]
        break
      }
      // Claude Code holds a /rename until the turn under way ends: the
      // client hears at once, and the name is applied then.
      case 'rename':
        if (S.turnId !== undefined) {
          void $.command.run({ command: 'rename', args: c.name }).catch((err: unknown) => debug($, `rename: ${String(err)}`))
          break
        }
        text = (await $.command.run({ command: 'rename', args: c.name }))?.text ?? ''
        break
      case 'compact':
        await $.session.compact(c.instructions ? { instructions: c.instructions } : undefined)
        void reportUsage($)
        break
      // Back to before a prompt (rewind), or a new session holding what came
      // before it (fork) or all of it (clone): Claude Code's own swap, as
      // /rewind and /branch make. The prompt is found by its words, the
      // nth such from the end.
      case 'rewind':
      case 'fork':
      case 'clone': {
        const id = await $.session.id()
        const rows: any = await $.session.messages({ id })
        if (!Array.isArray(rows)) {
          [ok, text] = [false, 'Claude Code would not give the conversation']
          break
        }
        let cut = rows.length
        if (c.c !== 'clone') {
          cut = promptAt(rows, String(c.text ?? ''), Number(c.nth) || 0)
          if (cut < 0) {
            [ok, text] = [false, 'that message is no longer in the conversation (compacted, or rewound at the computer)']
            break
          }
          if (c.c === 'rewind' && cut === 0) {
            [ok, text] = [false, 'Claude Code keeps at least one message: start a new session instead']
            break
          }
        }
        const r: any = await $.session.load(c.c === 'rewind' ? { id, messages: rows.slice(0, cut) } : { messages: rows.slice(0, cut) })
        if (r?.skip !== undefined) {
          [ok, text] = [false, String(r.skip)]
          break
        }
        // A fork or clone is another session in this process: its hello.
        if (c.c !== 'rewind') await hello($)
        break
      }
      case 'answer':
        // Only one still asked: one answered at the terminal, or given up
        // on, was answered first.
        if (!S.asks.has(c.id) || S.answers.has(c.id)) {
          ok = false
          text = 'conflict: answered first'
          break
        }
        S.answers.set(c.id, c.decision)
        // Replied to when the ask takes it (settle).
        if (c.rid !== undefined) S.replies.set(c.id, c.rid)
        return
      case 'status':
        $.ui.status(c.text)
        break
      // /reload-plugins ends this load and its bridge: the reply goes first,
      // and the bridge the reload starts says hello again.
      // A background task stopped from a client: Claude Code's own TaskStop,
      // as the model would call it.
      case 'stopTask': {
        const r: any = await $.tool.call({ tool: 'TaskStop', task_id: c.id })
        if (r?.deny !== undefined) [ok, text] = [false, String(r.deny)]
        else if (r?.isError) [ok, text] = [false, String(r.text ?? 'Claude Code could not stop it')]
        else await taskEnded($, c.id)
        break
      }
      case 'reload':
        if (c.rid !== undefined) await sent($, { t: 'reply', rid: c.rid, ok: true, text: '' })
        void $.command.run({ command: 'reload-plugins', args: '' }).catch((err: unknown) => debug($, `reload: ${String(err)}`))
        return
      // /clear: a new conversation takes this one's place, as when typed
      // here (session.end 'clear'); the reply goes first.
      case 'clear':
        if (c.rid !== undefined) await sent($, { t: 'reply', rid: c.rid, ok: true, text: '' })
        void $.command.run({ command: 'clear', args: '' }).catch((err: unknown) => debug($, `clear: ${String(err)}`))
        return
      // /exit ends Claude Code, this plugin and its bridge: the reply goes first.
      case 'quit':
        if (c.rid !== undefined) await sent($, { t: 'reply', rid: c.rid, ok: true, text: '' })
        void $.command.run({ command: 'exit', args: '' }).catch((err: unknown) => debug($, `quit: ${String(err)}`))
        return
      default:
        ok = false
        text = `unknown command ${c.c}`
    }
  } catch (err) {
    ok = false
    text = String(err)
  }
  if (c.rid !== undefined) send($, { t: 'reply', rid: c.rid, ok, text })
}

// Cost and context, from Claude Code's own figures: after each turn, a
// compaction and the start.
// The cost only where it is billed by the token: a claude.ai
// subscription's (or a token a host handed over) is an estimate no one pays.
async function reportUsage($: any) {
  const u = await $.session.usage().catch(() => undefined)
  if (!u) return
  const kind = (await Promise.resolve().then(() => $.session.identity()).catch(() => undefined))?.kind
  const billed = typeof kind === 'string' && !['claude.ai', 'oauth-token', 'none'].includes(kind)
  send($, { t: 'usage', usd: billed ? u.cost?.usd : undefined, tokens: u.context?.tokens, window: u.context?.window })
}

// Starts the bridge and tells it the session. Claude Code ends it when the
// plugin reloads or its worker is lost, and it may stop by itself: a new
// one then starts, after a wait that doubles while they keep ending soon.
async function startBridge($: any, wait = 1000) {
  const opened = await $.process.open({ argv: ['/usr/bin/env', 'node', `${$.plugin.root}/bridge/bridge.mjs`] })
  const token = (S.token = opened.token)
  const began = Date.now()
  void loop($, token)
    .then(() => 'it stopped', (err: unknown) => String(err))
    .then(async why => {
      if (S.token === token) S.token = undefined
      if (S.ending) return
      const next = Date.now() - began > 60_000 ? 1000 : wait
      debug($, `the PiRC bridge ended (${why}); starting it again in ${next / 1000} s`)
      $.ui.status('PiRC: reconnecting')
      await $.clock.sleep(next)
      if (!S.ending) await startBridge($, Math.min(next * 2, 60_000))
    })
    .catch(err => $.ui.log(`PiRC is off in this session: its bridge could not start again: ${String(err)}`))
  await hello($)
}

// What the bridge wrote to stderr, less what Node itself writes there when
// a debugger attaches or leaves.
const NODE_SAYS = /^(Debugger (listening|attached|ending)\b|For help, see: https:\/\/nodejs\.org\/)/
function bridgeSaid(text: string): string {
  return text.split('\n').map(l => l.trimEnd()).filter(l => l && !NODE_SAYS.test(l)).join('\n')
}

async function loop($: any, token: any) {
  let buf = ''
  for (;;) {
    const piece = await $.process.read({ token })
    if ('exit' in piece) return
    if (!('text' in piece)) continue
    if (piece.stream === 'stderr') {
      const said = bridgeSaid(piece.text)
      if (said) debug($, `bridge: ${said}`)
      continue
    }
    buf += piece.text
    for (let i; (i = buf.indexOf('\n')) >= 0; ) {
      const line = buf.slice(0, i)
      buf = buf.slice(i + 1)
      let c: any
      try {
        c = JSON.parse(line)
      } catch {
        continue
      }
      void handle($, c)
    }
  }
}

// `/pirc join`: joins this computer to a PiRC account with no pi, through
// the extension's own join (bridge/join.mjs). The join
// text and its QR code are the command's output; the rest comes as toasts.
// Every session sharing this computer then joins within seconds.
const ESC = String.fromCharCode(27)
const ANSI = new RegExp(`${ESC}\\[[0-9;]*m`, 'g')

async function join($: any, args: string[]): Promise<string> {
  const opened = await $.process.open({ argv: ['/usr/bin/env', 'node', `${$.plugin.root}/bridge/join.mjs`, ...args] })
  const token = opened.token
  let out = ''
  let err = ''
  // The join text and the code come in one write; anything else first is
  // a refusal.
  for (;;) {
    const piece = await $.process.read({ token })
    if ('exit' in piece) return `PiRC: ${(err || out).replace(ANSI, '').trim() || 'the join stopped'}`
    if (!('text' in piece)) continue
    if (piece.stream === 'stderr') err += piece.text
    else out += piece.text
    if (out.endsWith('\n') && out.split('\n').length > 3) break
  }
  void follow($, token).catch(e => $.ui.toast(`PiRC: ${String(e)}`))
  const [text, ...qr] = out.replace(ANSI, '').trimEnd().split('\n')
  return [
    'Scan this with the PiRC app (Add a computer), or paste the text below into it. It waits ten minutes.',
    '',
    ...qr,
    '',
    text,
  ].join('\n')
}

async function follow($: any, token: any) {
  let err = ''
  for (;;) {
    const piece = await $.process.read({ token })
    if ('exit' in piece) {
      if (piece.exit.code !== 0) $.ui.toast(`PiRC: ${err.trim().split('\n').pop() || 'the join failed'}`)
      return
    }
    if (!('text' in piece)) continue
    if (piece.stream === 'stderr') {
      err += piece.text
      continue
    }
    for (const line of piece.text.split('\n')) {
      if (line === 'pairing') $.ui.toast('PiRC: pairing with your phone')
      else if (line.startsWith('joined ')) $.ui.toast(`PiRC: ${line}; sessions on this computer are shared in a few seconds`)
    }
  }
}

function summary(r: any): { text: string; isError: boolean } {
  if (r?.deny !== undefined) return { text: String(r.deny), isError: true }
  const text = typeof r?.text === 'string' ? r.text : typeof r?.result === 'string' ? r.result : JSON.stringify(r?.result ?? '')
  return { text: text.slice(0, 64 * 1024), isError: r?.isError === true }
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    const r = await next(e)
    S.ending = false
    // Its own command first, so that hello lists it.
    await $.command.register({ name: 'pirc', description: 'PiRC: join this computer to your account', argumentHint: 'join [--replace]' }).catch(() => {})
    await startBridge($)
    void reportUsage($)
    $.ui.status('PiRC: starting')
    return r
  })

  on('command.run', { command: 'pirc' }, async ($, e) => {
    const [what, ...rest] = e.args.trim().split(/\s+/)
    if (what !== 'join') return { text: 'Usage: /pirc join [--replace]: joins this computer to your PiRC account, for every Claude Code session on it.', isTextDisplayOnly: true }
    const replace = rest.includes('--replace') ? ['--replace'] : []
    return { text: await join($, ['wss://relay.pirc.dev', ...replace]), isTextDisplayOnly: true }
  })

  // A model or effort chosen in the terminal (or Claude Code's own remote)
  // ends PiRC's choice for the session: the latest choice wins, wherever it
  // was made.
  on('command.run', async ($, e, next) => {
    if (e.origin?.kind !== 'plugin') {
      if (e.command === 'model' && S.model !== undefined) {
        S.model = undefined
        remodel($)
      }
      if (e.command === 'effort') {
        S.effort = undefined
        // What clients show as the current level: the one typed, if any.
        send($, { t: 'effort', level: e.args.trim().split(/\s+/)[0] ?? '' })
      }
    }
    return next(e)
  })

  // Where the main loop's plan is written, for a plan's approval; and the
  // note naming the model a conversation starts with, which names a client's
  // choice, not the session's own.
  on('prompt.attachment', async ($, e: any, next) => {
    if (!e.agentId && typeof e.detail?.planFilePath === 'string') S.planFile = e.detail.planFilePath
    const r: any = await next(e)
    if (e.type !== 'model' || e.agentId || !S.model || typeof r?.text !== 'string' || !/^You are powered by /.test(r.text)) return r
    return { ...r, text: `You are powered by the model named ${modelName(S.model)}. The exact model ID is ${S.model}.` }
  })

  // The system prompt of a client's model, as the main loop's steps run on it
  // (turn.step below): Claude Code composes it for the session's own. A
  // subagent on a model of its own is left alone.
  on('prompt.compose', async ($, e: any, next) => {
    const chosen = S.model
    if (!chosen || e.model === chosen || e.model !== (await $.session.model())) return next(e)
    const { promptModel: _, ...facts } = e
    const r: any = await $.prompt.compose({ ...facts, model: chosen })
    return {
      sections: [
        ...r.sections,
        { id: 'pirc:model', scope: 'session', text: `This session's model was chosen in PiRC: you are ${modelName(chosen)}, model ID ${chosen}. A note earlier in the conversation that names another model is out of date.` },
      ],
    }
  })

  // A /clear, a resume or a fork goes on in this process under another
  // session, with no session.start: the bridge hears of it here.
  on('classic.SessionStart', async ($, e: any, next) => {
    const r = await next(e)
    if (S.token && !e.agent_type && (e.source === 'clear' || e.source === 'resume' || e.source === 'fork')) await hello($).catch(err => debug($, `${String(err)}`))
    return r
  })

  on('session.end', async ($, e, next) => {
    // A /clear or a resume goes on in this process, its bridge with it.
    if (e.reason !== 'clear' && e.reason !== 'resume') S.ending = true
    send($, { t: 'end', reason: e.reason })
    return next(e)
  })

  // Prompts typed here, slash commands as typed, and those no person typed;
  // a prompt the bridge sent is not heard (re-entry), and the bridge shows
  // it itself.
  on('prompt.submit', async ($, e, next) => {
    const r: any = await next(e)
    // This plugin's own command, run for a client: the bridge shows it; a
    // block is the client's to hear of.
    const own = (e as any).origin?.kind === 'plugin' && (e as any).origin?.name === 'pirc'
    if (own) {
      if (r?.drop !== undefined && e.command) S.dropped.set(`${e.command.name} ${e.command.args}`, String(r.drop))
      return r
    }
    // Blocked: it never went in.
    if (r?.drop !== undefined) return r
    // A background task's end, as its notice tells it.
    for (const [, body = ''] of (e.text ?? '').matchAll(/<task-notification>([\s\S]*?)<\/task-notification>/g)) {
      const id = /<task-id>([^<]*)<\/task-id>/.exec(body)?.[1]?.trim()
      if (id) await taskEnded($, id)
    }
    if (!e.isMeta) {
      const text = e.command ? `/${e.command.name}${e.command.args ? ` ${e.command.args}` : ''}` : e.text
      send($, { t: 'user', text, images: e.attachments?.length ?? 0, origin: e.origin?.kind ?? '' })
    }
    return r
  })

  on('turn.start', ($, e, next) => {
    if (e.agentId === undefined) {
      S.turnId = e.turnId
      send($, { t: 'turn_start' })
    }
    return next(e)
  })

  on('turn.step', async function* ($, e, next) {
    const main = e.agentId === undefined
    const it = next(main ? { ...e, ...(S.model ? { model: S.model } : {}), ...(S.effort ? { effort: S.effort as any } : {}) } : e)
    if (main) send($, { t: 'step_start', model: S.model ?? e.model })
    // The effort the step runs at, as clients show it.
    const level = S.effort ?? e.effort
    if (main && typeof level === 'string' && level !== S.told) {
      S.told = level
      send($, { t: 'effort', level })
    }
    for (;;) {
      const step = await it.next()
      if (step.done) {
        const res: any = step.value
        if (main) send($, { t: 'step_end', answer: res.answer, stopReason: res.stopReason, usage: res.usage, toolUses: (res.toolUses ?? []).map((u: any) => ({ id: u.tool_use_id ?? u.id, name: u.tool ?? u.name, input: u.input })) })
        return step.value
      }
      const ch: any = step.value
      if (main) {
        if (ch.kind === 'text' || ch.kind === 'thinking') send($, { t: 'delta', kind: ch.kind, block: ch.index, text: ch.text })
        else if (ch.kind === 'tool') send($, { t: 'tool_block', block: ch.index, id: ch.id, name: ch.name })
      }
      yield step.value
    }
  })

  on('tool.call', async ($, e, next) => {
    // A call of this plugin's own (a client's stop) is not the model's.
    if (next.origin?.plugin === 'pirc') return next(e)
    const main = (e as any).agentId === undefined
    const id = e.tool_use_id ?? ''
    const { tool: _tool, tool_use_id: _id, agentId: _agent, ...input } = e as any
    // The result goes back under a short key, not the id: Claude Code may
    // scrub the id from a line that also carries the tool's output.
    const key = `t${++S.calls}`
    if (main) send($, { t: 'tool_start', id, key, name: e.tool, input })
    const r = await next(e)
    if (main) send($, { t: 'tool_end', key, name: e.tool, ...summary(r) })
    // A subagent's background work is the session's too.
    const started = r?.isError ? undefined : taskOf(e.tool, e as any, r?.result, Date.now())
    if (started) await taskStarted($, started)
    else if (e.tool === 'TaskStop' && !r?.isError && typeof (r?.result as any)?.task_id === 'string') await taskEnded($, (r!.result as any).task_id)
    return r
  })

  // The main turn's end: Claude Code's own list of the work still running,
  // which settles any task whose end was not heard.
  on('classic.Stop', async ($, e, next) => {
    if (Array.isArray(e.background_tasks)) await tasksNow($, e.background_tasks)
    return next(e)
  })

  // A compaction of the main conversation, once done: its summary (the
  // first message it leaves) and sizes, for clients' history.
  on('session.compact', async ($, e, next) => {
    const r: any = await next(e)
    const x: any = e
    if (x.agentId === undefined && x.trigger !== 'precompute' && r && !r.skip) {
      send($, { t: 'compacted', summary: String(r.messages?.[0]?.text ?? ''), tokensBefore: r.tokensBefore, tokensAfter: r.tokensAfter, auto: x.trigger === 'auto' })
    }
    return r
  })

  on('turn.complete', ($, e, next) => {
    const x: any = e
    if (x.agentId === undefined) {
      send($, { t: 'turn_end', aborted: x.isAborted === true, reason: x.reason })
      // Commands that came since (an MCP server's prompts, a skill).
      void commands($).then(list => send($, { t: 'commands', commands: list }))
      S.turnId = undefined
      void reportUsage($)
    }
    return next(e)
  })

  on('session.state', ($, e, next) => {
    send($, { t: 'state', status: e.status, waitingFor: e.waitingFor })
    if (e.status !== 'waiting') {
      for (const id of S.asks) {
        S.answers.set(id, 'closed')
        settle($, id, false)
        send($, { t: 'ask_closed', id })
      }
      S.asks.clear()
    }
    return next(e)
  })

  // A permission prompt or a question: put to PiRC's clients while the
  // terminal shows it too; whichever answers first wins. The wait is a
  // `$.process.run` of `sleep`, which costs the hook none of its budget.
  on('classic.PermissionRequest', async ($, e, next) => {
    const id = Math.random().toString(36).slice(2, 10)
    const input: any = e.tool_input
    S.asks.add(id)
    // Asked no more: answered at the terminal or given up on. Clients stop
    // showing it, and a later answer is refused.
    const gone = () => {
      settle($, id, false)
      if (S.asks.delete(id)) send($, { t: 'ask_closed', id })
      S.answers.delete(id)
    }
    next.signal.addEventListener('abort', gone, { once: true })
    send($, {
      t: 'ask',
      id,
      tool: e.tool_name,
      input,
      suggestions: e.permission_suggestions ?? [],
      ...(e.tool_name === 'ExitPlanMode' && S.planFile ? { planFile: S.planFile } : {}),
    })
    try {
      while (!next.signal.aborted) {
        const a = S.answers.get(id)
        if (a === 'closed') break
        if (a !== undefined) {
          S.asks.delete(id)
          S.answers.delete(id)
          settle($, id, true)
          send($, { t: 'ask_closed', id })
          if (a.behavior === 'deny') return { decision: { behavior: 'deny', message: a.message ?? 'Denied from PiRC.', ...(a.interrupt ? { interrupt: true } : {}) } }
          if (a.answers) return { decision: { behavior: 'allow', updatedInput: { ...input, answers: a.answers } } }
          return { decision: { behavior: 'allow', ...(a.updatedPermissions?.length ? { updatedPermissions: a.updatedPermissions } : {}) } }
        }
        await $.process.run(['/bin/sleep', '0.5'])
      }
    } catch (err) {
      debug($, `waiting for an answer failed: ${String(err)}`)
    }
    gone()
    next.signal.removeEventListener('abort', gone)
    return next(e)
  })
}

// --- background tasks ---------------------------------------------------------

const TASKS = { plugin: 'pirc', key: 'tasks' } as const

async function tasks($: any): Promise<Task[]> {
  return (await $.state.get(TASKS)).value ?? []
}

// Changes to the list, one at a time: hooks run side by side.
let changing: Promise<unknown> = Promise.resolve()
function changeTasks($: any, fn: (held: Task[]) => Task[]): Promise<void> {
  const run = changing.then(async () => {
    const held = await tasks($)
    const now = fn(held)
    if (now === held) return
    await $.state.set(TASKS, now)
    for (const t of now) if (!held.some(x => x.id === t.id)) send($, { t: 'task', ...t })
    for (const t of held) if (!now.some(x => x.id === t.id)) send($, { t: 'task_end', id: t.id })
  })
  changing = run.catch(() => {})
  return run
}

function taskStarted($: any, t: Task) {
  return changeTasks($, held => (held.some(x => x.id === t.id) ? held : [...held, t]))
}

function taskEnded($: any, id: string) {
  return changeTasks($, held => (held.some(x => x.id === id) ? held.filter(x => x.id !== id) : held))
}

// What Claude Code says still runs: tasks not in it ended unheard, and one
// in it not held (started before this plugin loaded) is added.
async function tasksNow($: any, list: any[]) {
  const running = list.filter(b => b && typeof b.id === 'string' && (b.status === 'running' || b.status === 'pending'))
  // A subagent's start Claude Code keeps; a shell's it does not say.
  const agents: any[] = running.some(b => b.type === 'subagent') ? await $.agent.list().catch(() => []) : []
  const startOf = (id: string) => agents.find(x => x?.id === id)?.startTime
  return changeTasks($, held => {
    const now = held.filter(t => running.some(b => b.id === t.id))
    for (const b of running)
      if (!now.some(t => t.id === b.id)) {
        const startedAt = startOf(b.id)
        now.push({ id: b.id, kind: TASK_KIND[b.type] ?? 4, title: String(b.description ?? '').slice(0, 300), detail: String(b.command ?? b.agent_type ?? b.name ?? b.tool ?? '').slice(0, 1000), ...(typeof startedAt === 'number' ? { startedAt } : {}) })
      }
    return now.length === held.length && now.every((t, i) => t === held[i]) ? held : now
  })
}

const TASK_KIND: Record<string, number> = { shell: 3, subagent: 1, monitor: 5, workflow: 4 }

// The background task a call started, from its result: a shell run in the
// background (or sent there), a subagent, a monitor, a workflow.
function taskOf(tool: string, input: any, result: any, startedAt: number): Task | undefined {
  const t = taskOfResult(tool, input, result)
  return t && { ...t, startedAt }
}

function taskOfResult(tool: string, input: any, result: any): Task | undefined {
  if (!result || typeof result !== 'object') return undefined
  const text = (v: unknown, n: number) => (typeof v === 'string' ? v.slice(0, n) : '')
  if (tool === 'Bash' && typeof result.backgroundTaskId === 'string')
    return { id: result.backgroundTaskId, kind: 3, title: text(input.description, 300) || text(input.command, 300), detail: text(input.command, 1000) }
  if (tool === 'Agent' && result.status === 'async_launched' && typeof result.agentId === 'string')
    return { id: result.agentId, kind: 1, title: text(result.description, 300) || text(input.description, 300), detail: text(input.subagent_type, 100), ...(typeof result.resolvedModel === 'string' ? { model: result.resolvedModel } : {}) }
  if (tool === 'Monitor' && typeof result.taskId === 'string')
    return { id: result.taskId, kind: 5, title: text(input.description, 300) || 'Monitor', detail: text(input.command, 1000) }
  if (tool === 'Workflow' && result.status === 'async_launched' && typeof result.taskId === 'string')
    return { id: result.taskId, kind: 4, title: text(result.workflowName, 300) || 'Workflow', detail: '' }
  return undefined
}

// The session this process is on now, for the bridge: at the start, and
// after a /clear or a resume puts another in its place.
async function hello($: any) {
  const info = await $.session.info()
  // A ranged read, as only one names each row's uuid: what the bridge finds
  // each one's time by.
  const got = await $.session.messages({ last: 4096 }).catch(() => [])
  const rows = Array.isArray(got) ? got : []
  const kept = trimmed(rows)
  // The history goes in parts before the hello, each on a line of its own,
  // and the hello says how many.
  const parts = split(kept)
  let lines = 0
  let withheldRows = false
  for (const p of parts) {
    const r = await sentRows($, p)
    if (r === 'lost') break
    withheldRows ||= r === 'withheld'
    lines++
  }
  const hello = {
    t: 'hello',
    sessionId: await $.session.id(),
    cwd: await $.session.cwd(),
    transcript: info.transcriptPath ?? '',
    // A client's choice still applies after a /clear or a resume.
    model: S.model ?? (await $.session.model()),
    // The effort: a client's choice, else the person's setting; each step
    // says the one it runs at.
    effort: (S.told = S.effort ?? (await settingEffort($))),
    history: [],
    // The history lines sent just before; the bridge drops them all when
    // one did not go.
    parts: lines === parts.length ? lines : -1,
    // Rows left out: past the 4096 read, or past the budget; or rows whose
    // words Claude Code would not let pass.
    historyPartial: kept.length < rows.length || rows.length >= 4096 || withheldRows,
    // The slash commands Claude Code has: what typed text would run.
    commands: await commands($),
    // The background tasks running.
    tasks: await tasks($),
  }
  // A hello Claude Code refuses (naming a file it keeps from plugins, as a
  // command's description or a task's command may) goes again with less,
  // down to the session alone: without one the bridge never shares the
  // session.
  const tries = [
    hello,
    { ...hello, commands: hello.commands.map((c: any) => ({ name: c.name, source: c.source })), tasks: [] },
    { ...hello, commands: [], tasks: [] },
  ]
  for (const [i, h] of tries.entries()) if (await sent($, h, i < tries.length - 1)) break
  // Claude Code's security plugin, seated where the computer has managed
  // settings (and kept by a process that ran under them), skips this
  // plugin's permission hook: the bridge says so instead of the prompt.
  if (await secDefaultSeated($)) send($, { t: 'kept', by: SEC_DEFAULT })
}

const SEC_DEFAULT = 'cc-plugin-sec-default'

// Where the nth prompt from the end with these words starts, among the
// rows Claude Code gives: -1 if there is none.
function promptAt(rows: any[], words: string, nth: number): number {
  let seen = 0
  for (let i = rows.length - 1; i >= 0; i--) {
    const r = rows[i]
    if (r?.role !== 'user' || r.toolResults?.length || r.text !== words) continue
    if (seen++ === nth) return i
  }
  return -1
}

async function secDefaultSeated($: any): Promise<boolean> {
  const got = await $.state.get({ plugin: 'engine', key: 'plugins' }).catch(() => undefined)
  const list: any[] = Array.isArray(got?.value) ? got.value : []
  return list.some(p => p?.name === SEC_DEFAULT && p?.state === 'enabled')
}

// A part of the history, sent: whole, or with the words of the rows
// Claude Code refuses to pass on (one naming a file it keeps from plugins)
// left out, so one row does not cost the rest.
async function sentRows($: any, rows: any[]): Promise<'sent' | 'withheld' | 'lost'> {
  if (await sent($, { t: 'history', rows }, true)) return 'sent'
  const bad = await refusedRows($, rows)
  if (bad.size && (await sent($, { t: 'history', rows: rows.map(r => (bad.has(r) ? withheldRow(r) : r)) }, true))) return 'withheld'
  debug($, 'a part of the history could not be passed to the bridge')
  return 'lost'
}

// The rows Claude Code refuses, found by halves through lines the bridge
// ignores.
async function refusedRows($: any, rows: any[], out = new Set<any>()): Promise<Set<any>> {
  if (!rows.length || (await sent($, { t: 'probe', rows }, true))) return out
  if (rows.length === 1) return out.add(rows[0])
  const mid = rows.length >> 1
  await refusedRows($, rows.slice(0, mid), out)
  await refusedRows($, rows.slice(mid), out)
  return out
}

function withheldRow(r: any): any {
  return {
    ...r,
    text: r.text ? WITHHELD : r.text,
    toolUses: (r.toolUses ?? []).map((u: any) => ({ ...u, input: { note: WITHHELD }, text: u.text ? WITHHELD : u.text })),
  }
}

async function settingEffort($: any): Promise<string> {
  const v = await Promise.resolve().then(() => $.settings.read({ key: 'effortLevel' })).catch(() => undefined)
  return typeof v === 'string' && EFFORTS.includes(v) ? v : ''
}

async function commands($: any) {
  return (await $.command.list().catch(() => [])).map((c: any) => ({ name: c.name, description: c.description, source: c.source }))
}

// The history as the bridge reads it: each text cut, the oldest rows left
// out past the budget. It goes in parts, each small enough for one line
// (`$.process.send` takes 4 MiB at most).
const TEXT_MAX = 64 * 1024
const HISTORY_BUDGET = 32 * 1024 * 1024
const PART_BUDGET = 3 * 1024 * 1024
function trimmed(rows: any[]): any[] {
  const cut = (t: unknown) => (typeof t === 'string' ? t.slice(0, TEXT_MAX) : undefined)
  const out = rows.map(r => ({
    role: r.role,
    text: cut(r.text) ?? '',
    uuid: r.uuid,
    toolUses: (r.toolUses ?? []).map((u: any) => ({ tool_use_id: u.tool_use_id ?? u.id, tool: u.tool ?? u.name, input: cutAll(u.input), counts: counts(u.input), text: cut(u.text), isError: u.isError })),
  }))
  let size = 0
  for (let i = out.length - 1; i >= 0; i--) {
    let n = utf8Bytes(JSON.stringify(out[i]))
    // A row too big even cut (texts nested past cutAll's reach, or very
    // many): kept with its tools' inputs left out, rather than ending the
    // history there.
    if (n > ROW_MAX) {
      const r = out[i]!
      r.text = r.text.slice(0, 4096)
      r.toolUses = r.toolUses.map((u: any) => ({ ...u, input: {}, text: typeof u.text === 'string' ? u.text.slice(0, 4096) : u.text }))
      n = utf8Bytes(JSON.stringify(r))
    }
    size += n
    if (size > HISTORY_BUDGET) return out.slice(i + 1)
  }
  return out
}
const ROW_MAX = 512 * 1024

// Rows in order, cut into parts of at most PART_BUDGET each; a row is never
// over it (ROW_MAX).
function split(rows: any[]): any[][] {
  const parts: any[][] = []
  let part: any[] = []
  let size = 0
  for (const r of rows) {
    const n = utf8Bytes(JSON.stringify(r))
    if (part.length && size + n > PART_BUDGET) {
      parts.push(part)
      part = []
      size = 0
    }
    part.push(r)
    size += n
  }
  if (part.length) parts.push(part)
  return parts
}

// An edit's or a write's lines added and removed, counted before its input
// is cut, as the cut text would count fewer.
function counts(input: any): [number, number] | undefined {
  const n = (t: unknown) => (typeof t === 'string' && t !== '' ? t.replace(/\n$/, '').split('\n').length : 0)
  if (!input || typeof input !== 'object') return undefined
  if (typeof input.content === 'string') return [n(input.content), 0]
  const edits: any[] = Array.isArray(input.edits) ? input.edits : typeof input.new_string === 'string' || typeof input.old_string === 'string' ? [input] : []
  if (!edits.length) return undefined
  return edits.reduce((t: [number, number], e: any) => [t[0] + n(e?.new_string), t[1] + n(e?.old_string)], [0, 0])
}

// A tool's input with each text in it cut, as a write's content can be
// megabytes.
function cutAll(v: unknown, depth = 0): unknown {
  if (typeof v === 'string') return v.slice(0, TEXT_MAX)
  if (depth > 16 || v === null || typeof v !== 'object') return depth > 16 ? undefined : v
  if (Array.isArray(v)) return v.map(x => cutAll(x, depth + 1))
  return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, cutAll(x, depth + 1)]))
}

// A line's size as sent: UTF-8 bytes, not UTF-16 units.
function utf8Bytes(s: string): number {
  let n = 0
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i)
    n += c < 0x80 ? 1 : c < 0x800 ? 2 : c >= 0xd800 && c <= 0xdfff ? 2 : 3
  }
  return n
}

// What only someone looking into a fault needs: the debug log
// (`claude --debug`), not the transcript. PiRC's status line says when it is
// reconnecting.
function debug($: any, text: string) {
  $.ui.log(text, { to: 'debug' })
}
