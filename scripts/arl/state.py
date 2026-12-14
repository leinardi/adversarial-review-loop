"""The run state: one ``state.json`` under ``<launch dir>/.arl/``, and every transition on it.

Layout::

    <launch dir>/.arl/
        state.json          the document below
        lock                held across every read-modify-write
        plan.md             the plan as it was handed to ``init``
        shadow/<alias>.git  the snapshot repository of each non-git root
        runs/<run id>/      an earlier run, archived by ``init --new``

The document holds the run id, the plan, the phases and their revision, the roots, the
approvals, the round counter of the current stage, the pending review ticket and whatever the
run is waiting on the user for, or what Claude asked them. It is the one source :func:`next_action` answers from, so the
mod never decides on its own whether the loop goes on.

**Stages.** A run with no phases is in ``plan``; with an unapproved phase, in ``phase``; after the
last phase approval it is in ``final`` when a final review is required (``final_review`` frozen
at ``init``, or ``/arl-finish``), and ``done`` otherwise. ``status`` turns ``complete`` only on the
approval that leaves nothing in front of the run, so a required final review is never skipped.

v4 enforces nothing, and this file is not a trust boundary: an agent can edit it. What the
document must get right is that no transition reports an approval nobody gave (AGENTS.md rule 1).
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

import json
import os
import secrets
import time
from collections.abc import Iterator, Mapping, Sequence
from contextlib import contextmanager
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Final, Literal

from arl.atomic import locked, write_private_atomic
from arl.errors import OcrlError, StateLoadError

__all__ = [
    "ASK_USER",
    "DISPOSITION_STATUSES",
    "MODEL_OVERLAY_KEYS",
    "RUN_DIR_NAME",
    "STATE_VERSION",
    "STATUSES",
    "WAIT_KINDS",
    "RunError",
    "RunPaths",
    "RunState",
    "locked_run_dir",
    "locked_state",
    "new_document",
    "next_action",
    "repositories",
    "resume_context",
    "run_overlay",
    "run_paths",
    "start_prompt",
    "state_stamp",
]

RUN_DIR_NAME: Final = ".arl"
STATE_VERSION: Final = 4

#: ``active`` runs; ``paused`` and ``stopped`` wait for ``resume``; ``complete`` is final.
STATUSES: Final = ("active", "paused", "stopped", "complete")

#: The decisions a run can be waiting on the user for, besides a root's baseline (which is read
#: off the roots themselves, so it cannot go stale).
WAIT_KINDS: Final = ("stall", "failures", "oversized", "needs-human", "model")

#: The waits only the user ends; the others clear once their condition is gone. ``model`` is a
#: reviewer model that cannot be used: another review on it would fail the same way.
_DECISIONS: Final = frozenset({"stall", "needs-human", "model"})

Stage = Literal["plan", "phase", "final", "done"]


class RunError(OcrlError):
    """A command refused on the state it found. ``code`` is the stable token the mod branches on."""

    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code


@dataclass(frozen=True)
class RunPaths:
    """Where one launch directory keeps its run."""

    launch_dir: Path
    run_dir: Path

    @property
    def state_file(self) -> Path:
        return self.run_dir / "state.json"

    @property
    def lock_file(self) -> Path:
        return self.run_dir / "lock"

    @property
    def plan_file(self) -> Path:
        return self.run_dir / "plan.md"

    @property
    def shadow_dir(self) -> Path:
        return self.run_dir / "shadow"

    @property
    def runs_dir(self) -> Path:
        return self.run_dir / "runs"


def run_paths(launch_dir: Path) -> RunPaths:
    """The run layout under ``launch_dir``, which is resolved so every stored path is absolute."""
    resolved = launch_dir.resolve()
    return RunPaths(launch_dir=resolved, run_dir=resolved / RUN_DIR_NAME)


#: The keys a run's model overlay may hold.
MODEL_OVERLAY_KEYS: Final = ("model", "late_model")


def new_document(*, plan_source: str, final_review: bool) -> dict[str, Any]:
    """A fresh run: no phases, no roots yet (``init`` adds them), ``active``."""
    return {
        "version": STATE_VERSION,
        "run_id": secrets.token_hex(6),
        "created_at_ns": time.time_ns(),
        "status": "active",
        "plan": {"file": "plan.md", "source": plan_source},
        "phases": [],
        "phases_revision": 0,
        "roots": [],
        "approvals": [],
        "rounds": 0,
        "round_history": [],
        # Rounds that failed (OP_FAILURE, NEEDS_HUMAN): what they cost, for /arl-stats only.
        "failure_history": [],
        # What the implementer stated about earlier findings (`review`'s dispositions), by id.
        "dispositions": [],
        "review_seq": 0,
        "stall_floor": 0,
        "failures": 0,
        "transient_failures": 0,
        "final_review": final_review,
        "final_requested": False,
        "final_approved": False,
        "pending_ticket": None,
        "last_ticket": None,
        "waiting": None,
        # What Claude asked the user (`ask_user`), until the user answers: the loop holds meanwhile.
        "asked_user": None,
        "last_continuation": "",
        # Aliases of removed roots: never given again, since round history and stall anchors
        # still name them.
        "retired_aliases": [],
    }


#: Every key and the type it must hold. A document missing one, or holding the wrong type, is
#: refused as a whole rather than half-read: a run whose approvals cannot be read must not
#: continue as if it had none.
_SCHEMA: Final[Mapping[str, type | tuple[type, ...]]] = {
    "version": int,
    "run_id": str,
    "created_at_ns": int,
    "status": str,
    "plan": dict,
    "phases": list,
    "phases_revision": int,
    "roots": list,
    "approvals": list,
    "rounds": int,
    "round_history": list,
    "review_seq": int,
    "stall_floor": int,
    "failures": int,
    "transient_failures": int,
    "final_review": bool,
    "final_requested": bool,
    "final_approved": bool,
    "pending_ticket": (dict, type(None)),
    "last_ticket": (dict, type(None)),
    "waiting": (dict, type(None)),
    "last_continuation": str,
}


#: Keys added after the first v4 states were written, and what a document without one holds.
#: Absent is read as empty; present, the key must still hold its type.
_LATER_KEYS: Final[Mapping[str, type]] = {"failure_history": list, "dispositions": list}

#: Optional keys added later: absent is read as ``None``; present, a dict or ``None``.
_LATER_OPTIONAL: Final = ("asked_user",)

#: What a disposition may say of a finding.
DISPOSITION_STATUSES: Final = ("fixed", "rejected")


def _validated(document: object) -> dict[str, Any]:
    if not isinstance(document, dict):
        raise StateLoadError("state.json does not hold an object")
    if document.get("version") != STATE_VERSION:
        raise StateLoadError(f"state.json is version {document.get('version')!r}, this engine reads {STATE_VERSION}")
    for key, later in _LATER_KEYS.items():
        document.setdefault(key, later())
        if not isinstance(document[key], later):
            raise StateLoadError(f"state.json field {key!r} is malformed")
    for key in _LATER_OPTIONAL:
        document.setdefault(key, None)
        if document[key] is not None and not (isinstance(document[key], dict) and isinstance(document[key].get("question"), str)):
            raise StateLoadError(f"state.json field {key!r} is malformed")
    for key, kind in _SCHEMA.items():
        if not isinstance(document.get(key), kind) or (kind is int and isinstance(document.get(key), bool)):
            raise StateLoadError(f"state.json field {key!r} is missing or malformed")
    if document["status"] not in STATUSES:
        raise StateLoadError(f"state.json has an unknown status {document['status']!r}")
    if not all(isinstance(phase, str) for phase in document["phases"]):
        raise StateLoadError("state.json phases are not all text")
    for root in document["roots"]:
        if (
            not isinstance(root, dict)
            or not all(isinstance(root.get(key), str) for key in ("alias", "path", "kind", "baseline", "start_tree", "approved_tree"))
            or root["kind"] not in ("git", "dir")
            or root["baseline"] not in ("set", "unknown")
            or (root["baseline"] == "set" and not (root["start_tree"] and root["approved_tree"]))
        ):
            raise StateLoadError("state.json holds a malformed root")
        _migrate_candidates(root)
    return document


def _migrate_candidates(root: dict[str, Any]) -> None:
    """Give a root its baseline ``candidates``. A state file written before they existed may hold
    one ``proposed`` commit instead: it becomes the only candidate. A malformed entry is dropped."""
    proposed = root.pop("proposed", "")
    offered = root.get("candidates")
    if offered is None:
        offered = [{"commit": proposed, "why": "start"}] if isinstance(proposed, str) and proposed else []
    entries = offered if isinstance(offered, list) else []
    if not isinstance(root.get("suggested", ""), str):
        root.pop("suggested")
    root["candidates"] = [
        {"commit": entry["commit"], "why": entry["why"]}
        for entry in entries
        if isinstance(entry, dict) and isinstance(entry.get("commit"), str) and entry["commit"] and isinstance(entry.get("why"), str)
    ]


class RunState:
    """The loaded document, with the transitions every command applies to it.

    Never constructed directly by a command: :func:`locked_state` loads it under the lock, and
    only a command holding that lock may call :meth:`save`.
    """

    def __init__(self, paths: RunPaths, data: dict[str, Any]) -> None:
        self.paths = paths
        self.data = data
        #: The state file as this run was read or last saved (:func:`state_stamp`), ``""`` when
        #: neither happened yet.
        self.stamp = ""

    # -- persistence --------------------------------------------------------

    @classmethod
    def load(cls, paths: RunPaths) -> RunState | None:
        """The run under ``paths``, ``None`` when there is none, or :class:`StateLoadError`.

        Read and stamped (:func:`state_stamp`) through one open file: a save replaces the file
        by a rename, never in place, so what is read is the save the stamp names, lock or no lock.
        """
        try:
            with paths.state_file.open("rb") as handle:
                info = os.fstat(handle.fileno())
                raw = handle.read().decode("utf-8")
        except FileNotFoundError:
            return None
        except (OSError, UnicodeDecodeError) as exc:
            raise StateLoadError(f"cannot read {paths.state_file}: {exc}") from exc
        try:
            document = json.loads(raw)
        except ValueError as exc:
            raise StateLoadError(f"{paths.state_file} is not JSON: {exc}") from exc
        run = cls(paths, _validated(document))
        run.stamp = _stamp_of(info)
        return run

    def save(self) -> None:
        text = json.dumps(self.data, indent=2, sort_keys=True, ensure_ascii=False) + "\n"
        write_private_atomic(self.paths.state_file, text, root=self.paths.run_dir)
        self.stamp = state_stamp(self.paths.state_file)

    # -- reading ------------------------------------------------------------

    @property
    def run_id(self) -> str:
        return str(self.data["run_id"])

    @property
    def status(self) -> str:
        return str(self.data["status"])

    @property
    def phases(self) -> list[str]:
        return list(self.data["phases"])

    @property
    def roots(self) -> list[dict[str, Any]]:
        return list(self.data["roots"])

    @property
    def approved_phases(self) -> int:
        return sum(1 for entry in self.data["approvals"] if isinstance(entry, dict) and entry.get("stage") == "phase")

    @property
    def final_required(self) -> bool:
        return bool(self.data["final_review"] or self.data["final_requested"])

    def stage(self) -> Stage:
        if not self.data["phases"]:
            return "plan"
        if self.approved_phases < len(self.data["phases"]):
            return "phase"
        if self.final_required and not self.data["final_approved"]:
            return "final"
        return "done"

    def current_phase(self) -> int:
        """The 1-based phase under work, or ``0`` outside the ``phase`` stage."""
        return self.approved_phases + 1 if self.stage() == "phase" else 0

    def label(self) -> str:
        """The name the current stage's reviews are recorded under: ``phase<N>`` or ``final``."""
        return "final" if self.stage() == "final" else f"phase{self.current_phase()}"

    def rounds_of(self, label: str) -> list[dict[str, Any]]:
        """``round_history`` entries of ``label`` under the current phase list.

        A replan renumbers what ``phase<N>`` means, and reopens the work a final review judged,
        so earlier rounds count only when they were recorded against this ``phases_revision``.
        """
        revision = self.data["phases_revision"]
        return [
            entry
            for entry in self.data["round_history"]
            if isinstance(entry, dict) and entry.get("label") == label and entry.get("revision") == revision
        ]

    def dispositions_of(self, label: str) -> dict[str, dict[str, Any]]:
        """What the implementer stated about ``label``'s findings under the current phase list, by
        finding id. A malformed entry is skipped: a statement is shown to the reviewer as evidence,
        and decides nothing."""
        revision = self.data["phases_revision"]
        out: dict[str, dict[str, Any]] = {}
        for entry in self.data["dispositions"]:
            if (
                isinstance(entry, dict)
                and entry.get("label") == label
                and entry.get("revision") == revision
                and isinstance(entry.get("id"), str)
                and entry.get("status") in DISPOSITION_STATUSES
                and isinstance(entry.get("note"), str)
            ):
                out[entry["id"]] = entry
        return out

    def state_dispositions(self, label: str, stated: Sequence[Mapping[str, str]], *, seq: int) -> None:
        """Record ``stated`` for ``label``, stated for review ``seq``: a later statement about the
        same finding replaces the earlier one."""
        revision = self.data["phases_revision"]
        ids = {entry["id"] for entry in stated}
        kept = [
            entry
            for entry in self.data["dispositions"]
            if not (isinstance(entry, dict) and entry.get("label") == label and entry.get("revision") == revision and entry.get("id") in ids)
        ]
        kept.extend(
            {"label": label, "revision": revision, "id": entry["id"], "status": entry["status"], "note": entry["note"], "seq": seq}
            for entry in stated
        )
        self.data["dispositions"] = kept

    def next_review_seq(self) -> int:
        self.data["review_seq"] += 1
        return int(self.data["review_seq"])

    def unknown_baselines(self) -> list[dict[str, Any]]:
        return [root for root in self.data["roots"] if root.get("baseline") == "unknown"]

    def root(self, alias: str) -> dict[str, Any] | None:
        return next((root for root in self.data["roots"] if root.get("alias") == alias), None)

    # -- transitions --------------------------------------------------------

    def require_status(self, *allowed: str) -> None:
        if self.status not in allowed:
            raise RunError(f"run-{self.status}", f"the run is {self.status}")

    def set_phases(self, phases: Sequence[str], *, replan: bool) -> None:
        """Replace the phase list.

        Before any approval the whole list is replaced. After one, only ``replan`` may change
        it, and then ``phases`` is the **remaining** list: the approved phases are kept as they
        were reviewed, and the new entries follow them. Either way the revision moves and any
        pending ticket is invalidated, since a review prepared against the old list would be
        recorded against a phase that no longer exists.
        """
        self.require_status("active", "paused")
        cleaned = [phase.strip() for phase in phases]
        if not cleaned or any(not phase for phase in cleaned):
            raise RunError("bad-phases", "set_phases needs a non-empty list of non-empty phase descriptions")
        approved = self.approved_phases
        if approved and not replan:
            raise RunError("phases-approved", f"{approved} phase(s) are already approved; changing the list needs --replan")
        kept = self.data["phases"][:approved]
        if approved and [phase.casefold() for phase in cleaned[:approved]] == [phase.casefold() for phase in kept]:
            # The whole plan sent again: kept phases followed by themselves would be reviewed twice.
            listed = "; ".join(kept)
            raise RunError(
                "replan-repeats-approved",
                f"a replan lists only the phases after the {approved} approved one(s), which are kept as they are ({listed}); "
                "this list starts with them. Send it again without them",
            )
        self.data["phases"] = [*self.data["phases"][:approved], *cleaned]
        self.data["phases_revision"] += 1
        # The rounds they answered no longer count (``rounds_of``), and nor do they.
        self.data["dispositions"] = []
        self.data["rounds"] = 0
        self.data["compact_due"] = False
        self.invalidate_ticket("replanned")

    def approve(self, trees: Mapping[str, str], *, by: Literal["review", "user", "ignored"]) -> None:
        """Approve the current phase, or the final review, at ``trees`` (alias to snapshot tree).

        Every root's ``approved_tree`` moves to the tree given for it, so the next phase is
        diffed from exactly what was approved. A root without a tree in ``trees`` is refused: an
        approval that leaves one root's baseline behind would put this phase's changes in front
        of the next phase's reviewer as if they were new.
        """
        stage = self.stage()
        if stage not in ("phase", "final"):
            raise RunError("nothing-to-approve", f"the run has nothing to approve in stage {stage!r}")
        missing = [root["alias"] for root in self.data["roots"] if not trees.get(root["alias"])]
        if missing:
            raise RunError("missing-tree", f"no snapshot for root(s): {', '.join(missing)}")
        for root in self.data["roots"]:
            root["approved_tree"] = trees[root["alias"]]
        self.data["approvals"].append(
            {"stage": stage, "phase": self.current_phase(), "by": by, "at": int(time.time()), "rounds": self.data["rounds"]},
        )
        if stage == "final":
            self.data["final_approved"] = True
        self.data["rounds"] = 0
        self.data["waiting"] = None
        self.data["failures"] = self.data["transient_failures"] = 0
        self.invalidate_ticket("approved")
        # The next stage may start on a compacted conversation (`auto_compact`).
        self.data["compact_due"] = True
        if self.stage() == "done":
            self.data["status"] = "complete"

    def record_changes_required(self) -> None:
        """One more round of the current stage ended with findings to fix."""
        self.data["rounds"] += 1

    def wait_for_user(self, kind: str, detail: str, *, switch: Mapping[str, str] | None = None) -> None:
        """Wait for the user on ``kind``. A stall or a reviewer's call for the user is a decision
        only the user ends, so a later oversized file or failure budget never replaces it: those
        clear themselves, and would take the decision with them.

        ``switch`` (a ``model`` wait) is the ``/arl-model`` setting offered as the way out:
        ``{"which": ..., "word": ...}``, a model other than the refused one.
        """
        if kind not in WAIT_KINDS:
            raise ValueError(f"unknown wait kind {kind!r}")
        current = self.data["waiting"]
        if isinstance(current, dict) and current.get("kind") in _DECISIONS and kind not in _DECISIONS:
            return
        self.data["waiting"] = {"kind": kind, "detail": detail, **({"switch": dict(switch)} if switch else {})}

    def pending_decision(self) -> dict[str, Any] | None:
        """The wait only the user ends (a stall, a reviewer's call for the user), or ``None``."""
        waiting = self.data["waiting"]
        return waiting if isinstance(waiting, dict) and waiting.get("kind") in _DECISIONS else None

    def clear_wait(self, kind: str) -> None:
        """Drop the decision the run waits on, if it is ``kind``: the condition has gone away."""
        waiting = self.data["waiting"]
        if isinstance(waiting, dict) and waiting.get("kind") == kind:
            self.data["waiting"] = None

    def ask_user(self, question: str, *, keep: bool = False) -> bool:
        """Claude needs the user before it goes on: hold the loop until they answer.

        No review or approval clears it, only the user: their next message (``answered``) or
        ``/arl-resume``. A question asked again replaces the earlier one, unless ``keep``: then a
        question already held stays, decided here under the lock rather than on a snapshot
        another session may have changed. Each hold gets an id of its own, so an answer names the
        one it answers, even when a later one has the same words. Whether this question is held.
        """
        self.require_status("active", "paused")
        if keep and self.data["asked_user"] is not None:
            return False
        self.data["asked_user"] = {"question": question.strip(), "at": int(time.time()), "id": secrets.token_hex(6)}
        return True

    def answered(self, hold_id: str | None = None) -> bool:
        """The user replied: the loop no longer holds for Claude's question. Whether one was cleared.

        Given ``hold_id``, only that hold is cleared: the reply was to it, and another session may
        since have asked anew. A hold saved before holds had ids has the empty one.
        """
        held = self.data["asked_user"]
        if held is None or (hold_id is not None and held.get("id", "") != hold_id):
            return False
        self.data["asked_user"] = None
        return True

    def request_final(self) -> None:
        """``/arl-finish``: require the cumulative review, before or after the last phase approval.

        On a run that completed without one, this reopens it into the ``final`` stage: the
        cumulative review diffs every root from its ``start_tree``, so nothing is lost by asking
        for it late. A run whose final review is already approved has nothing left to finish.
        """
        self.require_status("active", "paused", "complete")
        if self.data["final_approved"]:
            raise RunError("final-done", "the final review is already approved")
        self.data["final_requested"] = True
        # The person moved the run on: a question Claude asked no longer holds it.
        self.answered()
        if self.status == "complete":
            self.data["status"] = "active"

    def issue_ticket(self, ticket: Mapping[str, Any]) -> None:
        """Make ``ticket`` the pending review; a ticket still pending is superseded by it.

        ``ticket["session"]``, when present, is the session that runs the review; :meth:`resume`
        keeps a ticket from its own session and abandons any other.
        """
        self.invalidate_ticket("superseded")
        self.data["pending_ticket"] = dict(ticket)

    def invalidate_ticket(self, why: str) -> None:
        """Retire the pending ticket, if any, so a result prepared for it can no longer land."""
        ticket = self.data["pending_ticket"]
        if ticket is not None:
            self.data["last_ticket"] = {"review_id": ticket.get("review_id", ""), "status": why}
            self.data["pending_ticket"] = None

    def pause(self) -> None:
        self.require_status("active")
        self.data["status"] = "paused"

    def resume(self, *, session: str = "") -> dict[str, Any]:
        """Continue in this session: unpause, abandon a dead review, clear a waiting decision.

        A pending ticket issued by another session (or by no recorded session, or when the caller
        names none) belongs to a review nothing will finish, so it is abandoned and Claude is told
        to ask for the review again. A ticket this same ``session`` issued is kept: the mod's "keep
        going" answer passes its session while its own review tool call is the one asking.
        ``/arl-resume`` names no session (a command runs between turns, so no review of its session
        is in flight) and always abandons it. A decision the run was waiting on (a stall, the failure budget) is
        cleared, and so is a question Claude asked (``ask_user``): ``resume`` is the user's "keep going". The continuation token is reset, so this
        session is prompted even if the state is otherwise unchanged.

        A stopped run comes back too: ``stop`` only retired the pending ticket and set the status,
        so nothing it did needs undoing, and a mistaken ``/arl-stop`` is not the end of a run.
        """
        self.require_status("active", "paused", "stopped")
        if self.pending_decision() is not None and self.data["waiting"]["kind"] == "stall":
            # "Keep going" past a stall: the rounds that stalled no longer count towards the
            # next one, or the very next round would stall again on the same window.
            self.data["stall_floor"] = self.data["review_seq"]
        ticket = self.data["pending_ticket"]
        abandoned = ticket is not None and not (session and ticket.get("session") == session)
        if abandoned:
            self.invalidate_ticket("abandoned")
        self.data["status"] = "active"
        self.data["waiting"] = None
        self.data["asked_user"] = None
        self.data["failures"] = self.data["transient_failures"] = 0
        self.data["last_continuation"] = ""
        return {"abandoned_review": abandoned, "pending_review": self.data["pending_ticket"] is not None}

    def stop(self) -> None:
        self.require_status("active", "paused")
        self.invalidate_ticket("stopped")
        self.data["status"] = "stopped"

    # -- reporting ----------------------------------------------------------

    @property
    def model_overlay(self) -> dict[str, str]:
        """This run's own ``model`` and ``late_model`` (``/arl-model``), as ``config.load`` overrides.

        Never written to a config file: a new run starts without it. A run from before it, or a
        value that is not text, contributes nothing.
        """
        stored = self.data.get("model_overlay")
        if not isinstance(stored, dict):
            return {}
        return {key: value for key, value in stored.items() if key in MODEL_OVERLAY_KEYS and isinstance(value, str)}

    def set_model_overlay(self, overlay: Mapping[str, str]) -> None:
        self.data["model_overlay"] = {key: overlay[key] for key in MODEL_OVERLAY_KEYS if key in overlay}

    def summary(self) -> dict[str, Any]:
        """What ``status`` prints and the mod draws: no tree ids, no history."""
        return {
            "run_id": self.run_id,
            "status": self.status,
            "stage": self.stage(),
            "phase": self.current_phase(),
            "phase_count": len(self.data["phases"]),
            "phases": self.phases,
            "phases_revision": self.data["phases_revision"],
            "approved_phases": self.approved_phases,
            "rounds": self.data["rounds"],
            "final_required": self.final_required,
            "pending_review": self.data["pending_ticket"] is not None,
            "waiting": self.data["waiting"],
            "asked_user": self.data["asked_user"]["question"] if self.data["asked_user"] else None,
            "asked_user_id": self.data["asked_user"].get("id", "") if self.data["asked_user"] else None,
            "state_stamp": self.stamp,
            "roots": [
                {
                    **{key: root.get(key, "") for key in ("alias", "path", "kind", "baseline", "suggested")},
                    "candidates": list(root.get("candidates") or []),
                }
                for root in self.data["roots"]
            ],
        }


