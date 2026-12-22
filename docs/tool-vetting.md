# Third-party tools we looked at

Checked on 22 December 2026, before anything was run: source read at a fixed commit, hooks and install scripts, outgoing addresses, telemetry, hidden characters, bundled binaries, open issues, and what users write. Stars are not evidence and were not counted as such.

Sapa Crew contains no code or text from these projects and needs none of them. They are optional companions.

| Tool | What it is | Findings | Decision |
|---|---|---|---|
| [google/elephant-goldfish-model](https://github.com/google/elephant-goldfish-model) 0.2.0 | A drafter with context, reviewers without it | No hooks, no server, no telemetry in the plugin | Use. The idea of a cold reader is also behind our `spec-critic` |
| [github/spec-kit](https://github.com/github/spec-kit) 1.5.1 | Specification-driven development kit | Runs only inside a project where you start it. Community extensions are other people's code | Use the core; read an extension before adding it |
| [microsoft/TokenEconomizer](https://github.com/microsoft/TokenEconomizer) 0.1.0 | Lowers the cost of agent sessions | Hooks on every session. Can remove tools through `permissions.deny`. Its judge starts `claude -p`, which follows your terminal settings, **including a third-party proxy if one is configured there** | Use with `toolprune=propose`, `loopguard=off`, `feedback=off` |
| [EL4CTEO/fast-anything](https://github.com/EL4CTEO/fast-anything) 3.2.0 | Finds and proves speed-ups | One month old, one maintainer, native binaries, npm provenance present, no install scripts. The name with a hyphen, `fast-anything.com`, is [reported as malware](https://github.com/EL4CTEO/fast-anything/issues/219) | Use from npm only, on trusted projects |
| [garrytan/gstack](https://github.com/garrytan/gstack) 7a96b7f | Role skills for a coding agent | Telemetry off by default; update check and a second-model review that sends code to another CLI are on by default. The author's own tests show a clear gain for the review panel and none for merely having it installed | Use with the prefix, hooks off, network features off |
| [vercel-labs/skills](https://github.com/vercel-labs/skills), `find-skills` | Finds and installs skills | The skill is plain text. The CLI sends anonymous usage data unless `DISABLE_TELEMETRY=1` | Use the skill; read what it finds before installing |
| [usestrix/strix](https://github.com/usestrix/strix) | Autonomous penetration testing | Needs Docker and a model key. Real exploitation, so only against your own copy or staging | Optional second opinion after `/sapa:audit` |
| [BaaRai/ARTEX](https://github.com/BaaRai/ARTEX) | Autonomous penetration testing platform | Two months old, several competing forks, needs PostgreSQL and access to the Docker socket (in effect, root on the host), AGPL-3.0. No independent review found | Not installed. Try only on a separate machine |
| [alebeck/boring](https://github.com/alebeck/boring) | SSH tunnel manager | No Windows build in the last 12 releases | Not installed. `ssh -L` does the same |

Public skill catalogues are a real attack path: [Snyk found confirmed malicious payloads in 76 of 3,984 skills](https://snyk.io/blog/toxicskills-malicious-ai-agent-skills-clawhub/). Before adding any skill: read all of its files, look for "prerequisites" that download something, look for hidden characters, pin the version.
