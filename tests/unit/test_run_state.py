"""The run document: stages, approvals, tickets, and ``next_action``'s continue-or-yield answer."""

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
from collections.abc import Callable
from pathlib import Path

import pytest

from arl.errors import StateLoadError
from arl.state import RunError, RunState, locked_state, new_document, next_action, run_paths, state_stamp

TREES = {"ws": "a" * 40, "api": "b" * 40}


def make_run(tmp_path: Path, *, phases: int = 2, final_review: bool = False) -> RunState:
    run = RunState(run_paths(tmp_path), new_document(plan_source="plan.md", final_review=final_review))
    run.data["roots"] = [
        {"alias": alias, "path": str(tmp_path / alias), "kind": "dir", "baseline": "set", "start_tree": tree, "approved_tree": tree, "candidates": []}
        for alias, tree in TREES.items()
    ]
    if phases:
        run.set_phases([f"phase {n}" for n in range(1, phases + 1)], replan=False)
    return run


def moved(n: int) -> dict[str, str]:
    return {alias: f"{n:x}".rjust(40, "c") for alias in TREES}


def assert_continues(run: RunState, *, stage: str, phase: int = 0, says: str = "") -> str:
    answer = next_action(run)
    assert answer["action"] == "continue", answer
    assert (answer["stage"], answer["phase"]) == (stage, phase)
    assert says in answer["prompt"]
    token: str = answer["token"]
    return token


def assert_yields(run: RunState, reason: str) -> None:
    answer = next_action(run)
    assert (answer["action"], answer["reason"]) == ("yield", reason), answer


# --------------------------------------------------------------------------
# Continuing
# --------------------------------------------------------------------------


def test_a_run_without_phases_is_prompted_to_set_them(tmp_path: Path) -> None:
    assert_continues(make_run(tmp_path, phases=0), stage="plan", says="set_phases")


def test_the_same_state_is_never_prompted_twice(tmp_path: Path) -> None:
    run = make_run(tmp_path)
    first = assert_continues(run, stage="phase", phase=1, says="phase 1 of 2")
    assert_yields(run, "unchanged")
    assert_yields(run, "unchanged")

    run.record_changes_required()
    second = assert_continues(run, stage="phase", phase=1, says="asked for changes")
    assert second != first
    assert_yields(run, "unchanged")

    run.approve(moved(1), by="review")
    assert_continues(run, stage="phase", phase=2, says="Commit the approved phase")


@pytest.mark.parametrize(
    ("setup", "reason"),
    [
        (lambda run: run.pause(), "paused"),
        (lambda run: run.stop(), "stopped"),
        (lambda run: run.wait_for_user("stall", "five rounds"), "waiting"),
        (lambda run: run.wait_for_user("failures", "reviewer failed twice"), "waiting"),
        (lambda run: run.wait_for_user("oversized", "a 40 MiB file"), "waiting"),
        (lambda run: run.issue_ticket({"review_id": "r1"}), "review-pending"),
    ],
    ids=["paused", "stopped", "stalled", "failed", "oversized", "ticket-pending"],
)
def test_the_loop_yields_whenever_the_user_or_a_review_is_awaited(tmp_path: Path, setup: Callable[[RunState], None], reason: str) -> None:
    run = make_run(tmp_path)
    setup(run)
    assert_yields(run, reason)
    assert run.data["last_continuation"] == "", "a yield must not spend the token"


def test_a_question_asked_after_an_approval_holds_the_loop_until_the_user_answers(tmp_path: Path) -> None:
    """**Fails on the old code**, which had no way to hold: the approval moved the token, so the
    turn that ended on Claude's questions was answered by the next phase's prompt."""
    run = make_run(tmp_path)
    assert_continues(run, stage="phase", phase=1)
    run.approve(moved(1), by="review")
    run.ask_user("  which token set?  ")
    assert next_action(run) == {"action": "yield", "reason": "asked-user", "question": "which token set?"}
    assert run.summary()["asked_user"] == "which token set?"
    assert run.data["last_continuation"] != "", "the earlier continuation stays spent"

    assert run.answered() is True
    assert run.answered() is False
    assert run.summary()["asked_user"] is None
    assert_continues(run, stage="phase", phase=2, says="Commit the approved phase")