def state_stamp(path: Path) -> str:
    """Which save of the state file ``path`` is: its modification time in milliseconds and its
    size, ``""`` when it cannot be read. Milliseconds and bytes because that is what the mod's
    file stat gives it to compare: it draws a run again only when the file is not the one this
    stamp names. Two saves within a millisecond at the same size read as one."""
    try:
        info = path.stat()
    except OSError:
        return ""
    return _stamp_of(info)


def _stamp_of(info: os.stat_result) -> str:
    return f"{info.st_mtime_ns // 1_000_000}:{info.st_size}"


def run_overlay(paths: RunPaths) -> dict[str, str]:
    """The current run's model overlay (:attr:`RunState.model_overlay`), ``{}`` with no readable run.

    For commands that only describe the configuration (``config``): an unreadable run is reported
    by the commands that act on it, not here.
    """
    try:
        with locked_state(paths) as run:
            return run.model_overlay if run is not None else {}
    except StateLoadError:
        return {}


@contextmanager
def locked_state(paths: RunPaths) -> Iterator[RunState | None]:
    """Hold the run lock and yield the loaded run (``None`` when there is none).

    The caller saves explicitly; leaving the block without :meth:`RunState.save` changes nothing
    on disk. Only ``init`` makes ``.arl/`` (through :func:`locked_run_dir`); every other command
    finds no ``.arl/`` and answers "no run" without writing anything, so a project the plugin
    merely looks at never gains an untracked directory. The launch directory itself is never
    touched.
    """
    if not paths.run_dir.is_dir():
        yield None
        return
    with locked_run_dir(paths):
        yield RunState.load(paths)


