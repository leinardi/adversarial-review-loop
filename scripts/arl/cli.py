"""Subcommand dispatch: parse the argv, run the command, print its one JSON answer.

Rule 3: stdout carries only the answer. A refusal is still an answer -- ``{"ok": false,
"code": ..., "error": ...}`` with exit status 1 -- so the mod reads every outcome the same way;
a usage error goes to stderr with status 2.
"""

#  This file is part of adversarial-review-loop.
#
#  Copyright (c) 2026 Roberto Leinardi
#
#  adversarial-review-loop is free software: you can redistribute it and/or modify
#  it under the terms of the GNU General Public License as published by
#  the Free Software Foundation, either version 3 of the License, or
#  (at your option) any later version.
#
#  adversarial-review-loop is distributed in the hope that it will be useful,
#  but WITHOUT ANY WARRANTY; without even the implied warranty of
#  MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
#  GNU General Public License for more details.
#
#  You should have received a copy of the GNU General Public License
#  along with adversarial-review-loop.  If not, see <http://www.gnu.org/licenses/>.

from __future__ import annotations

import argparse
import json
import signal
import sys
from pathlib import Path
from typing import Any, NoReturn

from arl.commands import COMMANDS
from arl.errors import OcrlError, StateLoadError
from arl.state import RunError, run_paths
from arl.util import log, log_exception

__all__ = ["USAGE", "end_on_sigterm", "main"]

USAGE = """usage: arl.sh [--dir LAUNCH_DIR] <subcommand> [args]

  init --plan FILE [--root DIR]... [--new] [--model M]
                                             start a run (--new archives the current one;
                                             --model: this run's reviewer model on every round)
  resume [--session ID]                      continue the run in this session
  set-phases [--replan]                      read a JSON array of phase descriptions on stdin
  root-add PATH [--not-scratch] [--base REV] register a root before changing it (--not-scratch:
                                             refuse a temp or Claude Code folder; --base: offer
                                             REV first as its baseline, when it has none)
  root-baseline ALIAS (--commit REV | --empty | --current) [--run ID]
                                             a late root's baseline (--run: only in run ID)
  root-remove ALIAS|PATH [--undo | --with-nested (--dry-run | --expect A,B)] [--run ID]
              [--expect-baselines A=set,B=unknown]
                                             drop a root registered by mistake (--undo: only
                                             while unchanged, for a write that did not run;
                                             --with-nested: and every root inside it, which
                                             must be exactly the --expect aliases; --dry-run:
                                             answer that set and change nothing; --run: only
                                             in run ID; --expect-baselines: only while each
                                             has the baseline state given)
  attach [--session ID]                      a session starts: the run, and another session's review
  report [N]                                 the newest stored report, or the N-th
  config                                     show, set or unset a key; arguments as text on stdin
  model [set all|first|late M | reset [all|first|late]]
                                             this run's reviewer model, never written to a file
  status [--json] [--context | --peek]       the run summary (--context: and what a resumed
                                             session is told about it; --peek: without waiting
                                             for the lock)
  stats [--json]                             what each review round cost and found
  pause | stop | finish | accept             user decisions
  next-action                                whether the loop continues after a turn
  review prepare [--session ID]              prepare the current stage's review; optional JSON
                                             {"verification": [...], "dispositions": [...]} on stdin
  review record ID (--answer FILE | --failed transient|operational|model [--error TEXT])
                   [--usage JSON]            what the subagent round cost, for the report
  review run-external ID [--deadline-sec N]  run the opencode reviewer and record its answer
                                             (--deadline-sec: all of it, repair included,
                                             within N seconds)
  review abandon ID                          retire an interrupted review; no failure is counted

Every subcommand prints one JSON object on stdout.
"""


class _Parser(argparse.ArgumentParser):
    def error(self, message: str) -> NoReturn:
        sys.stderr.write(f"arl: {message}\n{USAGE}")
        raise SystemExit(2)


