# plan-limits

A Claude Code plugin that shows your plan usage limits and the session cost in the status line:

```
5h 42% · Week 18% · Week Fable 7% · Cost ~$1.25
```

- **Usage windows**: the 5-hour window, the weekly window and the per-model weekly windows, as a percentage of the plan limit. Windows that have already reset are hidden.
- **Extra usage and credits**: amount spent against the monthly limit, when the account has them enabled.
- **Session cost**: estimated cost of the current session, kept across resumes. It is the client-side estimate Claude Code keeps; Anthropic's billing is the final figure.

## Install

At the prompt of a terminal session:

```
/plugin install plan-limits --marketplace swtnicolas/claude-plan-limits
```

From a shell:

```bash
claude plugin install plan-limits --marketplace swtnicolas/claude-plan-limits
```

In the desktop app: click **+** next to the prompt box, then **Plugins**, **Add marketplace** with `swtnicolas/claude-plan-limits`, then **Add plugin**.

## How it works

Limits are read from `api.anthropic.com` with the Claude subscription login of the session, at most once every two minutes, shared by every open session. When the request fails, the plugin retries with a growing wait (two minutes, doubling up to sixteen) and meanwhile shows the windows the session itself reports.

Without a subscription login (for example, with an API key) only the session's own windows and the cost are shown.

## License

MIT
