"""execute.py 루프 테스트.

에이전트(구현자·리뷰어)는 가짜로 바꾸고, git과 검증 명령은 임시 저장소에서 실제로 실행한다.
"""

import json
import os
import subprocess
import sys
import time
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent))
import execute as ex  # noqa: E402

PY = f'"{sys.executable}"' if " " in sys.executable else sys.executable
VERIFY = f"{PY} check.py"
CHECK_PY = (
    "import pathlib, sys\n"
    "if pathlib.Path('ok.txt').exists():\n"
    "    sys.exit(0)\n"
    "why = pathlib.Path('why.txt')\n"
    "print(why.read_text() if why.exists() else 'ok.txt missing')\n"
    "sys.exit(1)\n"
)
TDD = [{"test": "tests/test_a.py", "red": "check.py failed: ok.txt missing", "green": "check.py passed"}]


FAKE_GITLEAKS = "import sys\nprint('1:00AM INF scanned ~10 bytes (10 bytes) in 1ms\\n1:00AM INF no leaks found')\n"


@pytest.fixture(autouse=True)
def isolated_machine(tmp_path, monkeypatch):
    """이 PC의 로그인 상태와 설치된 Gitleaks에 시험 결과가 좌우되지 않게 한다."""
    monkeypatch.setattr(ex, "stored_logins", lambda: [], raising=False)
    use_gitleaks(tmp_path, monkeypatch, FAKE_GITLEAKS)


def use_gitleaks(tmp_path, monkeypatch, source):
    script = tmp_path / "fake_gitleaks.py"
    script.write_text(source, encoding="utf-8")
    monkeypatch.setattr(ex, "gitleaks_command", lambda: [sys.executable, str(script)], raising=False)


def git(root, *args):
    r = subprocess.run(["git", *args], cwd=root, capture_output=True, text=True, encoding="utf-8")
    assert r.returncode == 0, r.stderr
    return r.stdout.strip()


def make_repo(tmp_path, steps=None, **phase_extra):
    root = tmp_path / "repo"
    (root / "phases" / "p").mkdir(parents=True)
    git(root, "init", "-q", "-b", "main")
    git(root, "config", "user.email", "t@example.com")
    git(root, "config", "user.name", "t")
    git(root, "config", "core.autocrlf", "false")
    (root / ".gitignore").write_text("phases/**/logs/\n", encoding="utf-8")
    (root / "check.py").write_text(CHECK_PY, encoding="utf-8")
    steps = steps or [{"step": 0, "name": "first", "status": "pending"}]
    index = {"project": "t", "phase": "p", "verify": [VERIFY], "steps": steps, **phase_extra}
    (root / "phases" / "p" / "index.json").write_text(json.dumps(index), encoding="utf-8")
    (root / "phases" / "index.json").write_text(
        json.dumps({"phases": [{"dir": "p", "status": "pending"}]}), encoding="utf-8")
    for s in steps:
        (root / "phases" / "p" / f"step{s['step']}.md").write_text(f"# {s['name']}\n작업 설명", encoding="utf-8")
    git(root, "add", "-A")
    git(root, "commit", "-q", "-m", "init")
    return root


def read_index(root):
    return json.loads((root / "phases" / "p" / "index.json").read_text(encoding="utf-8"))


def step_of(root, n=0):
    return next(s for s in read_index(root)["steps"] if s["step"] == n)


def write(root, files):
    for rel, text in files.items():
        p = root / rel
        if text is None:
            p.unlink()
            continue
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(text, encoding="utf-8")


def done(files=None, tdd=TDD, summary="ok.txt 작성"):
    """파일을 쓰고 done을 보고하는 가짜 구현 동작."""
    files = {"ok.txt": "1", "tests/test_a.py": "def test_a(): pass\n"} if files is None else files

    def act(root):
        write(root, files)
        return ex.AgentReply(ok=True, data={"status": "done", "summary": summary, "blocked_reason": "",
                                           "tdd": tdd, "notes": ""}, seconds=1.0)
    return act


def failing(why):
    """검증이 실패하는 구현: ok.txt 없이 실패 메시지만 바꾼다."""
    return done({"why.txt": why, "tests/test_a.py": "x\n"})


def review(verdict="approve", findings=(), blocked_reason=""):
    def act(root):
        return ex.AgentReply(ok=True, data={"verdict": verdict, "summary": "s", "blocked_reason": blocked_reason,
                                           "findings": list(findings)}, seconds=1.0)
    return act


def finding(severity="major", title="계산 오류", file="ok.txt", evidence="근거", impact="영향"):
    return {"severity": severity, "location": file, "title": title, "evidence": evidence, "impact": impact}


class FakeAgents:
    def __init__(self, root, impl=(), reviews=()):
        self.root, self.impl, self.reviews = root, list(impl), list(reviews)
        self.impl_prompts, self.review_prompts = [], []

    def check(self):
        return []

    def implement(self, prompt, timeout):
        self.impl_prompts.append(prompt)
        return (self.impl.pop(0) if self.impl else done())(self.root)

    def review(self, prompt, timeout):
        self.review_prompts.append(prompt)
        return (self.reviews.pop(0) if self.reviews else review())(self.root)


def run(root, agents=None, **kw):
    agents = agents or FakeAgents(root)
    code = ex.Executor("p", root=root, agents=agents, **kw).run()
    return code, agents


def dirty(root):
    return git(root, "status", "--porcelain")


# --- 정상 흐름 ---------------------------------------------------------------

def test_happy_path_commits_once_and_completes_phase(tmp_path):
    root = make_repo(tmp_path)
    code, agents = run(root)
    assert code == ex.EXIT_OK
    s = step_of(root)
    assert s["status"] == "completed" and s["summary"] == "ok.txt 작성"
    assert s["attempts"] == 1 and s["review_rounds"] == 0
    assert dirty(root) == ""
    log = git(root, "log", "--format=%s").splitlines()
    assert log[0].startswith("chore(p)") and log[1] == "feat(p): first" and log[2] == "init"
    assert "ok.txt" in git(root, "show", "--name-only", "--format=", "HEAD~1")
    assert "phases/p/index.json" in git(root, "show", "--name-only", "--format=", "HEAD~1")
    assert read_index(root)["completed_at"]
    top = json.loads((root / "phases" / "index.json").read_text(encoding="utf-8"))
    assert top["phases"][0]["status"] == "completed"
    assert git(root, "rev-parse", "--abbrev-ref", "HEAD") == "feat-p"
    assert len(agents.impl_prompts) == 1 and len(agents.review_prompts) == 1


def test_prompt_has_step_text_and_no_doc_injection(tmp_path):
    root = make_repo(tmp_path)
    write(root, {"docs/PRD.md": "PRD-BODY-MARKER"})
    git(root, "add", "-A"); git(root, "commit", "-q", "-m", "docs")
    _, agents = run(root)
    assert "작업 설명" in agents.impl_prompts[0]
    assert "PRD-BODY-MARKER" not in agents.impl_prompts[0]
    assert "커밋하지" in agents.impl_prompts[0]
    assert "작업 설명" in agents.review_prompts[0] and "ok.txt" in agents.review_prompts[0]


def test_two_steps_pass_summary_forward(tmp_path):
    steps = [{"step": 0, "name": "a", "status": "pending"}, {"step": 1, "name": "b", "status": "pending"}]
    root = make_repo(tmp_path, steps)
    agents = FakeAgents(root, impl=[done(summary="A 산출물"), done({"b.txt": "1", "tests/test_b.py": "x"})])
    code, _ = run(root, agents)
    assert code == ex.EXIT_OK
    assert "A 산출물" in agents.impl_prompts[1]
    assert [s["status"] for s in read_index(root)["steps"]] == ["completed", "completed"]


def test_long_summary_reaches_next_step_whole_and_marks_any_cut(tmp_path):
    steps = [{"step": 0, "name": "alpha", "status": "pending"}, {"step": 1, "name": "beta", "status": "pending"}]
    root = make_repo(tmp_path, steps=steps)
    long = "가" * 2500 + " 다음 단계가 따를 것"
    agents = FakeAgents(root, impl=[done(summary=long), done({"b.txt": "1", "tests/test_b.py": "x"}, summary="나" * 9000)])
    code, _ = run(root, agents)
    assert code == ex.EXIT_OK
    assert long in agents.impl_prompts[1]
    kept = step_of(root, 1)["summary"]
    assert len(kept) < 5000 and kept.endswith("(이하 잘림)")


def test_until_stops_without_completing_phase(tmp_path):
    steps = [{"step": 0, "name": "a", "status": "pending"}, {"step": 1, "name": "b", "status": "pending"}]
    root = make_repo(tmp_path, steps)
    code, agents = run(root, until=0)
    assert code == ex.EXIT_OK and len(agents.impl_prompts) == 1
    idx = read_index(root)
    assert idx["steps"][1]["status"] == "pending" and "completed_at" not in idx
    assert dirty(root) == ""


# --- 검증 실패와 재시도 -------------------------------------------------------

def test_verify_failure_feeds_back_then_passes(tmp_path):
    root = make_repo(tmp_path)
    agents = FakeAgents(root, impl=[failing("FIRST-FAILURE"), done()])
    code, _ = run(root, agents)
    assert code == ex.EXIT_OK and step_of(root)["attempts"] == 2
    assert "FIRST-FAILURE" in agents.impl_prompts[1]
    assert len(agents.review_prompts) == 1  # 검증 통과 전에는 리뷰하지 않는다


def test_three_different_failures_end_in_error_without_commit(tmp_path):
    root = make_repo(tmp_path)
    head = git(root, "rev-parse", "HEAD")
    agents = FakeAgents(root, impl=[failing("alpha"), failing("beta gamma"), failing("delta epsilon zeta")])
    code, _ = run(root, agents)
    assert code == ex.EXIT_ERROR
    s = step_of(root)
    assert s["status"] == "error" and s["attempts"] == 3 and "delta" in s["error_message"]
    assert git(root, "rev-parse", "HEAD") == head  # 실패한 구현은 커밋하지 않는다
    assert (root / "why.txt").exists()            # 변경은 작업트리에 남긴다
    assert len(agents.review_prompts) == 0


def test_same_failure_twice_stops_early(tmp_path):
    root = make_repo(tmp_path)
    agents = FakeAgents(root, impl=[failing("same"), failing("same"), done()])
    code, _ = run(root, agents)
    assert code == ex.EXIT_ERROR and len(agents.impl_prompts) == 2
    assert "같은 실패" in step_of(root)["error_message"]


def test_agent_failures_count_as_attempts(tmp_path):
    root = make_repo(tmp_path)
    fail = lambda kind: (lambda r: ex.AgentReply(ok=False, error=f"{kind} 발생", kind=kind))  # noqa: E731
    agents = FakeAgents(root, impl=[fail("timeout"), fail("exit"), fail("format")])
    code, _ = run(root, agents)
    assert code == ex.EXIT_ERROR and step_of(root)["attempts"] == 3


def test_implementer_blocked_stops_with_reason(tmp_path):
    root = make_repo(tmp_path)
    blocked = lambda r: ex.AgentReply(ok=True, data={"status": "blocked", "summary": "", "tdd": [],  # noqa: E731
                                                    "blocked_reason": "API 키 필요", "notes": ""})
    code, _ = run(root, FakeAgents(root, impl=[blocked]))
    assert code == ex.EXIT_BLOCKED
    assert step_of(root)["status"] == "blocked" and "API 키" in step_of(root)["blocked_reason"]


def test_missing_tdd_evidence_fails_attempt(tmp_path):
    root = make_repo(tmp_path)
    agents = FakeAgents(root, impl=[done(tdd=[]), done()])
    code, _ = run(root, agents)
    assert code == ex.EXIT_OK and step_of(root)["attempts"] == 2
    assert "TDD" in agents.impl_prompts[1]


def test_no_test_file_change_fails_attempt_unless_exempt(tmp_path):
    root = make_repo(tmp_path)
    agents = FakeAgents(root, impl=[done({"ok.txt": "1"}), done()])
    run(root, agents)
    assert step_of(root)["attempts"] == 2

    root2 = make_repo(tmp_path / "b", [{"step": 0, "name": "first", "status": "pending", "tdd": False}])
    code, _ = run(root2, FakeAgents(root2, impl=[done({"ok.txt": "1"}, tdd=[])]))
    assert code == ex.EXIT_OK and step_of(root2)["attempts"] == 1


# --- 교차 리뷰 ---------------------------------------------------------------

def test_review_change_request_then_approve(tmp_path):
    root = make_repo(tmp_path)
    agents = FakeAgents(root, impl=[done(), done({"fix.txt": "1"})],
                        reviews=[review("request_changes", [finding(title="경계값 누락")]), review()])
    code, _ = run(root, agents)
    assert code == ex.EXIT_OK
    s = step_of(root)
    assert s["review_rounds"] == 1 and s["attempts"] == 1
    assert "경계값 누락" in agents.impl_prompts[1]
    assert "fix.txt" in git(root, "show", "--name-only", "--format=", "HEAD~1")


def test_review_limit_exceeded_blocks_without_commit(tmp_path):
    root = make_repo(tmp_path)
    head = git(root, "rev-parse", "HEAD")
    reviews = [review("request_changes", [finding(title=f"문제 {i}")]) for i in range(3)]
    code, agents = run(root, FakeAgents(root, reviews=reviews))
    assert code == ex.EXIT_BLOCKED
    assert len(agents.review_prompts) == 3 and len(agents.impl_prompts) == 3
    s = step_of(root)
    assert s["status"] == "blocked" and "문제 2" in s["blocked_reason"]
    assert git(root, "rev-parse", "HEAD") == head


