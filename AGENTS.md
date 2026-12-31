# AGENTS.md

Project authority for `adversarial-review-loop`. Read this before changing anything here.

v3, the enforcement gate, its rules, invariant index and design notes, are kept at the
`adversarial-review-loop--v3.0.1` tag; they describe code that no longer exists. A docstring that
still says "the shell gate" or "the retired Bash gate" is history, kept where it explains why the
code is shaped as it is. A docstring that still describes v3 machinery (leases, arming, a
`PreToolUse` denial, a state root under `XDG_STATE_HOME`) is stale, not an instruction: fix it
when you touch the code.

For **how to review** a change to this repo, use the `adversarial-review` skill in
`.agents/skills/`.

## What this is

A Claude Code plugin that gives an implementing agent an external adversarial review per phase of
an agreed plan. The user provides a plan, Claude implements it phase by phase, and each phase is
reviewed before Claude moves on. A plan may span several git repositories and non-git folders.

v4 enforces nothing. It is not a security boundary: the agent being reviewed can bypass the loop,
and the design does not try to stop it. What it must get right is the review itself: the reviewer
sees exactly the phase's changes, its verdict is parsed strictly, and no failure is ever reported
as an approval.

The architecture ([docs/architecture.md](docs/architecture.md) has the long form):

- **The mod** (`hooks/mod.ts`): the orchestrator and UI. It registers the tools
  Claude calls (`set_phases`, `add_root`, `review`, `ask_user`), the reviewer subagent, the slash
  commands, and the band and review pane.
- **The engine** (`scripts/arl/`, Python): workspace roots and snapshots, the review bundle,
  prompt composition, contract parsing and the verdict, stall detection, reports, and the run
  state under `<launch dir>/.arl/`. It is a CLI with JSON in and out, run by the mod.

## Rules that hold in every change

1. **No failure is an approval.** A bundle that cannot be built, a reviewer that times out, exits
   non-zero, says nothing, breaks the output contract or gives an unknown verdict is
   `OP_FAILURE` or `NEEDS_HUMAN`, never `APPROVED`. The reviewer's own verdict is advisory: an
   actionable finding at or above `block_severity` blocks whatever it concluded.
2. **The reviewer sees the whole phase.** The evidence is the diff from the last approved snapshot
   to the current one, for every root, including untracked files. A path left out of the bundle
   is a change nobody reviewed. The one exception is a git root's starting base when its checkout
   left the base's line of history: a starting base that was a clean checkout of commit C moves
   to the merge-base of C and `HEAD` (`workspace.follow_moves`), since what C's line has since is
   the repository before the run, in neither the result nor the base. Only a starting base, only
   with the commit `HEAD` was as it was taken, and never an empty one: an approved base is the
   run's own work and never moves. Every move is said to the reviewer and to Claude.
3. **The engine's stdout is its answer.** Subcommands write their result to stdout; diagnostics go
   to stderr through `arl.util.log`. A stray `print` corrupts what the mod reads.
4. **Nothing is written inside a reviewed repository's tracked content.** Snapshots use a
   throwaway `GIT_INDEX_FILE`, and `sys.pycache_prefix` keeps `__pycache__` out of both the
   plugin and the reviewed tree.
5. **The engine runs only as `python3 -I "$PLUGIN_ROOT/scripts/arl-bootstrap.py"`.** Never
   `python3 -m arl` and never `uv run`: either would let the current directory's files shadow the
   engine's modules.

## Layout

