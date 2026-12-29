#!/usr/bin/env python3
"""
Harness Step Executor — phase의 step을 순서대로 구현·검증·교차 리뷰·커밋한다.

한 step의 흐름:
    구현(에이전트) → 검증(실행기가 verify 명령을 직접 실행) → 리뷰(다른 에이전트, 읽기 전용)
    → 필요하면 수정 후 재검증·재리뷰 → 커밋(실행기)

상태 기록(index.json), 완료 판정, 커밋은 실행기만 한다. 에이전트의 자기 보고는 완료 근거가 아니다.
운영 환경 파일·연결 정보·서비스 로그인이 보이면 시작하지 않는다(파일럿 예외는 _is_pilot). 자식 프로세스에는 허용한 환경 변수만 넘긴다.
커밋은 임시 인덱스에서 리뷰한 내용과 대조하고 Gitleaks로 검사한 뒤에만 한다. 이력은 되돌리지 않는다.
실행기 밖에서 바뀐 파일·스테이징·브랜치·커밋은 누가 바꿨는지 구분할 수 없으므로 그대로 두고 멈춘다.

Usage:
    python scripts/execute.py <phase-dir> [--max-hours 2] [--until N] [--retry] [--accept-worktree [--note 설명]]

종료 코드: 0 완료(또는 --until 도달), 1 오류, 2 차단(오너·사용자 조치 필요), 3 시간 상한 도달, 130 사용자 중단.
"""

import argparse
import copy
import fnmatch
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Optional

ROOT = Path(__file__).resolve().parent.parent

EXIT_OK, EXIT_ERROR, EXIT_BLOCKED, EXIT_BUDGET, EXIT_INTERRUPTED = 0, 1, 2, 3, 130

MAX_IMPL_ATTEMPTS = 3      # 최초 구현을 포함한 시도 횟수 (검증을 처음 통과할 때까지)
MAX_SUMMARY_CHARS = 4000   # 다음 단계에 넘기는 산출물 요약의 상한
MAX_REVIEW_ROUNDS = 2      # 리뷰 지적에 따른 수정 라운드
FIX_ATTEMPTS_PER_ROUND = 2  # 수정 라운드 하나에서 검증을 통과시킬 기회
AGENT_TIMEOUT = 45 * 60
VERIFY_TIMEOUT = 15 * 60
CLEANUP_TIMEOUT = 2 * 60
DEFAULT_MAX_HOURS = 2.0    # 오너 확정 초기 상한. 확대는 오너 승인 후 --max-hours로만 한다.

# 에이전트가 고치면 그 시도를 실패로 보는 경로. step의 allow_protected로만 풀 수 있다.
PROTECTED = [
    "phases/*", "docs/*", "scripts/execute.py", "scripts/test_execute.py", "scripts/hooks/*",
    ".claude/*", ".agents/*", ".codex/*", "AGENTS.md", "CLAUDE.md", ".gitignore", ".gitattributes",
    ".gitleaks.toml", ".gitleaksignore",
]
TEST_PATH = re.compile(r"(^|/)(tests?|__tests__|specs?)/|\.(test|spec)\.|(^|/)test_[^/]*$|_test\.[^/]*$", re.I)
KST = timezone(timedelta(hours=9))


# --- 프로세스 -----------------------------------------------------------------

@dataclass
class ProcResult:
    ok: bool
    exit_code: Optional[int]
    timed_out: bool
    stdout: str
    stderr: str
    seconds: float


def _kill_tree(proc: subprocess.Popen):
    """타임아웃·중단 때 자식의 자식까지 끝낸다."""
    try:
        if os.name == "nt":
            subprocess.run(["taskkill", "/T", "/F", "/PID", str(proc.pid)], capture_output=True)
        else:
            import signal
            os.killpg(os.getpgid(proc.pid), signal.SIGKILL)
    except (OSError, ProcessLookupError):
        pass
    try:
        proc.kill()
    except OSError:
        pass


def run_process(cmd, *, cwd, timeout: float, stdin: Optional[str] = None, env=None, shell=False) -> ProcResult:
    kwargs = {"creationflags": subprocess.CREATE_NEW_PROCESS_GROUP} if os.name == "nt" else {"start_new_session": True}
    t0 = time.monotonic()
    try:
        proc = subprocess.Popen(
            cmd, cwd=str(cwd), shell=shell, env=env,
            stdin=subprocess.PIPE if stdin is not None else subprocess.DEVNULL,
            stdout=subprocess.PIPE, stderr=subprocess.PIPE, **kwargs)
    except OSError as e:
        return ProcResult(False, None, False, "", f"실행 실패: {e}", 0.0)

    def text(b):
        return (b or b"").decode("utf-8", errors="replace")
    try:
        out, err = proc.communicate(stdin.encode("utf-8") if stdin is not None else None, timeout=timeout)
        return ProcResult(proc.returncode == 0, proc.returncode, False, text(out), text(err), time.monotonic() - t0)
    except subprocess.TimeoutExpired:
        _kill_tree(proc)
        try:
            out, err = proc.communicate(timeout=10)
        except subprocess.TimeoutExpired:
            out, err = b"", b""
        return ProcResult(False, None, True, text(out), text(err), time.monotonic() - t0)
    except BaseException:
        _kill_tree(proc)
        raise


# --- 운영 환경 격리 -------------------------------------------------------------

# 차단 목록은 새로 생긴 변수를 놓친다. 실행에 필요한 이름만 넘기고 나머지는 모두 뺀다.
_ENV_COMMON = set("""
PATH PATHEXT SYSTEMROOT SYSTEMDRIVE WINDIR COMSPEC OS TEMP TMP TMPDIR HOME USERPROFILE HOMEDRIVE HOMEPATH USERNAME USER LOGNAME
APPDATA LOCALAPPDATA PROGRAMDATA ALLUSERSPROFILE PUBLIC PROGRAMFILES PROGRAMFILES(X86) PROGRAMW6432 COMMONPROGRAMFILES
COMMONPROGRAMFILES(X86) COMMONPROGRAMW6432 COMPUTERNAME NUMBER_OF_PROCESSORS PROCESSOR_ARCHITECTURE SHELL TERM LANG LC_ALL
LC_CTYPE TZ NO_COLOR CI PYTHONUTF8 PYTHONIOENCODING
""".split())
_ENV_AGENT = {"HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE"}
_ENV_LOGIN = {  # 각 CLI의 기존 인증은 그 CLI에만 넘긴다
    "claude": {"ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL", "CLAUDE_CODE_OAUTH_TOKEN",
               "CLAUDE_CONFIG_DIR", "CLAUDE_CODE_GIT_BASH_PATH"},
    "codex": {"CODEX_HOME", "CODEX_API_KEY", "OPENAI_API_KEY"},
}


def child_env(tool: Optional[str] = None) -> dict:
    """자식 프로세스에 넘길 환경. tool을 주면 그 에이전트 CLI의 로그인 변수를 더한다."""
    allowed = _ENV_COMMON | (_ENV_AGENT | _ENV_LOGIN[tool] if tool else set())
    env = {k: v for k, v in os.environ.items() if k.upper() in allowed}
    env.update({
        "MONEYFIT_HARNESS": "1",
        # 원격 저장소 접근과 저장된 GitHub 로그인을 끈다. 사용자 설정 파일은 바꾸지 않는다.
        "GIT_ALLOW_PROTOCOL": "file", "GIT_TERMINAL_PROMPT": "0",
        "GIT_CONFIG_COUNT": "1", "GIT_CONFIG_KEY_0": "credential.helper", "GIT_CONFIG_VALUE_0": "",
        "GH_CONFIG_DIR": str(Path(tempfile.gettempdir()) / "moneyfit-harness-no-github-login"),
    })
    if tool == "claude":  # claude.ai 커넥터와 훅이 검사하지 않는 PowerShell 도구를 끈다
        env.update({"ENABLE_CLAUDEAI_MCP_SERVERS": "false", "CLAUDE_CODE_USE_POWERSHELL_TOOL": "0"})
    return env


_LINK_FILES = {"project-ref", "linked-project.json", "pooler-url"}
_SKIP_DIRS = {"node_modules", ".git", ".next", ".venv"}
_LOGINS_UNKNOWN = "자격 증명 관리자의 목록을 확인하지 못했다"  # 로그인 발견과 달리 파일럿에서도 차단한다

# 오너가 격리 검사 일부를 경고로 낮춘 유일한 작업. 다른 phase로 넓히지 않는다.
_PILOT_PHASE = "import-batch"
_PILOT_PATHS = ["src/domain/__tests__/import-batch.test.ts", "src/domain/import-batch.ts"]


def is_operational(path: str) -> bool:
    """운영 환경 파일이나 연결 정보의 이름인가. Windows는 대소문자를 구분하지 않으므로 소문자로 비교한다."""
    parts = path.replace("\\", "/").lower().split("/")
    name = parts[-1]
    return (".vercel" in parts or (name in _LINK_FILES and parts[-3:-1] == ["supabase", ".temp"])
            or ((name == ".env" or name.startswith(".env.")) and not name.endswith(".example")))


def operational_files(root: Path) -> list:
    """운영 환경 파일과 프로젝트 연결 정보의 경로를 이름으로만 찾는다. 내용은 읽지 않는다."""
    found = []

    def unreadable(error):
        raise error
    for folder, dirs, files in os.walk(root, onerror=unreadable):
        found += [Path(folder) / d for d in dirs if d.lower() == ".vercel"]
        dirs[:] = [d for d in dirs if d.lower() not in _SKIP_DIRS and d.lower() != ".vercel"]
        found += [Path(folder) / f for f in files if is_operational("/".join([*Path(folder).parts[-2:], f]))]
    return [str(f) for f in found]


def find_logins(env: dict, credential_list: Optional[str]) -> list:
    """운영 DB·배포 서비스의 저장된 로그인이 있는지만 확인한다. 값은 읽지 않는다."""
    home = Path(env.get("USERPROFILE") or env.get("HOME") or Path.home())
    roaming = Path(env.get("APPDATA") or home / "AppData" / "Roaming")
    vercel = [roaming / "xdg.data" / "com.vercel.cli", roaming / "com.vercel.cli" / "Data", roaming / "com.vercel.cli",
              home / ".local" / "share" / "com.vercel.cli", home / "Library" / "Application Support" / "com.vercel.cli",
              home / ".vercel"]
    found = [f"저장된 로그인 파일: {p}" for p in [home / ".supabase" / "access-token", *(d / "auth.json" for d in vercel)]
             if p.exists()]
    if credential_list is None:
        found.append(_LOGINS_UNKNOWN)
    else:
        found += [f"자격 증명 관리자에 {name} 로그인이 있다" for name in ("supabase", "vercel") if name in credential_list.lower()]
    return found


def stored_logins() -> list:
    if os.name != "nt":
        return find_logins(os.environ, "")
    r = run_process(["cmdkey", "/list"], cwd=tempfile.gettempdir(), timeout=30)  # 대상 이름만 나오고 비밀번호는 나오지 않는다
    return find_logins(os.environ, r.stdout if r.ok else None)


# --- 민감 정보 검사 -------------------------------------------------------------

def gitleaks_command() -> Optional[list]:
    """설치된 Gitleaks를 찾는다. WinGet으로 설치하면 PATH에 없을 수 있다."""
    found = shutil.which("gitleaks")
    if not found and os.environ.get("LOCALAPPDATA"):
        packages = Path(os.environ["LOCALAPPDATA"]) / "Microsoft" / "WinGet" / "Packages"
        found = next((str(p) for p in sorted(packages.glob("Gitleaks.Gitleaks_*/gitleaks.exe"))), None)
    return [found] if found else None


_LEAK_EXIT = 42


def scan_staged(root: Path, env: dict, report: Path) -> Optional[str]:
    """env가 가리키는 인덱스의 스테이징한 변경을 검사한다. 통과하면 None, 아니면 커밋하지 않을 이유."""
    command = gitleaks_command()
    if not command:
        return "Gitleaks를 찾을 수 없어 민감 정보 검사를 하지 못했다"
    report.unlink(missing_ok=True)
    r = run_process([*command, "git", "--staged", "--redact", "--no-banner", "--no-color", "--ignore-gitleaks-allow",
                     "--exit-code", str(_LEAK_EXIT), "-f", "json", "-r", str(report), "."],
                    cwd=root, timeout=CLEANUP_TIMEOUT, env=env)
    try:
        if r.exit_code == _LEAK_EXIT:
            try:
                leaks = [f"{x['RuleID']} {x['File']}:{x['StartLine']}" for x in json.loads(report.read_text(encoding="utf-8"))]
            except (OSError, ValueError, KeyError, TypeError):
                leaks = ["(상세 보고를 읽지 못했다)"]
            return "민감 정보가 검출됐다(값은 표시하지 않는다):\n  " + "\n  ".join(leaks[:20])
    finally:
        report.unlink(missing_ok=True)
    # Gitleaks는 git 조회에 실패해도 종료 코드 0과 'no leaks found'를 낸다. 오류 기록과 검사한 양을 함께 본다.
    output = r.stdout + "\n" + r.stderr
    scanned = re.search(r"scanned ~(\d+) bytes", output)
    failed = re.search(r"^\S+ (ERR|FTL|PNC)\b", output, re.M)
    if not r.ok or failed or not scanned or int(scanned.group(1)) == 0 or "no leaks found" not in output:
        return f"Gitleaks 검사가 정상으로 끝나지 않았다(종료 코드 {r.exit_code}, 시간 초과 {r.timed_out})"
    return None