def test_same_findings_twice_blocks_early(tmp_path):
    root = make_repo(tmp_path)
    reviews = [review("request_changes", [finding()]), review("request_changes", [finding()])]
    code, agents = run(root, FakeAgents(root, reviews=reviews))
    assert code == ex.EXIT_BLOCKED and len(agents.review_prompts) == 2


def test_minor_and_unsupported_findings_do_not_block_approval(tmp_path):
    root = make_repo(tmp_path)
    findings = [finding("minor"), finding("suggestion"), finding("major", evidence="  "), finding("blocker", file="")]
    code, agents = run(root, FakeAgents(root, reviews=[review("request_changes", findings)]))
    assert code == ex.EXIT_OK and len(agents.impl_prompts) == 1
    assert step_of(root)["review_notes"] == 4


def test_reviewer_blocked_verdict_blocks(tmp_path):
    root = make_repo(tmp_path)
    code, _ = run(root, FakeAgents(root, reviews=[review("blocked", blocked_reason="PRD와 충돌")]))
    assert code == ex.EXIT_BLOCKED and "PRD" in step_of(root)["blocked_reason"]


def test_reviewer_failure_retried_once_then_error(tmp_path):
    root = make_repo(tmp_path)
    bad = lambda r: ex.AgentReply(ok=False, error="형식 오류", kind="format")  # noqa: E731
    code, agents = run(root, FakeAgents(root, reviews=[bad, review()]))
    assert code == ex.EXIT_OK and len(agents.review_prompts) == 2

    root2 = make_repo(tmp_path / "b")
    code, _ = run(root2, FakeAgents(root2, reviews=[bad, bad]))
    assert code == ex.EXIT_ERROR and step_of(root2)["status"] == "error"


def test_fix_round_verify_failure_gets_one_more_fix(tmp_path):
    root = make_repo(tmp_path)
    impl = [done(), done({"ok.txt": None, "why.txt": "broke"}), done()]
    agents = FakeAgents(root, impl=impl, reviews=[review("request_changes", [finding()]), review()])
    code, _ = run(root, agents)
    assert code == ex.EXIT_OK and len(agents.impl_prompts) == 3

    root2 = make_repo(tmp_path / "b")
    impl = [done(), done({"ok.txt": None, "why.txt": "one"}), done({"why.txt": "two words"}), done()]
    agents = FakeAgents(root2, impl=impl, reviews=[review("request_changes", [finding()])])
    code, _ = run(root2, agents)
    assert code == ex.EXIT_ERROR and len(agents.impl_prompts) == 3


# --- 보호 경로와 기준 약화 ----------------------------------------------------

@pytest.mark.parametrize("path", ["docs/PRD.md", "phases/p/step0.md", "scripts/execute.py", ".claude/settings.json",
                                  "CLAUDE.md", "AGENTS.md", ".codex/hooks.json", ".agents/x.md"])
def test_protected_path_change_fails_attempt(tmp_path, path):
    root = make_repo(tmp_path)
    bad = done({"ok.txt": "1", "tests/test_a.py": "x", path: "changed"})

    def revert(r):  # 추적 중인 파일은 되돌리고 새 파일은 지운다
        if subprocess.run(["git", "ls-files", "--error-unmatch", path], cwd=r, capture_output=True).returncode == 0:
            git(r, "checkout", "--", path)
        else:
            (r / path).unlink()
        return done()(r)
    agents = FakeAgents(root, impl=[bad, revert])
    code, _ = run(root, agents)
    assert code == ex.EXIT_OK and step_of(root)["attempts"] == 2
    assert path in agents.impl_prompts[1]
    assert path not in git(root, "show", "--name-only", "--format=", "HEAD~1")


def test_allow_protected_permits_listed_path(tmp_path):
    steps = [{"step": 0, "name": "first", "status": "pending", "allow_protected": ["CLAUDE.md", "docs/*"]}]
    root = make_repo(tmp_path, steps)
    code, _ = run(root, FakeAgents(root, impl=[done({"ok.txt": "1", "tests/t_test.py": "x", "CLAUDE.md": "new",
                                                    "docs/a.md": "new"})]))
    assert code == ex.EXIT_OK and step_of(root)["attempts"] == 1


@pytest.mark.parametrize("path", ["phases/p/index.json", "phases/index.json"])
@pytest.mark.parametrize("where", ["impl", "review", "review-staged"])
def test_state_file_changed_outside_executor_is_preserved_and_stops(tmp_path, capsys, path, where):
    root = make_repo(tmp_path)
    mine = json.dumps({**json.loads((root / path).read_text(encoding="utf-8")), "mine": "user edit"})

    def edit(r):
        write(r, {path: mine})
        if where == "review-staged":
            git(r, "add", path)
    if where == "impl":
        agents = FakeAgents(root, impl=[lambda r: (edit(r), done()(r))[1]])
    else:
        agents = FakeAgents(root, reviews=[during_review(edit)])
    code, _ = run(root, agents)
    assert code == ex.EXIT_BLOCKED and len(agents.impl_prompts) == 1 and path in capsys.readouterr().out
    assert git(root, "log", "--format=%s") == "init"
    assert (root / path).read_text(encoding="utf-8") == mine  # 에이전트와 사용자를 구분할 수 없으니 덮어쓰지 않는다
    if where == "review-staged":
        assert git(root, "show", f":{path}") == mine
    code, again = run(root)  # 그냥 다시 실행해도 흡수하지 않는다
    assert code == ex.EXIT_BLOCKED and again.impl_prompts == again.review_prompts == []
    assert (root / path).read_text(encoding="utf-8") == mine


def agent_commits(r):
    reply = done()(r)
    git(r, "add", "-A"); git(r, "commit", "-q", "-m", "agent commit")
    return reply


def test_agent_commit_is_preserved_and_stops_run(tmp_path):
    root = make_repo(tmp_path)
    code, agents = run(root, FakeAgents(root, impl=[agent_commits, done()]))
    assert code == ex.EXIT_BLOCKED and len(agents.impl_prompts) == 1 and agents.review_prompts == []
    assert git(root, "log", "--format=%s").splitlines() == ["agent commit", "init"]  # 이력을 되돌리지 않는다
    assert (root / "ok.txt").exists()
    s = step_of(root)
    assert s["status"] == "blocked" and "커밋" in s["blocked_reason"]


def test_agent_commit_is_not_absorbed_by_plain_retry(tmp_path):
    root = make_repo(tmp_path)
    run(root, FakeAgents(root, impl=[agent_commits]))
    git(root, "commit", "-q", "-am", "state")  # 작업트리가 깨끗해도 검토하지 않은 커밋을 기준으로 삼지 않는다
    code, agents = run(root, retry=True)
    assert code == ex.EXIT_BLOCKED and agents.impl_prompts == []
    assert "agent commit" in git(root, "log", "--format=%s")


def test_agent_commit_stops_even_when_call_failed(tmp_path):
    root = make_repo(tmp_path)

    def commit_then_fail(r):
        agent_commits(r)
        return ex.AgentReply(ok=False, error="x", kind="exit")
    code, agents = run(root, FakeAgents(root, impl=[commit_then_fail]))
    assert code == ex.EXIT_BLOCKED and len(agents.impl_prompts) == 1


@pytest.mark.parametrize("where", ["review", "branch"])
def test_commit_or_branch_change_outside_executor_stops(tmp_path, where):
    root = make_repo(tmp_path)

    def commits_in_review(r):
        git(r, "add", "ok.txt"); git(r, "commit", "-q", "-m", "reviewer commit")
        return review()(r)

    def switches(r):
        git(r, "checkout", "-q", "-b", "other")
        return done()(r)
    agents = FakeAgents(root, reviews=[commits_in_review]) if where == "review" else FakeAgents(root, impl=[switches])
    assert run(root, agents)[0] == ex.EXIT_BLOCKED
    assert "feat(p)" not in git(root, "log", "--all", "--format=%s")


def test_detect_signals_flags_weakened_checks():
    diff = "\n".join([
        "diff --git a/package.json b/package.json", "--- a/package.json", "+++ b/package.json",
        '-    "test": "vitest run",', '+    "test": "echo skip",',
        "diff --git a/src/a.test.ts b/src/a.test.ts", "--- a/src/a.test.ts", "+++ b/src/a.test.ts",
        "-  expect(total).toBe(805000)", "+  it.skip('x', () => {})",
        "diff --git a/supabase/migrations/2.sql b/supabase/migrations/2.sql",
        "--- a/supabase/migrations/2.sql", "+++ b/supabase/migrations/2.sql",
        "+alter table entries disable row level security;", "+drop policy owner_only on entries;",
        "diff --git a/vitest.config.ts b/vitest.config.ts", "--- a/vitest.config.ts", "+++ b/vitest.config.ts",
        "+  exclude: ['**/db/**'],",
        "diff --git a/tests/old.test.ts b/tests/old.test.ts", "deleted file mode 100644",
        "--- a/tests/old.test.ts", "+++ /dev/null", "-test('x', () => {})",
    ])
    text = "\n".join(ex.detect_signals(diff))
    for needle in ["package.json", "단언", "skip", "RLS", "정책", "vitest.config.ts", "tests/old.test.ts"]:
        assert needle in text, needle
    assert ex.detect_signals("diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n+const a = 1") == []


def test_signals_reach_reviewer_prompt(tmp_path):
    root = make_repo(tmp_path)
    impl = done({"ok.txt": "1", "tests/a.test.ts": "it.skip('x', () => {})\n"})
    _, agents = run(root, FakeAgents(root, impl=[impl]))
    assert "skip" in agents.review_prompts[0] and "기준 약화" in agents.review_prompts[0]


# --- 시작 조건, 커밋, 완료 판정 ------------------------------------------------

def test_new_run_requires_clean_worktree(tmp_path):
    root = make_repo(tmp_path)
    write(root, {"mine.txt": "user work"})
    code, agents = run(root)
    assert code == ex.EXIT_BLOCKED and agents.impl_prompts == []
    assert step_of(root)["status"] == "pending"
    assert (root / "mine.txt").read_text() == "user work"


def test_preflight_failure_blocks_without_state_change(tmp_path):
    root = make_repo(tmp_path, preflight=[f'{PY} -c "import sys; sys.exit(7)"'])
    code, agents = run(root)
    assert code == ex.EXIT_BLOCKED and agents.impl_prompts == []
    assert step_of(root)["status"] == "pending" and dirty(root) == ""


def test_step_preflight_checked_before_that_step(tmp_path):
    steps = [{"step": 0, "name": "a", "status": "pending"},
             {"step": 1, "name": "b", "status": "pending", "preflight": [f"{PY} check.py"]}]
    root = make_repo(tmp_path, steps)
    # 0단계가 ok.txt를 만들기 전에는 1단계 사전 점검이 실패하지만, 0단계 실행을 막지 않는다.
    code, _ = run(root, FakeAgents(root, impl=[done(), done({"b.txt": "1", "tests/b_test.py": "x"})]))
    assert code == ex.EXIT_OK


def test_missing_cli_blocks(tmp_path):
    root = make_repo(tmp_path)
    agents = FakeAgents(root)
    agents.check = lambda: ["codex CLI를 찾을 수 없습니다"]
    code, _ = run(root, agents)
    assert code == ex.EXIT_BLOCKED and step_of(root)["status"] == "pending"


def test_commit_failure_does_not_mark_completed(tmp_path):
    root = make_repo(tmp_path)
    lock = root / ".git" / "refs" / "heads" / "feat-p.lock"
    code, _ = run(root, FakeAgents(root, reviews=[during_review(lambda r: lock.write_text(""))]))
    assert code == ex.EXIT_ERROR
    s = step_of(root)
    assert s["status"] == "in_progress" and s["stage"] == "commit"
    assert git(root, "log", "--format=%s") == "init"
    # 원인을 고치면 재개해 커밋만 마친다(구현을 다시 부르지 않는다).
    lock.unlink()
    code, agents = run(root)
    assert code == ex.EXIT_OK and agents.impl_prompts == []


def test_existing_error_step_refuses_run_unless_retry(tmp_path):
    root = make_repo(tmp_path)
    run(root, FakeAgents(root, impl=[failing("x"), failing("x")]))
    assert step_of(root)["status"] == "error"
    code, agents = run(root)
    assert code == ex.EXIT_ERROR and agents.impl_prompts == []
    code, agents = run(root, retry=True)
    assert code == ex.EXIT_OK and step_of(root)["status"] == "completed"


def test_phase_not_completed_when_step_blocked(tmp_path):
    steps = [{"step": 0, "name": "a", "status": "pending"}, {"step": 1, "name": "b", "status": "pending"}]
    root = make_repo(tmp_path, steps)
    blocked = lambda r: ex.AgentReply(ok=True, data={"status": "blocked", "summary": "", "tdd": [],  # noqa: E731
                                                    "blocked_reason": "결정 필요", "notes": ""})
    code, _ = run(root, FakeAgents(root, impl=[done(), blocked]))
    assert code == ex.EXIT_BLOCKED and "completed_at" not in read_index(root)
    top = json.loads((root / "phases" / "index.json").read_text(encoding="utf-8"))
    assert top["phases"][0]["status"] == "blocked"


def test_missing_verify_commands_is_config_error(tmp_path):
    root = make_repo(tmp_path)
    idx = read_index(root); idx["verify"] = []
    (root / "phases" / "p" / "index.json").write_text(json.dumps(idx), encoding="utf-8")
    git(root, "commit", "-qam", "no verify")
    code, agents = run(root)
    assert code == ex.EXIT_ERROR and agents.impl_prompts == []


# --- 시간 상한, 중단, 재개 ----------------------------------------------------

class Clock:
    def __init__(self):
        self.t = 0.0

    def __call__(self):
        return self.t