@contextmanager
def locked_run_dir(paths: RunPaths) -> Iterator[None]:
    """Make ``.arl/`` and hold its lock, loading nothing: ``init`` decides what to do with a
    document that does not load."""
    # `.arl/` is made here, by hand, and every private write is rooted *at* it: the atomic
    # helpers tighten their root to 0700, and rooting them at the launch directory would chmod
    # the user's own project directory.
    paths.run_dir.mkdir(mode=0o700, exist_ok=True)
    # `.arl/` ignores itself, so a repository created around it later -- a run started in an
    # empty folder whose first phase is `git init` -- never stages the run's state. The
    # `info/exclude` entry covers only repositories that already exist when a root registers.
    ignore = paths.run_dir / ".gitignore"
    if not ignore.exists():
        write_private_atomic(ignore, "*\n", root=paths.run_dir)
    with locked(paths.lock_file, root=paths.run_dir):
        yield


def _token(run: RunState) -> str:
    """Changes whenever the run moves: a new phase list, an approval, a finished round."""
    return ":".join(str(part) for part in (run.run_id, run.stage(), run.data["phases_revision"], len(run.data["approvals"]), run.data["rounds"]))


def repositories(run: RunState) -> str:
    """The run's git repositories, for an instruction to commit: measured live, Claude launched in a
    plain folder concluded there was "no git repository to commit" when a root beside it was one."""
    repos = [root for root in run.roots if root["kind"] == "git"]
    if not repos:
        return " (no root of the run is a git repository: there is nothing to commit)"
    return f" (the run's git repositories: {', '.join(f'{root["alias"]} at {root["path"]}' for root in repos)})"


