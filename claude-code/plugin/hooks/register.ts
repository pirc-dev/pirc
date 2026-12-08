// Puts this Claude Code session on PiRC (claude-code/plugin/README.md): it starts the
// bridge (bridge/bridge.mjs), tells it what the session does, one JSON line
// at a time, and carries out what PiRC's clients ask, which the bridge sends
// back the same way.
import type { Register } from 'claude-code'

type Answer = { behavior: 'allow' | 'deny'; answers?: Record<string, string>; message?: string }

const S: {
  token: any
  turnId: string | undefined
  model: string | undefined
  effort: string | undefined
  asks: Set<string>
  answers: Map<string, Answer | 'closed'>
  calls: number
} = { token: undefined, turnId: undefined, model: undefined, effort: undefined, asks: new Set(), answers: new Map(), calls: 0 }

const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max']

function send($: any, o: object) {
  if (S.token === undefined) return
  $.process.send({ token: S.token, text: JSON.stringify(o) + '\n' }).catch(() => {})
}

async function handle($: any, c: any) {
  let ok = true
  let text = ''
  try {
    switch (c.c) {
      case 'prompt':
        await $.prompt.submit({ text: c.text, asUser: true, wait: c.wait === false ? false : undefined })
        break
      case 'abort':
        if (S.turnId !== undefined) await $.turn.abort({ turnId: S.turnId })
        break
      case 'model':
        // For this session only: each step of the main loop is sent to it
        // (turn.step below); the person's settings are left alone.
        S.model = c.id
        break
      case 'effort':
        S.effort = EFFORTS.includes(c.level) ? c.level : undefined
        break
      case 'rename':
        text = (await $.command.run({ command: 'rename', args: c.name }))?.text ?? ''
        break
      case 'compact':
        await $.session.compact(c.instructions ? { instructions: c.instructions } : undefined)
        void reportUsage($)
        break
      case 'answer':
        S.answers.set(c.id, c.decision)
        break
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
async function reportUsage($: any) {
  const u = await $.session.usage().catch(() => undefined)
  if (u) send($, { t: 'usage', usd: u.cost?.usd, tokens: u.context?.tokens, window: u.context?.window })
}

async function loop($: any) {
  let buf = ''
  for (;;) {
    const piece = await $.process.read({ token: S.token })
    if ('exit' in piece) {
      $.ui.status('the PiRC bridge stopped')
      return
    }
    if (!('text' in piece)) continue
    if (piece.stream === 'stderr') {
      $.ui.log(`pirc bridge: ${piece.text.trimEnd()}`)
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

function summary(r: any): { text: string; isError: boolean } {
  if (r?.deny !== undefined) return { text: String(r.deny), isError: true }
  const text = typeof r?.text === 'string' ? r.text : typeof r?.result === 'string' ? r.result : JSON.stringify(r?.result ?? '')
  return { text: text.slice(0, 64 * 1024), isError: r?.isError === true }
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    const r = await next(e)
    const bridge = `${$.plugin.root}/bridge/bridge.mjs`
    const opened = await $.process.open({ argv: ['/usr/bin/env', 'node', bridge] })
    S.token = opened.token
    void loop($).catch(err => $.ui.log(`pirc: ${String(err)}`))
    const info = await $.session.info()
    const history = await $.session.messages().catch(() => [])
    send($, {
      t: 'hello',
      sessionId: await $.session.id(),
      cwd: await $.session.cwd(),
      transcript: info.transcriptPath ?? '',
      model: await $.session.model(),
      history,
    })
    void reportUsage($)
    $.ui.status('shared on PiRC')
    return r
  })

  on('session.end', async ($, e, next) => {
    send($, { t: 'end', reason: e.reason })
    return next(e)
  })

  // Prompts typed here; a prompt the bridge sent is not heard (re-entry), and
  // the bridge shows it itself.
  on('prompt.submit', async ($, e, next) => {
    const r = await next(e)
    if (!e.isMeta && e.command === undefined) send($, { t: 'user', text: e.text, images: e.attachments?.length ?? 0 })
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
    const main = (e as any).agentId === undefined
    const id = e.tool_use_id ?? ''
    const { tool: _tool, tool_use_id: _id, agentId: _agent, ...input } = e as any
    // The result goes back under a short key, not the id: Claude Code may
    // scrub the id from a line that also carries the tool's output.
    const key = `t${++S.calls}`
    if (main) send($, { t: 'tool_start', id, key, name: e.tool, input })
    const r = await next(e)
    if (main) send($, { t: 'tool_end', key, name: e.tool, ...summary(r) })
    return r
  })

  on('turn.complete', ($, e, next) => {
    const x: any = e
    if (x.agentId === undefined) {
      send($, { t: 'turn_end', aborted: x.isAborted === true })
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
    send($, { t: 'ask', id, tool: e.tool_name, input })
    try {
      while (!next.signal.aborted) {
        const a = S.answers.get(id)
        if (a === 'closed') break
        if (a !== undefined) {
          S.asks.delete(id)
          S.answers.delete(id)
          send($, { t: 'ask_closed', id })
          if (a.behavior === 'deny') return { decision: { behavior: 'deny', message: a.message ?? 'Denied from PiRC.' } }
          if (a.answers) return { decision: { behavior: 'allow', updatedInput: { ...input, answers: a.answers } } }
          return { decision: { behavior: 'allow' } }
        }
        await $.process.run(['/bin/sleep', '0.5'])
      }
    } catch (err) {
      $.ui.log(`pirc: waiting for an answer failed: ${String(err)}`)
    }
    S.asks.delete(id)
    S.answers.delete(id)
    return next(e)
  })
}