def test_a_hold_saved_before_holds_had_ids_is_answered_by_the_empty_id(tmp_path: Path) -> None:
    run = make_run(tmp_path)
    run.data["asked_user"] = {"question": "which token set?", "at": 1}
    assert run.summary()["asked_user_id"] == ""
    assert run.answered("0123456789ab") is False
    assert run.answered("") is True


def test_a_question_asked_mid_phase_still_yields_once_answered_until_the_run_moves(tmp_path: Path) -> None:
    run = make_run(tmp_path)
    assert_continues(run, stage="phase", phase=1)
    run.ask_user("which one?")
    assert_yields(run, "asked-user")
    run.answered()
    assert_yields(run, "unchanged")


def test_resume_clears_a_question_claude_asked(tmp_path: Path) -> None:
    run = make_run(tmp_path)
    run.ask_user("which one?")
    run.resume()
    assert run.data["asked_user"] is None
    assert_continues(run, stage="phase", phase=1)


def test_every_prompt_says_how_to_hold_for_the_user(tmp_path: Path) -> None:
    run = make_run(tmp_path, phases=1, final_review=True)
    assert_continues(run, stage="phase", phase=1, says="call ask_user")
    run.record_changes_required()
    assert_continues(run, stage="phase", phase=1, says="call ask_user")
    run.approve(moved(1), by="review")
    assert_continues(run, stage="final", says="call ask_user")
    run.record_changes_required()
    assert_continues(run, stage="final", says="call ask_user")


def test_finish_clears_a_question_claude_asked(tmp_path: Path) -> None:
    run = make_run(tmp_path)
    run.ask_user("which one?")
    run.request_final()
    assert run.data["asked_user"] is None


def test_an_unknown_baseline_yields_and_names_the_root(tmp_path: Path) -> None:
    run = make_run(tmp_path)
    run.data["roots"][1]["baseline"] = "unknown"
    assert next_action(run) == {"action": "yield", "reason": "baseline-unknown", "roots": ["api"]}


def test_without_a_final_review_the_last_approval_completes_the_run(tmp_path: Path) -> None:
    run = make_run(tmp_path)
    run.approve(moved(1), by="review")
    run.approve(moved(2), by="review")
    assert (run.status, run.stage()) == ("complete", "done")
    assert_yields(run, "complete")


def test_with_a_final_review_the_run_completes_only_on_the_final_approval(tmp_path: Path) -> None:
    run = make_run(tmp_path, final_review=True)
    run.approve(moved(1), by="review")
    assert_continues(run, stage="phase", phase=2)
    run.approve(moved(2), by="review")

    assert run.status == "active"
    assert_continues(run, stage="final", says="Commit the approved phase")
    assert_yields(run, "unchanged")

    run.record_changes_required()
    assert_continues(run, stage="final", says="Fix the cumulative findings")
    assert run.status == "active"

    run.approve(moved(3), by="review")
    assert (run.status, run.data["final_approved"]) == ("complete", True)
    assert_yields(run, "complete")


def test_finish_requires_the_final_review(tmp_path: Path) -> None:
    run = make_run(tmp_path)
    run.approve(moved(1), by="review")
    run.request_final()
    run.approve(moved(2), by="review")
    assert run.stage() == "final"
    assert run.status == "active"


# --------------------------------------------------------------------------
# Approvals and tickets
# --------------------------------------------------------------------------


def test_an_approval_missing_a_root_is_refused_and_changes_nothing(tmp_path: Path) -> None:
    run = make_run(tmp_path)
    before = json.dumps(run.data, sort_keys=True)
    with pytest.raises(RunError) as refused:
        run.approve({"ws": "d" * 40}, by="review")
    assert refused.value.code == "missing-tree"
    assert json.dumps(run.data, sort_keys=True) == before


def test_nothing_is_approved_before_there_are_phases(tmp_path: Path) -> None:
    with pytest.raises(RunError) as refused:
        make_run(tmp_path, phases=0).approve(moved(1), by="user")
    assert refused.value.code == "nothing-to-approve"