#: How Claude holds the loop for the user: without it, a turn that ends on a question after the run
#: moved (an approval since the last prompt) is answered by the next prompt, not by the user. The mod
#: also holds a turn that ends on a question, but only one it recognises by its `?`.
ASK_USER: Final = (
    "If you need the user's decision or input before going on, call ask_user, then end your turn with your "
    "questions: the loop prompts you no further until the user answers. Their reply releases the hold, so a later turn you "
    "end on another question needs ask_user again. A turn you end on a question waits for the user too, so end on a "
    "statement when you do not need them."
)


def _prompt(run: RunState, verify_cmd: str = "") -> str:
    # The configured checks are named in every prompt: the start prompt may be compacted away, or
    # the setting changed mid-run.
    gates = f"run the project's checks (`{verify_cmd}`)" if verify_cmd else "run the gates"
    stage = run.stage()
    if stage == "plan":
        return "The plan has no phases yet. Call set_phases with the plan's phases, then implement phase 1."
    if stage == "final":
        if run.data["rounds"]:
            return f"The final review asked for changes. Fix the cumulative findings, {gates}, then call review again. {ASK_USER}"
        return (
            f"Every phase is approved. Commit the approved phase by each repository's conventions{repositories(run)}, "
            f"{gates}, then run the final review: call review for the whole run. {ASK_USER}"
        )
    phase = run.current_phase()
    count = len(run.data["phases"])
    description = run.data["phases"][phase - 1]
    if run.data["rounds"]:
        return f"The review of phase {phase} of {count} asked for changes. Fix the findings, {gates}, then call review again. {ASK_USER}"
    # The prompt may come after the work did (a resume, an accept): it must not claim either is undone.
    lead = (
        f"Commit the approved phase by each repository's conventions{repositories(run)} if that is not done yet, then implement (or finish)"
        if run.approved_phases
        else "Implement (or finish)"
    )
    first = f"Run the project's checks (`{verify_cmd}`)" if verify_cmd else "Run the project's gates"
    return f"{lead} phase {phase} of {count}: {description}\n{first}, then call review. {ASK_USER}"