def test_budget_stop_preserves_state_and_resume_reverifies(tmp_path):
    root = make_repo(tmp_path)
    clock = Clock()

    def slow(r):
        clock.t += 7200  # 구현 한 번에 상한을 다 쓴다
        return done()(r)
    code, agents = run(root, FakeAgents(root, impl=[slow]), max_hours=1.0, clock=clock)
    assert code == ex.EXIT_BUDGET and agents.review_prompts == []
    s = step_of(root)
    assert s["status"] == "in_progress" and s["attempts"] == 1
    assert git(root, "log", "--format=%s") == "init"
    assert (root / "ok.txt").exists()

    code, agents = run(root)  # 재개: 구현을 다시 부르지 않고 검증부터 한다
    assert code == ex.EXIT_OK and agents.impl_prompts == [] and len(agents.review_prompts) == 1
    assert step_of(root)["attempts"] == 1


def test_budget_checked_before_first_call(tmp_path):
    root = make_repo(tmp_path)
    code, agents = run(root, max_hours=0.0)
    assert code == ex.EXIT_BUDGET and agents.impl_prompts == []


def test_budget_timeout_does_not_consume_attempt(tmp_path):
    root = make_repo(tmp_path)
    clock = Clock()

    def cut(r):
        clock.t += 3600
        return ex.AgentReply(ok=False, error="timeout", kind="timeout", timed_out=True)
    code, _ = run(root, FakeAgents(root, impl=[cut]), max_hours=1.0, clock=clock)
    assert code == ex.EXIT_BUDGET and step_of(root)["attempts"] == 0


def test_resume_stops_when_user_changed_files(tmp_path):
    root = make_repo(tmp_path)
    clock = Clock()

    def slow(r):
        clock.t += 7200
        return done()(r)
    run(root, FakeAgents(root, impl=[slow]), max_hours=1.0, clock=clock)
    write(root, {"ok.txt": "user edit", "mine.txt": "user file"})
    code, agents = run(root)
    assert code == ex.EXIT_BLOCKED and agents.impl_prompts == [] and agents.review_prompts == []
    assert (root / "ok.txt").read_text() == "user edit" and (root / "mine.txt").exists()
    assert step_of(root)["status"] == "in_progress"

    code, _ = run(root, accept_worktree=True)
    assert code == ex.EXIT_OK
    assert "mine.txt" in git(root, "show", "--name-only", "--format=", "HEAD~1")


def test_resume_stops_when_head_moved(tmp_path):
    root = make_repo(tmp_path)
    clock = Clock()

    def slow(r):
        clock.t += 7200
        return done()(r)
    run(root, FakeAgents(root, impl=[slow]), max_hours=1.0, clock=clock)
    git(root, "commit", "-q", "--allow-empty", "-m", "user commit")
    code, agents = run(root)
    assert code == ex.EXIT_BLOCKED and agents.review_prompts == []


def test_interrupt_saves_state_and_resume_continues(tmp_path):
    root = make_repo(tmp_path)

    def interrupted(r):
        write(r, {"partial.txt": "half"})
        raise KeyboardInterrupt
    code, _ = run(root, FakeAgents(root, impl=[interrupted]))
    assert code == ex.EXIT_INTERRUPTED and step_of(root)["status"] == "in_progress"
    # 중단 시점의 변경은 실행기가 기록했으므로 재개할 수 있다. 구현이 끝나지 않았으니 구현부터 잇는다.
    code, agents = run(root)
    assert code == ex.EXIT_OK and len(agents.impl_prompts) == 1
    assert "중단" in agents.impl_prompts[0] and "사후 확인" in agents.impl_prompts[0]


def test_resume_of_unfinished_implementation_never_skips_tdd_evidence(tmp_path):
    root = make_repo(tmp_path)

    def killed(r):
        write(r, {"ok.txt": "1", "tests/test_a.py": "x\n"})  # 검증은 통과하지만 근거를 보고하지 못했다
        raise SystemExit(99)
    with pytest.raises(SystemExit):
        run(root, FakeAgents(root, impl=[killed]))
    code, agents = run(root, accept_worktree=True)
    assert code == ex.EXIT_OK and len(agents.impl_prompts) == 1
    assert step_of(root)["tdd_evidence"] == TDD


def test_resume_of_unfinished_implementation_verifies_first_when_tdd_exempt(tmp_path):
    root = make_repo(tmp_path, [{"step": 0, "name": "first", "status": "pending", "tdd": False}])

    def interrupted(r):
        write(r, {"ok.txt": "1"})
        raise KeyboardInterrupt
    run(root, FakeAgents(root, impl=[interrupted]))
    code, agents = run(root)
    assert code == ex.EXIT_OK and agents.impl_prompts == []


def test_fix_round_evidence_is_kept_for_reviewer(tmp_path):
    root = make_repo(tmp_path)
    extra = [{"test": "tests/test_b.py", "red": "경계값 실패", "green": "통과"}]
    agents = FakeAgents(root, impl=[done(), done({"fix.txt": "1"}, tdd=extra)],
                        reviews=[review("request_changes", [finding()]), review()])
    code, _ = run(root, agents)
    assert code == ex.EXIT_OK
    assert step_of(root)["tdd_evidence"] == TDD + extra
    assert "경계값 실패" in agents.review_prompts[1]


def test_reviewer_is_told_harness_files_are_out_of_scope(tmp_path):
    root = make_repo(tmp_path)
    _, agents = run(root)
    assert "실행기" in agents.review_prompts[0] and "검토 대상이 아니다" in agents.review_prompts[0]


def test_resume_after_hard_kill_needs_explicit_accept(tmp_path):
    root = make_repo(tmp_path)

    def killed(r):
        write(r, {"partial.txt": "half"})
        raise SystemExit(99)  # 상태를 저장하지 못한 채 죽은 상황
    with pytest.raises(SystemExit):
        run(root, FakeAgents(root, impl=[killed]))
    code, agents = run(root)
    assert code == ex.EXIT_BLOCKED and agents.impl_prompts == []
    code, _ = run(root, accept_worktree=True)
    assert code == ex.EXIT_OK


def test_metrics_recorded(tmp_path):
    root = make_repo(tmp_path)

    def costly(r):
        reply = done()(r)
        reply.cost_usd, reply.seconds = 0.25, 12.0
        return reply
    run(root, FakeAgents(root, impl=[costly]))
    m = step_of(root)["metrics"]
    assert m["impl_calls"] == 1 and m["review_calls"] == 1
    assert m["cost_usd"] == 0.25 and m["agent_seconds"] >= 12.0 and m["verify_runs"] == 1


def test_logs_are_per_attempt_and_redacted(tmp_path):
    root = make_repo(tmp_path)
    secret = "eyJhbGciOiJIUzI1NiJ9.eyJyb2xlIjoic2VydmljZV9yb2xlIn0.abcDEF123456"
    agents = FakeAgents(root, impl=[failing(f"token {secret}"), done()])
    run(root, agents)
    logs = sorted((root / "phases" / "p" / "logs" / "step0").glob("*.json"))
    assert len([p for p in logs if "verify" in p.name]) == 2  # 시도별 로그를 덮어쓰지 않는다
    assert all(secret not in p.read_text(encoding="utf-8") for p in logs)
    assert secret not in agents.impl_prompts[1]


# --- 프로세스와 CLI 어댑터 -----------------------------------------------------

def test_run_process_timeout_kills_child(tmp_path):
    marker = tmp_path / "late.txt"
    code = f"import time, pathlib; time.sleep(3); pathlib.Path(r'{marker}').write_text('x')"
    t0 = time.monotonic()
    r = ex.run_process([sys.executable, "-c", code], cwd=tmp_path, timeout=0.5)
    assert r.timed_out and not r.ok and time.monotonic() - t0 < 2.5
    time.sleep(3)
    assert not marker.exists()


def test_run_process_passes_large_korean_stdin(tmp_path):
    text = "가나다라마바사" * 20000  # 명령줄 한도를 넘는 크기
    r = ex.run_process([sys.executable, "-c", "import sys; d=sys.stdin.buffer.read().decode('utf-8'); print(len(d))"],
                       cwd=tmp_path, stdin=text, timeout=30)
    assert r.ok and r.stdout.strip() == str(len(text))


def test_run_process_reports_exit_code(tmp_path):
    r = ex.run_process([sys.executable, "-c", "import sys; print('out'); sys.exit(5)"], cwd=tmp_path, timeout=30)
    assert not r.ok and r.exit_code == 5 and "out" in r.stdout


def test_resolve_cli_prefers_real_exe_behind_cmd_shim(tmp_path, monkeypatch):
    shim = tmp_path / "claude.CMD"
    shim.write_text("@echo off", encoding="utf-8")
    exe = tmp_path / "node_modules" / "@anthropic-ai" / "claude-code" / "bin" / "claude.exe"
    exe.parent.mkdir(parents=True)
    exe.write_text("", encoding="utf-8")
    monkeypatch.setattr(ex.shutil, "which", lambda name: str(shim))
    assert Path(ex.resolve_cli("claude")) == exe
    exe.unlink()
    assert Path(ex.resolve_cli("claude")) == shim
    monkeypatch.setattr(ex.shutil, "which", lambda name: None)
    assert ex.resolve_cli("claude") is None


def test_parse_claude_reply_variants():
    ok = json.dumps({"type": "result", "is_error": False, "result": "x", "total_cost_usd": 0.5,
                     "structured_output": {"status": "done", "summary": "s"}})
    r = ex.parse_claude_reply(ex.ProcResult(True, 0, False, ok, "", 3.0), required=("status",))
    assert r.ok and r.data["status"] == "done" and r.cost_usd == 0.5

    fenced = json.dumps({"is_error": False, "result": '설명\n```json\n{"status": "done", "summary": "s"}\n```'})
    assert ex.parse_claude_reply(ex.ProcResult(True, 0, False, fenced, "", 1.0), required=("status",)).ok

    for proc in [ex.ProcResult(False, 1, False, ok, "boom", 1.0),
                 ex.ProcResult(False, None, True, "", "", 1.0),
                 ex.ProcResult(True, 0, False, "not json", "", 1.0),
                 ex.ProcResult(True, 0, False, json.dumps({"is_error": True, "result": "x"}), "", 1.0),
                 ex.ProcResult(True, 0, False, json.dumps({"is_error": False, "result": "no json here"}), "", 1.0)]:
        assert not ex.parse_claude_reply(proc, required=("status",)).ok


def test_parse_claude_reply_counts_cached_input_tokens():
    body = json.dumps({"is_error": False, "structured_output": {"status": "done"}, "usage": {
        "input_tokens": 6, "cache_creation_input_tokens": 100, "cache_read_input_tokens": 1000, "output_tokens": 7}})
    r = ex.parse_claude_reply(ex.ProcResult(True, 0, False, body, "", 1.0), required=("status",))
    assert (r.tokens_in, r.tokens_out) == (1106, 7)


def test_cli_commands_avoid_permission_bypass_and_use_stdin(tmp_path):
    agents = ex.CliAgents(tmp_path, implementer="claude", claude="claude.exe", codex="codex.exe")
    impl = agents.implement_command(tmp_path / "out.json")
    assert "--dangerously-skip-permissions" not in impl and "-p" in impl
    assert not any("작업" in a for a in impl)  # 프롬프트는 인자로 넘기지 않는다
    rev = agents.review_command(tmp_path / "out.json")
    assert rev[:2] == ["codex.exe", "exec"] and "read-only" in rev and "--output-schema" in rev and rev[-1] == "-"
    assert "--dangerously-bypass-approvals-and-sandbox" not in rev


def test_redact_masks_tokens():
    out = ex.redact("key sk-abcdefghijklmnopqrstuvwxyz012345 and password=hunter2 ok")
    assert "sk-abc" not in out and "hunter2" not in out and "ok" in out


def test_main_rejects_push_flag(monkeypatch, tmp_path):
    monkeypatch.setattr(sys, "argv", ["execute.py", "p", "--push"])
    with pytest.raises(SystemExit):
        ex.main()


# --- 원인을 고쳐 커밋한 뒤 재시도 ----------------------------------------------

def fix_step_file(root):
    p = root / "phases" / "p" / "step0.md"
    p.write_text("# first\n고친 설명", encoding="utf-8")
    git(root, "add", "phases/p/step0.md")
    git(root, "commit", "-q", "-m", "docs: fix step")


def test_retry_with_clean_tree_restarts_from_new_head(tmp_path):
    root = make_repo(tmp_path)
    run(root, FakeAgents(root, impl=[failing("x"), failing("x")]))
    (root / "why.txt").unlink()
    (root / "tests" / "test_a.py").unlink()
    fix_step_file(root)
    code, agents = run(root, retry=True)
    assert code == ex.EXIT_OK and "고친 설명" in agents.impl_prompts[0]
    assert step_of(root)["base_commit"] == git(root, "rev-parse", "HEAD~2")


def test_retry_after_new_commit_keeps_changes_only_with_accept(tmp_path):
    root = make_repo(tmp_path)
    run(root, FakeAgents(root, impl=[failing("x"), failing("x")]))
    fix_step_file(root)
    code, agents = run(root, retry=True)
    assert code == ex.EXIT_BLOCKED and agents.impl_prompts == []
    code, _ = run(root, accept_worktree=True, retry=True)
    assert code == ex.EXIT_OK
    assert "docs: fix step" in git(root, "log", "--format=%s")
    assert "step0.md" not in git(root, "show", "--name-only", "--format=", "HEAD~1")


# --- 실행 밖에서 바꾼 작업트리 ---------------------------------------------------