def _root_parsers(sub: Any) -> None:
    """The workspace-root commands: ``root-add``, ``root-baseline``, ``root-remove``."""
    root_add = sub.add_parser("root-add", add_help=False)
    root_add.add_argument("path")
    root_add.add_argument("--not-scratch", action="store_true")
    root_add.add_argument("--base", default=None)
    baseline = sub.add_parser("root-baseline", add_help=False)
    baseline.add_argument("alias")
    choice = baseline.add_mutually_exclusive_group(required=True)
    choice.add_argument("--commit", default=None)
    choice.add_argument("--empty", action="store_const", const="empty", dest="choice")
    choice.add_argument("--current", action="store_const", const="current", dest="choice")
    baseline.add_argument("--run", default=None)
    remove = sub.add_parser("root-remove", add_help=False)
    remove.add_argument("root")
    remove.add_argument("--undo", action="store_true")
    remove.add_argument("--with-nested", action="store_true")
    remove.add_argument("--expect", default=None)
    remove.add_argument("--expect-baselines", default=None)
    remove.add_argument("--run", default=None)
    remove.add_argument("--dry-run", action="store_true")


def _parser() -> argparse.ArgumentParser:
    parser = _Parser(prog="arl.sh", add_help=False)
    parser.add_argument("--dir", default=".")
    sub = parser.add_subparsers(dest="command", parser_class=_Parser)
    init = sub.add_parser("init", add_help=False)
    init.add_argument("--plan", required=True)
    init.add_argument("--root", action="append", dest="roots", default=[])
    init.add_argument("--new", action="store_true")
    init.add_argument("--model", default="")
    phases = sub.add_parser("set-phases", add_help=False)
    phases.add_argument("--replan", action="store_true")
    _root_parsers(sub)
    sub.add_parser("attach", add_help=False).add_argument("--session", default="")
    sub.add_parser("report", add_help=False).add_argument("number", nargs="?", type=int, default=None)
    sub.add_parser("config", add_help=False)
    sub.add_parser("model", add_help=False).add_argument("words", nargs="*")
    status = sub.add_parser("status", add_help=False)
    # Accepted and ignored: every answer is JSON already, and the plan's spelling is `status --json`.
    status.add_argument("--json", action="store_true", dest="_json")
    status.add_argument("--context", action="store_true")
    status.add_argument("--peek", action="store_true")
    # The same: the answer carries the text and the figures both.
    sub.add_parser("stats", add_help=False).add_argument("--json", action="store_true", dest="_json")
    resume = sub.add_parser("resume", add_help=False)
    resume.add_argument("--session", default="")
    ask = sub.add_parser("ask-user", add_help=False)
    ask.add_argument("--question", required=True)
    ask.add_argument("--keep", action="store_true")
    sub.add_parser("answered", add_help=False).add_argument("--hold-id", default=None, dest="hold_id")
    for name in ("pause", "stop", "finish", "accept", "next-action"):
        sub.add_parser(name, add_help=False)
    review = sub.add_parser("review", add_help=False).add_subparsers(dest="action", parser_class=_Parser)
    prepare = review.add_parser("prepare", add_help=False)
    prepare.add_argument("--session", default="")
    record = review.add_parser("record", add_help=False)
    record.add_argument("review_id")
    outcome = record.add_mutually_exclusive_group(required=True)
    outcome.add_argument("--answer")
    outcome.add_argument("--failed", choices=("transient", "operational", "model"))
    record.add_argument("--error", default="")
    record.add_argument("--usage", default="")
    external = review.add_parser("run-external", add_help=False)
    external.add_argument("review_id")
    external.add_argument("--deadline-sec", type=int, default=None)
    review.add_parser("abandon", add_help=False).add_argument("review_id")
    return parser


#: The first word of every subcommand: ``review prepare`` is the ``review-prepare`` command.
_TOP_LEVEL: frozenset[str] = frozenset(name.split("-", 1)[0] if name.startswith("review-") else name for name in COMMANDS)