def start_prompt(run: RunState, verify_cmd: str) -> str:
    """What ``/arl-implement`` submits to start Claude on a new run: the loop, once."""
    roots = "; ".join(f"{root['alias']} = {root['path']}" for root in run.roots)
    checks = f"run the project's checks (`{verify_cmd}`)" if verify_cmd else "run the project's checks (tests, linters, type checks)"
    return (
        f"Implement the plan {run.data['plan']['source']} under adversarial-review-loop (run {run.run_id}); "
        f"a copy is at {run.paths.plan_file}.\n\n"
        "1. Read the plan, then call set_phases with its phases in order, one short title each, before changing any file.\n"
        "2. Implement one phase at a time. Edit and Write register the folders they write to. Before changing a "
        f"directory outside the workspace roots ({roots}) through Bash, call add_root for it only if it holds the plan's "
        "work; never register a scratch, temporary or build directory you only use for checks (a throwaway clone or "
        "worktree, a build output): everything in a root is reviewed.\n"
        f"3. When a phase is implemented, {checks}, then call review with what they reported.\n"
        "4. Fix what the review finds and call review again. On approval, commit each changed git repository by "
        "its own conventions and go on with the next phase.\n\n"
        "The loop prompts you after each turn while work remains. When a review hands a decision to the user, stop and tell them. " + ASK_USER
    )