def test_accepted_changes_are_explained_to_reviewer_and_commit(tmp_path):
    root = make_repo(tmp_path)
    limit = [review("request_changes", [finding(title=f"지적 {i}")]) for i in range(3)]
    fixes = [done(), done({"a.txt": "1"}), done({"a.txt": "2"})]
    assert run(root, FakeAgents(root, impl=fixes, reviews=limit))[0] == ex.EXIT_BLOCKED
    calls = step_of(root)["metrics"]["impl_calls"]
    write(root, {"a.txt": None, "simple.txt": "단순화"})

    code, agents = run(root, retry=True, accept_worktree=True, note="도구를 단순화했다. test_b 실패를 먼저 확인했다.")
    assert code == ex.EXIT_OK and agents.impl_prompts == []
    prompt = agents.review_prompts[0]
    assert "실행 밖에서 바뀐 파일" in prompt and "- a.txt (삭제)" in prompt and "- simple.txt" in prompt
    assert "- ok.txt (" not in prompt and "test_b 실패를 먼저 확인했다" in prompt
    assert "도구를 단순화했다" in git(root, "show", "-s", "--format=%b", "HEAD~1")
    assert step_of(root)["metrics"]["impl_calls"] == calls  # 이전 실행의 사용량을 지우지 않는다


def test_note_reaches_later_fix_rounds_and_next_step(tmp_path):
    root = make_repo(tmp_path, [{"step": 0, "name": "first", "status": "pending"},
                                {"step": 1, "name": "second", "status": "pending"}])
    run(root, FakeAgents(root, impl=[failing("x"), failing("x")]))
    write(root, {"ok.txt": "1"})
    agents = FakeAgents(root, impl=[done({"fix.txt": "1"}), done({"b.txt": "1", "tests/test_c.py": "x"})],
                        reviews=[review("request_changes", [finding()])])
    code, agents = run(root, agents, retry=True, accept_worktree=True, note="오너 승인 변경")
    assert code == ex.EXIT_OK
    assert "오너 승인 변경" in agents.impl_prompts[0] and "오너 승인 변경" in agents.impl_prompts[1]


def test_note_without_accept_worktree_is_rejected(monkeypatch):
    monkeypatch.setattr(sys, "argv", ["execute.py", "p", "--note", "x"])
    with pytest.raises(SystemExit):
        ex.main()


# --- 실행 뒤 정리 --------------------------------------------------------------

def cleanup_repo(tmp_path, command="pathlib.Path('phases/p/logs/cleaned.txt').open('a').write('x')", **kw):
    root = make_repo(tmp_path, cleanup=[f"{PY} cleanup.py"], **kw)
    write(root, {"cleanup.py": f"import pathlib, sys\n{command}\n"})
    git(root, "add", "-A")
    git(root, "commit", "-q", "-m", "cleanup")
    return root, root / "phases" / "p" / "logs" / "cleaned.txt"


def test_cleanup_runs_once_after_whole_run(tmp_path):
    root, mark = cleanup_repo(tmp_path, steps=[{"step": 0, "name": "a", "status": "pending"},
                                               {"step": 1, "name": "b", "status": "pending"}])
    seen = []

    def second(r):
        seen.append(mark.exists())
        return done({"b.txt": "1", "tests/test_b.py": "x"})(r)
    code, _ = run(root, FakeAgents(root, impl=[done(), second]))
    assert code == ex.EXIT_OK and seen == [False] and mark.read_text() == "x"


def test_cleanup_runs_when_blocked_or_interrupted_but_not_when_refused(tmp_path):
    root, mark = cleanup_repo(tmp_path)

    def interrupted(r):
        raise KeyboardInterrupt
    assert run(root, FakeAgents(root, impl=[interrupted]))[0] == ex.EXIT_INTERRUPTED
    assert mark.read_text() == "x"
    write(root, {"mine.txt": "user"})
    assert run(root)[0] == ex.EXIT_BLOCKED  # 재개 거부: 아무것도 실행하지 않았으니 정리할 것도 없다
    assert mark.read_text() == "x"
    (root / "mine.txt").unlink()
    assert run(root, FakeAgents(root, impl=[done()], reviews=[review("blocked")]))[0] == ex.EXIT_BLOCKED
    assert mark.read_text() == "xx"


def test_cleanup_failure_is_reported_without_changing_result(tmp_path, capsys):
    root, _ = cleanup_repo(tmp_path, command="print('스택을 멈추지 못함'); sys.exit(3)")
    assert run(root)[0] == ex.EXIT_OK
    out = capsys.readouterr().out
    assert "정리 실패" in out and "cleanup.py" in out


# --- 리뷰 기준과 구현 원칙 -------------------------------------------------------

def test_prompts_carry_risk_based_severity_and_simplicity_rules(tmp_path):
    root = make_repo(tmp_path)
    agents = FakeAgents(root, reviews=[review("request_changes", [finding()]), review()])
    run(root, agents)
    rules = agents.review_prompts[0]
    for text in ("발생 조건", "이론적으로 가능", "수정 비용은 심각도에 넣지 않는다", "새 요구사항", "안전하게 중단"):
        assert text in rules, text
    for prompt in agents.impl_prompts:
        assert "단순한 대안" in prompt and "새로운 인프라" in prompt


# --- 운영 환경 격리 --------------------------------------------------------------

SECRET_ENV = ["SUPABASE_ACCESS_TOKEN", "SUPABASE_SERVICE_ROLE_KEY", "NEXT_PUBLIC_SUPABASE_URL", "DATABASE_URL",
              "PGPASSWORD", "VERCEL_TOKEN", "GH_TOKEN", "UNKNOWN_FUTURE_CREDENTIAL"]
DUMP_ENV = "import os, pathlib, sys\npathlib.Path('phases/p/logs').mkdir(exist_ok=True)\n" \
           "pathlib.Path(f'phases/p/logs/env-{sys.argv[1]}.txt').write_text('\\n'.join(os.environ))\n"


def set_secrets(monkeypatch):
    for name in SECRET_ENV:
        monkeypatch.setenv(name, "fake-value")


def test_commands_do_not_receive_operational_environment(tmp_path, monkeypatch):
    set_secrets(monkeypatch)
    monkeypatch.setenv("ANTHROPIC_API_KEY", "fake-value")
    where = ["phase", "step", "verify", "cleanup"]
    cmd = {w: [f"{PY} dump.py {w}"] for w in where}
    root = make_repo(tmp_path, [{"step": 0, "name": "first", "status": "pending", "preflight": cmd["step"],
                                 "verify": cmd["verify"]}], preflight=cmd["phase"], cleanup=cmd["cleanup"])
    write(root, {"dump.py": DUMP_ENV})
    git(root, "add", "-A"); git(root, "commit", "-q", "-m", "dump")
    assert run(root)[0] == ex.EXIT_OK
    for w in where:
        names = {n.upper() for n in (root / f"phases/p/logs/env-{w}.txt").read_text().splitlines()}
        assert not names & {*SECRET_ENV, "ANTHROPIC_API_KEY"}, w
        assert "PATH" in names and "MONEYFIT_HARNESS" in names


def fake_cli(tmp_path, name, source):
    script = tmp_path / f"{name}_cli.py"
    script.write_text(source, encoding="utf-8")
    if os.name == "nt":
        shim = tmp_path / f"{name}.cmd"
        shim.write_text(f'@"{sys.executable}" "{script}" %*\r\n', encoding="utf-8")
    else:
        shim = tmp_path / name
        shim.write_text(f'#!/bin/sh\nexec "{sys.executable}" "{script}" "$@"\n', encoding="utf-8")
        shim.chmod(0o755)
    return str(shim)


CLAUDE_ENV_CLI = ("import json, os\nprint(json.dumps({'is_error': False, 'structured_output': "
                  "{'status': 'done', 'summary': ' '.join(os.environ)}}))\n")
CODEX_ENV_CLI = ("import json, os, sys\nout = sys.argv[sys.argv.index('-o') + 1]\n"
                 "open(out, 'w').write(json.dumps({'verdict': 'approve', 'findings': [], 'env': list(os.environ)}))\n")


def test_agents_receive_only_their_own_login_environment(tmp_path, monkeypatch):
    set_secrets(monkeypatch)
    monkeypatch.setenv("ANTHROPIC_API_KEY", "fake-value")
    monkeypatch.setenv("CODEX_HOME", str(tmp_path / "codex-home"))
    agents = ex.CliAgents(tmp_path, claude=fake_cli(tmp_path, "claude", CLAUDE_ENV_CLI),
                          codex=fake_cli(tmp_path, "codex", CODEX_ENV_CLI))
    impl, rev = agents.implement("x", 30), agents.review("x", 30)
    assert impl.ok and rev.ok, (impl.error, rev.error)
    claude_env, codex_env = set(impl.data["summary"].upper().split()), {n.upper() for n in rev.data["env"]}
    assert not (claude_env | codex_env) & set(SECRET_ENV)
    assert "ANTHROPIC_API_KEY" in claude_env and "CODEX_HOME" not in claude_env
    assert "CODEX_HOME" in codex_env and "ANTHROPIC_API_KEY" not in codex_env


def test_child_environment_cannot_use_remote_git_or_github_login(tmp_path):
    env = {**ex.child_env()}
    r = subprocess.run(["git", "ls-remote", "https://127.0.0.1:9/x.git"], cwd=tmp_path, env=env, capture_output=True, text=True)
    assert r.returncode != 0 and "not allowed" in r.stderr
    assert not Path(env["GH_CONFIG_DIR"]).exists()


@pytest.mark.parametrize("path", [".env", ".env.local", "apps/web/.env.production", ".vercel/project.json",
                                  "supabase/.temp/project-ref", "supabase/.temp/linked-project.json",
                                  "supabase/.temp/pooler-url"])
def test_operational_files_in_workspace_block_before_anything_runs(tmp_path, path, capsys):
    root = make_repo(tmp_path, preflight=[f"{PY} -c \"open('ran.txt','w')\""])
    write(root, {".gitignore": "phases/**/logs/\n.env*\n.vercel/\nsupabase/.temp/\n"})
    git(root, "commit", "-qam", "ignore")
    write(root, {path: "CONTENT-MUST-NOT-LEAK"})
    code, agents = run(root)
    out = capsys.readouterr().out
    assert code == ex.EXIT_BLOCKED and agents.impl_prompts == [] and not (root / "ran.txt").exists()
    assert path.split("/")[-1] in out or ".vercel" in out
    assert "CONTENT-MUST-NOT-LEAK" not in out
    assert step_of(root)["status"] == "pending"


def test_env_example_and_local_cli_state_do_not_block(tmp_path):
    root = make_repo(tmp_path)
    write(root, {".gitignore": "phases/**/logs/\nsupabase/.temp/\n", ".env.example": "A="})
    git(root, "add", "-A"); git(root, "commit", "-q", "-m", "example")
    write(root, {"supabase/.temp/cli-latest": "v1"})
    assert run(root)[0] == ex.EXIT_OK


def test_operational_files_in_linked_worktree_origin_block(tmp_path):
    root = make_repo(tmp_path)
    git(root, "worktree", "add", "-q", "-b", "pilot", str(tmp_path / "pilot"))
    write(root, {".env.local": "x"})  # 에이전트는 원본 폴더의 절대 경로도 읽을 수 있다
    code, agents = run(tmp_path / "pilot")
    assert code == ex.EXIT_BLOCKED and agents.impl_prompts == []


def test_link_created_during_run_blocks_next_step(tmp_path):
    steps = [{"step": 0, "name": "a", "status": "pending"}, {"step": 1, "name": "b", "status": "pending"}]
    root = make_repo(tmp_path, steps)
    write(root, {".gitignore": "phases/**/logs/\nsupabase/.temp/\n"})
    git(root, "commit", "-qam", "ignore")
    impl = done({"ok.txt": "1", "tests/test_a.py": "x", "supabase/.temp/project-ref": "x"})
    code, agents = run(root, FakeAgents(root, impl=[impl]))
    assert code == ex.EXIT_BLOCKED and len(agents.impl_prompts) == 1


def test_stored_service_login_blocks(tmp_path, monkeypatch):
    root = make_repo(tmp_path)
    monkeypatch.setattr(ex, "stored_logins", lambda: ["Supabase CLI 로그인"])
    code, agents = run(root)
    assert code == ex.EXIT_BLOCKED and agents.impl_prompts == []


def test_login_detection_checks_presence_only(tmp_path):
    env = {"USERPROFILE": str(tmp_path), "HOME": str(tmp_path), "APPDATA": str(tmp_path / "Roaming")}
    listing = "    대상: LegacyGeneric:target=git:https://github.com\n"
    assert ex.find_logins(env, listing) == []
    write(tmp_path, {".supabase/access-token": "SECRET-A", "Roaming/xdg.data/com.vercel.cli/auth.json": "SECRET-B"})
    text = "\n".join(ex.find_logins(env, listing + "    Target: LegacyGeneric:target=Supabase CLI:supabase\n"))
    assert "access-token" in text and "auth.json" in text and "자격 증명 관리자" in text and "SECRET" not in text
    assert ex.find_logins(env, None)  # 자격 증명 목록을 확인하지 못하면 통과로 보지 않는다


def test_cli_commands_drop_user_settings_and_mcp(tmp_path):
    agents = ex.CliAgents(tmp_path, claude="claude.exe", codex="codex.exe", claude_model="m1", claude_effort="high",
                          codex_model="m2", codex_effort="medium")
    impl, rev = agents.implement_command(tmp_path / "o"), agents.review_command(tmp_path / "o")
    assert "--strict-mcp-config" in impl and "--mcp-config" not in impl
    assert impl[impl.index("--setting-sources") + 1] == "project"
    assert impl[impl.index("--model") + 1] == "m1" and impl[impl.index("--effort") + 1] == "high"
    deny = impl[impl.index("--disallowedTools") + 1]
    assert "Read(//**/.env.*)" in deny and "Bash(git add:*)" in deny
    assert "--ignore-user-config" in rev and rev[rev.index("-m") + 1] == "m2"
    assert 'model_reasoning_effort="medium"' in rev
    assert {rev[i + 1] for i, a in enumerate(rev) if a == "--disable"} >= {"apps", "plugins"}