| Path | What lives there |
| --- | --- |
| `hooks/mod.ts` | the mod: registers the tools, the reviewer agent and every hook; `hooks/hooks.json` names it |
| `hooks/flow.ts` | the loop: each tool's flow, a review round on either harness, asking the user, root registration, continuation |
| `hooks/reviewer.ts`, `engine.ts`, `text.ts` | the reviewer subagent (spawn, wait, permissions), running the engine, and the text Claude and the reviewer read |
| `hooks/commands.ts` | the person's slash commands, all prefixed `arl-` (Claude Code ships `/status`, `/resume` and `/config`) |
| `hooks/ui.tsx`, `types/index.d.ts` | the band and the review pane, and the session state they draw (its contract) |
| `scripts/arl.sh` | launcher: finds a Python 3.12 or newer and runs the bootstrap |
| `scripts/arl-bootstrap.py` | trusted absolute entrypoint; establishes `sys.path` and `sys.pycache_prefix` before `arl` is imported |
| `scripts/arl/cli.py` | subcommand dispatch: argv in, one JSON answer on stdout |
| `scripts/arl/commands.py` | the command table: `init`, `resume`, `set-phases`, `root-add`, `root-remove`, `root-baseline`, `attach`, `status`, `report`, `config`, `model`, `stats`, `pause`, `stop`, `finish`, `accept`, `next-action`, `ask-user`, `answered`, and the `review` subcommands |
| `scripts/arl/configcmd.py` | `config`: every key with its layer, or set or unset one key |
| `scripts/arl/modelcmd.py` | `model` (`/arl-model`): this run's own reviewer model, its checks, never written to a file |
| `scripts/arl/state.py` | the run state in `<launch dir>/.arl/state.json`: stages, approvals, tickets, the rounds and failed rounds with their usage, the dispositions stated, `next_action` |
| `scripts/arl/workspace.py` | workspace roots: git and shadow snapshots, nested-repository discovery, late baselines |
| `scripts/arl/contract.py` | the reviewer output contract: `FINDING`/`SUPERSEDES`/`RESOLVED` grammar, `parse`, the recomputed verdict, the replay of a phase's earlier blocking findings (what is still open, what closed each), the late-round scope type, finding ids, `done when` |
| `scripts/arl/review.py` | the review pipeline: `review prepare`/`record`/`run-external`, dispositions, repair, failure budgets, stalls |
| `scripts/arl/bundle.py` | the review bundle: alias-prefixed diff chunks per root, `range.txt`, `verification.txt`, prior rounds with their "Still open" list, prompt composition |
| `scripts/arl/runner.py` | running the reviewer: the bounded runner, transcript reduction, failure classification |
| `scripts/arl/harness/`, `reviewer_probe.py` | the reviewer-CLI seam; `opencode.py` is the one external harness, and the probe lists its models |
| `scripts/arl/gitsnap.py` | temp-index snapshot, oversized guard, submodule detection |
| `scripts/arl/oscillation.py` | stall detection across rounds |
| `scripts/arl/guidance.py` | project review guidance: each root's review skill and the `review_guide` file |
| `scripts/arl/report.py` | report storage and the text Claude sees |
| `scripts/arl/stats.py` | `stats` (`/arl-stats`): each round's model, usage and findings from `round_history` and `failure_history`; display only |
| `scripts/arl/atomic.py`, `config.py`, `globmatch.py`, `util.py`, `errors.py` | shared plumbing |
| `prompts/*.md` | the reviewer prompts |
| `tests/unit/` | pytest unit tests; shared fixtures in `conftest.py`, run fixtures in `run_common.py`, reviewer stand-ins in `reviewer_common.py` |
| `tests/mod/` | the mod's tests under `claude plugin test`; the scripted engine and user in `world.ts` |
| `tests/selftest.sh` | smoke test for `scripts/arl.sh` |
| `tests/bench/` | the reviewer benchmark: `bench.py`, the seeded phases in `seeds/`, the baseline in its `README.md`; calls models, never part of `make test` |
| `tests/STEP0.md` | live-session measurements of the Claude Code host; Session J covers the v4 mod surface, Session M Code Mode |

## Generated: never hand-edit

- `.claude-plugin/types/`: the API types Claude Code writes when it loads the plugin from a
  checkout; untracked.
