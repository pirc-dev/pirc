// The values this plugin keeps for the session ($.state), which outlive a
// reload of the plugin.

/** A background task the session runs: a shell, a subagent, a monitor. */
export type Task = {
  id: string
  // 1 a subagent, 3 a background shell, 4 another background task, 5 a monitor.
  kind: number
  title: string
  detail: string
  model?: string
  // When it started, Unix milliseconds; absent when not known (one that
  // started before the plugin loaded).
  startedAt?: number
}

declare module 'claude-code' {
  interface PluginState {
    pirc: { tasks: Task[] }
  }
}