def resume_context(run: RunState, verify_cmd: str) -> str:
    """What a resumed session is told about the run: a new session knows nothing of it.

    ``/arl-resume`` is often the first thing in a session that did not start the run, so the
    continuation alone (``phase 2 of 4: title``) would leave Claude without the plan, the roots and
    the loop's rules.
    """
    roots = "; ".join(f"{root['alias']} = {root['path']}" for root in run.roots)
    checks = f"run the project's checks (`{verify_cmd}`)" if verify_cmd else "run the project's checks"
    done = run.approved_phases
    phases = "; ".join(f"{index}. {title}{' (approved)' if index <= done else ''}" for index, title in enumerate(run.data["phases"], start=1))
    return (
        f"This is the adversarial-review-loop run {run.run_id} on the plan {run.data['plan']['source']} "
        f"(a copy is at {run.paths.plan_file}): read it if this conversation does not hold it.\n"
        + (f"Phases: {phases}.\n" if phases else "")
        + f"Workspace roots: {roots}. Edit and Write register the folders they write to. Before changing a directory "
        "outside them through Bash, call add_root for it only if it holds the plan's work; never register a scratch, "
        "temporary or build directory you only use for checks (a throwaway clone or worktree, a build output): "
        "everything in a root is reviewed.\n"
        f"When a phase is implemented, {checks}, then call review with what they reported. Fix what the review finds "
        f"and call review again. On approval, commit each changed git repository by its own conventions{repositories(run)}. "
        "When a review hands a decision to the user, stop and tell them. " + ASK_USER
    )