_REDACTIONS = [
    (re.compile(r"eyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]{6,}"), "[JWT 가림]"),
    (re.compile(r"\bsk-[\w-]{20,}"), "[키 가림]"),
    (re.compile(r"\bsb_(?:secret|publishable)_[\w-]{8,}"), "[키 가림]"),
    (re.compile(r"(?i)\b(password|passwd|secret|token|api[_-]?key|service_role_key|anon_key)(\s*[=:]\s*)(\"[^\"]*\"|'[^']*'|\S+)"),
     r"\1\2[가림]"),
]


def redact(text: str) -> str:
    """로그와 프롬프트에 인증 정보가 남지 않게 가린다."""
    for pattern, repl in _REDACTIONS:
        text = pattern.sub(repl, text)
    return text


def _tail(text: str, limit: int) -> str:
    return text if len(text) <= limit else "…(앞부분 생략)\n" + text[-limit:]


def _head(text: str, limit: int) -> str:
    return text if len(text) <= limit else text[:limit] + "\n(이하 잘림)"


def _signature(kind: str, text: str) -> str:
    norm = re.sub(r"\s+", " ", re.sub(r"\d+", "#", text))[-2000:]
    return kind + ":" + hashlib.sha1(norm.encode("utf-8")).hexdigest()


# --- 기준 약화 신호 ------------------------------------------------------------

_CONFIG = re.compile(r"(vitest|jest|playwright)\.config\.|(^|/)tsconfig[^/]*\.json$|eslint|(^|/)supabase/config\.toml$|"
                     r"(^|/)(pytest\.ini|pyproject\.toml)$", re.I)
_ASSERT = re.compile(r"expect\(|\bassert|\b(it|test|describe)\(|\b(ok|is|isnt|throws_ok|lives_ok|results_eq|has_\w+)\s*\(")
_SKIP = re.compile(r"\.(skip|only|todo)\b|\b(xit|xdescribe|xtest)\(|pytest\.mark\.(skip|xfail)|\bskip\(")
_SQL_RULES = [
    (re.compile(r"disable\s+row\s+level\s+security|no\s+force\s+row\s+level\s+security", re.I), "RLS 완화", "+"),
    (re.compile(r"drop\s+policy", re.I), "RLS 정책 삭제", "+"),
    (re.compile(r"create\s+policy|alter\s+policy", re.I), "기존 RLS 정책 문장 삭제", "-"),
    (re.compile(r"(using|with\s+check)\s*\(\s*true\s*\)", re.I), "항상 참인 RLS 정책", "+"),
    (re.compile(r"drop\s+(constraint|not\s+null|trigger)", re.I), "SQL 제약 삭제", "+"),
    (re.compile(r"\b(check|unique|references|not\s+null|foreign\s+key)\b", re.I), "기존 SQL 제약 문장 삭제", "-"),
    (re.compile(r"grant\s+.*\bto\s+(anon|public|authenticated)\b", re.I), "공개 역할 권한 부여", "+"),
    (re.compile(r"security\s+definer", re.I), "security definer 추가", "+"),
]
_AGENT_DOCS = ["AGENTS.md", "CLAUDE.md", ".agents/*", ".codex/*", ".claude/*"]


def detect_signals(diff: str) -> list:
    """diff에서 검증 기준을 약화했을 수 있는 변경을 찾아 리뷰어가 확인하도록 표시한다."""
    found, path, deleted = [], "", False

    def add(msg):
        if msg not in found:
            found.append(msg)

    for line in diff.splitlines():
        if line.startswith("diff --git "):
            path, deleted = line.split(" b/", 1)[-1].strip(), False
            if _CONFIG.search(path):
                add(f"테스트·검사 설정 변경: {path}")
            if any(fnmatch.fnmatch(path, g) for g in _AGENT_DOCS):
                add(f"에이전트 지침·설정 변경: {path}")
            continue
        if line.startswith("deleted file mode"):
            deleted = True
            if TEST_PATH.search(path):
                add(f"테스트 파일 삭제: {path}")
            continue
        if line.startswith(("+++", "---")) or not line.startswith(("+", "-")):
            continue
        sign, body = line[0], line[1:]
        if path.endswith("package.json") and re.search(r'"(test|lint|build|typecheck|check|verify)[\w:.-]*"\s*:', body):
            add(f"package.json 검증 스크립트 변경: {body.strip()}")
        if TEST_PATH.search(path):
            if sign == "-" and not deleted and _ASSERT.search(body):
                add(f"기존 테스트 단언 삭제 또는 변경: {path}")
            if sign == "+" and _SKIP.search(body):
                add(f"테스트 skip/only/todo 추가: {path}")
        if path.endswith(".sql"):
            for pattern, label, when in _SQL_RULES:
                if sign == when and pattern.search(body):
                    add(f"{label}: {path}")
    return found


# --- 에이전트 -----------------------------------------------------------------

@dataclass
class AgentReply:
    ok: bool
    data: Optional[dict] = None
    error: str = ""
    kind: str = ""            # 실패 종류: timeout | exit | format
    seconds: float = 0.0
    cost_usd: Optional[float] = None
    tokens_in: Optional[int] = None
    tokens_out: Optional[int] = None
    timed_out: bool = False
    raw: str = ""
    cache_read: Optional[int] = None    # tokens_in에 이미 들어 있다. 더하지 않는다
    cache_write: Optional[int] = None   # 위와 같다
    tool: Optional[str] = None
    model: Optional[str] = None         # 실제로 응답한 모델
    effort: Optional[str] = None
    effort_basis: Optional[str] = None  # session: CLI 세션 기록에서 확인 | requested: 실행기가 지정한 값
    partial: list = field(default_factory=list)  # 일부 값이 빠진 채 더한 항목


USAGE_FIELDS = ("tokens_in", "tokens_out", "cache_read", "cache_write", "cost_usd")


def _number(value):
    return value if isinstance(value, (int, float)) and not isinstance(value, bool) and value >= 0 else None


def _known_sum(values):
    """확인된 값만 더한다. 하나도 없으면 0이 아니라 None이다."""
    known = [v for v in map(_number, values) if v is not None]
    return sum(known) if known else None


def _partial(columns: dict) -> list:
    """확인된 값과 빠진 값이 섞여 일부만 더한 항목의 이름."""
    return [name for name, values in columns.items() if len({_number(v) is None for v in values}) == 2]


def claude_usage(body) -> dict:
    """Claude는 새 입력과 캐시 입력을 따로 센다. 셋을 더해 Codex처럼 전체 입력으로 맞춘다."""
    if not isinstance(body, dict):
        return {}
    models = {k: v for k, v in (body.get("modelUsage") or {}).items() if isinstance(v, dict)}
    if models:  # 하위 에이전트와 보조 모델까지 포함한 집계
        rows, names = list(models.values()), ("inputTokens", "cacheReadInputTokens", "cacheCreationInputTokens", "outputTokens")
    else:
        rows, names = [body.get("usage") or {}], ("input_tokens", "cache_read_input_tokens", "cache_creation_input_tokens",
                                                 "output_tokens")
    fresh, read, write, out = ([row.get(name) for row in rows] for name in names)
    columns = {"tokens_in": fresh + read + write, "tokens_out": out, "cache_read": read, "cache_write": write}
    order = sorted(models, key=lambda k: -(_number(models[k].get("outputTokens")) or 0))
    return {**{k: _known_sum(v) for k, v in columns.items()}, "partial": _partial(columns),
            "cost_usd": _number(body.get("total_cost_usd")), "model": ", ".join(order) or None}


def codex_usage(rows) -> dict:
    """Codex의 input_tokens에는 캐시가, output_tokens에는 추론 토큰이 이미 들어 있다. 다시 더하지 않는다."""
    names = {"tokens_in": "input_tokens", "tokens_out": "output_tokens", "cache_read": "cached_input_tokens",
             "cache_write": "cache_write_input_tokens"}
    columns = {k: [row.get(name) for row in rows] for k, name in names.items()}
    return {**{k: _known_sum(v) for k, v in columns.items()}, "partial": _partial(columns)}


def _json_lines(text: str):
    for line in text.splitlines():
        try:
            event = json.loads(line)
        except ValueError:
            continue
        if isinstance(event, dict):
            yield event


def add_codex_session(reply: AgentReply, home: Path):
    """Codex 출력에 없는 모델·사고 수준을 이 호출의 세션 기록에서 채운다. 끊긴 호출의 사용량도 여기서 찾는다."""
    thread = next((str(e.get("thread_id")) for e in _json_lines(reply.raw) if e.get("type") == "thread.started"), "")
    if not re.fullmatch(r"[0-9a-f-]{36}", thread):
        return
    try:
        path = next((home / "sessions").rglob(f"rollout-*{thread}.jsonl"), None)
        text = path.read_text(encoding="utf-8", errors="replace") if path else ""
    except OSError:
        return
    total = None
    for event in _json_lines(text):
        payload = event.get("payload")
        if not isinstance(payload, dict):
            continue
        if event.get("type") == "turn_context" and payload.get("model"):
            reply.model = str(payload["model"])
            if payload.get("effort"):
                reply.effort, reply.effort_basis = str(payload["effort"]), "session"
        elif payload.get("type") == "token_count" and isinstance(payload.get("info"), dict):
            total = payload["info"].get("total_token_usage") or total  # 누적값이라 마지막 것만 쓴다
    if reply.tokens_in is None and isinstance(total, dict):
        for name, value in codex_usage([total]).items():
            setattr(reply, name, value)


def add_usage(usage: dict, role: str, reply: AgentReply):
    """역할별 사용량을 더한다. 확인하지 못한 값은 0으로 더하지 않고 횟수를 센다."""
    row = usage.setdefault(role, {"calls": 0, "seconds": 0, "unknown": {}})
    row["calls"] += 1
    row["seconds"] = round(row["seconds"] + reply.seconds, 1)
    for name in USAGE_FIELDS:
        value = getattr(reply, name)
        if value is None:
            row["unknown"][name] = row["unknown"].get(name, 0) + 1
        else:
            row[name] = round(row.get(name, 0) + value, 4)
        if name in reply.partial:
            row.setdefault("partial", {})[name] = row.get("partial", {}).get(name, 0) + 1


def merge_usage(rows) -> dict:
    rows = [r for r in rows if r]
    counts = {kind: {f: sum(r.get(kind, {}).get(f, 0) for r in rows) for f in USAGE_FIELDS} for kind in ("unknown", "partial")}
    return {"calls": sum(r["calls"] for r in rows), "seconds": round(sum(r["seconds"] for r in rows), 1),
            **{f: _known_sum(r.get(f) for r in rows) for f in USAGE_FIELDS},
            **{kind: {f: n for f, n in row.items() if n} for kind, row in counts.items()}}


def usage_view(usages) -> dict:
    usages = list(usages)
    roles = {role: merge_usage(u.get(role) for u in usages) for role in ("impl", "review")}
    return {**roles, "total": merge_usage(roles.values())}


def _strict(props: dict) -> dict:
    return {"type": "object", "properties": props, "required": list(props), "additionalProperties": False}


IMPL_SCHEMA = _strict({
    "status": {"type": "string", "enum": ["done", "blocked"]},
    "summary": {"type": "string"},
    "blocked_reason": {"type": "string"},
    "tdd": {"type": "array", "items": _strict({
        "test": {"type": "string"}, "red": {"type": "string"}, "green": {"type": "string"}})},
    "notes": {"type": "string"},
})
REVIEW_SCHEMA = _strict({
    "verdict": {"type": "string", "enum": ["approve", "request_changes", "blocked"]},
    "summary": {"type": "string"},
    "blocked_reason": {"type": "string"},
    "findings": {"type": "array", "items": _strict({
        "severity": {"type": "string", "enum": ["blocker", "major", "minor", "suggestion"]},
        "location": {"type": "string"}, "title": {"type": "string"},
        "evidence": {"type": "string"}, "impact": {"type": "string"}})},
})

# 권한 생략 옵션을 쓰지 않는다. 거부 목록은 샌드박스가 아니며 PreToolUse 훅이 두 번째 방어선이다.
CLAUDE_DENY = [
    "Bash(git push:*)", "Bash(git commit:*)", "Bash(git reset:*)", "Bash(git stash:*)", "Bash(git checkout:*)",
    "Bash(supabase link:*)", "Bash(npx supabase link:*)", "Bash(supabase db push:*)", "Bash(npx supabase db push:*)",
    "Bash(vercel:*)", "Bash(npx vercel:*)", "Bash(git add:*)", "Bash(gh:*)", "RemoteTrigger",
]
CLAUDE_DENY_READ = ["Read(//**/.env)", "Read(//**/.env.*)", "Read(~/.supabase/**)"]
# 앱 커넥터·플러그인·브라우저는 사용자가 로그인한 서비스에 닿을 수 있다.
CODEX_DISABLE = ["apps", "plugins", "remote_plugin", "browser_use", "browser_use_external", "computer_use", "in_app_browser"]
CLAUDE_READONLY = ["Read", "Grep", "Glob", "Bash(git diff:*)", "Bash(git log:*)", "Bash(git show:*)", "Bash(git status:*)"]