#: Subcommands whose stdin is read, and the key it lands under.
_STDIN: dict[str, str] = {
    "config": "args",
    "set-phases": "phases",
    "review-prepare": "stdin",
}


def _read_stdin(name: str) -> Any:
    """What a command reads on stdin: JSON, except ``config``'s arguments, which are text.

    Unreadable input becomes ``None``, which the command refuses with its own code.
    """
    try:
        raw = sys.stdin.read()
    except ValueError:  # UnicodeDecodeError included
        return None
    if name == "config":
        return raw
    if name == "review-prepare" and not raw.strip():
        return None
    try:
        value = json.loads(raw)
    except ValueError:
        # Verification that cannot be read is refused, not dropped: the reviewer would be told
        # nothing was reported.
        return "malformed" if name == "review-prepare" else None
    if name == "review-prepare" and not isinstance(value, dict):
        return "malformed"
    return value


def _answer(payload: dict[str, Any], status: int) -> int:
    sys.stdout.write(json.dumps(payload, ensure_ascii=False) + "\n")
    return status


def _terminated(signum: int, _frame: object) -> None:
    """End on ``SIGTERM`` by unwinding, so a running reviewer's process group is killed on the
    way out (:func:`arl.runner.run_bounded`) and the state lock is released.

    The mod kills the engine when the person interrupts a review it streams; the reviewer runs in
    a session of its own and would otherwise outlive it.
    """
    raise SystemExit(128 + signum)


def end_on_sigterm() -> None:
    """Make ``SIGTERM`` unwind the engine (:func:`_terminated`); the bootstrap calls it once."""
    signal.signal(signal.SIGTERM, _terminated)


def main(argv: list[str]) -> int:
    if not argv or argv[0] in ("-h", "--help", "help"):
        sys.stdout.write(USAGE)
        return 0
    if argv[0] not in _TOP_LEVEL and not argv[0].startswith("-"):
        sys.stderr.write(f"arl: unknown subcommand {argv[0]!r}\n{USAGE}")
        return 2
    parsed = vars(_parser().parse_args(argv))
    name = parsed.pop("command", None)
    parsed.pop("_json", None)
    action = parsed.pop("action", None)
    if name == "review":
        if action is None:
            sys.stderr.write(USAGE)
            return 2
        name = f"{name}-{action}"
    if name is None:
        sys.stderr.write(USAGE)
        return 2
    if name == "root-baseline" and parsed.get("commit") is not None:
        parsed["choice"] = "commit"
    if name in _STDIN:
        parsed[_STDIN[name]] = _read_stdin(name)
    if name == "review-prepare":
        # Both halves refuse alike when the document could not be read.
        payload = parsed.pop("stdin")
        parsed["verification"] = payload.get("verification") if isinstance(payload, dict) else payload
        parsed["dispositions"] = payload.get("dispositions") if isinstance(payload, dict) else payload
    return _run(name, parsed)


def _run(name: str, parsed: dict[str, Any]) -> int:
    """Run one command and print its answer, a refusal or failure included."""
    try:
        return _answer(COMMANDS[name](run_paths(Path(parsed.pop("dir"))), parsed), 0)
    except RunError as exc:
        return _answer({"ok": False, "code": exc.code, "error": str(exc)}, 1)
    except StateLoadError as exc:
        log(f"{name}: {exc}")
        return _answer({"ok": False, "code": "state-corrupt", "error": f"{exc}; start over with /arl-implement --new <plan>"}, 1)
    except OcrlError as exc:
        log(f"{name}: {exc}")
        return _answer({"ok": False, "code": str(getattr(exc, "code", "error")), "error": str(exc)}, 1)
    except Exception as exc:  # noqa: BLE001 - the mod must get an answer, never a bare traceback
        log_exception()
        return _answer({"ok": False, "code": "internal", "error": f"{type(exc).__name__}: {exc}"}, 1)