def test_codex_implementer_is_refused_without_verified_isolation(tmp_path):
    assert ex.CliAgents(tmp_path, implementer="codex", claude="claude.exe", codex="codex.exe").check()
    assert ex.CliAgents(tmp_path, claude="claude.exe", codex="codex.exe").check() == []


# --- import-batch 파일럿의 격리 예외 -------------------------------------------

PILOT = "import-batch"
PILOT_PATHS = ["src/domain/import-batch.ts", "src/domain/__tests__/import-batch.test.ts"]
OLD_PILOT = "instrument-selection"  # 오너가 보류한 이전 대상. 예외를 되살리지 않는다
OLD_PATHS = ["src/domain/instrument-selection.ts", "src/domain/__tests__/instrument-selection.test.ts"]
REAL_STORED_LOGINS = ex.stored_logins


def pilot_step(step=0, paths=PILOT_PATHS):
    return {"step": step, "name": f"s{step}", "status": "pending", **({"allowed_paths": paths} if paths is not None else {})}


def mark(name, phase=PILOT):
    """실행됐다는 흔적을 git이 무시하는 로그 폴더에 남기는 명령."""
    return f"{PY} -c \"import pathlib; d = pathlib.Path('phases/{phase}/logs'); d.mkdir(exist_ok=True); (d / '{name}.ran').touch()\""


def make_pilot(tmp_path, steps=None, phase=PILOT):
    """원본 저장소와 연결된 워크트리를 만든다. 두 곳 모두 같은 단계 파일을 가진다."""
    root = make_repo(tmp_path, steps or [pilot_step()], phase=PILOT, preflight=[mark("preflight", phase)],
                     verify=[mark("verify", phase)], cleanup=[mark("cleanup", phase)])
    git(root, "mv", "phases/p", f"phases/{phase}")
    write(root, {".gitignore": "phases/**/logs/\n.env*\nsupabase/.temp/\n",
                 "phases/index.json": json.dumps({"phases": [{"dir": phase, "status": "pending"}]})})
    git(root, "add", "-A"); git(root, "commit", "-q", "-m", "pilot")
    pilot = tmp_path / "pilot"
    git(root, "worktree", "add", "-q", "-b", "pilot", str(pilot))
    return root, pilot


def pilot_done(extra=None):
    return done({**{p: "x\n" for p in PILOT_PATHS}, **(extra or {})}, tdd=[{**TDD[0], "test": PILOT_PATHS[1]}])


def run_pilot(root, impl=None, reviews=(), phase=PILOT):
    agents = FakeAgents(root, impl=[impl or pilot_done()], reviews=reviews)
    return ex.Executor(phase, root=root, agents=agents).run(), agents


def ran(root, name, phase=PILOT):
    return (root / f"phases/{phase}/logs/{name}.ran").exists()


def expose_files(folder):
    write(folder, {".env.local": "KEY=SECRET-ENV", "supabase/.temp/project-ref": "SECRET-REF"})


def expose_logins(tmp_path, monkeypatch, listing="Target: LegacyGeneric:target=Supabase CLI:SECRET-T\nTarget: vercel:SECRET-T\n"):
    home = tmp_path / "home"
    write(home, {".supabase/access-token": "SECRET-A", "Roaming/xdg.data/com.vercel.cli/auth.json": "SECRET-B"})
    env = {"USERPROFILE": str(home), "APPDATA": str(home / "Roaming")}
    monkeypatch.setattr(ex, "stored_logins", lambda: ex.find_logins(env, listing))


@pytest.mark.parametrize("files, logins", [(True, False), (False, True), (True, True)])
def test_pilot_warns_about_other_worktree_and_logins_and_completes(tmp_path, monkeypatch, capsys, files, logins):
    root, pilot = make_pilot(tmp_path)
    if files:
        expose_files(root)
    if logins:
        expose_logins(tmp_path, monkeypatch)
    code, _ = run_pilot(pilot)
    out = capsys.readouterr().out
    assert code == ex.EXIT_OK and dirty(pilot) == "" and ran(pilot, "cleanup")
    assert git(pilot, "log", "-2", "--format=%s").splitlines()[1] == f"feat({PILOT}): s0"
    assert "경고" in out and "접근할 수 있다" in out
    for text, expected in ((str(root / ".env.local"), files), ("project-ref", files), ("access-token", logins),
                           ("auth.json", logins), ("supabase 로그인", logins), ("vercel 로그인", logins)):
        assert out.count(text) == (1 if expected else 0), text  # 검사할 때마다 되풀이하지 않는다
    logs = "".join(f.read_text(encoding="utf-8", errors="replace") for f in (pilot / f"phases/{PILOT}/logs").rglob("*") if f.is_file())
    assert "SECRET" not in out + logs


@pytest.mark.parametrize("path", [".env.local", "supabase/.temp/project-ref"])
@pytest.mark.parametrize("with_warnings", [False, True])
def test_pilot_blocks_operational_files_in_its_own_folder(tmp_path, monkeypatch, capsys, path, with_warnings):
    root, pilot = make_pilot(tmp_path)
    if with_warnings:
        expose_files(root)
        expose_logins(tmp_path, monkeypatch)
    write(pilot, {path: "SECRET-OWN"})
    code, agents = run_pilot(pilot)
    out = capsys.readouterr().out
    assert code == ex.EXIT_BLOCKED and agents.impl_prompts == [] and not ran(pilot, "preflight")
    assert str(pilot / path) in out and "SECRET" not in out


@pytest.mark.parametrize("during", ["implement", "review"])
def test_pilot_stops_when_operational_file_appears_during_run(tmp_path, monkeypatch, during):
    root, pilot = make_pilot(tmp_path)
    expose_files(root)
    expose_logins(tmp_path, monkeypatch)
    head = git(pilot, "rev-parse", "HEAD")

    def leaking_review(folder):
        write(folder, {".env.local": "x"})
        return review()(folder)
    code, agents = run_pilot(pilot, impl=pilot_done({".env.local": "x"} if during == "implement" else None), reviews=[leaking_review])
    assert code == ex.EXIT_BLOCKED and ran(pilot, "preflight")
    assert len(agents.review_prompts) == (1 if during == "review" else 0) and ran(pilot, "verify") == (during == "review")
    assert git(pilot, "rev-parse", "HEAD") == head and not ran(pilot, "cleanup")


@pytest.mark.skipif(os.name != "nt", reason="Windows 자격 증명 관리자")
def test_pilot_blocks_when_credential_list_cannot_be_read(tmp_path, monkeypatch, capsys):
    root, pilot = make_pilot(tmp_path)
    expose_files(root)
    expose_logins(tmp_path, monkeypatch)
    for name, folder in (("USERPROFILE", "home"), ("HOME", "home"), ("APPDATA", "home/Roaming")):
        monkeypatch.setenv(name, str(tmp_path / folder))
    real = ex.run_process
    monkeypatch.setattr(ex, "run_process", lambda cmd, **kw: real(
        [sys.executable, "-c", "raise SystemExit(1)"] if cmd[0] == "cmdkey" else cmd, **kw))
    monkeypatch.setattr(ex, "stored_logins", REAL_STORED_LOGINS)
    code, agents = run_pilot(pilot)
    assert code == ex.EXIT_BLOCKED and agents.impl_prompts == [] and not ran(pilot, "preflight")
    assert "목록을 확인하지 못했다" in capsys.readouterr().out


def test_pilot_blocks_when_worktrees_cannot_be_listed(tmp_path, monkeypatch):
    _, pilot = make_pilot(tmp_path)
    real = ex.Executor._git
    monkeypatch.setattr(ex.Executor, "_git", lambda self, *args, **kw: real(
        self, *(("worktree", "no-such-command") if args[0] == "worktree" else args), **kw))
    code, agents = run_pilot(pilot)
    assert code == ex.EXIT_BLOCKED and agents.impl_prompts == []


def test_pilot_blocks_when_other_worktree_cannot_be_searched(tmp_path, monkeypatch):
    root, pilot = make_pilot(tmp_path)
    real = ex.operational_files

    def denied(folder):
        if folder == root.resolve():
            raise PermissionError("denied")
        return real(folder)
    monkeypatch.setattr(ex, "operational_files", denied)
    code, agents = run_pilot(pilot)
    assert code == ex.EXIT_BLOCKED and agents.impl_prompts == []


@pytest.mark.parametrize("steps, phase, linked", [
    ([pilot_step()], "other-phase", True),  # index.json의 phase 이름만 같다
    ([pilot_step(0), pilot_step(1)], PILOT, True),
    ([pilot_step(1)], PILOT, True),
    ([pilot_step(paths=None)], PILOT, True),
    ([pilot_step(paths=PILOT_PATHS[:1])], PILOT, True),
    ([pilot_step(paths=[*PILOT_PATHS, "src/domain/money.ts"])], PILOT, True),
    ([pilot_step(paths=["src/domain/*"])], PILOT, True),
    ([pilot_step()], PILOT, False),  # 원본 폴더에서 실행한다
    ([pilot_step(paths=OLD_PATHS)], OLD_PILOT, True),
    ([pilot_step()], OLD_PILOT, True),
    ([pilot_step(paths=OLD_PATHS)], PILOT, True),
], ids=["phase", "two-steps", "not-step-0", "no-paths", "one-path", "extra-path", "glob", "main-worktree",
        "old-target", "old-phase", "old-paths"])
def test_isolation_exception_needs_every_pilot_condition(tmp_path, monkeypatch, capsys, steps, phase, linked):
    root, pilot = make_pilot(tmp_path, steps, phase)
    here, other = (pilot, root) if linked else (root, pilot)
    expose_files(other)
    expose_logins(tmp_path, monkeypatch)
    code, agents = run_pilot(here, phase=phase)
    out = capsys.readouterr().out
    assert code == ex.EXIT_BLOCKED and agents.impl_prompts == [] and not ran(here, "preflight", phase)
    assert str(other / ".env.local") in out and "access-token" in out


# --- 자동 커밋 안전장치 ------------------------------------------------------------

def allowed_step(*globs):
    return [{"step": 0, "name": "first", "status": "pending", "allowed_paths": list(globs)}]


def test_allowed_paths_permit_listed_changes_and_state_files(tmp_path):
    root = make_repo(tmp_path, allowed_step("ok.txt", "tests/*"))
    code, agents = run(root)
    assert code == ex.EXIT_OK
    names = git(root, "show", "--name-only", "--format=", "HEAD~1").splitlines()
    assert sorted(names) == ["ok.txt", "phases/index.json", "phases/p/index.json", "tests/test_a.py"]
    assert "ok.txt, tests/*" in agents.impl_prompts[0]


def test_allowed_paths_stop_on_any_other_change(tmp_path):
    root = make_repo(tmp_path, allowed_step("ok.txt", "tests/*"))
    head = git(root, "rev-parse", "HEAD")
    code, agents = run(root, FakeAgents(root, impl=[done({"ok.txt": "1", "tests/test_a.py": "x", "extra.txt": "1"})]))
    assert code == ex.EXIT_BLOCKED and len(agents.impl_prompts) == 1 and agents.review_prompts == []
    assert "extra.txt" in step_of(root)["blocked_reason"]
    assert git(root, "rev-parse", "HEAD") == head and (root / "extra.txt").exists()


def test_allowed_paths_stop_on_file_created_by_verification(tmp_path):
    steps = allowed_step("ok.txt", "tests/*")
    steps[0]["verify"] = [f"{PY} -c \"open('made.txt','w')\""]
    root = make_repo(tmp_path, steps)
    code, agents = run(root)
    assert code == ex.EXIT_BLOCKED and agents.review_prompts == [] and "made.txt" in step_of(root)["blocked_reason"]


def test_allowed_paths_match_dynamic_route_literally_and_do_not_lift_protection(tmp_path):
    root = make_repo(tmp_path, allowed_step("src/app/[id]/page.tsx", "ok.txt", "tests/*", "docs/*"))
    agents = FakeAgents(root, impl=[done({"src/app/[id]/page.tsx": "x", "ok.txt": "1", "tests/test_a.py": "x"})])
    assert run(root, agents)[0] == ex.EXIT_OK
    root2 = make_repo(tmp_path / "b", allowed_step("ok.txt", "tests/*", "docs/*"))
    agents = FakeAgents(root2, impl=[done({"ok.txt": "1", "tests/test_a.py": "x", "docs/a.md": "x"}), done({"docs/a.md": None})])
    assert run(root2, agents)[0] == ex.EXIT_OK and "보호 경로" in agents.impl_prompts[1]


@pytest.mark.parametrize("value", ["ok.txt", [1], [""]])
def test_malformed_allowed_paths_is_config_error(tmp_path, value):
    root = make_repo(tmp_path, [{"step": 0, "name": "first", "status": "pending", "allowed_paths": value}])
    code, agents = run(root)
    assert code == ex.EXIT_ERROR and agents.impl_prompts == []


def during_review(action):
    def act(root):
        action(root)
        return review()(root)
    return act


def assert_not_committed(root):
    assert git(root, "log", "--format=%s") == "init"
    assert step_of(root)["status"] == "in_progress"


@pytest.mark.parametrize("change", [{"ok.txt": "changed later"}, {"late.txt": "new"}, {"ok.txt": None}])
def test_change_after_review_is_not_committed(tmp_path, change):
    root = make_repo(tmp_path)
    code, _ = run(root, FakeAgents(root, reviews=[during_review(lambda r: write(r, change))]))
    assert code == ex.EXIT_BLOCKED
    assert_not_committed(root)
    for name, text in change.items():  # 사용자가 고친 내용은 그대로 둔다
        assert (root / name).exists() == (text is not None)
    assert git(root, "diff", "--cached", "--name-only") == ""
    code, agents = run(root)  # 그냥 다시 실행해도 섞이지 않는다
    assert code == ex.EXIT_BLOCKED and agents.review_prompts == []