def test_an_approval_retires_the_ticket_and_clears_the_wait(tmp_path: Path) -> None:
    run = make_run(tmp_path)
    run.record_changes_required()
    run.issue_ticket({"review_id": "r2"})
    run.wait_for_user("stall", "x")
    run.approve(moved(1), by="review")
    assert run.data["pending_ticket"] is None
    assert run.data["last_ticket"] == {"review_id": "r2", "status": "approved"}
    assert run.data["waiting"] is None
    assert run.data["rounds"] == 0
    assert run.data["approvals"][-1]["rounds"] == 1


def test_a_new_ticket_supersedes_the_pending_one(tmp_path: Path) -> None:
    run = make_run(tmp_path)
    run.issue_ticket({"review_id": "r1"})
    run.issue_ticket({"review_id": "r2"})
    assert run.data["last_ticket"] == {"review_id": "r1", "status": "superseded"}
    assert run.data["pending_ticket"] == {"review_id": "r2"}


def test_stop_invalidates_the_pending_ticket(tmp_path: Path) -> None:
    run = make_run(tmp_path)
    run.issue_ticket({"review_id": "r1"})
    run.stop()
    assert run.data["last_ticket"] == {"review_id": "r1", "status": "stopped"}


# --------------------------------------------------------------------------
# Persistence
# --------------------------------------------------------------------------


def test_a_saved_run_loads_back_identically(tmp_path: Path) -> None:
    run = make_run(tmp_path)
    with locked_state(run.paths) as absent:
        assert absent is None
        run.save()
    loaded = RunState.load(run.paths)
    assert loaded is not None
    assert loaded.data == run.data


def test_a_state_written_with_clarify_history_and_without_dispositions_loads(tmp_path: Path) -> None:
    """Clarify is gone: an older state keeps loading, and its retractions are simply not read."""
    run = make_run(tmp_path)
    with locked_state(run.paths):
        run.save()
    document = json.loads(run.paths.state_file.read_text())
    del document["dispositions"]
    document["clarify_history"] = [{"label": "phase1", "round_seq": 1, "supersedes": ["SUPERSEDES round=1 file=a | x"]}]
    run.paths.state_file.write_text(json.dumps(document))
    loaded = RunState.load(run.paths)
    assert loaded is not None
    assert (loaded.data["dispositions"], loaded.dispositions_of("phase1")) == ([], {})


def test_a_state_written_before_ask_user_loads_with_no_question(tmp_path: Path) -> None:
    run = make_run(tmp_path)
    with locked_state(run.paths):
        run.save()
    document = json.loads(run.paths.state_file.read_text())
    del document["asked_user"]
    run.paths.state_file.write_text(json.dumps(document))
    loaded = RunState.load(run.paths)
    assert loaded is not None
    assert loaded.data["asked_user"] is None


@pytest.mark.parametrize("asked", ["which?", {"at": 1}, {"question": 3}], ids=["text", "no-question", "not-text"])
def test_a_malformed_question_is_refused(tmp_path: Path, asked: object) -> None:
    run = make_run(tmp_path)
    with locked_state(run.paths):
        run.save()
    document = json.loads(run.paths.state_file.read_text())
    document["asked_user"] = asked
    run.paths.state_file.write_text(json.dumps(document))
    with pytest.raises(StateLoadError):
        RunState.load(run.paths)


def test_a_state_written_with_one_proposed_commit_loads_it_as_the_only_candidate(tmp_path: Path) -> None:
    run = make_run(tmp_path)
    with locked_state(run.paths):
        run.save()
    document = json.loads(run.paths.state_file.read_text())
    for root in document["roots"]:
        del root["candidates"]
    document["roots"][0].update(baseline="unknown", start_tree="", approved_tree="", proposed="c" * 40)
    document["roots"][1]["proposed"] = ""
    run.paths.state_file.write_text(json.dumps(document))
    loaded = RunState.load(run.paths)
    assert loaded is not None
    assert [root["candidates"] for root in loaded.roots] == [[{"commit": "c" * 40, "why": "start"}], []]
    assert all("proposed" not in root for root in loaded.roots)
    assert loaded.summary()["roots"][0]["candidates"] == [{"commit": "c" * 40, "why": "start"}]