def resolve_cli(name: str) -> Optional[str]:
    """CLI 실행 파일을 찾는다. Windows의 npm .cmd 셔임 뒤에 실제 exe가 있으면 그것을 쓴다."""
    found = shutil.which(name)
    if not found:
        return None
    if found.lower().endswith((".cmd", ".bat")):
        exe = Path(found).parent / "node_modules" / "@anthropic-ai" / "claude-code" / "bin" / f"{name}.exe"
        if exe.exists():
            return str(exe)
    return found


def extract_json(text: str) -> Optional[dict]:
    """응답 문장에서 마지막 JSON 객체를 꺼낸다."""
    try:
        value = json.loads(text)
        if isinstance(value, dict):
            return value
    except (ValueError, TypeError):
        pass
    decoder, best, skip_until = json.JSONDecoder(), None, 0
    for match in re.finditer(r"\{", text or ""):
        if match.start() < skip_until:  # 이미 읽은 객체의 안쪽 중괄호
            continue
        try:
            value, length = decoder.raw_decode(text[match.start():])
        except ValueError:
            continue
        if isinstance(value, dict):
            best, skip_until = value, match.start() + length
    return best


def _failed(proc: ProcResult, kind: str, error: str, usage: dict) -> AgentReply:
    return AgentReply(ok=False, error=redact(error), kind=kind, seconds=proc.seconds,
                      timed_out=proc.timed_out, raw=proc.stdout, **usage)


def parse_claude_reply(proc: ProcResult, required=()) -> AgentReply:
    try:
        body = json.loads(proc.stdout)
    except ValueError:
        body = None
    if isinstance(body, list):
        body = next((b for b in reversed(body) if isinstance(b, dict) and b.get("type") == "result"), {})
    usage = claude_usage(body)  # 실패한 호출도 사용량이 있으면 남긴다
    if proc.timed_out:
        return _failed(proc, "timeout", "시간 초과", usage)
    if not proc.ok:
        return _failed(proc, "exit", f"종료 코드 {proc.exit_code}: {_tail(proc.stderr or proc.stdout, 1500)}", usage)
    if body is None:
        return _failed(proc, "format", "CLI 출력이 JSON이 아니다", usage)
    if not isinstance(body, dict) or body.get("is_error"):
        result = body.get("result", "") if isinstance(body, dict) else ""
        return _failed(proc, "exit", f"에이전트 오류: {_tail(str(result), 1500)}", usage)
    data = body.get("structured_output")
    if not isinstance(data, dict):
        data = extract_json(str(body.get("result", "")))
    if not isinstance(data, dict) or any(k not in data for k in required):
        return _failed(proc, "format", "최종 응답에서 요구한 JSON을 찾지 못했다", usage)
    return AgentReply(ok=True, data=data, seconds=proc.seconds, raw=proc.stdout, **usage)


def parse_codex_reply(proc: ProcResult, out_path: Path, required=()) -> AgentReply:
    usage = codex_usage([e["usage"] for e in _json_lines(proc.stdout) if isinstance(e.get("usage"), dict)])
    if proc.timed_out:
        return _failed(proc, "timeout", "시간 초과", usage)
    if not proc.ok:
        return _failed(proc, "exit", f"종료 코드 {proc.exit_code}: {_tail(proc.stderr or proc.stdout, 1500)}", usage)
    try:
        data = extract_json(Path(out_path).read_text(encoding="utf-8"))
    except OSError:
        data = None
    if not isinstance(data, dict) or any(k not in data for k in required):
        return _failed(proc, "format", "최종 응답에서 요구한 JSON을 찾지 못했다", usage)
    return AgentReply(ok=True, data=data, seconds=proc.seconds, raw=proc.stdout, **usage)


class CliAgents:
    """실제 Claude Code·Codex CLI 어댑터. 구현자와 리뷰어는 서로 다른 도구다."""

    def __init__(self, root, implementer="claude", claude=None, codex=None, claude_mode="auto",
                 claude_model=None, claude_effort=None, codex_model=None, codex_effort=None):
        self._root = Path(root)
        self._implementer = implementer
        self._claude = claude or resolve_cli("claude")
        self._codex = codex or resolve_cli("codex")
        self._claude_mode = claude_mode
        self._tmp = Path(tempfile.mkdtemp(prefix="harness-"))
        self._model = {"claude": claude_model, "codex": codex_model}
        self._effort = {"claude": claude_effort, "codex": codex_effort}
        for name, schema in (("impl", IMPL_SCHEMA), ("review", REVIEW_SCHEMA)):
            (self._tmp / f"{name}.schema.json").write_text(json.dumps(schema), encoding="utf-8")

    def check(self) -> list:
        problems = [f"{name} CLI를 찾을 수 없습니다" for name, path in (("claude", self._claude), ("codex", self._codex))
                    if not path]
        if self._implementer == "codex":
            # 사용자 설정을 끄면 프로젝트 훅의 신뢰 기록도 빠지고, 쓰기 모드는 샌드박스 밖 실행을 자동 심사로 허용한다.
            problems.append("Codex 구현은 운영 환경 격리를 확인하지 못해 허용하지 않는다. Claude 구현(기본값)을 쓴다")
        return problems

    def _claude_cmd(self, schema: dict, readonly: bool) -> list:
        # 사용자 설정의 플러그인·권한과 모든 MCP를 뺀다. 프로젝트 설정(훅)은 유지한다.
        cmd = [self._claude, "-p", "--output-format", "json", "--setting-sources", "project", "--strict-mcp-config", "--no-chrome"]
        for flag, value in (("--model", self._model["claude"]), ("--effort", self._effort["claude"])):
            cmd += [flag, value] if value else []
        if readonly:
            cmd += ["--permission-mode", "dontAsk", "--allowedTools", ",".join(CLAUDE_READONLY),
                    "--disallowedTools", ",".join(CLAUDE_DENY_READ)]
        else:
            cmd += ["--permission-mode", self._claude_mode, "--disallowedTools", ",".join(CLAUDE_DENY + CLAUDE_DENY_READ)]
        # .cmd 셔임은 cmd.exe를 거쳐 JSON 인자의 따옴표가 깨질 수 있어, 그때는 응답 본문에서 JSON을 읽는다.
        if not str(self._claude).lower().endswith((".cmd", ".bat")):
            cmd += ["--json-schema", json.dumps(schema)]
        return cmd

    def _codex_cmd(self, name: str, out_path, readonly: bool) -> list:
        access = ["-s", "read-only"] if readonly else ["--approve-for-me"]
        # 사용자 설정(config.toml)의 MCP·플러그인을 뺀다. 인증은 CODEX_HOME에서 그대로 읽는다.
        options = ["--ignore-user-config"]
        for feature in CODEX_DISABLE:
            options += ["--disable", feature]
        if os.name == "nt":  # 사용자 설정을 빼면 샌드박스 종류도 빠지므로 직접 지정한다
            options += ["-c", 'windows.sandbox="elevated"']
        if self._model["codex"]:
            options += ["-m", self._model["codex"]]
        if self._effort["codex"]:
            options += ["-c", f'model_reasoning_effort="{self._effort["codex"]}"']
        return [self._codex, "exec", *access, *options, "--output-schema", str(self._tmp / f"{name}.schema.json"),
                "-o", str(out_path), "--json", "-"]

    def implement_command(self, out_path) -> list:
        if self._implementer == "codex":
            return self._codex_cmd("impl", out_path, readonly=False)
        return self._claude_cmd(IMPL_SCHEMA, readonly=False)

    def review_command(self, out_path) -> list:
        if self._implementer == "codex":
            return self._claude_cmd(REVIEW_SCHEMA, readonly=True)
        return self._codex_cmd("review", out_path, readonly=True)

    def _call(self, cmd: list, out_path: Path, prompt: str, timeout: float, required) -> AgentReply:
        out_path.unlink(missing_ok=True)
        tool = "codex" if Path(cmd[0]).stem.lower() == "codex" else "claude"
        proc = run_process(cmd, cwd=self._root, stdin=prompt, timeout=timeout, env=child_env(tool))
        if tool == "codex":
            reply = parse_codex_reply(proc, out_path, required)
            add_codex_session(reply, Path(os.environ.get("CODEX_HOME") or Path.home() / ".codex"))
        else:
            reply = parse_claude_reply(proc, required)
        reply.tool = tool
        if not reply.effort and self._effort[tool]:
            reply.effort, reply.effort_basis = self._effort[tool], "requested"
        return reply

    def implement(self, prompt: str, timeout: float) -> AgentReply:
        out = self._tmp / "impl.out.json"
        return self._call(self.implement_command(out), out, prompt, timeout, ("status", "summary"))

    def review(self, prompt: str, timeout: float) -> AgentReply:
        out = self._tmp / "review.out.json"
        return self._call(self.review_command(out), out, prompt, timeout, ("verdict", "findings"))


# --- 실행기 -------------------------------------------------------------------

class HarnessStop(Exception):
    def __init__(self, code: int, message: str):
        super().__init__(message)
        self.code, self.message = code, message


class StateChanged(HarnessStop):
    """상태 파일이 실행기 밖에서 바뀌었다. 덮어쓰지 않고 멈춘다."""


class CommitRefused(Exception):
    """커밋하지 않을 이유. foreign이면 리뷰한 내용 밖의 변경이 섞인 것이다."""
    def __init__(self, message: str, foreign: bool = False):
        super().__init__(message)
        self.message, self.foreign = message, foreign


def path_matches(path: str, globs) -> bool:
    """`[id]` 같은 폴더 이름은 glob 문법과 겹치므로 글자 그대로 같은 경로도 인정한다."""
    return any(path == g or fnmatch.fnmatchcase(path, g) for g in globs)


COMMIT_HOOKS = ("pre-commit", "prepare-commit-msg", "commit-msg", "post-commit")


def _dump(value: dict) -> bytes:
    return (json.dumps(value, indent=2, ensure_ascii=False) + "\n").encode("utf-8")


def say(text: str = ""):
    print(text, flush=True)