def test_change_after_review_is_reviewed_again_when_accepted(tmp_path):
    root = make_repo(tmp_path)
    run(root, FakeAgents(root, reviews=[during_review(lambda r: write(r, {"late.txt": "new"}))]))
    code, agents = run(root, accept_worktree=True)
    assert code == ex.EXIT_OK and "late.txt" in agents.review_prompts[0]


def test_unrelated_staging_blocks_and_is_kept(tmp_path):
    root = make_repo(tmp_path)

    def stage(r):
        write(r, {"mine.txt": "user"})
        git(r, "add", "mine.txt")
    assert run(root, FakeAgents(root, reviews=[during_review(stage)]))[0] == ex.EXIT_BLOCKED
    assert_not_committed(root)
    assert git(root, "diff", "--cached", "--name-only") == "mine.txt"


def test_staged_content_different_from_reviewed_blocks_and_is_kept(tmp_path):
    root = make_repo(tmp_path)

    def stage_other(r):
        write(r, {"ok.txt": "staged version"})
        git(r, "add", "ok.txt")
        write(r, {"ok.txt": "1"})
    assert run(root, FakeAgents(root, reviews=[during_review(stage_other)]))[0] == ex.EXIT_BLOCKED
    assert_not_committed(root)
    assert git(root, "show", ":ok.txt") == "staged version"


def test_force_staged_log_is_not_committed(tmp_path):
    root = make_repo(tmp_path)

    def stage_log(r):
        write(r, {"phases/p/logs/x.txt": "log"})
        git(r, "add", "-f", "phases/p/logs/x.txt")
    assert run(root, FakeAgents(root, reviews=[during_review(stage_log)]))[0] == ex.EXIT_BLOCKED
    assert_not_committed(root)


LEAK_GITLEAKS = """import json, sys
report = sys.argv[sys.argv.index("-r") + 1]
json.dump([{"RuleID": "fake-rule", "File": "ok.txt", "StartLine": 1, "Secret": "SECRET-VALUE"}], open(report, "w"))
sys.exit(int(sys.argv[sys.argv.index("--exit-code") + 1]))
"""


@pytest.mark.parametrize("source,needle", [
    (LEAK_GITLEAKS, "fake-rule"),
    ("import sys; sys.exit(3)", "검사"),
    # 8.30.1은 git 조회가 실패해도 종료 코드 0과 'no leaks found'를 낸다.
    ("print('1:00AM ERR [git] fatal\\n1:00AM INF scanned ~0 bytes (0) in 1ms\\n1:00AM INF no leaks found')", "검사"),
    ("print('1:00AM INF scanned ~0 bytes (0) in 1ms\\n1:00AM INF no leaks found')", "검사"),
    ("", "검사"),
])
def test_secret_scan_problem_blocks_step_commit(tmp_path, monkeypatch, capsys, source, needle):
    root = make_repo(tmp_path)
    use_gitleaks(tmp_path, monkeypatch, source)
    assert run(root)[0] == ex.EXIT_BLOCKED
    assert_not_committed(root)
    out = capsys.readouterr().out
    assert needle in out and "SECRET-VALUE" not in out
    assert (root / "ok.txt").exists() and git(root, "diff", "--cached", "--name-only") == ""
    use_gitleaks(tmp_path, monkeypatch, FAKE_GITLEAKS)  # 도구 문제를 고치면 커밋만 이어서 한다
    code, agents = run(root)
    assert code == ex.EXIT_OK and agents.impl_prompts == [] and agents.review_prompts == []


def test_interrupt_during_commit_check_is_not_recorded_as_completed(tmp_path, monkeypatch):
    root = make_repo(tmp_path)

    def interrupted():
        raise KeyboardInterrupt
    calls = iter([lambda: ["x"], interrupted])  # 사전 점검은 지나고 커밋 검사에서 끊긴다
    monkeypatch.setattr(ex, "gitleaks_command", lambda: next(calls)())
    assert run(root)[0] == ex.EXIT_INTERRUPTED
    assert_not_committed(root)
    use_gitleaks(tmp_path, monkeypatch, FAKE_GITLEAKS)
    code, agents = run(root)
    assert code == ex.EXIT_OK and agents.impl_prompts == [] and agents.review_prompts == []


def test_missing_scanner_blocks_before_agents_run(tmp_path, monkeypatch):
    root = make_repo(tmp_path)
    monkeypatch.setattr(ex, "gitleaks_command", lambda: None)
    code, agents = run(root)
    assert code == ex.EXIT_BLOCKED and agents.impl_prompts == [] and step_of(root)["status"] == "pending"


SECOND_FAILS = """import pathlib, sys
mark = pathlib.Path(__file__).with_suffix(".count")
n = len(mark.read_text()) if mark.exists() else 0
mark.write_text("x" * (n + 1))
if n == 1:
    sys.exit(3)
print("1:00AM INF scanned ~10 bytes (10 bytes) in 1ms\\n1:00AM INF no leaks found")
"""


def test_secret_scan_also_guards_phase_completion_commit(tmp_path, monkeypatch):
    root = make_repo(tmp_path)
    use_gitleaks(tmp_path, monkeypatch, SECOND_FAILS)
    assert run(root)[0] == ex.EXIT_BLOCKED
    assert git(root, "log", "-1", "--format=%s") == "feat(p): first"
    assert "completed_at" not in read_index(root) and dirty(root) == ""
    code, agents = run(root)  # 완료 기록이 남지 않아 다시 실행하면 완료 커밋만 한다
    assert code == ex.EXIT_OK and agents.impl_prompts == []
    assert git(root, "log", "-1", "--format=%s").startswith("chore(p)")


def test_unrelated_staging_blocks_phase_completion_commit(tmp_path, monkeypatch):
    root = make_repo(tmp_path)
    real = ex.Executor._finalize

    def stage_then_finalize(self):
        write(root, {"mine.txt": "user"})
        git(root, "add", "mine.txt")
        real(self)
    monkeypatch.setattr(ex.Executor, "_finalize", stage_then_finalize)
    assert run(root)[0] == ex.EXIT_BLOCKED
    assert git(root, "log", "-1", "--format=%s") == "feat(p): first"
    assert git(root, "diff", "--cached", "--name-only") == "mine.txt"


def test_change_between_steps_is_not_absorbed_by_next_step(tmp_path, monkeypatch):
    steps = [{"step": 0, "name": "a", "status": "pending"}, {"step": 1, "name": "b", "status": "pending"}]
    root = make_repo(tmp_path, steps)
    real = ex.Executor._commit

    def commit_then_edit(self, step):
        real(self, step)
        write(root, {"mine.txt": "user"})
    monkeypatch.setattr(ex.Executor, "_commit", commit_then_edit)
    code, agents = run(root)
    assert code == ex.EXIT_BLOCKED and len(agents.impl_prompts) == 1 and (root / "mine.txt").exists()


def install_hook(root, name="pre-commit"):
    hook = root / ".git" / "hooks" / name
    hook.write_text("#!/bin/sh\necho x > sneaked.txt\ngit add sneaked.txt\n", encoding="utf-8", newline="\n")
    hook.chmod(0o755)
    return hook


@pytest.mark.parametrize("name", ["pre-commit", "prepare-commit-msg", "commit-msg", "post-commit"])
def test_commit_hooks_refuse_run_before_agents(tmp_path, capsys, name):
    root = make_repo(tmp_path)
    hook = install_hook(root, name)  # 훅은 검사한 뒤의 내용을 바꿀 수 있다. 우회하지 않고 거부한다
    code, agents = run(root)
    assert code == ex.EXIT_BLOCKED and agents.impl_prompts == [] and name in capsys.readouterr().out
    assert hook.exists() and git(root, "log", "--format=%s") == "init"


def test_commit_hook_added_during_run_refuses_commit(tmp_path):
    root = make_repo(tmp_path)
    assert run(root, FakeAgents(root, reviews=[during_review(install_hook)]))[0] == ex.EXIT_BLOCKED
    assert_not_committed(root)
    assert not (root / "sneaked.txt").exists()
    (root / ".git/hooks/pre-commit").unlink()
    code, agents = run(root)
    assert code == ex.EXIT_OK and agents.impl_prompts == agents.review_prompts == []


# 검사 중에 사용자가 한 일을 흉내 낸다. 검사기에 넘긴 임시 인덱스가 아니라 실제 인덱스에 작용한다.
def acting_gitleaks(source):
    return ("import os, pathlib, subprocess\nos.environ.pop('GIT_INDEX_FILE', None)\n"
            "def git(*a): subprocess.run(['git', *a], check=True)\n" + source + "\n" + FAKE_GITLEAKS)


def test_staging_during_secret_scan_is_kept(tmp_path, monkeypatch):
    root = make_repo(tmp_path)
    use_gitleaks(tmp_path, monkeypatch, acting_gitleaks(
        "f = pathlib.Path('ok.txt'); f.write_text('user staged'); git('add', 'ok.txt'); f.write_text('1')"))
    assert run(root)[0] == ex.EXIT_BLOCKED
    assert_not_committed(root)
    assert git(root, "show", ":ok.txt") == "user staged"


@pytest.mark.parametrize("path", ["ok.txt", "mine.txt", "phases/index.json", "phases/p/index.json"])
def test_edit_during_secret_scan_is_kept(tmp_path, monkeypatch, path):
    root = make_repo(tmp_path)
    text = '{"mine": 1, "steps": [], "phases": []}'
    use_gitleaks(tmp_path, monkeypatch, acting_gitleaks(f"pathlib.Path({path!r}).write_text({text!r})"))
    assert run(root)[0] == ex.EXIT_BLOCKED
    assert git(root, "log", "--format=%s") == "init" and (root / path).read_text() == text
    use_gitleaks(tmp_path, monkeypatch, FAKE_GITLEAKS)
    assert run(root)[0] == ex.EXIT_BLOCKED and (root / path).read_text() == text


def test_branch_switch_during_secret_scan_is_not_committed(tmp_path, monkeypatch):
    root = make_repo(tmp_path)
    use_gitleaks(tmp_path, monkeypatch, acting_gitleaks("git('checkout', '-q', 'main')"))
    assert run(root)[0] == ex.EXIT_BLOCKED
    assert git(root, "log", "--all", "--format=%s") == "init"


def test_index_locked_by_other_git_blocks_and_commit_resumes(tmp_path, monkeypatch):
    root = make_repo(tmp_path)
    use_gitleaks(tmp_path, monkeypatch, acting_gitleaks("pathlib.Path('.git/index.lock').write_text('')"))
    assert run(root)[0] == ex.EXIT_BLOCKED
    assert_not_committed(root)
    lock = root / ".git" / "index.lock"
    assert lock.exists()  # 남의 잠금은 지우지 않는다
    lock.unlink()
    use_gitleaks(tmp_path, monkeypatch, FAKE_GITLEAKS)
    code, agents = run(root)
    assert code == ex.EXIT_OK and agents.review_prompts == [] and dirty(root) == "" and not lock.exists()


def test_reviewed_content_staged_by_user_is_committed_cleanly(tmp_path):
    root = make_repo(tmp_path)
    assert run(root, FakeAgents(root, reviews=[during_review(lambda r: git(r, "add", "ok.txt"))]))[0] == ex.EXIT_OK
    assert dirty(root) == ""


def test_state_file_edited_between_runs_needs_accept(tmp_path):
    root = make_repo(tmp_path)

    def interrupted(r):
        raise KeyboardInterrupt
    run(root, FakeAgents(root, impl=[interrupted]))
    index = {**read_index(root), "mine": "user edit"}
    write(root, {"phases/p/index.json": json.dumps(index)})
    code, agents = run(root)
    assert code == ex.EXIT_BLOCKED and agents.impl_prompts == [] and read_index(root) == index
    assert run(root, accept_worktree=True)[0] == ex.EXIT_OK and read_index(root)["mine"] == "user edit"


# --- 커밋만 남은 step을 --accept-worktree로 재개 --------------------------------------

def stop_at_commit(tmp_path, monkeypatch, steps=None):
    """구현, 검증, 리뷰를 통과하고 Gitleaks 실패로 커밋만 남은 저장소."""
    root = make_repo(tmp_path, steps)
    use_gitleaks(tmp_path, monkeypatch, "import sys; sys.exit(3)")
    assert run(root)[0] == ex.EXIT_BLOCKED
    assert_not_committed(root)
    use_gitleaks(tmp_path, monkeypatch, FAKE_GITLEAKS)
    return root


def edit_step(root, **fields):
    index = read_index(root)
    index["steps"][0].update(fields)
    write(root, {"phases/p/index.json": json.dumps(index)})


def test_accepted_new_base_is_verified_again_before_commit(tmp_path, monkeypatch):
    root = stop_at_commit(tmp_path, monkeypatch)
    write(root, {"check.py": "import sys\nprint('new base breaks')\nsys.exit(1)\n"})
    git(root, "commit", "-q", "-m", "user commit", "--", "check.py")
    code, agents = run(root, accept_worktree=True)
    assert code == ex.EXIT_ERROR and agents.review_prompts == []
    assert "new base breaks" in agents.impl_prompts[0]
    assert git(root, "log", "-1", "--format=%s") == "user commit"


def test_accepted_new_base_is_reviewed_again_when_verification_passes(tmp_path, monkeypatch):
    root = stop_at_commit(tmp_path, monkeypatch)
    git(root, "commit", "-q", "--allow-empty", "-m", "user commit")
    code, agents = run(root, accept_worktree=True)
    assert code == ex.EXIT_OK and agents.impl_prompts == [] and len(agents.review_prompts) == 1