def _blocker(run: RunState) -> dict[str, Any] | None:
    """Why the run must yield to the user whatever the token says, or ``None``."""
    if run.status != "active":
        return {"reason": run.status}
    if run.data["pending_ticket"] is not None:
        return {"reason": "review-pending"}
    if run.data["waiting"] is not None:
        return {"reason": "waiting", "waiting": run.data["waiting"]}
    unknown = run.unknown_baselines()
    if unknown:
        return {"reason": "baseline-unknown", "roots": [root["alias"] for root in unknown]}
    if run.stage() == "done":
        return {"reason": "complete"}
    return None


def next_action(run: RunState | None, *, verify_cmd: str = "") -> dict[str, Any]:
    """Whether the loop goes on after a main-loop turn, and the prompt that continues it.

    ``continue`` only when the run is active, no review is pending, no decision is waiting on the
    user (a stall, the failure budget, an oversized diff, a root's baseline), Claude asked the user
    nothing still unanswered (``ask_user``), work remains, and
    the run has moved since the last continuation. The token is recorded on ``continue`` so the
    same state is never prompted twice: a turn that ends without changing anything yields.
    Every other answer is ``yield``, and the caller saves the run only when it continued.
    """
    if run is None:
        return {"action": "yield", "reason": "no-run"}
    blocked = _blocker(run)
    if blocked is not None:
        return {"action": "yield", **blocked}
    if run.data["asked_user"] is not None:
        # Not a blocker of its own: a stall or a baseline is the user's to settle first anyway.
        return {"action": "yield", "reason": "asked-user", "question": run.data["asked_user"]["question"]}
    token = _token(run)
    if token == run.data["last_continuation"]:
        return {"action": "yield", "reason": "unchanged", "token": token}
    run.data["last_continuation"] = token
    return {"action": "continue", "stage": run.stage(), "phase": run.current_phase(), "prompt": _prompt(run, verify_cmd), "token": token}