class Executor:
    def __init__(self, phase: str, *, root=ROOT, agents=None, max_hours: float = DEFAULT_MAX_HOURS,
                 until: Optional[int] = None, retry: bool = False, accept_worktree: bool = False,
                 note: str = "", clock=time.monotonic):
        self._root = Path(root)
        self._phase_dir = self._root / "phases" / phase
        self._phase_rel = f"phases/{phase}"
        self._index_file = self._phase_dir / "index.json"
        self._index_rel = f"{self._phase_rel}/index.json"
        self._top_file = self._root / "phases" / "index.json"
        self._top_rel = "phases/index.json"
        self._logs_rel = f"{self._phase_rel}/logs"
        self._agents = agents if agents is not None else CliAgents(self._root)
        self._max_seconds = max_hours * 3600
        self._until, self._retry, self._accept, self._note = until, retry, accept_worktree, note.strip()
        self._clock, self._t0 = clock, clock()
        self._env = child_env()
        self._index: dict = {}
        self._state: dict = {}                 # 상태 파일 경로 → 실행기가 마지막으로 읽거나 쓴 내용
        self._record_file = self._phase_dir / "logs" / "executor.json"  # 실행을 넘어 남기는 위 내용과 마지막 커밋
        self._known: Optional[dict] = None     # 검증을 시작할 때의 작업트리. 이후 달라지면 실행기 밖의 변경이다
        self._reviewed: Optional[dict] = None  # 리뷰어가 본 변경: 경로 → "모드 blob"
        self._branch = f"refs/heads/feat-{phase}"  # 커밋할 수 있는 유일한 브랜치
        self._tip = ""                         # 이 브랜치에 있어야 하는 커밋. 실행기가 커밋할 때만 옮긴다
        self._run_usage: dict = {}
        self._calls: list = []
        self._active: Optional[dict] = None   # 지금 실행 중인 step (중단 시 상태를 저장할 대상)
        self._warned: set = set()             # 이미 알린 격리 경고. 검사할 때마다 되풀이하지 않는다
        self._started = False                 # step을 하나라도 시작했는가 (끝날 때 정리할지 정한다)

    # --- 진입점 ---

    def run(self) -> int:
        try:
            self._load()
            self._preflight()
            while True:
                step = next((s for s in self._index["steps"] if s["status"] != "completed"), None)
                if step is None:
                    self._finalize()
                    return EXIT_OK
                if self._until is not None and step["step"] > self._until:
                    say(f"\n  --until {self._until} 도달. 다음 step: {step['step']} ({step['name']})")
                    return EXIT_OK
                self._run_step(step)
                self._active = None
        except HarnessStop as stop:
            self._preserve()
            label = {EXIT_BLOCKED: "차단", EXIT_BUDGET: "시간 상한", EXIT_ERROR: "오류"}.get(stop.code, "중단")
            say(f"\n  ■ {label}: {stop.message}")
            if stop.code == EXIT_BUDGET:
                say("  진행 상태를 보존했다. 자동으로 다시 실행하지 않는다. 오너 확인 후 같은 명령으로 재개한다.")
            return stop.code
        except KeyboardInterrupt:
            self._preserve()
            say("\n  ■ 사용자 중단. 진행 상태를 보존했다.")
            return EXIT_INTERRUPTED
        finally:
            self._cleanup()
            self._write_run_summary()

    def _preserve(self):
        if self._active is not None:
            try:
                self._checkpoint(self._active)
            except HarnessStop as stop:
                say(f"\n  ⚠ 진행 상태를 저장하지 못했다: {stop.message}")

    def _shell(self, cmd: str, timeout: float) -> ProcResult:
        """사람이 적은 명령(사전 점검·검증·정리)을 실행한다. 앞 명령이 만든 운영 연결 파일도 잡도록 매번 확인한다."""
        self._check_isolation()
        return run_process(cmd, cwd=self._root, timeout=timeout, shell=True, env=self._env)

    def _cleanup(self):
        """실행이 끝나면 결과와 관계없이 cleanup 명령을 한 번 실행한다. 실패해도 실행 결과를 바꾸지 않는다."""
        for cmd in (self._index.get("cleanup") or []) if self._started else []:
            try:
                r = self._shell(cmd, CLEANUP_TIMEOUT)
            except HarnessStop as stop:  # 운영 환경에 연결된 채 정리 명령을 돌리지 않는다
                say(f"  ⚠ 정리하지 않았다: `{cmd}` 원인을 해결한 뒤 직접 실행한다.\n{stop.message}")
                return
            if r.ok:
                say(f"  정리: {cmd}")
            else:
                say(f"  ⚠ 정리 실패: `{cmd}` 직접 확인한다.\n{_tail(redact((r.stdout + r.stderr).strip()), 600)}")

    # --- 상태 파일 ---

    def _stamp(self) -> str:
        return datetime.now(KST).strftime("%Y-%m-%dT%H:%M:%S%z")

    def _load(self):
        if not self._index_file.exists():
            raise HarnessStop(EXIT_ERROR, f"{self._index_rel} 파일이 없다")
        self._state = {rel: self._disk(rel) for rel in (self._index_rel, self._top_rel)}
        self._index = json.loads(self._state[self._index_rel])
        self._phase = self._index.get("phase", self._phase_dir.name)
        self._project = self._index.get("project", "project")

    def _disk(self, rel: str) -> Optional[bytes]:
        path = self._root / rel
        return path.read_bytes() if path.exists() else None

    def _check_state(self):
        changed = [rel for rel, data in self._state.items() if self._disk(rel) != data]
        if changed:
            self._refuse_state(changed)

    def _refuse_state(self, changed: list):
        self._active = None  # 바뀐 파일 위에 진행 상태를 저장하지 않는다
        raise StateChanged(EXIT_BLOCKED, "상태 파일이 실행기 밖에서 바뀌었다. 덮어쓰지 않고 그대로 두었다: " + ", ".join(changed)
                           + f"\n  실행기가 마지막으로 쓴 내용은 {self._logs_rel}/executor.json의 files에 있다. 되돌리거나, "
                           "바뀐 내용을 받아들이려면 --accept-worktree로 다시 실행한다")

    def _write_state(self, files: dict):
        """상태 파일은 여기서만 쓴다. 실행기가 아는 내용과 다르면 쓰지 않고 멈춘다."""
        self._check_state()
        for rel, data in files.items():
            if data != self._state[rel]:
                (self._root / rel).write_bytes(data)
                self._state[rel] = data
        self._record_file.parent.mkdir(parents=True, exist_ok=True)
        self._record_file.write_text(json.dumps({"head": self._tip, "files": {
            rel: data and data.decode("utf-8") for rel, data in self._state.items()}}, ensure_ascii=False), encoding="utf-8")

    def _check_state_owner(self) -> Optional[str]:
        """커밋되지 않은 상태 파일이 실행기가 쓴 그대로인지 확인한다. 기록이 없으면 사용자 변경으로 본다.
        실행기가 마지막으로 알던 커밋을 돌려준다."""
        r = self._git("status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=all", "--", *self._state)
        if r.returncode != 0:
            raise HarnessStop(EXIT_ERROR, f"git status 실패: {r.stderr.strip()}")
        rows = {x[3:]: x[:2] for x in r.stdout.split("\0") if len(x) > 3}
        staged = [rel for rel, code in rows.items() if code[0] not in " ?"]
        if staged:
            raise HarnessStop(EXIT_BLOCKED, "상태 파일이 스테이징되어 있다. 확인한 뒤 `git restore --staged <경로>`로 내린다: " + ", ".join(staged))
        try:
            record = json.loads(self._record_file.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            record = {}
        files = record.get("files", {})
        changed = [rel for rel in rows if rel not in files or (self._state[rel] or b"").decode("utf-8") != (files[rel] or "")]
        if changed and not self._accept:
            self._refuse_state(changed)
        return record.get("head")

    def _save_index(self):
        self._write_state({self._index_rel: _dump(self._index)})

    def _step_dir(self, step: dict) -> Path:
        d = self._phase_dir / "logs" / f"step{step['step']}"
        d.mkdir(parents=True, exist_ok=True)
        return d

    def _checkpoint(self, step: dict):
        """index.json과 '실행기가 남긴 작업트리 상태'를 저장한다. 재개 때 사용자 변경과 구분하는 기준이다."""
        self._save_index()
        manifest = self._manifest() if self._known is None else self._known  # 검증 뒤에 섞인 변경을 실행기의 것으로 적지 않는다
        state = {"saved_at": self._stamp(), "manifest": manifest, "reviewed": self._reviewed}
        (self._step_dir(step) / "state.json").write_text(json.dumps(state, ensure_ascii=False, indent=1),
                                                         encoding="utf-8")

    def _saved_state(self, step: dict) -> dict:
        try:
            state = json.loads((self._step_dir(step) / "state.json").read_text(encoding="utf-8"))
            return {"manifest": state["manifest"], "reviewed": state.get("reviewed")}
        except (OSError, ValueError, KeyError):
            return {"manifest": {}, "reviewed": None}

    def _log(self, step: dict, kind: str, payload: dict):
        d = self._step_dir(step)
        seq = len(list(d.glob("[0-9]*.json"))) + 1
        body = json.dumps({"at": self._stamp(), "kind": kind, **payload}, ensure_ascii=False, indent=1)
        (d / f"{seq:03d}-{kind}.json").write_text(redact(body), encoding="utf-8")

    def _top_with(self, status: str) -> Optional[bytes]:
        """이 phase의 상태만 바꾼 phases/index.json 내용. 바꿀 것이 없으면 지금 내용 그대로다."""
        data = self._state[self._top_rel]
        top = json.loads(data) if data else {}
        for phase in top.get("phases", []):
            if phase.get("dir") == self._phase_dir.name and phase.get("status") != status:
                phase["status"] = status
                key = {"completed": "completed_at", "error": "failed_at", "blocked": "blocked_at"}.get(status)
                if key:
                    phase[key] = self._stamp()
                data = _dump(top)
        return data

    def _update_top(self, status: str):
        self._write_state({self._top_rel: self._top_with(status)})

    # --- git ---

    def _git(self, *args, stdin: Optional[bytes] = None, env=None) -> subprocess.CompletedProcess:
        r = subprocess.run(["git", "--literal-pathspecs", *args], cwd=str(self._root), input=stdin,
                           capture_output=True, env=env or self._env)
        r.stdout = r.stdout.decode("utf-8", errors="replace")
        r.stderr = r.stderr.decode("utf-8", errors="replace")
        return r

    def _head(self) -> str:
        r = self._git("rev-parse", "HEAD")
        if r.returncode != 0:
            raise HarnessStop(EXIT_ERROR, f"git 저장소가 아니거나 커밋이 없다: {r.stderr.strip()}")
        return r.stdout.strip()

    def _internal(self, path: str) -> bool:
        return path in (self._index_rel, self._top_rel) or path.startswith(self._logs_rel + "/")

    def _manifest(self) -> dict:
        """실행기 자신의 파일을 뺀 작업트리 변경 목록: 경로 → 내용 해시('D'는 삭제).
        운영 파일은 해시도 만들지 않고 뺀다. 있으면 격리 점검이 다음 명령 전에 멈춘다."""
        r = self._git("status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=all")
        if r.returncode != 0:
            raise HarnessStop(EXIT_ERROR, f"git status 실패: {r.stderr.strip()}")
        out, to_hash = {}, []
        for entry in r.stdout.split("\0"):
            if len(entry) < 4:
                continue
            path = entry[3:]
            if self._internal(path):
                continue
            target = self._root / path
            if not target.exists():
                out[path] = "D"
            elif is_operational(path):
                continue
            elif target.is_dir():
                out[path] = "dir"
            else:
                to_hash.append(path)
        if to_hash:
            h = self._git("hash-object", "--stdin-paths", stdin=("\n".join(to_hash) + "\n").encode("utf-8"))
            hashes = h.stdout.split()
            if h.returncode != 0 or len(hashes) != len(to_hash):
                raise HarnessStop(EXIT_ERROR, f"git hash-object 실패: {h.stderr.strip()}")
            out.update(zip(to_hash, hashes))
        return out

    def _pathspec(self, paths) -> bytes:
        return b"".join(p.encode("utf-8") + b"\0" for p in paths)

    def _entries(self, base: str, env=None) -> dict:
        """base 커밋과 인덱스의 차이: 경로 → '모드 blob'. 삭제는 'D'."""
        r = self._git("diff", "--cached", "--raw", "-z", "--no-abbrev", "--no-renames", base, env=env)
        if r.returncode != 0:
            raise HarnessStop(EXIT_ERROR, f"git diff 실패: {r.stderr.strip()}")
        parts = r.stdout.split("\0")
        out = {}
        for meta, path in zip(parts[::2], parts[1::2]):
            _, mode, _, blob, status = meta.split()
            out[path] = "D" if status == "D" else f"{mode} {blob}"
        return out

    def _stage_into(self, index: Path, base: str, paths, state=()) -> dict:
        """base 커밋에 paths의 현재 내용과 state의 (경로, 내용)을 얹은 별도 인덱스를 만든다. 실제 인덱스는 건드리지 않는다."""
        env = {**self._env, "GIT_INDEX_FILE": str(index)}
        index.parent.mkdir(parents=True, exist_ok=True)
        index.unlink(missing_ok=True)
        r = self._git("read-tree", base, env=env)
        if r.returncode == 0 and paths:
            r = self._git("add", "-A", "--pathspec-from-file=-", "--pathspec-file-nul", stdin=self._pathspec(paths), env=env)
        for rel, data in state:
            if r.returncode == 0:
                r = self._git("hash-object", "-w", "--stdin", "--path", rel, stdin=data)
            if r.returncode == 0:
                r = self._git("update-index", "--add", "--cacheinfo", f"100644,{r.stdout.strip()},{rel}", env=env)
        if r.returncode != 0:
            raise HarnessStop(EXIT_ERROR, f"변경을 임시 인덱스에 올리지 못했다: {r.stderr.strip()}")
        return env

    def _diff(self, step: dict):
        """시작 커밋 대비 전체 변경(새 파일 포함)과, 커밋 때 대조할 내용 목록을 만든다."""
        files = sorted(self._manifest())
        tmp_index = self._step_dir(step) / "review.index"
        try:
            env = self._stage_into(tmp_index, step["base_commit"], files)
            diff = self._git("diff", "--cached", "--no-color", step["base_commit"], env=env).stdout
            entries = self._entries(step["base_commit"], env)
        finally:
            tmp_index.unlink(missing_ok=True)
        return diff, files, entries

    # --- 사전 점검 ---

    def _commands_ok(self, commands, what: str):
        for cmd in commands or []:
            r = self._shell(cmd, 120)
            if not r.ok:
                detail = _tail(redact((r.stdout + r.stderr).strip()), 600)
                raise HarnessStop(EXIT_BLOCKED, f"{what} 사전 점검 실패: `{cmd}`\n{detail}")

    def _is_pilot(self, worktrees: list) -> bool:
        """오너가 격리 예외를 승인한 파일럿인가. git은 원본 워크트리를 목록의 맨 앞에 둔다."""
        steps = self._index.get("steps") or []
        return (self._phase_dir.resolve() == self._root.resolve() / "phases" / _PILOT_PHASE
                and len(steps) == 1 and steps[0].get("step") == 0
                and steps[0].get("allowed_paths") in (_PILOT_PATHS, _PILOT_PATHS[::-1])
                and self._root.resolve() in worktrees[1:])

    def _check_isolation(self):
        """운영 환경에 닿을 수 있는 파일과 로그인이 보이면 멈춘다. 연결된 원본 워크트리도 절대 경로로 읽을 수 있어 함께 본다.
        승인된 파일럿에서는 다른 워크트리의 파일과 저장된 로그인만 경고로 낮춘다."""
        listed = self._git("worktree", "list", "--porcelain", "-z")
        if listed.returncode != 0:
            raise HarnessStop(EXIT_BLOCKED, f"워크트리 목록을 확인하지 못해 격리를 판단할 수 없다: {listed.stderr.strip()}")
        here = self._root.resolve()
        worktrees = [Path(x[len("worktree "):]).resolve() for x in listed.stdout.split("\0") if x.startswith("worktree ")]
        try:
            own = operational_files(here)
            others = [f for r in sorted(set(worktrees) - {here}) if r.exists() for f in operational_files(r)]
            logins = stored_logins()
        except OSError as e:
            raise HarnessStop(EXIT_BLOCKED, f"작업 폴더를 모두 확인하지 못해 격리를 판단할 수 없다: {e}")
        found, warnings = own + others + logins, []
        if self._is_pilot(worktrees):
            found = own + [x for x in logins if x == _LOGINS_UNKNOWN]
            warnings = [x for x in others + logins if x not in self._warned]
        if found:
            raise HarnessStop(EXIT_BLOCKED, "운영 환경 격리 조건을 충족하지 못해 실행하지 않는다(값은 읽지 않았다). "
                              "오너가 확인하고 옮기거나 로그아웃한 뒤 다시 실행한다:\n  " + "\n  ".join(found[:20]))
        if warnings:
            self._warned.update(warnings)
            say("  ⚠ 격리 경고(파일럿 예외, 값은 읽지 않았다): 같은 계정에서 실행하는 에이전트와 명령이 아래 폴더와 저장된 "
                "로그인에 접근할 수 있다. 계속 실행한다:\n  " + "\n  ".join(warnings))

    def _preflight(self):
        say(f"\n{'=' * 60}\n  Harness Step Executor — {self._phase} ({len(self._index['steps'])} steps)\n{'=' * 60}")
        self._tip = self._head()
        self._check_isolation()
        self._check_branch()
        last = self._check_state_owner()
        for s in self._index["steps"]:
            globs = s.get("allowed_paths", [])
            if not isinstance(globs, list) or not all(isinstance(g, str) and g.strip() for g in globs):
                raise HarnessStop(EXIT_ERROR, f"step {s['step']}의 allowed_paths는 비어 있지 않은 경로 문자열의 목록이어야 한다")
            if not (self._phase_dir / f"step{s['step']}.md").exists():
                raise HarnessStop(EXIT_ERROR, f"step{s['step']}.md 파일이 없다")
            if not (self._index.get("verify") or s.get("verify")):
                raise HarnessStop(EXIT_ERROR, f"step {s['step']}에 verify 명령이 없다. 완료를 판정할 수 없다")
        restarted = False
        for s in self._index["steps"]:
            if s["status"] in ("error", "blocked"):
                restarted = True
                if not self._retry:
                    code = EXIT_ERROR if s["status"] == "error" else EXIT_BLOCKED
                    reason = s.get("error_message") or s.get("blocked_reason") or ""
                    raise HarnessStop(code, f"step {s['step']} ({s['name']})가 {s['status']} 상태다. "
                                            f"원인을 해결한 뒤 --retry로 다시 실행한다.\n{_tail(reason, 800)}")
                foreign = s.get("agent_commit")
                if foreign and not self._accept and self._git("merge-base", "--is-ancestor", foreign, "HEAD").returncode == 0:
                    raise HarnessStop(EXIT_BLOCKED, f"실행기 밖에서 만든 커밋({foreign[:8]})이 이력에 남아 있다. 검토하지 않은 "
                                      "커밋이므로 기준으로 삼지 않는다. 내용을 확인해 직접 정리하거나, 받아들이려면 "
                                      "--accept-worktree를 함께 붙인다")
                for key in ("error_message", "blocked_reason", "failed_at", "blocked_at", "last_review_sig", "agent_commit"):
                    s.pop(key, None)
                s.update(status="in_progress", attempts=0, review_rounds=0, fix_attempts=0)
                if not self._manifest():  # 남은 변경이 없으면 지금 HEAD에서 새로 시작한다
                    s["status"] = "pending"
                    s.pop("tdd_ok", None)
                    s.pop("external", None)
        problems = self._agents.check()
        if not gitleaks_command():
            problems = [*problems, "Gitleaks를 찾을 수 없어 커밋 전 민감 정보 검사를 할 수 없다"]
        problems = [*problems, *self._hook_problem()]
        if problems:
            raise HarnessStop(EXIT_BLOCKED, "; ".join(problems))
        in_progress = any(s["status"] == "in_progress" for s in self._index["steps"])  # 이때는 _begin이 시작 커밋과 대조한다
        if last and last != self._tip and not (in_progress or restarted or self._accept or "completed_at" in self._index):
            raise HarnessStop(EXIT_BLOCKED, f"HEAD({self._tip[:8]})가 실행기가 마지막으로 확인한 커밋({last[:8]})과 다르다. "
                              "그 사이의 커밋을 확인하고, 받아들이려면 --accept-worktree로 다시 실행한다")
        self._commands_ok(self._index.get("preflight"), "phase")
        if not in_progress:
            leftover = sorted(self._manifest())
            if leftover:
                raise HarnessStop(EXIT_BLOCKED, "신규 실행은 깨끗한 작업트리에서만 시작한다. 커밋하거나 치운 뒤 다시 실행한다:\n  "
                                  + "\n  ".join(leftover[:20]))
            self._checkout_branch()

    def _check_branch(self):
        """작업 브랜치가 아니면 멈춘다. 아직 시작하지 않은 phase만 지금 HEAD에서 작업 브랜치를 새로 만들 수 있다."""
        if self._position()[1] == self._branch:
            return
        exists = self._git("rev-parse", "--verify", "--quiet", self._branch).returncode == 0
        if exists or any(s["status"] not in ("pending", "completed") for s in self._index["steps"]):
            raise HarnessStop(EXIT_BLOCKED, f"작업 브랜치 {self._branch[len('refs/heads/'):]}가 아니다(현재 {self._position()[1]}). "
                              "브랜치를 바꾸지 않았다. 작업 브랜치로 옮긴 뒤 다시 실행한다")

    def _checkout_branch(self):
        if self._position()[1] == self._branch:
            return
        name = self._branch[len("refs/heads/"):]
        r = self._git("checkout", "-q", "-b", name)
        if r.returncode != 0:
            raise HarnessStop(EXIT_BLOCKED, f"브랜치 {name} 생성 실패: {r.stderr.strip()}")
        say(f"  Branch: {name}")

    def _hook_problem(self) -> list:
        """커밋 훅은 검사한 뒤에 내용을 바꿀 수 있다. 우회하지 않고 자동 커밋을 거부한다."""
        r = self._git("rev-parse", *(x for name in COMMIT_HOOKS for x in ("--git-path", f"hooks/{name}")))
        if r.returncode != 0:
            return [f"git 훅을 확인하지 못했다: {r.stderr.strip()}"]
        found = [n for n, p in zip(COMMIT_HOOKS, r.stdout.splitlines())
                 if (self._root / p).exists() or (self._root / f"{p}.exe").exists()]
        return [f"git 커밋 훅({', '.join(found)})이 있어 자동 커밋을 하지 않는다. 훅이 검사한 뒤의 내용을 바꿀 수 있다"] if found else []

    # --- 시간 상한 ---

    def _left(self) -> float:
        return self._max_seconds - (self._clock() - self._t0)

    def _check_budget(self):
        if self._left() <= 0:
            raise HarnessStop(EXIT_BUDGET, f"실행 시간 상한 {self._max_seconds / 3600:g}시간에 도달했다")

    # --- step 시작과 재개 ---

    def _begin(self, step: dict) -> str:
        self._check_isolation()  # 앞 단계가 실행 중에 만든 연결 정보도 잡는다
        self._reviewed = self._known = None
        self._check_position()
        head = self._tip
        if step["status"] != "in_progress":
            stray = sorted(self._manifest())
            if stray:
                raise HarnessStop(EXIT_BLOCKED, f"step {step['step']} 시작 전에 단계와 무관한 변경이 생겼다. 커밋하거나 치운 뒤 "
                                  "다시 실행한다:\n  " + "\n  ".join(stray[:20]))
        self._commands_ok(step.get("preflight"), f"step {step['step']}")
        if step["status"] != "in_progress":
            step.update(status="in_progress", started_at=self._stamp(), base_commit=head, stage="implement",
                        attempts=0, review_rounds=0, fix_attempts=0)
            step.setdefault("metrics", {})
            self._active, self._started = step, True
            self._checkpoint(step)
            return "implement"

        if head != step.get("base_commit") and self._accept and self._git(
                "merge-base", "--is-ancestor", str(step.get("base_commit")), head).returncode == 0:
            say(f"  --accept-worktree: 시작 커밋을 {head[:8]}로 옮긴다")
            step["base_commit"] = head
        if head != step.get("base_commit"):
            raise HarnessStop(EXIT_BLOCKED, f"step {step['step']} 재개 불가: HEAD가 시작 커밋({str(step.get('base_commit'))[:8]})과 "
                              "다르다. 중단 뒤에 만든 커밋이 이 step과 무관하면 --accept-worktree로 다시 실행한다")
        state, current = self._saved_state(step), self._manifest()
        saved = state["manifest"]
        if current != saved:
            differing = sorted(p for p in set(saved) | set(current) if saved.get(p) != current.get(p))
            if not self._accept:
                raise HarnessStop(EXIT_BLOCKED, f"step {step['step']} 재개 불가: 실행기가 남긴 상태와 작업트리가 다르다. "
                                  "사용자가 고친 파일일 수 있어 건드리지 않는다. 이 변경을 step의 일부로 인정하려면 "
                                  "--accept-worktree로 다시 실행한다:\n  " + "\n  ".join(differing[:20]))
            say(f"  --accept-worktree: 달라진 파일 {len(differing)}개를 이 step의 변경으로 받아들인다")
            # 구현자의 보고와 TDD 근거는 이 변경보다 먼저 쓰였다. 리뷰어가 구분할 수 있게 남긴다.
            labels = [f"{p} (삭제)" if not (self._root / p).exists() else p for p in differing]
            step["external"] = {"files": labels, "note": redact(self._note)}
        step.setdefault("metrics", {})
        self._active, self._started = step, True
        if self._accept:  # 시작 커밋이나 단계 설정이 달라졌을 수 있다. 커밋만 이어서 하지 않고, 여기서 끊겨도 그렇게 남긴다
            step["stage"] = "verify"
            self._save_index()
        elif step.get("stage") == "commit" and current == saved and current and state["reviewed"]:
            self._reviewed, self._known = state["reviewed"], saved
            return "commit"
        if current and step.get("tdd", True) is not False and not step.get("tdd_ok"):
            return "continue"  # 구현 세션이 보고 전에 끊겼다. 검증으로 건너뛰면 TDD 확인이 빠진다
        # 이전 검증 결과는 믿지 않는다. 변경이 있으면 검증부터 다시 한다.
        return "verify" if current else "implement"

    # --- step 루프 ---

    def _run_step(self, step: dict):
        stage = self._begin(step)
        say(f"\n▶ Step {step['step']}: {step['name']}" + (f" (재개: {stage})" if stage != "implement" or step["attempts"] else ""))
        self._update_top("in_progress")
        if stage == "verify":  # 구현을 거치지 않는 재개도 지금 설정의 경로 제한을 따른다. 사용자 변경일 수 있어 되돌리게 하지 않는다
            self._stop_on_disallowed_path(step)
            problem = self._violations(step)
            if problem:
                self._fail(step, "blocked", problem)
        feedback, last_sig = None, None
        if stage == "continue":
            stage, feedback = "implement", (
                "이전 구현 세션이 보고 전에 중단됐다. 남은 변경을 확인하고 이어서 완성하라.\n"
                "구현 전에 테스트가 실패하는 것을 확인했는지 알 수 없는 테스트는, 구현을 저장소 밖 임시 사본에서 빼거나 되돌려 "
                "예상한 원인으로 실패하는지 실행해 확인하라. 그 항목의 red 앞에 \"사후 확인(세션 중단):\"이라고 적어라. "
                "확인하지 않은 것을 확인했다고 적지 마라.")

        def failed_once(kind: str, text: str):
            """실패를 기록하고 다음 구현 시도로 보낸다. 같은 실패가 두 번 연속이면 멈춘다."""
            nonlocal feedback, last_sig
            sig = _signature(kind, text)
            if sig == last_sig:
                self._fail(step, "error", f"같은 실패가 두 번 연속 발생해 중단한다.\n{_tail(text, 2000)}")
            feedback, last_sig = text, sig
            say(f"  ↻ {text.splitlines()[0][:150]}")
            return "implement"

        while True:
            if stage == "implement":
                fixing = step["review_rounds"] > 0
                key, limit = ("fix_attempts", FIX_ATTEMPTS_PER_ROUND) if fixing else ("attempts", MAX_IMPL_ATTEMPTS)
                if step[key] >= limit:
                    what = "리뷰 수정 뒤 검증 실패" if fixing else f"구현 {limit}회 시도 후 실패"
                    self._fail(step, "error", f"[{what}] {_tail(feedback or '', 2000)}")
                self._check_budget()
                self._check_isolation()
                step[key] += 1
                step["stage"] = "implement"
                self._reviewed = self._known = None
                self._checkpoint(step)
                say(f"  · {'수정' if fixing else '구현'} {step[key]}/{limit}")
                reply = self._agents.implement(self._impl_prompt(step, feedback, fixing), self._call_timeout())
                self._record(step, "impl", reply, "fix" if fixing else "implement")
                self._stop_on_foreign_commit(step)
                self._check_state()
                self._stop_on_disallowed_path(step)
                if not reply.ok:
                    if reply.timed_out and self._left() <= 0:
                        step[key] -= 1  # 시간 상한 때문에 끊긴 호출은 시도로 세지 않는다
                        self._check_budget()
                    stage = failed_once(f"agent-{reply.kind}", f"구현 에이전트 호출 실패({reply.kind}): {reply.error}")
                    self._checkpoint(step)
                    continue
                if reply.data.get("status") == "blocked":
                    self._fail(step, "blocked", str(reply.data.get("blocked_reason") or "구현 에이전트가 사유 없이 중단했다"))
                problem = self._violations(step) or self._tdd_problem(step, reply.data)
                self._checkpoint(step)
                if problem:
                    stage = failed_once("guard", problem)
                    continue
                if not fixing:
                    step["summary"] = _head(str(reply.data.get("summary", "")).strip(), MAX_SUMMARY_CHARS)
                step["impl_notes"] = str(reply.data.get("notes", "")).strip()[:1000]
                stage = "verify"

            if stage == "verify":
                self._check_budget()
                step["stage"] = "verify"
                self._known = self._manifest()
                self._checkpoint(step)
                passed, report = self._verify(step)
                self._stop_on_foreign_commit(step)
                self._check_state()
                self._stop_on_disallowed_path(step)
                if passed:
                    self._stop_on_unverified_change(step)
                else:
                    self._known = None
                    stage = failed_once("verify", report)
                    continue
                last_sig, stage = None, "review"

            if stage == "review":
                diff, files, self._reviewed = self._diff(step)
                self._stop_on_unverified_change(step)
                if not files:
                    self._fail(step, "error", "검증은 통과했지만 변경 사항이 없다. 커밋할 것이 없다")
                self._check_budget()
                step["stage"] = "review"
                self._checkpoint(step)
                say(f"  · 리뷰 (수정 라운드 {step['review_rounds']}/{MAX_REVIEW_ROUNDS})")
                actionable, notes, data = self._review(step, diff, files)
                self._stop_on_unverified_change(step)
                step["review_notes"] = len(notes)
                if data.get("verdict") == "blocked":
                    self._fail(step, "blocked", "리뷰어가 요구사항 충돌 또는 오너 판단 필요를 보고했다: "
                               + str(data.get("blocked_reason") or data.get("summary") or ""))
                if not actionable:
                    stage = "commit"
                else:
                    text = self._format_findings(actionable)
                    sig = "review:" + "|".join(sorted(f"{f['location']}::{f['title']}" for f in actionable))
                    if step["review_rounds"] >= MAX_REVIEW_ROUNDS:
                        self._fail(step, "blocked", f"리뷰 수정 {MAX_REVIEW_ROUNDS}라운드 뒤에도 합의하지 못했다.\n{text}")
                    if sig == step.get("last_review_sig"):
                        self._fail(step, "blocked", f"리뷰어가 같은 지적을 반복한다. 해석 차이로 보고 중단한다.\n{text}")
                    step.update(last_review_sig=sig, review_rounds=step["review_rounds"] + 1, fix_attempts=0)
                    feedback, last_sig, stage = text, None, "implement"
                    say(f"  ↻ 리뷰 수정 요청 {len(actionable)}건")
                    continue

            if stage == "commit":
                self._commit(step)
                return

    def _call_timeout(self) -> float:
        return max(1.0, min(AGENT_TIMEOUT, self._left()))

    def _fail(self, step: dict, status: str, message: str):
        message = redact(message)
        step["status"] = status
        if status == "blocked":
            step.update(blocked_reason=message, blocked_at=self._stamp())
        else:
            step.update(error_message=message, failed_at=self._stamp())
        try:
            self._checkpoint(step)
            self._update_top(status)
        except StateChanged as changed:
            raise HarnessStop(EXIT_BLOCKED, f"step {step['step']} ({step['name']}): {message}\n{changed.message}")
        self._active = None
        say(f"  변경은 작업트리에 남겼고 커밋하지 않았다. 로그: {self._logs_rel}/step{step['step']}/")
        raise HarnessStop(EXIT_BLOCKED if status == "blocked" else EXIT_ERROR,
                          f"step {step['step']} ({step['name']}): {message}")

    def _position(self) -> tuple:
        """(HEAD 커밋, 브랜치 참조). 분리된 HEAD의 브랜치는 'HEAD'다."""
        r = self._git("rev-parse", "HEAD", "--symbolic-full-name", "HEAD")
        if r.returncode != 0:
            raise HarnessStop(EXIT_ERROR, f"HEAD를 확인하지 못했다: {r.stderr.strip()}")
        return tuple(r.stdout.split())

    def _check_position(self):
        head, branch = self._position()
        if (head, branch) != (self._tip, self._branch):
            raise HarnessStop(EXIT_BLOCKED, f"실행기 밖에서 커밋하거나 브랜치를 바꿨다(현재 {branch} {head[:8]}, 예상 {self._branch} "
                              f"{self._tip[:8]}). 그대로 두었다. 확인한 뒤 작업 브랜치에서 다시 실행한다")

    def _stop_unrecorded(self, step: dict, message: str):
        """섞인 변경을 실행기의 상태로 기록하지 않고 멈춘다. 다시 실행하면 재개 대조에서 드러난다."""
        step["stage"] = "verify"
        self._save_index()
        self._active = None
        raise HarnessStop(EXIT_BLOCKED, f"step {step['step']} ({step['name']}): {message}")

    def _stop_on_unverified_change(self, step: dict):
        now = self._manifest()
        changed = sorted(p for p in set(now) | set(self._known) if now.get(p) != self._known.get(p))
        if changed:
            self._stop_unrecorded(step, "검증을 시작한 뒤 파일이 바뀌어 검증한 내용과 다르다. 파일은 그대로 두었다. 확인한 뒤 되돌리거나, "
                                  "이 step에 포함하려면 --accept-worktree로 검증과 리뷰를 다시 받는다:\n  " + "\n  ".join(changed[:20]))

    def _stop_on_foreign_commit(self, step: dict):
        """실행기 밖에서 만든 커밋이나 브랜치 전환을 발견하면 그대로 두고 멈춘다."""
        head, branch = self._position()
        if (head, branch) == (self._tip, self._branch):
            return
        step["agent_commit"] = head
        self._fail(step, "blocked", f"실행기 밖에서 커밋하거나 브랜치를 바꿨다(HEAD {head[:8]}, 시작 {step['base_commit'][:8]}). "
                   "커밋은 실행기만 한다. 이력과 작업트리는 되돌리지 않고 그대로 두었다")

    def _stop_on_disallowed_path(self, step: dict):
        if "allowed_paths" not in step:
            return
        outside = [p for p in sorted(self._manifest()) if not path_matches(p, step["allowed_paths"])]
        if outside:
            self._fail(step, "blocked", "allowed_paths에 없는 파일이 바뀌었다. 파일은 그대로 두었다:\n  " + "\n  ".join(outside[:20]))

    def _record(self, step: dict, kind: str, reply: AgentReply, purpose: str):
        m = step["metrics"]
        m[f"{kind}_calls"] = m.get(f"{kind}_calls", 0) + 1
        m["agent_seconds"] = round(m.get("agent_seconds", 0) + reply.seconds, 1)
        for field in ("cost_usd", "tokens_in", "tokens_out"):
            value = getattr(reply, field)
            if value is not None:
                m[field] = round(m.get(field, 0) + value, 4)
        add_usage(m.setdefault("usage", {}), kind, reply)
        add_usage(self._run_usage, kind, reply)
        call = {"step": step["step"], "role": kind, "purpose": purpose, "ok": reply.ok, "failure": reply.kind,
                **{k: getattr(reply, k) for k in ("tool", "model", "effort", "effort_basis", "seconds", *USAGE_FIELDS, "partial")}}
        self._calls.append(call)
        self._log(step, kind, {**call, "error": reply.error, "data": reply.data, "raw_tail": _tail(reply.raw, 20000)})

    # --- 보호 경로와 TDD ---

    def _violations(self, step: dict) -> Optional[str]:
        allowed = step.get("allow_protected", [])
        bad = [p for p in sorted(self._manifest())
               if any(fnmatch.fnmatch(p, g) for g in PROTECTED) and not any(fnmatch.fnmatch(p, g) for g in allowed)]
        return ("보호 경로를 수정했다. 아래 파일을 시작 상태로 되돌려라(새로 만든 파일은 삭제):\n  " + "\n  ".join(bad)) if bad else None

    def _tdd_problem(self, step: dict, data: dict) -> Optional[str]:
        if step.get("tdd", True) is False:
            return None
        evidence = [t for t in data.get("tdd") or []
                    if isinstance(t, dict) and all(str(t.get(k, "")).strip() for k in ("test", "red", "green"))]
        if step.get("tdd_ok"):  # 이미 확인한 step의 추가 근거는 리뷰어가 볼 수 있게 덧붙인다
            known = step.setdefault("tdd_evidence", [])
            known += [t for t in evidence if t not in known]
            del known[30:]
            return None
        if not evidence:
            return ("TDD 근거가 없다. 테스트를 먼저 작성하고, 예상한 원인으로 실패하는 것을 실행해 확인한 뒤 구현하라. "
                    "최종 응답의 tdd에 테스트 파일, 실패를 확인한 명령과 실패 요지(red), 통과를 확인한 명령(green)을 적어라.")
        if not any(TEST_PATH.search(p) for p in self._manifest()):
            return "TDD: 변경 사항에 테스트 파일이 없다. 이 단계의 동작을 검증하는 테스트를 추가하라."
        step["tdd_ok"] = True
        step["tdd_evidence"] = evidence[:20]
        return None

    # --- 검증 ---

    def _verify_commands(self, step: dict) -> list:
        return list(self._index.get("verify") or []) + list(step.get("verify") or [])

    def _verify(self, step: dict):
        m = step["metrics"]
        m["verify_runs"] = m.get("verify_runs", 0) + 1
        passed = []
        for cmd in self._verify_commands(step):
            r = self._shell(cmd, max(1.0, min(VERIFY_TIMEOUT, self._left())))
            m["verify_seconds"] = round(m.get("verify_seconds", 0) + r.seconds, 1)
            output = redact((r.stdout + ("\n" + r.stderr if r.stderr.strip() else "")).strip())
            self._log(step, "verify", {"command": cmd, "ok": r.ok, "exit_code": r.exit_code,
                                       "timed_out": r.timed_out, "seconds": r.seconds, "output": _tail(output, 60000)})
            if r.ok:
                passed.append(cmd)
                continue
            if r.timed_out and self._left() <= 0:
                self._check_budget()
            how = "시간 초과" if r.timed_out else f"종료 코드 {r.exit_code}"
            say(f"  ✗ 검증 실패: {cmd} ({how})")
            return False, f"검증 명령 실패: `{cmd}` ({how})\n\n{_tail(output, 6000)}"
        say(f"  ✓ 검증 통과 ({len(passed)}개 명령)")
        return True, "\n".join(f"통과: `{c}`" for c in passed)

    # --- 리뷰 ---

    def _review(self, step: dict, diff: str, files: list):
        prompt = self._review_prompt(step, diff, files)
        reply = None
        for _ in range(2):  # 리뷰어 호출·형식 실패는 한 번만 다시 시도한다
            self._check_isolation()
            reply = self._agents.review(prompt, self._call_timeout())
            self._record(step, "review", reply, "review")
            self._stop_on_foreign_commit(step)
            self._check_state()
            if reply.ok:
                break
            if reply.timed_out and self._left() <= 0:
                self._check_budget()
        if not reply.ok:
            self._fail(step, "error", f"리뷰어 호출 실패({reply.kind}): {reply.error}")
        actionable, notes = [], []
        for f in reply.data.get("findings") or []:
            if not isinstance(f, dict):
                continue
            f = {k: str(f.get(k, "")).strip() for k in ("severity", "location", "title", "evidence", "impact")}
            supported = f["location"] and f["evidence"] and f["impact"]
            # 위치·근거·영향이 없는 지적과 minor·suggestion은 기록만 하고 승인을 막지 않는다.
            (actionable if f["severity"] in ("blocker", "major") and supported else notes).append(f)
        return actionable, notes, reply.data

    @staticmethod
    def _format_findings(findings: list) -> str:
        lines = ["교차 리뷰가 아래 문제의 수정을 요청했다. 각 항목을 고치고, 동의하지 않으면 notes에 근거를 적어라."]
        for i, f in enumerate(findings, 1):
            lines.append(f"\n{i}. [{f['severity']}] {f['title']}\n   위치: {f['location']}\n"
                         f"   근거: {f['evidence']}\n   예상 영향: {f['impact']}")
        return "\n".join(lines)

    # --- 커밋 ---

    def _recheck(self, reviewed: dict):
        """커밋해도 되는 상태인지 확인한다. 검사 전과, 인덱스를 잠근 커밋 직전에 한 번씩 부른다."""
        if self._position() != (self._tip, self._branch):
            raise CommitRefused("HEAD 또는 브랜치가 시작할 때와 다르다", foreign=True)
        self._check_state()
        mixed = sorted(p for p, e in self._entries(self._tip).items() if reviewed.get(p) != e)  # 실행기는 스테이징하지 않는다
        if mixed:
            raise CommitRefused("리뷰한 변경과 다른 내용이 이미 스테이징되어 있다. `git restore --staged <경로>`로 내린다:\n  "
                                + "\n  ".join(mixed[:20]), foreign=True)
        now = self._manifest()
        changed = sorted(p for p in set(now) | set(self._known) if now.get(p) != self._known.get(p))
        if changed:
            raise CommitRefused("검증과 리뷰 이후 내용이 바뀌었다:\n  " + "\n  ".join(changed[:20]), foreign=True)
        for problem in self._hook_problem():
            raise CommitRefused(problem)
        self._check_isolation()  # 마지막 리뷰나 민감 정보 검사 중에 생긴 연결 정보도 잡는다

    def _safe_commit(self, reviewed: dict, message: list, index: dict, top: Optional[bytes]):
        """리뷰한 변경과 새 상태(index, top)만 담아 커밋한다. 상태 파일은 커밋이 만들어진 뒤에 쓴다.
        거부하거나 끊기면 이력, 실제 인덱스, 상태 파일이 모두 그대로 남는다."""
        base, logs = self._tip, self._phase_dir / "logs"
        state = {self._index_rel: _dump(index), **({self._top_rel: top} if top is not None else {})}
        staged, synced = logs / "commit.index", logs / "synced.index"
        real = self._root / self._git("rev-parse", "--git-path", "index").stdout.strip()
        lock, locked, interrupted = real.with_name(real.name + ".lock"), False, None
        self._recheck(reviewed)
        try:
            env = self._stage_into(staged, base, sorted(self._known), state.items())
            entries = {p: e for p, e in self._entries(base, env).items() if p not in state}
            if entries != reviewed:
                changed = sorted(p for p in set(entries) | set(reviewed) if entries.get(p) != reviewed.get(p))
                raise CommitRefused("검증과 리뷰 이후 내용이 바뀌었다:\n  " + "\n  ".join(changed[:20]), foreign=True)
            problem = scan_staged(self._root, env, logs / "gitleaks.json")
            if problem:
                raise CommitRefused(problem)
            # git과 같은 방식으로 실제 인덱스를 잠근다. 재확인부터 교체까지 다른 git이 스테이징하거나 checkout할 수 없다.
            try:
                lock.open("xb").close()
            except FileExistsError:
                raise CommitRefused(f"다른 git 작업이 인덱스를 쓰고 있다({lock}). 끝난 뒤 다시 실행한다")
            locked = True
            self._recheck(reviewed)
            tree = self._git("write-tree", env=env)
            made = self._git("commit-tree", tree.stdout.strip(), "-p", base, *(x for m in message for x in ("-m", m)))
            commit = made.stdout.strip()
            if tree.returncode or made.returncode:
                raise CommitRefused("git commit 실패: " + _tail(redact((tree.stderr + made.stderr).strip()), 800))
            # 커밋한 경로만 새 커밋에 맞춘 인덱스를 미리 만든다.
            shutil.copyfile(real, synced)
            r = self._git("reset", "-q", commit, "--pathspec-from-file=-", "--pathspec-file-nul",
                          stdin=self._pathspec([*reviewed, *state]), env={**self._env, "GIT_INDEX_FILE": str(synced)})
            if r.returncode != 0:
                raise CommitRefused(f"git commit 실패: 인덱스를 준비하지 못했다: {r.stderr.strip()}")
            lock.write_bytes(synced.read_bytes())
            try:  # 브랜치가 아직 base일 때만 옮긴다
                r = self._git("update-ref", "-m", f"commit: {message[0]}", self._branch, commit, base)
            except KeyboardInterrupt as e:
                interrupted = e
            if self._git("rev-parse", self._branch).stdout.strip() != commit:
                if interrupted:
                    raise interrupted
                raise CommitRefused("git commit 실패: " + _tail(redact(r.stderr.strip()), 800))
            self._tip, self._index, self._active, self._known, self._reviewed = commit, index, None, {}, None
            if self._position() != (commit, self._branch):
                raise HarnessStop(EXIT_BLOCKED, f"{self._branch}에 커밋했지만({commit[:8]}) 그 순간 HEAD가 바뀌었다. 직접 확인한다")
            locked = not self._replace(lock, real)
        finally:
            for leftover in (staged, synced, *([lock] if locked else [])):
                leftover.unlink(missing_ok=True)
        self._write_state(state)
        if interrupted:
            raise interrupted

    @staticmethod
    def _replace(lock: Path, real: Path) -> bool:
        for _ in range(10):
            try:
                os.replace(lock, real)
                return True
            except PermissionError:  # Windows에서는 편집기의 git status가 읽는 동안 바꿀 수 없다
                time.sleep(0.1)
        say("  ⚠ 커밋했지만 인덱스를 맞추지 못했다. 커밋한 파일이 스테이징된 것으로 보이면 `git reset -q`로 맞춘다")
        return False

    def _commit(self, step: dict):
        index = copy.deepcopy(self._index)
        entry = next(s for s in index["steps"] if s["step"] == step["step"])
        entry.update(status="completed", completed_at=self._stamp())
        for key in ("stage", "fix_attempts", "last_review_sig", "tdd_ok", "impl_notes"):
            entry.pop(key, None)
        note = (step.get("external") or {}).get("note")
        summary = step.get("summary", "") + (f"\n\n실행 밖 변경: {note}" if note else "")
        body = (f"{summary}\n\nstep {step['step']} · 구현 시도 {step['attempts']}회 · "
                f"리뷰 수정 {step['review_rounds']}라운드").strip()
        step["stage"] = "commit"  # 여기서 끊기면 커밋만 이어서 한다
        try:
            self._safe_commit(self._reviewed or {}, [f"{step.get('commit_type', 'feat')}({self._phase}): {step['name']}", body],
                              index, self._state[self._top_rel])
        except CommitRefused as refused:
            text = f"커밋 중단. 완료로 기록하지 않았다: {refused.message}"
            if refused.foreign:
                self._stop_unrecorded(step, text)
            raise HarnessStop(EXIT_ERROR if refused.message.startswith("git commit") else EXIT_BLOCKED,
                              f"step {step['step']} ({step['name']}): {text}")
        m = step.get("metrics", {})
        say(f"  ✓ Step {step['step']} 완료·커밋 — 구현 {m.get('impl_calls', 0)}회, 리뷰 {m.get('review_calls', 0)}회, "
            f"에이전트 {m.get('agent_seconds', 0):.0f}s, 검증 {m.get('verify_seconds', 0):.0f}s")

    def _finalize(self):
        committed = self._git("diff", "--quiet", "HEAD", "--", *self._state).returncode == 0
        if "completed_at" not in self._index or not committed:  # 커밋되지 않은 완료 기록은 완료가 아니다
            self._check_position()
            self._known = {}
            try:
                self._safe_commit({}, [f"chore({self._phase}): mark phase completed"],
                                  {**self._index, "completed_at": self._stamp()}, self._top_with("completed"))
            except CommitRefused as refused:
                raise HarnessStop(EXIT_BLOCKED, f"phase 완료 커밋 중단. 완료로 기록하지 않았다: {refused.message}")
        say(f"\n{'=' * 60}\n  Phase '{self._phase}' 완료 (push는 하지 않는다)\n{'=' * 60}")

    def _write_run_summary(self):
        if not self._index:
            return
        total = {}
        for s in self._index.get("steps", []):
            for k, v in (s.get("metrics") or {}).items():
                if _number(v) is not None:  # 역할별 집계와 사람이 적은 설명은 더하지 않는다
                    total[k] = round(total.get(k, 0) + v, 4)
        this_run = usage_view([self._run_usage])
        all_runs = usage_view((s.get("metrics") or {}).get("usage") or {} for s in self._index.get("steps", []))
        # 역할별 집계를 만들기 전의 호출은 구현과 리뷰로 나눌 수 없다. totals_all_runs에만 들어 있다.
        all_runs["unattributed_calls"] = total.get("impl_calls", 0) + total.get("review_calls", 0) - all_runs["total"]["calls"]
        summary = {"at": self._stamp(), "elapsed_seconds": round(self._clock() - self._t0, 1),
                   "max_hours": self._max_seconds / 3600, "usage_this_run": this_run, "usage_all_runs": all_runs,
                   "calls": self._calls, "totals_all_runs": total,
                   "note": "tokens_in은 캐시 읽기·생성을 포함한다. null과 unknown은 확인하지 못한 값이며 0이 아니다. "
                           "partial은 일부 모델의 값이 빠져 실제보다 적게 더한 호출의 수다. "
                           "cost_usd는 CLI가 계산한 추정액이고 실제 청구액이나 구독 한도 사용량이 아니다.",
                   "steps": [{k: s.get(k) for k in ("step", "name", "status", "attempts", "review_rounds", "metrics")}
                             for s in self._index.get("steps", [])]}
        try:
            d = self._phase_dir / "logs"
            d.mkdir(parents=True, exist_ok=True)
            (d / f"run-{datetime.now(KST).strftime('%Y%m%d-%H%M%S')}.json").write_text(
                json.dumps(summary, ensure_ascii=False, indent=1), encoding="utf-8")
        except OSError:
            pass
        say(f"  이번 실행 {summary['elapsed_seconds']:.0f}s")
        for label, view in (("이번 실행", this_run), ("전체 누적", all_runs)):
            for role, name in (("impl", "구현·수정"), ("review", "리뷰"), ("total", "합계")):
                say(f"  {label} {name}: {self._usage_text(view[role])}")
        if all_runs["unattributed_calls"]:
            say(f"  역할을 구분할 수 없는 이전 호출 {all_runs['unattributed_calls']}회는 위 누적에서 뺐다")

    @staticmethod
    def _usage_text(row: dict) -> str:
        def show(field):
            value, missing = row[field], row["unknown"].get(field, 0)
            text = "확인 불가" if value is None else f"${value:.2f}" if field == "cost_usd" else f"{value:,}"
            partial = row["partial"].get(field, 0)
            return (text + (f"(미확인 {missing}회 제외)" if value is not None and missing else "")
                    + (f"(부분 집계 {partial}회 포함)" if partial else ""))
        if not row["calls"]:
            return "호출 없음"
        return (f"{row['calls']}회 {row['seconds']:.0f}s · 입력 {show('tokens_in')}(캐시 읽기 {show('cache_read')}, "
                f"생성 {show('cache_write')}) · 출력 {show('tokens_out')} · CLI 추정 비용 {show('cost_usd')}")

    # --- 프롬프트 ---

    def _step_text(self, step: dict) -> str:
        return (self._phase_dir / f"step{step['step']}.md").read_text(encoding="utf-8")

    def _impl_prompt(self, step: dict, feedback: Optional[str], fixing: bool) -> str:
        done = []
        for s in self._index["steps"]:
            if s["status"] == "completed" and s.get("summary"):
                note = (s.get("external") or {}).get("note")
                done.append(f"- {s['name']}: {s['summary']}" + (f"\n  이후 바뀐 점(우선한다): {note}" if note else ""))
        context = "## 이전 단계 산출물\n\n" + "\n".join(done) + "\n\n" if done else ""
        context += self._external_text(step)
        allowed = step.get("allow_protected") or []
        retry = ""
        if feedback:
            head = "교차 리뷰 수정 요청" if fixing and feedback.startswith("교차 리뷰") else "이전 시도 실패"
            retry = (f"## ⚠ {head} — 아래 내용을 해결하라\n\n작업트리에는 이전 시도의 변경이 그대로 남아 있다. "
                     f"처음부터 다시 만들지 말고 이어서 고쳐라.\n\n{redact(feedback)}\n\n---\n\n")
        verify = "\n".join(f"   - `{c}`" for c in self._verify_commands(step))
        return (
            f"당신은 {self._project} 프로젝트의 구현 담당이다. 아래 단계 하나만 수행한다.\n\n"
            "## 작업 규칙\n\n"
            "1. 먼저 `CLAUDE.md`와 단계 파일의 \"읽어야 할 파일\"을 직접 읽고, 이전 단계가 만든 코드와 일관성을 유지한다.\n"
            "2. 테스트를 먼저 쓴다(SQL 기능 포함). 순서: 테스트 작성 → 예상한 원인으로 실패하는지 실행해 확인 → 구현 → "
            "통과 확인. 최종 응답의 tdd에 테스트 파일, 실패를 확인한 명령과 실패 요지(red), 통과를 확인한 명령(green)을 적는다.\n"
            "3. 이 단계에 적힌 범위만 수행한다. 추가 기능이나 관련 없는 정리를 하지 않는다.\n"
            "4. 스테이징과 커밋을 하지 않는다. git add, commit, push, reset, stash, checkout을 실행하지 않는다. 커밋과 상태 기록은 "
            "실행기가 한다. 직접 커밋하면 실행 전체가 중단된다. 커밋하지 말고 변경을 작업트리에 남겨라.\n"
            f"5. 보호 경로를 수정하지 않는다: {', '.join(PROTECTED)}."
            + (f" 이 단계에서만 허용: {', '.join(allowed)}.\n" if allowed else "\n")
            + (f"   변경할 수 있는 파일은 다음뿐이다: {', '.join(step['allowed_paths'])}. 그 밖의 파일이 바뀌면 실행 전체가 중단된다.\n"
               if "allowed_paths" in step else "") +
            "6. 검증을 통과시키려고 기준을 낮추지 않는다. 기존 테스트·단언 삭제, skip 처리, 검증 스크립트나 테스트 러너 설정 변경, "
            "테스트 대상 제외, SQL 제약·RLS 정책 완화가 이 단계에 꼭 필요하면 notes에 이유를 적는다. 리뷰어가 확인한다.\n"
            "7. 원격 push, 배포, 운영 DB 연결(supabase link, db push), 실제 금융 거래 자료 사용, 유료 서비스 가입은 하지 않는다. "
            "로그와 파일에 인증 정보를 남기지 않는다.\n"
            "8. 실행기가 아래 명령을 직접 실행해 완료를 판정한다. 당신의 보고는 완료 근거가 아니다.\n"
            f"{verify}\n"
            "9. 요구사항을 충족하는 가장 단순한 방법을 쓴다. 기존 도구와 공식 기능을 먼저 쓰고, 지금 필요 없는 범용화·추상화·미래 "
            "대비를 넣지 않는다. 드문 예외를 모두 자동 복구하려 하지 말고, 안전하게 중단하고 복구 방법을 알리는 것으로 충분한지 먼저 "
            "본다. 구현이나 리뷰 수정이 단계 목적에 비해 커지면 더 붙이기 전에 단순한 대안을 찾아 바꾼다.\n"
            "10. 리뷰 지적도 코드를 더하지 않고 원인을 없애거나 단순하게 바꿔 해결할 수 있는지 먼저 본다. 해결에 새로운 인프라, "
            "아키텍처 변경, 기존 오너 결정 변경이 필요할 때만 status를 blocked로 하고 검토한 단순한 대안을 함께 적는다.\n"
            "11. 오너의 제품 결정, 외부 계정·인증 정보, 확정 사항 변경이 필요하면 추측하지 말고 status를 blocked로 하고 "
            "blocked_reason에 무엇이 필요한지 적는다.\n\n"
            "## 최종 응답\n\n"
            "마지막 메시지는 아래 형식의 JSON 객체 하나다.\n"
            '{"status": "done" 또는 "blocked", "summary": "다음 단계에 필요한 산출물 요약(만든 파일, 핵심 결정)", '
            '"blocked_reason": "", "tdd": [{"test": "테스트 파일", "red": "실패 확인 명령과 실패 요지", '
            '"green": "통과 확인 명령"}], "notes": "리뷰어에게 알릴 점"}\n\n---\n\n'
            f"{context}{retry}"
            f"## 단계 {step['step']}: {step['name']}\n\n{self._step_text(step)}"
        )

    @staticmethod
    def _external_text(step: dict) -> str:
        external = step.get("external")
        if not external:
            return ""
        return ("## 실행 밖에서 바뀐 파일\n\n"
                "오너 승인에 따라 구현 세션 밖에서 바꾼 파일이다. 구현자 보고와 TDD 근거 중 이 파일에 관한 내용은 바뀌기 전의 것이다. "
                "보고와 다르다는 이유로 되돌리거나 지적하지 말고, 지금 코드와 테스트가 요구사항을 충족하는지로 판단하라.\n\n"
                + (f"{external['note']}\n\n" if external.get("note") else "")
                + "\n".join(f"- {f}" for f in external["files"]) + "\n\n")

    def _review_prompt(self, step: dict, diff: str, files: list) -> str:
        signals = detect_signals(diff)
        signal_text = ""
        if signals:
            signal_text = ("## 기준 약화 가능 신호 (실행기가 diff에서 찾음)\n\n각 항목이 이 단계에 필요한 정상 변경인지 확인하라. "
                           "검증을 통과시키려는 기준 약화면 blocker다.\n\n" + "\n".join(f"- {s}" for s in signals) + "\n\n")
        evidence = json.dumps(step.get("tdd_evidence", []), ensure_ascii=False, indent=1)
        limit = 180_000
        shown = diff if len(diff) <= limit else diff[:limit] + "\n…(diff가 길어 잘렸다. 나머지는 파일을 직접 읽어라)"
        return (
            f"당신은 {self._project} 프로젝트의 독립 리뷰어다. 다른 에이전트가 구현한 아래 단계의 변경을 검토한다. "
            "파일을 수정하지 말고 읽기만 한다.\n\n"
            "## 검토 기준\n\n"
            "- 단계 파일의 요구사항과 핵심 규칙을 충족하는가. 단계 파일의 \"읽어야 할 파일\"과 `CLAUDE.md`를 직접 읽고 대조하라.\n"
            "- 아키텍처·보안 원칙(소유자 격리, RLS, 권한 경계)과 확정된 결정을 지키는가.\n"
            "- 계산·경계값·실패 경로에 오류가 없는가.\n"
            "- 테스트가 요구사항을 실제로 검증하는가. 구현 없이도 통과할 테스트, 빠진 핵심 사례가 없는가. "
            "아래 TDD 근거가 실제 테스트와 맞는가.\n"
            "- 단계 범위를 벗어난 변경이 없는가.\n\n"
            "실행기(`scripts/execute.py`)와 상태 파일(`phases/**/index.json`)은 검토 대상이 아니다. 구현자가 고칠 수 없다. "
            "문제를 발견하면 suggestion으로 남겨라. TDD 근거에 \"사후 확인(세션 중단)\"이라고 적힌 항목은 구현 세션이 끊겨 "
            "나중에 실패를 재현한 것이다. 작성 순서를 증명할 수 없다는 이유만으로 지적하지 말고, 테스트가 요구사항을 실제로 "
            "검증하는지로 판단하라.\n\n"
            "## 심각도\n\n"
            "실제 발생 가능성과 피해 크기로만 정한다. 운영 환경인지 로컬 테스트 환경인지, 실제 금융 자료인지 가상 자료인지, "
            "현재 MVP 단계와 승인된 요구사항이 무엇인지를 함께 본다. 수정 비용은 심각도에 넣지 않는다.\n\n"
            "- blocker: 실질적인 보안 침해, 운영 자료나 다른 프로젝트 자료의 손실, 빌드 실패, 핵심 무결성 위반, 검증 기준 약화\n"
            "- major: 승인된 핵심 요구사항 미충족, 계산 오류, 일반적인 사용에서 생기는 기능 결함, 중요한 테스트 누락\n"
            "- minor: 드문 예외 상황, 영향이 작은 결함, 유지보수성, 단계 목적에 비해 과도한 복잡도\n"
            "- suggestion: 선택적인 개선, 미래 대비, 추가 방어 코드\n\n"
            "blocker와 major만 수정 대상이 된다. 모든 지적에 위치(파일:줄), 근거(어느 요구사항·코드에 어긋나는지), 예상 영향을 "
            "적어라. blocker와 major의 근거에는 구체적인 발생 조건을 순서대로 적어라. 근거 없는 지적은 무시된다.\n\n"
            "- 이론적으로 가능하다는 이유만으로 blocker나 major를 주지 마라. 서로 독립적인 드문 사건이 겹쳐야 한다면 실제 피해로 "
            "판단하라. 다만 가능성이 낮아도 운영 자료 손실이나 중대한 보안 침해가 현실적으로 일어날 수 있으면 높은 심각도를 유지하라.\n"
            "- 승인된 요구사항을 충족한 구현에 새 요구사항을 더해 승인을 거부하지 마라. 새로 떠오른 요구사항과 설계 개선은 "
            "suggestion으로 남겨라. 구현 취향이나 선호 차이도 같다.\n"
            "- 단계가 자동 복구를 요구하지 않았다면, 안전하게 중단하고 복구 방법을 알리는 구현을 결함으로 보지 마라.\n"
            "- 단계 파일에 명시된 보안·무결성 원칙과 인수 기준은 낮추지 마라.\n"
            "- 요구사항끼리 충돌하거나, 해결하려면 새로운 인프라·아키텍처 변경·기존 오너 결정 변경이 필요할 때만 verdict를 "
            "blocked로 하고 blocked_reason에 적어라. 그 밖에는 구현자가 단순한 해결책을 고르게 둔다.\n\n"
            "## 최종 응답\n\n"
            '{"verdict": "approve" | "request_changes" | "blocked", "summary": "...", "blocked_reason": "", '
            '"findings": [{"severity": "...", "location": "파일:줄", "title": "...", "evidence": "...", "impact": "..."}]}\n\n'
            "---\n\n"
            f"## 단계 {step['step']}: {step['name']}\n\n{self._step_text(step)}\n\n---\n\n"
            f"{self._external_text(step)}"
            f"## 구현자 보고\n\n요약: {step.get('summary', '')}\n참고: {step.get('impl_notes', '')}\nTDD 근거:\n{evidence}\n\n"
            f"## 실행기가 직접 실행한 검증 (모두 통과)\n\n"
            + "\n".join(f"- `{c}`" for c in self._verify_commands(step)) + "\n\n"
            + signal_text +
            "## 변경 파일\n\n" + "\n".join(f"- {f}" for f in files) + "\n\n"
            f"## 변경 내용 (시작 커밋 {step['base_commit'][:8]} 대비)\n\n```diff\n{redact(shown)}\n```\n"
        )


def main():
    parser = argparse.ArgumentParser(description="Harness Step Executor")
    parser.add_argument("phase_dir", help="phases/ 아래 디렉토리 이름 (예: 0-ledger)")
    parser.add_argument("--agent", choices=["claude", "codex"], default="claude",
                        help="구현 담당 CLI. 리뷰는 다른 쪽이 맡는다 (기본: claude 구현, codex 리뷰)")
    parser.add_argument("--max-hours", type=float, default=DEFAULT_MAX_HOURS,
                        help=f"실행당 전체 경과 시간 상한 (기본 {DEFAULT_MAX_HOURS}). 확대는 오너 승인 후에만 한다")
    parser.add_argument("--until", type=int, default=None, help="이 번호의 step까지만 실행한다")
    parser.add_argument("--retry", action="store_true", help="error·blocked step을 원인 해결 뒤 다시 시도한다")
    parser.add_argument("--accept-worktree", action="store_true",
                        help="재개 시 실행기 기록과 다른 작업트리 변경을 이 step의 변경으로 인정하고 검증과 리뷰를 다시 한다")
    parser.add_argument("--note", default="",
                        help="--accept-worktree로 인정한 변경의 이유와 TDD 근거. 리뷰어와 커밋 본문에 전달한다")
    parser.add_argument("--claude-mode", default="auto", help="구현용 Claude 권한 모드 (기본 auto)")
    # 격리를 위해 사용자 설정을 읽지 않으므로, 거기서 고른 모델과 사고 수준은 여기서 지정한다.
    for tool in ("claude", "codex"):
        parser.add_argument(f"--{tool}-model", default=None, help=f"{tool} 모델 (기본: CLI 기본값)")
        parser.add_argument(f"--{tool}-effort", default=None, help=f"{tool} 사고 수준 (기본: CLI 기본값)")
    args = parser.parse_args()
    if args.note and not args.accept_worktree:
        parser.error("--note는 --accept-worktree와 함께 쓴다")

    # 파이프로 실행하면 Windows 기본 인코딩(cp949)이 ✓ 같은 진행 기호를 출력하지 못한다.
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            stream.reconfigure(encoding="utf-8", errors="replace")

    agents = CliAgents(ROOT, implementer=args.agent, claude_mode=args.claude_mode,
                       claude_model=args.claude_model, claude_effort=args.claude_effort,
                       codex_model=args.codex_model, codex_effort=args.codex_effort)
    sys.exit(Executor(args.phase_dir, agents=agents, max_hours=args.max_hours, until=args.until,
                      retry=args.retry, accept_worktree=args.accept_worktree, note=args.note).run())


if __name__ == "__main__":
    main()