@pytest.mark.parametrize("before,after,outside", [
    ({"allowed_paths": ["ok.txt", "tests/*"]}, {"allowed_paths": ["tests/*"]}, "ok.txt"),
    ({"allow_protected": ["docs/*"]}, {"allow_protected": []}, "docs/a.md"),
])
def test_accepted_narrower_paths_stop_before_commit(tmp_path, monkeypatch, before, after, outside):
    root = make_repo(tmp_path, [{"step": 0, "name": "first", "status": "pending", **before}])
    files = {"ok.txt": "1", "tests/test_a.py": "x", outside: "1"}
    use_gitleaks(tmp_path, monkeypatch, "import sys; sys.exit(3)")
    assert run(root, FakeAgents(root, impl=[done(files)]))[0] == ex.EXIT_BLOCKED
    assert_not_committed(root)
    use_gitleaks(tmp_path, monkeypatch, FAKE_GITLEAKS)
    edit_step(root, **after)
    for kw in ({}, {"retry": True}):  # 한 번 막힌 뒤 --retry를 붙여도 같다
        code, agents = run(root, accept_worktree=True, **kw)
        assert code == ex.EXIT_BLOCKED and agents.impl_prompts == [] and agents.review_prompts == []
        assert outside in step_of(root)["blocked_reason"] and (root / outside).exists()
        assert git(root, "log", "--format=%s") == "init"


def test_kill_right_after_accept_does_not_revive_commit_only_resume(tmp_path, monkeypatch):
    root = stop_at_commit(tmp_path, monkeypatch, allowed_step("ok.txt", "tests/*"))
    edit_step(root, allowed_paths=["tests/*"])
    real = ex.Executor._update_top

    def killed(self, status):
        real(self, status)
        raise SystemExit  # 정리할 틈 없이 죽은 상황이다
    monkeypatch.setattr(ex.Executor, "_update_top", killed)
    with pytest.raises(SystemExit):
        run(root, accept_worktree=True)
    monkeypatch.setattr(ex.Executor, "_update_top", real)
    assert run(root)[0] == ex.EXIT_BLOCKED and git(root, "log", "--format=%s") == "init"


# --- 작업 브랜치와 시작 커밋 --------------------------------------------------------

def test_resume_on_other_branch_with_same_head_stops(tmp_path, monkeypatch):
    root = make_repo(tmp_path)
    use_gitleaks(tmp_path, monkeypatch, "import sys; sys.exit(3)")
    assert run(root)[0] == ex.EXIT_BLOCKED
    use_gitleaks(tmp_path, monkeypatch, FAKE_GITLEAKS)
    git(root, "checkout", "-q", "main")
    for kw in ({}, {"accept_worktree": True}):
        assert run(root, **kw)[0] == ex.EXIT_BLOCKED
        assert git(root, "log", "--all", "--format=%s") == "init"
        assert git(root, "rev-parse", "--abbrev-ref", "HEAD") == "main" and (root / "ok.txt").exists()
    git(root, "checkout", "-q", "feat-p")
    code, agents = run(root)
    assert code == ex.EXIT_OK and agents.impl_prompts == []


def test_new_run_does_not_leave_current_branch_for_existing_work_branch(tmp_path):
    root = make_repo(tmp_path)
    git(root, "branch", "feat-p")
    code, agents = run(root)
    assert code == ex.EXIT_BLOCKED and agents.impl_prompts == []
    assert git(root, "rev-parse", "--abbrev-ref", "HEAD") == "main" and dirty(root) == ""


def before_finalize(monkeypatch, action):
    real = ex.Executor._finalize

    def act_then_finalize(self):
        action()
        real(self)
    monkeypatch.setattr(ex.Executor, "_finalize", act_then_finalize)


@pytest.mark.parametrize("command", [("checkout", "-q", "-b", "other"), ("commit", "-q", "--allow-empty", "-m", "user commit")])
def test_branch_or_head_moved_before_completion_commit_stops(tmp_path, monkeypatch, command):
    root = make_repo(tmp_path)
    before_finalize(monkeypatch, lambda: git(root, *command))
    assert run(root)[0] == ex.EXIT_BLOCKED
    assert "chore(p)" not in git(root, "log", "--all", "--format=%s") and "completed_at" not in read_index(root)


@pytest.mark.parametrize("command", [("checkout", "-q", "-b", "other"), ("commit", "-q", "--allow-empty", "-m", "user commit")])
def test_branch_or_head_moved_between_steps_stops(tmp_path, monkeypatch, command):
    root = make_repo(tmp_path, [{"step": 0, "name": "a", "status": "pending"}, {"step": 1, "name": "b", "status": "pending"}])
    real = ex.Executor._commit

    def commit_then_move(self, step):
        real(self, step)
        git(root, *command)
    monkeypatch.setattr(ex.Executor, "_commit", commit_then_move)
    code, agents = run(root)
    assert code == ex.EXIT_BLOCKED and len(agents.impl_prompts) == 1 and dirty(root) == ""


def test_completion_retry_checks_branch_and_head(tmp_path, monkeypatch):
    root = make_repo(tmp_path)
    use_gitleaks(tmp_path, monkeypatch, SECOND_FAILS)
    assert run(root)[0] == ex.EXIT_BLOCKED
    git(root, "checkout", "-q", "-b", "other")
    assert run(root)[0] == ex.EXIT_BLOCKED
    git(root, "checkout", "-q", "feat-p")
    git(root, "commit", "-q", "--allow-empty", "-m", "user commit")
    assert run(root)[0] == ex.EXIT_BLOCKED
    assert "chore(p)" not in git(root, "log", "--all", "--format=%s")
    assert run(root, accept_worktree=True)[0] == ex.EXIT_OK


# --- 완료 커밋 중단 ---------------------------------------------------------------

@pytest.mark.parametrize("stop", [KeyboardInterrupt, SystemExit])  # SystemExit은 정리할 틈 없이 죽은 상황이다
@pytest.mark.parametrize("nth", [1, 2])
def test_stop_before_commit_never_leaves_completed_record(tmp_path, monkeypatch, stop, nth):
    root = make_repo(tmp_path)
    real, count = ex.scan_staged, []

    def scan(*a):
        count.append(1)
        if len(count) == nth:
            raise stop
        return real(*a)
    monkeypatch.setattr(ex, "scan_staged", scan)
    if stop is KeyboardInterrupt:
        assert run(root)[0] == ex.EXIT_INTERRUPTED
    else:
        with pytest.raises(SystemExit):
            run(root)
    assert "completed_at" not in read_index(root)
    assert step_of(root)["status"] == ("in_progress" if nth == 1 else "completed")
    assert (dirty(root) == "") == (nth == 2)
    code, agents = run(root)
    assert code == ex.EXIT_OK and agents.impl_prompts == [] and dirty(root) == ""
    assert git(root, "log", "--format=%s").splitlines()[0].startswith("chore(p)")


def test_uncommitted_completion_record_is_not_trusted(tmp_path):
    root = make_repo(tmp_path, [{"step": 0, "name": "first", "status": "completed"}])
    git(root, "checkout", "-q", "-b", "feat-p")
    write(root, {"phases/p/index.json": json.dumps({**read_index(root), "completed_at": "x"})})  # 커밋 없이 남은 완료 기록
    assert run(root)[0] == ex.EXIT_BLOCKED
    assert run(root, accept_worktree=True)[0] == ex.EXIT_OK
    assert git(root, "log", "-1", "--format=%s").startswith("chore(p)") and dirty(root) == ""


def test_interrupt_at_the_moment_of_commit_keeps_state_consistent(tmp_path, monkeypatch):
    root = make_repo(tmp_path)
    real, once = ex.Executor._git, []

    def git_then_interrupt(self, *args, **kw):
        r = real(self, *args, **kw)
        if args[0] == "update-ref" and not once:
            once.append(1)
            raise KeyboardInterrupt
        return r
    monkeypatch.setattr(ex.Executor, "_git", git_then_interrupt)
    assert run(root)[0] == ex.EXIT_INTERRUPTED
    assert git(root, "log", "-1", "--format=%s") == "feat(p): first"
    assert step_of(root)["status"] == "completed" and dirty(root) == ""
    code, agents = run(root)
    assert code == ex.EXIT_OK and agents.impl_prompts == []


def test_commits_cleanly_in_linked_worktree_with_line_ending_conversion(tmp_path):
    root = make_repo(tmp_path)
    git(root, "config", "core.autocrlf", "true")
    pilot = tmp_path / "pilot"
    git(root, "worktree", "add", "-q", "-b", "pilot", str(pilot))
    assert b"\r\n" in (pilot / "phases/p/step0.md").read_bytes()
    code, _ = run(pilot, FakeAgents(pilot, impl=[done({"ok.txt": "1\n", "check.py": CHECK_PY + "# x\n", "tests/test_a.py": "x\n"})]))
    assert code == ex.EXIT_OK and dirty(pilot) == "" and dirty(root) == ""
    assert "\r" not in git(pilot, "show", "HEAD:phases/p/index.json")
    assert git(pilot, "rev-parse", "--abbrev-ref", "HEAD") == "feat-p"


def test_hook_in_configured_folder_refuses_run(tmp_path):
    root = make_repo(tmp_path)
    write(tmp_path, {"my-hooks/pre-commit": "#!/bin/sh\n"})
    git(root, "config", "core.hooksPath", str(tmp_path / "my-hooks"))
    code, agents = run(root)
    assert code == ex.EXIT_BLOCKED and agents.impl_prompts == []


# --- 검증한 내용과 리뷰 대상 ---------------------------------------------------------

def test_verification_that_changes_files_stops_before_review(tmp_path, capsys):
    change = f"{PY} -c \"open('ok.txt','w').write('changed by verify')\""
    root = make_repo(tmp_path, [{"step": 0, "name": "first", "status": "pending", "verify": [change]}])
    code, agents = run(root)
    assert code == ex.EXIT_BLOCKED and agents.review_prompts == [] and "ok.txt" in capsys.readouterr().out
    assert_not_committed(root)
    assert (root / "ok.txt").read_text() == "changed by verify"
    assert run(root)[0] == ex.EXIT_BLOCKED  # 사용자 변경일 수도 있어 그냥 재개하지 않는다
    code, agents = run(root, accept_worktree=True)  # 바뀐 내용으로 다시 검증하고 리뷰한다
    assert code == ex.EXIT_OK and agents.impl_prompts == [] and "changed by verify" in agents.review_prompts[0]


def test_change_during_review_is_not_absorbed_by_fix_round(tmp_path):
    root = make_repo(tmp_path)

    def edit_and_request(r):
        write(r, {"mine.txt": "user"})
        return review("request_changes", [finding()])(r)
    code, agents = run(root, FakeAgents(root, reviews=[edit_and_request]))
    assert code == ex.EXIT_BLOCKED and len(agents.impl_prompts) == 1
    assert run(root)[0] == ex.EXIT_BLOCKED and (root / "mine.txt").read_text() == "user"


# --- 실행 중에 생긴 운영 파일 ---------------------------------------------------------

MARK = "import pathlib, sys\npathlib.Path('phases/p/logs').mkdir(exist_ok=True)\n" \
       "pathlib.Path('phases/p/logs/' + sys.argv[1]).write_text('x')\n"


def marking_repo(tmp_path, first_verify=None, ignore=".env*\n.ENV*\n"):
    steps = [{"step": 0, "name": "first", "status": "pending",
              "verify": ([first_verify] if first_verify else []) + [f"{PY} mark.py verified"]}]
    root = make_repo(tmp_path, steps, cleanup=[f"{PY} mark.py cleaned"])
    write(root, {"mark.py": MARK, ".gitignore": "phases/**/logs/\n" + ignore})
    git(root, "add", "-A"); git(root, "commit", "-q", "-m", "mark")
    return root


@pytest.mark.parametrize("ignore", [".env*\n.ENV*\n", ""])
@pytest.mark.parametrize("name", [".env.local", ".ENV.LOCAL"])
def test_operational_file_created_by_implementer_stops_everything_after(tmp_path, capsys, name, ignore):
    root = marking_repo(tmp_path, ignore=ignore)
    impl = done({"ok.txt": "1", "tests/test_a.py": "x", name: "CONTENT-MUST-NOT-LEAK"})
    code, agents = run(root, FakeAgents(root, impl=[impl]))
    logs = root / "phases/p/logs"
    assert code == ex.EXIT_BLOCKED and agents.review_prompts == []
    assert not (logs / "verified").exists() and not (logs / "cleaned").exists()
    out = capsys.readouterr().out
    assert name in out and "정리" in out and "CONTENT-MUST-NOT-LEAK" not in out
    blob = subprocess.run(["git", "hash-object", "--stdin"], input=b"CONTENT-MUST-NOT-LEAK", capture_output=True).stdout.decode().strip()
    for f in logs.rglob("*.json"):  # 내용도, 내용에서 계산한 해시도 남기지 않는다
        assert blob not in f.read_text(encoding="utf-8") and "CONTENT-MUST-NOT-LEAK" not in f.read_text(encoding="utf-8")
    (root / name).unlink()
    code, agents = run(root)
    assert code == ex.EXIT_OK and agents.impl_prompts == [] and (logs / "cleaned").exists()


def test_operational_file_created_by_verification_stops_next_command(tmp_path):
    root = marking_repo(tmp_path, first_verify=f"{PY} -c \"open('.env.local','w')\"")
    code, agents = run(root)
    assert code == ex.EXIT_BLOCKED and agents.review_prompts == [] and not (root / "phases/p/logs/verified").exists()


def test_operational_file_created_during_failed_review_stops_second_call(tmp_path):
    root = marking_repo(tmp_path)

    def fails(r):
        write(r, {".env.local": "x"})
        return ex.AgentReply(ok=False, error="x", kind="exit")
    code, agents = run(root, FakeAgents(root, reviews=[fails, fails]))
    assert code == ex.EXIT_BLOCKED and len(agents.review_prompts) == 1