- `.mk/help.mk`, `.mk/pre-commit.mk` and `scripts/bootstrap-mk-common.sh`: fetched from
  `leinardi/make-common`, refreshed with `make mk-common-update`.

## Pull request reviews

[ai-code-review](https://github.com/leinardi/ai-code-review) reviews every pull request with Claude
(`.github/workflows/ai-review.yaml`, settings in `.ai-code-review.yaml`; the versions on `main`
count). The App `leinardi-ai-review-public` posts the results. It replaces CodeRabbit: do not comment
`@coderabbitai` any more.

- **It starts by itself** when a pull request is opened, marked ready or pushed to. Comment `/review`,
  with nothing else in the comment, to get a review again or after a failed one. Every review uses the
  maintainer's Claude plan, so push finished work, not every small step.
- **One comment is the summary**, edited after each round: the result, the open findings and a prompt
  with all of them. New findings on the diff also get inline comments. Older reviews are hidden.
- **Check each finding against the code.** Fix it, or answer in its conversation why it does not hold:
  the next round reads the answer. Conversations about fixed findings are resolved automatically.
- **The required check `ai-code-review (main)`** is green when nothing blocks the merge, yellow while
  there is no result, and red for blocking findings or a failed review; its text gives the reason.
- **Approvals:** the App approves the maintainer's pull requests when nothing blocks them. It never
  approves those of bots, such as Dependabot, or from forks: they get the comment, the check and,
  where something blocks, a request for changes, and the maintainer decides. A fork's pull request
  needs a `/review` from the maintainer for each commit.
- A push makes the approval outdated, and a pull request has to be up to date with `main`: update it
  once, right before the merge.

## Working on it

```console
make dev-deps     # install the pinned dev dependencies (once per checkout)
make test         # unit tests and the arl.sh smoke test; no model is called
make test-unit    # the pytest half only
make test-accept  # tests/selftest.sh only
make test-mod     # the mod under `claude plugin test`; needs the claude binary
make check        # pre-commit: shellcheck, markdownlint, yamllint, actionlint, ruff, mypy, eslint, tsc, licence headers
make sync-pins    # propagate requirements-dev.txt into .pre-commit-config.yaml
make bench-baseline  # the reviewer benchmark's round-1 matrix (tests/bench/README.md); calls models and costs money
```

`make test` must pass before any commit, and a behaviour change needs a test that fails on the old
code. The plugin's runtime needs only `python3` and the standard library; `requirements-dev.txt` is
for development.

**`make check` only sees files git already knows about.** Run `git add -N` on every new file before
`make check`. It also runs fix-capable hooks, so check `git status --short` afterwards.

Every Python, shell, TypeScript and JavaScript source, the Makefile and the repo-local `.mk`
fragments carry the GPL-3.0-or-later header (the IntelliJ "GNU GPLv3" profile in
`.idea/copyright/`; in Python, after the module docstring). The `check-license-headers` hook of
`leinardi/make-common` enforces it, as `.license-headers.conf` tells it to. A new file takes the year
of its first commit. YAML, JSON and Markdown are exempt.

### Python conventions

- Python 3.12, standard library only at runtime.
- `ruff` (`.ruff.toml`) and `mypy --strict` (`mypy.ini`) must both be clean.
- One module per concern; state is passed explicitly, never through a module-level global.
- `__all__` is declared on every module and is its actual public surface.

### Commits

All commits are Conventional Commits 1.0.0 **with a scope**: `<type>(<scope>)[!]: <description>`,
enforced by the `commit-msg` hook and CI. A change users receive (`scripts/`, `hooks/`, `types/`,
`prompts/`, `.claude-plugin/`) is `feat` or `fix`; anything else (CI, tests, docs, tooling) is
another type. svu derives the release from these types, so a wrong type ships a wrong version; see
[`docs/release.md`](docs/release.md). Work lands on a topic branch and merges to `main` through a
pull request; a multi-phase plan gets one reviewed commit per phase.