def test_the_state_stamp_names_the_file_as_read_and_as_saved(tmp_path: Path) -> None:
    run = make_run(tmp_path)
    assert run.summary()["state_stamp"] == ""
    with locked_state(run.paths):
        run.save()
    saved = run.summary()["state_stamp"]
    info = run.paths.state_file.stat()
    assert saved == f"{info.st_mtime_ns // 1_000_000}:{info.st_size}"
    loaded = RunState.load(run.paths)
    assert loaded is not None
    assert loaded.stamp == saved
    # A save of another size, so the stamp differs even within the same millisecond.
    run.data["rounds"] = 1234567
    with locked_state(run.paths):
        run.save()
    assert run.stamp != saved
    assert state_stamp(tmp_path / "missing.json") == ""


def test_a_later_statement_replaces_the_earlier_one_and_a_replan_clears_them(tmp_path: Path) -> None:
    run = make_run(tmp_path)
    run.state_dispositions("phase1", [{"id": "r1.1", "status": "rejected", "note": "a"}], seq=2)
    run.state_dispositions("phase1", [{"id": "r1.1", "status": "fixed", "note": "b"}, {"id": "r1.2", "status": "fixed", "note": ""}], seq=3)
    stated = run.dispositions_of("phase1")
    assert {ident: (entry["status"], entry["note"], entry["seq"]) for ident, entry in stated.items()} == {
        "r1.1": ("fixed", "b", 3),
        "r1.2": ("fixed", "", 3),
    }
    assert run.dispositions_of("phase2") == {}
    run.set_phases(["only one"], replan=False)
    assert run.dispositions_of("phase1") == {}


@pytest.mark.parametrize(
    "document",
    [
        "[]",
        "not json",
        '{"version": 3}',
        "MISSING:approvals",
        "WRONG:rounds",
        "STATUS:bogus",
        "PHASES:[1]",
        "ROOT:{}",
        'ROOT:{"alias": "a", "path": "/a", "kind": "svn", "baseline": "set", "start_tree": "t", "approved_tree": "t"}',
        'ROOT:{"alias": "a", "path": "/a", "kind": "git", "baseline": "garbage", "start_tree": "t", "approved_tree": "t"}',
        'ROOT:{"alias": "a", "path": "/a", "kind": "git", "baseline": "set", "start_tree": "t", "approved_tree": ""}',
        'ROOT:{"alias": "a", "path": "/a", "kind": "git", "baseline": "set", "start_tree": "t"}',
    ],
)
def test_a_malformed_document_is_refused_whole(tmp_path: Path, document: str) -> None:
    run = make_run(tmp_path)
    data = dict(run.data)
    kind, _, value = document.partition(":")
    if kind == "MISSING":
        del data[value]
        document = json.dumps(data)
    elif kind == "WRONG":
        data[value] = True  # a bool is not a count
        document = json.dumps(data)
    elif kind == "STATUS":
        document = json.dumps(data | {"status": value})
    elif kind == "PHASES":
        document = json.dumps(data | {"phases": json.loads(value)})
    elif kind == "ROOT":
        document = json.dumps(data | {"roots": [json.loads(value)]})
    run.paths.run_dir.mkdir()
    run.paths.state_file.write_text(document)
    with pytest.raises(StateLoadError):
        RunState.load(run.paths)


@pytest.mark.parametrize("decision", ["stall", "needs-human"])
@pytest.mark.parametrize("later", ["failures", "oversized"])
def test_a_wait_that_clears_itself_never_replaces_a_users_decision(tmp_path: Path, decision: str, later: str) -> None:
    run = make_run(tmp_path)
    run.wait_for_user(decision, "x")
    run.wait_for_user(later, "y")
    run.clear_wait(later)
    assert run.data["waiting"] == {"kind": decision, "detail": "x"}
    assert run.pending_decision() == {"kind": decision, "detail": "x"}