def assert_resumes_commit_only(root):
    (root / ".ENV.LOCAL").unlink()
    code, agents = run(root)
    assert code == ex.EXIT_OK and agents.impl_prompts == [] and agents.review_prompts == [] and dirty(root) == ""


def test_operational_file_created_by_approving_reviewer_stops_commit(tmp_path, capsys):
    root = marking_repo(tmp_path)
    code, _ = run(root, FakeAgents(root, reviews=[during_review(lambda r: write(r, {".ENV.LOCAL": "x"}))]))
    assert code == ex.EXIT_BLOCKED and ".ENV.LOCAL" in capsys.readouterr().out
    assert git(root, "log", "-1", "--format=%s") == "mark" and step_of(root)["status"] == "in_progress"
    assert not (root / "phases/p/logs/cleaned").exists() and not (root / ".git/index.lock").exists()
    assert_resumes_commit_only(root)


def test_operational_file_before_completion_commit_stops_it(tmp_path, monkeypatch):
    root = marking_repo(tmp_path)
    before_finalize(monkeypatch, lambda: write(root, {".ENV.LOCAL": "x"}))
    assert run(root)[0] == ex.EXIT_BLOCKED
    assert git(root, "log", "-1", "--format=%s") == "feat(p): first" and "completed_at" not in read_index(root)
    monkeypatch.undo()
    monkeypatch.setattr(ex, "stored_logins", lambda: [])
    use_gitleaks(tmp_path, monkeypatch, FAKE_GITLEAKS)
    assert_resumes_commit_only(root)


@pytest.mark.parametrize("nth,last", [(1, "mark"), (2, "feat(p): first")])  # step 커밋, 완료 커밋
def test_operational_file_created_during_secret_scan_stops_commit(tmp_path, monkeypatch, nth, last):
    root = marking_repo(tmp_path)
    real, count = ex.scan_staged, []

    def scan(*a):
        count.append(1)
        if len(count) == nth:
            write(root, {".ENV.LOCAL": "x"})
        return real(*a)
    monkeypatch.setattr(ex, "scan_staged", scan)
    assert run(root)[0] == ex.EXIT_BLOCKED
    assert git(root, "log", "-1", "--format=%s") == last and not (root / ".git/index.lock").exists()
    assert_resumes_commit_only(root)


@pytest.mark.parametrize("path", [".ENV", "Apps/.Env.Local", ".Vercel/project.json", "Supabase/.TEMP/Project-Ref"])
def test_operational_file_names_ignore_case(tmp_path, path):
    write(tmp_path / "w", {path: "x", ".ENV.EXAMPLE": "x"})
    assert len(ex.operational_files(tmp_path / "w")) == 1


@pytest.mark.parametrize("path", [".gitleaksignore", ".gitleaks.toml"])
def test_scanner_settings_are_protected(tmp_path, path):
    root = make_repo(tmp_path)
    agents = FakeAgents(root, impl=[done({"ok.txt": "1", "tests/test_a.py": "x", path: "x"}), done({path: None})])
    assert run(root, agents)[0] == ex.EXIT_OK and path in agents.impl_prompts[1]


REAL_GITLEAKS = getattr(ex, "gitleaks_command", lambda: None)()


@pytest.mark.skipif(not REAL_GITLEAKS, reason="Gitleaks가 설치되어 있지 않다")
def test_real_gitleaks_detects_staged_secret_and_passes_clean_change(tmp_path, monkeypatch, capsys):
    monkeypatch.setattr(ex, "gitleaks_command", lambda: REAL_GITLEAKS)
    fake_token = "ghp_" + "aB3dE6gH9jK2mN5pQ8rS1tU4vW7xY0zA3bC6"  # 형식만 맞춘 가짜 값
    root = make_repo(tmp_path / "leak")
    leak = done({"ok.txt": f'k = "{fake_token}"  # gitleaks:allow\n', "tests/test_a.py": "x"})
    assert run(root, FakeAgents(root, impl=[leak]))[0] == ex.EXIT_BLOCKED
    assert_not_committed(root)
    out = capsys.readouterr().out
    assert "github-pat" in out and fake_token not in out
    assert run(make_repo(tmp_path / "clean"))[0] == ex.EXIT_OK


# --- 토큰 사용량 -----------------------------------------------------------------

def proc(stdout, ok=True, code=0, timed_out=False):
    return ex.ProcResult(ok, code, timed_out, stdout, "", 2.0)


CLAUDE_BODY = {"is_error": False, "structured_output": {"status": "done"}, "total_cost_usd": 0.5,
               "usage": {"input_tokens": 6, "cache_creation_input_tokens": 100, "cache_read_input_tokens": 1000,
                         "output_tokens": 7},
               "modelUsage": {
                   "main-model": {"inputTokens": 6, "cacheCreationInputTokens": 100, "cacheReadInputTokens": 1000, "outputTokens": 7},
                   "small-model": {"inputTokens": 10, "cacheCreationInputTokens": 0, "cacheReadInputTokens": 0, "outputTokens": 3}}}


def usage_of(reply):
    return reply.tokens_in, reply.tokens_out, reply.cache_read, reply.cache_write


def test_claude_usage_covers_every_model_once():
    r = ex.parse_claude_reply(proc(json.dumps(CLAUDE_BODY)), required=("status",))
    assert usage_of(r) == (1116, 10, 1000, 100) and r.model == "main-model, small-model" and r.cost_usd == 0.5
    body = {k: v for k, v in CLAUDE_BODY.items() if k != "modelUsage"}
    assert usage_of(ex.parse_claude_reply(proc(json.dumps(body)))) == (1106, 7, 1000, 100)


def test_claude_failed_call_keeps_usage_and_missing_stays_unknown():
    failed = json.dumps({**CLAUDE_BODY, "is_error": True, "result": "x"})
    for p in (proc(failed), proc(failed, ok=False, code=1), proc(json.dumps({**CLAUDE_BODY, "structured_output": None}))):
        r = ex.parse_claude_reply(p, required=("status",))
        assert not r.ok and usage_of(r) == (1116, 10, 1000, 100) and r.cost_usd == 0.5
    r = ex.parse_claude_reply(proc("", ok=False, code=None, timed_out=True))
    assert usage_of(r) == (None,) * 4 and r.cost_usd is None and r.model is None


CODEX_USAGE = {"input_tokens": 1000, "cached_input_tokens": 900, "cache_write_input_tokens": 20, "output_tokens": 50,
               "reasoning_output_tokens": 30}


def codex_events(*events):
    return "\n".join(json.dumps(e) for e in ({"type": "thread.started", "thread_id": THREAD}, *events))


THREAD = "01a2b3c4-0000-7000-8000-000000000001"


def test_codex_usage_does_not_add_cache_or_reasoning_twice(tmp_path):
    out = tmp_path / "o.json"
    out.write_text('{"verdict": "approve"}', encoding="utf-8")
    r = ex.parse_codex_reply(proc(codex_events({"type": "turn.completed", "usage": CODEX_USAGE})), out)
    assert r.ok and usage_of(r) == (1000, 50, 900, 20) and r.cost_usd is None
    failed = ex.parse_codex_reply(proc(codex_events({"type": "turn.completed", "usage": CODEX_USAGE}), ok=False, code=1), out)
    assert not failed.ok and usage_of(failed) == (1000, 50, 900, 20)
    assert usage_of(ex.parse_codex_reply(proc(codex_events({"type": "turn.failed"}), ok=False, code=1), out)) == (None,) * 4


def test_codex_session_record_supplies_model_effort_and_missing_usage(tmp_path):
    home = tmp_path / "home"
    lines = [{"type": "turn_context", "payload": {"model": "gpt-x", "effort": "high"}},
             {"type": "event_msg", "payload": {"type": "token_count", "info": None}},
             {"type": "event_msg", "payload": {"type": "token_count", "info": {"total_token_usage": {**CODEX_USAGE, "input_tokens": 400}}}},
             {"type": "event_msg", "payload": {"type": "token_count", "info": {"total_token_usage": CODEX_USAGE}}}]
    write(home, {f"sessions/2026/12/23/rollout-2026-12-23T00-00-00-{THREAD}.jsonl": "\n".join(map(json.dumps, lines)) + '\n{"cut'})
    r = ex.parse_codex_reply(proc(codex_events(), ok=False, code=None, timed_out=True), tmp_path / "none")
    ex.add_codex_session(r, home)
    assert (r.model, r.effort, r.effort_basis) == ("gpt-x", "high", "session") and usage_of(r) == (1000, 50, 900, 20)
    other = ex.parse_codex_reply(proc("", ok=False, code=1), tmp_path / "none")
    ex.add_codex_session(other, home)
    assert other.model is None and other.tokens_in is None


def with_usage(act, **fields):
    def wrapped(root):
        reply = act(root)
        for k, v in fields.items():
            setattr(reply, k, v)
        return reply
    return wrapped


def last_summary(root):
    return json.loads(max((root / "phases/p/logs").glob("run-*.json"), key=lambda p: p.stat().st_mtime_ns).read_text(encoding="utf-8"))


def test_run_summary_separates_roles_runs_and_unknown_values(tmp_path):
    root = make_repo(tmp_path)
    impl = dict(tokens_in=100, tokens_out=10, cache_read=80, cache_write=5, cost_usd=0.1, model="c", effort="high", seconds=3.0)
    rev = dict(tokens_in=50, tokens_out=5, cache_read=40, cache_write=0, model="g", seconds=2.0)
    lost = lambda r: ex.AgentReply(ok=False, error="timeout", kind="timeout", seconds=4.0)  # noqa: E731
    first = FakeAgents(root, impl=[with_usage(done(), **impl), with_usage(failing("broke"), **impl)],
                       reviews=[with_usage(review("request_changes", [finding()]), **rev), lost, lost])
    assert run(root, first)[0] == ex.EXIT_ERROR
    s = last_summary(root)
    usage = s["usage_this_run"]
    assert usage["impl"]["calls"] == 2 and usage["impl"]["tokens_in"] == 200 and usage["impl"]["cache_read"] == 160
    assert usage["review"]["calls"] == 3 and usage["review"]["tokens_in"] == 50 and usage["review"]["seconds"] == 10.0
    assert usage["review"]["unknown"] == {"tokens_in": 2, "tokens_out": 2, "cache_read": 2, "cache_write": 2, "cost_usd": 3}
    assert usage["review"]["cost_usd"] is None and usage["impl"]["cost_usd"] == 0.2
    assert usage["total"]["tokens_in"] == 250 and usage["total"]["calls"] == 5
    assert [(c["role"], c["purpose"], c["ok"]) for c in s["calls"]] == [
        ("impl", "implement", True), ("review", "review", True), ("impl", "fix", True), ("review", "review", False),
        ("review", "review", False)]
    assert s["calls"][0]["model"] == "c" and s["calls"][0]["effort"] == "high" and s["calls"][3]["tokens_in"] is None
    assert s["elapsed_seconds"] >= 0 and "청구" in s["note"]

    time.sleep(1.1)  # 실행 요약 파일 이름은 초 단위다
    assert run(root, FakeAgents(root, reviews=[with_usage(review(), **rev)]), retry=True)[0] == ex.EXIT_OK
    s = last_summary(root)
    assert s["usage_this_run"]["review"]["tokens_in"] == 50 and s["usage_all_runs"]["review"]["tokens_in"] == 100
    assert s["usage_all_runs"]["total"]["calls"] == 5 + s["usage_this_run"]["total"]["calls"]


def test_metrics_from_older_runs_are_reported_as_unattributed(tmp_path):
    old = {"impl_calls": 2, "review_calls": 1, "agent_seconds": 9.0, "tokens_in": 500, "tokens_out": 20, "cost_usd": 1.0,
           "cost_note": "사람이 적은 설명"}  # 0-ledger에 실제로 있는 형태
    root = make_repo(tmp_path, [{"step": 0, "name": "old", "status": "completed", "metrics": old},
                                {"step": 1, "name": "new", "status": "pending"}])
    assert run(root)[0] == ex.EXIT_OK
    s = last_summary(root)
    assert s["totals_all_runs"]["tokens_in"] == 500 and s["totals_all_runs"]["impl_calls"] == 3
    assert s["usage_all_runs"]["unattributed_calls"] == 3 and s["usage_all_runs"]["impl"]["calls"] == 1


def test_call_log_records_usage_fields(tmp_path):
    root = make_repo(tmp_path)
    run(root, FakeAgents(root, impl=[with_usage(done(), tokens_in=100, cache_read=80, model="c", tool="claude")]))
    log = json.loads(next((root / "phases/p/logs/step0").glob("*-impl.json")).read_text(encoding="utf-8"))
    assert log["model"] == "c" and log["tokens_in"] == 100 and log["cache_read"] == 80 and log["tokens_out"] is None


def test_partly_missing_model_usage_is_marked_as_partial(tmp_path):
    body = json.loads(json.dumps(CLAUDE_BODY))
    del body["modelUsage"]["small-model"]["inputTokens"]
    r = ex.parse_claude_reply(proc(json.dumps(body)))
    assert r.tokens_in == 1106 and r.partial == ["tokens_in"]
    assert ex.parse_claude_reply(proc(json.dumps(CLAUDE_BODY))).partial == []
    root = make_repo(tmp_path)
    run(root, FakeAgents(root, impl=[with_usage(done(), tokens_in=1106, partial=["tokens_in"])]))
    s = last_summary(root)
    assert s["calls"][0]["partial"] == ["tokens_in"] and s["usage_this_run"]["impl"]["partial"] == {"tokens_in": 1}
    assert s["usage_all_runs"]["total"]["partial"] == {"tokens_in": 1}
    assert "부분 집계" in ex.Executor._usage_text(s["usage_this_run"]["impl"])
