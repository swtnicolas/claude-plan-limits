export type Row = {
  label: string
  percent: number | null
  resetsAt?: string
  detail?: string
}

declare module 'claude-code' {
  interface PluginState {
    'plan-limits': {
      costUsd: number | null
    }
  }
}
