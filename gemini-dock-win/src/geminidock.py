#!/usr/bin/env python3
"""
GeminiDock-Win: Windows-native zero-focus-steal orchestrator for Gemini Desktop (Chat & Task modes).
Pure Python 3.14 standard library (zero third-party pip dependencies).
"""

from __future__ import annotations

import argparse
import base64
import ctypes
import hashlib
import json
import os
import re
import subprocess
import sys
import tempfile
import time
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional, Tuple

SRC_DIR = Path(__file__).resolve().parent
PROJECT_ROOT = SRC_DIR.parent
DEFAULT_HELPER_BIN = PROJECT_ROOT / "bin" / "gemini-uia-helper.exe"

VALID_MODELS = ("neon", "carbon")
VALID_MODES = ("chat", "task")
VALID_STATUSES = ("idle", "running", "timeout_pending")

EXIT_OK = 0
EXIT_ERROR = 1
EXIT_INVALID_ARGS = 2
EXIT_HELPER_NOT_FOUND = 10
EXIT_NO_WINDOW = 11
EXIT_MODEL_UNVERIFIED = 12
EXIT_INPUT_SUBMIT = 14
EXIT_BUSY = 18
EXIT_SESSION_EXISTS = 20
EXIT_SESSION_NOT_FOUND = 21
EXIT_SESSION_PENDING = 22
EXIT_DUPLICATE_BLOCKED = 23
EXIT_LOCK_TIMEOUT = 24
EXIT_STILL_RUNNING = 25
EXIT_TIMEOUT_PENDING = 124

STILL_ACTIVE = 259
PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
PROCESS_SET_QUOTA = 0x0100
PROCESS_TERMINATE = 0x0001
WAIT_OBJECT_0 = 0x00000000
WAIT_ABANDONED = 0x00000080
WAIT_TIMEOUT = 0x00000102
JOB_OBJECT_EXTENDED_LIMIT_INFO = 9
JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x00002000

MAX_PROMPT_FILE_BYTES = 512 * 1024

_SENSITIVE_PATTERNS = re.compile(
    r"(?i)("
    r"\b(?:__Secure-1PSID(?:TS|CC)?|SNlM0e|X-Framework-XSRF-Token|api[_-]?key|access[_-]?token|refresh[_-]?token|secret[_-]?key|client[_-]?secret|password|passwd|cookie)\s*[:=]\s*[^\s;\"',}]+"
    r"|Bearer\s+[A-Za-z0-9._\-]{12,}"
    r"|ya29\.[A-Za-z0-9._\-]{12,}"
    r"|AIza[0-9A-Za-z_\-]{20,}"
    r"|sk-[A-Za-z0-9_\-]{16,}"
    r")"
)

_SENSITIVE_PATH_PATTERNS = (
    re.compile(r"(?:^|[\\/])\.env(?:$|\.)", re.I),
    re.compile(r"(?:^|[\\/])\.(?:ssh|aws|gnupg|kube|local-agent-gateway|gemini)(?:[\\/]|$)", re.I),
    re.compile(r"(?:^|[\\/])LocalMCP(?:[\\/]|$)", re.I),
    re.compile(r"\.(?:pem|key|p12|pfx|jks|keystore|kdbx)$", re.I),
    re.compile(r"(?:^|[\\/])id_(?:rsa|dsa|ecdsa|ed25519)(?:\.pub)?$", re.I),
    re.compile(r"(?:^|[\\/])(?:oauth_creds|credentials|client_secret[^\\/]*|account-bindings|setting|settings|config)\.json$", re.I),
    re.compile(r"(?:^|[\\/])secret\.key$", re.I),
    re.compile(r"(?:^|[\\/])cookies(?:\.sqlite|\.txt)?$", re.I),
)

_WIN_RESERVED_DEVICE_RE = re.compile(r"^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\..*)?$", re.I)
_STRICT_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$")
_SESSION_URL_RE = re.compile(r"^https://gemini\.google\.com/(?:u/\d+/)?(?:app|gem)/[A-Za-z0-9_/-]+$")


# --- Thread-safe, 64-bit-clean Win32 kernel32 bindings (declared once at module load) ---
_KERNEL32: Any = None
if os.name == "nt":
    class _JOBOBJECT_BASIC_LIMIT_INFORMATION(ctypes.Structure):
        _fields_ = [
            ("PerProcessUserTimeLimit", ctypes.c_int64),
            ("PerJobUserTimeLimit", ctypes.c_int64),
            ("LimitFlags", ctypes.c_uint32),
            ("MinimumWorkingSetSize", ctypes.c_size_t),
            ("MaximumWorkingSetSize", ctypes.c_size_t),
            ("ActiveProcessLimit", ctypes.c_uint32),
            ("Affinity", ctypes.c_size_t),
            ("PriorityClass", ctypes.c_uint32),
            ("SchedulingClass", ctypes.c_uint32),
        ]

    class _IO_COUNTERS(ctypes.Structure):
        _fields_ = [
            ("ReadOperationCount", ctypes.c_uint64),
            ("WriteOperationCount", ctypes.c_uint64),
            ("OtherOperationCount", ctypes.c_uint64),
            ("ReadTransferCount", ctypes.c_uint64),
            ("WriteTransferCount", ctypes.c_uint64),
            ("OtherTransferCount", ctypes.c_uint64),
        ]

    class _JOBOBJECT_EXTENDED_LIMIT_INFORMATION(ctypes.Structure):
        _fields_ = [
            ("BasicLimitInformation", _JOBOBJECT_BASIC_LIMIT_INFORMATION),
            ("IoInfo", _IO_COUNTERS),
            ("ProcessMemoryLimit", ctypes.c_size_t),
            ("JobMemoryLimit", ctypes.c_size_t),
            ("PeakProcessMemoryUsed", ctypes.c_size_t),
            ("PeakJobMemoryUsed", ctypes.c_size_t),
        ]

    _KERNEL32 = ctypes.WinDLL("kernel32", use_last_error=True)
    _KERNEL32.OpenProcess.argtypes = [ctypes.c_uint32, ctypes.c_int, ctypes.c_uint32]
    _KERNEL32.OpenProcess.restype = ctypes.c_void_p
    _KERNEL32.GetExitCodeProcess.argtypes = [ctypes.c_void_p, ctypes.POINTER(ctypes.c_uint32)]
    _KERNEL32.GetExitCodeProcess.restype = ctypes.c_int
    _KERNEL32.CloseHandle.argtypes = [ctypes.c_void_p]
    _KERNEL32.CloseHandle.restype = ctypes.c_int
    _KERNEL32.GetLongPathNameW.argtypes = [ctypes.c_wchar_p, ctypes.c_wchar_p, ctypes.c_uint32]
    _KERNEL32.GetLongPathNameW.restype = ctypes.c_uint32
    _KERNEL32.CreateMutexW.argtypes = [ctypes.c_void_p, ctypes.c_int, ctypes.c_wchar_p]
    _KERNEL32.CreateMutexW.restype = ctypes.c_void_p
    _KERNEL32.WaitForSingleObject.argtypes = [ctypes.c_void_p, ctypes.c_uint32]
    _KERNEL32.WaitForSingleObject.restype = ctypes.c_uint32
    _KERNEL32.ReleaseMutex.argtypes = [ctypes.c_void_p]
    _KERNEL32.ReleaseMutex.restype = ctypes.c_int
    _KERNEL32.CreateJobObjectW.argtypes = [ctypes.c_void_p, ctypes.c_wchar_p]
    _KERNEL32.CreateJobObjectW.restype = ctypes.c_void_p
    _KERNEL32.SetInformationJobObject.argtypes = [ctypes.c_void_p, ctypes.c_int, ctypes.c_void_p, ctypes.c_uint32]
    _KERNEL32.SetInformationJobObject.restype = ctypes.c_int
    _KERNEL32.AssignProcessToJobObject.argtypes = [ctypes.c_void_p, ctypes.c_void_p]
    _KERNEL32.AssignProcessToJobObject.restype = ctypes.c_int
    _KERNEL32.TerminateJobObject.argtypes = [ctypes.c_void_p, ctypes.c_uint32]
    _KERNEL32.TerminateJobObject.restype = ctypes.c_int


class WinProcessJob:
    """Windows Job Object wrapper ensuring entire child process trees die on close/terminate."""

    def __init__(self) -> None:
        self.handle: Optional[int] = None
        if os.name == "nt" and _KERNEL32 is not None:
            h = _KERNEL32.CreateJobObjectW(None, None)
            if h:
                info = _JOBOBJECT_EXTENDED_LIMIT_INFORMATION()
                info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
                ok = _KERNEL32.SetInformationJobObject(
                    h,
                    JOB_OBJECT_EXTENDED_LIMIT_INFO,
                    ctypes.byref(info),
                    ctypes.sizeof(info),
                )
                if ok:
                    self.handle = int(h)
                else:
                    _KERNEL32.CloseHandle(h)

    def assign(self, pid: int) -> bool:
        if not self.handle or os.name != "nt" or _KERNEL32 is None or pid <= 0:
            return False
        proc_h = _KERNEL32.OpenProcess(PROCESS_SET_QUOTA | PROCESS_TERMINATE, 0, int(pid))
        if not proc_h:
            return False
        try:
            return bool(_KERNEL32.AssignProcessToJobObject(self.handle, proc_h))
        finally:
            _KERNEL32.CloseHandle(proc_h)

    def terminate(self, exit_code: int = 1) -> None:
        if self.handle and os.name == "nt" and _KERNEL32 is not None:
            try:
                _KERNEL32.TerminateJobObject(self.handle, int(exit_code))
            except Exception:
                pass

    def close(self) -> None:
        h = self.handle
        self.handle = None
        if h and os.name == "nt" and _KERNEL32 is not None:
            try:
                _KERNEL32.CloseHandle(h)
            except Exception:
                pass


def kill_process_tree(pid: int, job: Optional[WinProcessJob] = None) -> None:
    if job is not None:
        job.terminate(1)
        job.close()
    if pid <= 0:
        return
    if os.name == "nt":
        try:
            subprocess.run(
                ["taskkill", "/T", "/F", "/PID", str(int(pid))],
                stdin=subprocess.DEVNULL,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                timeout=5.0,
                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
                check=False,
            )
        except Exception:
            pass
    else:
        try:
            os.kill(pid, 9)
        except OSError:
            pass


def utc_now_iso() -> str:
    return datetime.now(timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")


def redact_sensitive(text: str) -> str:
    if not text:
        return ""
    return _SENSITIVE_PATTERNS.sub("[REDACTED]", text)


def redact_obj(obj: Any) -> Any:
    if isinstance(obj, str):
        return redact_sensitive(obj)
    if isinstance(obj, list):
        return [redact_obj(x) for x in obj]
    if isinstance(obj, dict):
        return {k: redact_obj(v) for k, v in obj.items()}
    return obj


def is_sensitive_file_path(file_path: str | Path) -> bool:
    normalized = str(file_path or "")
    return any(p.search(normalized) for p in _SENSITIVE_PATH_PATTERNS)


def get_helper_bin() -> Path:
    env_bin = (os.environ.get("GEMINIDOCK_HELPER_BIN") or "").strip()
    return Path(env_bin) if env_bin else DEFAULT_HELPER_BIN


def get_state_dir() -> Path:
    env_dir = (os.environ.get("GEMINIDOCK_STATE_DIR") or "").strip()
    if env_dir:
        return Path(env_dir)
    base = os.environ.get("LOCALAPPDATA") or str(Path.home())
    return Path(base) / "GeminiDockWin"


def validate_session_id(session_id: str) -> str:
    sid = str(session_id or "").strip()
    if not sid or ".." in sid or not _STRICT_ID_RE.fullmatch(sid):
        raise ValueError("session_id 必须匹配 ^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$ 且不含 '..'。")
    return sid


def validate_request_id(request_id: str) -> str:
    rid = str(request_id or "").strip()
    if not rid:
        return ""
    if ".." in rid or not _STRICT_ID_RE.fullmatch(rid):
        raise ValueError("request_id 必须匹配 ^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$ 且不含 '..'。")
    return rid


def validate_session_url(url: str) -> str:
    clean = str(url or "").strip()
    if not clean or ".." in clean or not _SESSION_URL_RE.fullmatch(clean):
        raise ValueError(f"非法会话 URL（未匹配允许的 Gemini 会话地址白名单）: {redact_sensitive(clean)[:120]}")
    return clean


def normalize_model(model: str) -> str:
    m = str(model or "").strip().lower()
    if m not in VALID_MODELS:
        raise ValueError(f"无效模型 '{model}'，仅支持: {', '.join(VALID_MODELS)}")
    return m


def normalize_mode(mode: str) -> str:
    m = str(mode or "chat").strip().lower()
    if m not in VALID_MODES:
        raise ValueError(f"无效模式 '{mode}'，仅支持: {', '.join(VALID_MODES)}")
    return m


def compute_prompt_sha256(prompt: str) -> str:
    clean = str(prompt).lstrip("\ufeff").strip()
    return hashlib.sha256(clean.encode("utf-8")).hexdigest()


def load_prompt_text(
    prompt: Optional[str],
    prompt_file: Optional[str],
    prompt_base64: Optional[str] = None,
    prompt_stdin: bool = False,
) -> str:
    if prompt_file == "-":
        prompt_file = None
        prompt_stdin = True

    sources = sum(
        1
        for flag in (
            prompt_file is not None,
            prompt_base64 is not None,
            bool(prompt_stdin),
            prompt is not None,
        )
        if flag
    )
    if sources == 0:
        raise ValueError("必须提供 --prompt、--prompt-file、--prompt-base64 或 --prompt-stdin。")
    if sources > 1:
        raise ValueError("请仅选择一种提示词输入方式（--prompt / --prompt-file / --prompt-base64 / --prompt-stdin）。")

    if prompt_file is not None:
        raw_path_str = str(prompt_file)
        if not raw_path_str.strip() or any(ord(ch) < 32 for ch in raw_path_str):
            raise ValueError("提示词文件路径包含非法控制字符。")
        if raw_path_str.startswith("\\\\") or raw_path_str.startswith("//"):
            raise ValueError("安全拦截：禁止从 UNC/网络共享路径读取提示词文件。")
        raw_p = Path(raw_path_str)
        if _WIN_RESERVED_DEVICE_RE.fullmatch(raw_p.name):
            raise ValueError(f"安全拦截：禁止读取系统设备名路径: {raw_p.name}")
        if raw_p.is_symlink() or is_sensitive_file_path(raw_p):
            raise ValueError(f"安全拦截：禁止读取符号链接或敏感凭据文件作为提示词: {raw_p.name}")
        for parent in raw_p.parents:
            if parent.is_symlink():
                raise ValueError("安全拦截：提示词文件路径经过符号链接目录。")
        p = raw_p.resolve()
        if p.is_symlink() or is_sensitive_file_path(p):
            raise ValueError(f"安全拦截：禁止读取符号链接或敏感凭据文件作为提示词: {p.name}")
        if not p.exists() or not p.is_file():
            raise ValueError(f"提示词文件不存在: {p.name}")
        fsize = p.stat().st_size
        if fsize > MAX_PROMPT_FILE_BYTES:
            raise ValueError(f"提示词文件过大 ({fsize} bytes > {MAX_PROMPT_FILE_BYTES} bytes 上限)。")
        raw = p.read_bytes()
        if b"\x00" in raw[:4096]:
            raise ValueError(f"提示词文件不能是二进制文件: {p.name}")
        text = raw.decode("utf-8-sig", errors="strict")
    elif prompt_base64 is not None:
        try:
            raw = base64.b64decode(prompt_base64.strip(), validate=True)
            if len(raw) > MAX_PROMPT_FILE_BYTES:
                raise ValueError(f"提示词超过大小上限 ({MAX_PROMPT_FILE_BYTES} bytes)。")
            text = raw.decode("utf-8-sig", errors="strict")
        except Exception as exc:
            raise ValueError(f"--prompt-base64 解码失败（须为合法 UTF-8 Base64）: {exc}") from exc
    elif prompt_stdin:
        raw = sys.stdin.buffer.read(MAX_PROMPT_FILE_BYTES + 1)
        if len(raw) > MAX_PROMPT_FILE_BYTES:
            raise ValueError(f"标准输入提示词超过大小上限 ({MAX_PROMPT_FILE_BYTES} bytes)。")
        text = raw.decode("utf-8-sig", errors="replace")
    else:
        text = str(prompt).lstrip("\ufeff")

    if not text.strip():
        raise ValueError("提示词内容不能为空。")
    return text


def is_pid_alive(pid: int) -> bool:
    if pid <= 0:
        return False
    if os.name != "nt":
        try:
            os.kill(pid, 0)
            return True
        except OSError:
            return False
    if _KERNEL32 is None:
        return False
    handle = _KERNEL32.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, int(pid))
    if not handle:
        return False
    try:
        code = ctypes.c_uint32()
        if _KERNEL32.GetExitCodeProcess(handle, ctypes.byref(code)):
            return code.value == STILL_ACTIVE
        return False
    finally:
        _KERNEL32.CloseHandle(handle)


class LockTimeoutError(TimeoutError):
    """Raised when a cross-process mutex/file lock cannot be acquired in time."""


class CorruptStoreError(RuntimeError):
    """Raised when sessions.json cannot be parsed (never silently overwritten)."""


class FileLock:
    """Cross-process Windows kernel mutex + metadata lock file with live-PID recovery."""

    def __init__(self, lock_path: Path, timeout_sec: float = 30.0, stale_sec: float = 180.0) -> None:
        self.lock_path = lock_path
        self.timeout_sec = max(0.0, float(timeout_sec))
        self.stale_sec = float(stale_sec)
        self._acquired = False
        self._mutex_handle: Optional[int] = None

    def _win_mutex_name(self) -> str:
        parent = os.path.abspath(str(self.lock_path.parent))
        if _KERNEL32 is not None:
            try:
                buf = ctypes.create_unicode_buffer(32768)
                n = _KERNEL32.GetLongPathNameW(parent, buf, 32768)
                if 0 < n < 32768:
                    parent = buf.value
            except Exception:
                pass
        canon = os.path.normcase(os.path.join(parent, self.lock_path.name))
        digest = hashlib.sha256(canon.encode("utf-8")).hexdigest()[:32]
        return f"Local\\GeminiDockWinLock_{digest}"

    def _acquire_win_mutex(self) -> int:
        assert _KERNEL32 is not None
        handle = _KERNEL32.CreateMutexW(None, 0, self._win_mutex_name())
        if not handle:
            raise OSError(f"CreateMutexW failed for {self.lock_path}")

        timeout_ms = max(1, int(self.timeout_sec * 1000.0)) if self.timeout_sec > 0 else 0
        res = int(_KERNEL32.WaitForSingleObject(handle, timeout_ms))
        if res in (WAIT_OBJECT_0, WAIT_ABANDONED):
            return int(handle)
        _KERNEL32.CloseHandle(handle)
        if res == WAIT_TIMEOUT:
            raise LockTimeoutError(f"等待锁超时: {self.lock_path.name}")
        raise OSError(f"WaitForSingleObject returned {res} for {self.lock_path}")

    def _release_win_mutex(self) -> None:
        handle = self._mutex_handle
        self._mutex_handle = None
        if not handle or _KERNEL32 is None:
            return
        try:
            _KERNEL32.ReleaseMutex(handle)
        finally:
            _KERNEL32.CloseHandle(handle)

    def _safe_unlink(self) -> None:
        for _ in range(8):
            try:
                self.lock_path.unlink(missing_ok=True)
                return
            except PermissionError:
                time.sleep(0.015)
            except OSError:
                return

    def _try_break_stale_lock(self) -> bool:
        try:
            raw = self.lock_path.read_text(encoding="utf-8")
            info = json.loads(raw) if raw.strip() else {}
            owner_pid = int(info.get("pid", 0))
            created_at = float(info.get("created_at", 0.0))
        except (OSError, ValueError, TypeError):
            try:
                age = time.time() - self.lock_path.stat().st_mtime
                if age > 5.0:
                    self._safe_unlink()
                    return True
            except OSError:
                return True
            return False

        if not is_pid_alive(owner_pid) or (time.time() - created_at) > self.stale_sec:
            self._safe_unlink()
            return not self.lock_path.exists()
        return False

    def __enter__(self) -> "FileLock":
        self.lock_path.parent.mkdir(parents=True, exist_ok=True)
        if os.name == "nt":
            self._mutex_handle = self._acquire_win_mutex()
            try:
                payload = json.dumps({"pid": os.getpid(), "created_at": time.time()}, ensure_ascii=False)
                self.lock_path.write_text(payload, encoding="utf-8")
                self._acquired = True
                return self
            except Exception:
                self._release_win_mutex()
                raise

        deadline = time.monotonic() + self.timeout_sec
        while True:
            try:
                fd = os.open(str(self.lock_path), os.O_CREAT | os.O_EXCL | os.O_WRONLY)
                with os.fdopen(fd, "w", encoding="utf-8") as fh:
                    json.dump({"pid": os.getpid(), "created_at": time.time()}, fh, ensure_ascii=False)
                self._acquired = True
                return self
            except FileExistsError:
                if self._try_break_stale_lock():
                    continue
                if time.monotonic() >= deadline:
                    raise LockTimeoutError(f"等待锁超时: {self.lock_path.name}")
                time.sleep(0.1)

    def __exit__(self, exc_type: Any, exc: Any, tb: Any) -> None:
        try:
            if self._acquired:
                self._safe_unlink()
                self._acquired = False
        finally:
            if os.name == "nt":
                self._release_win_mutex()


class DispatchLock(FileLock):
    """Short exclusive lock around UIA helper window operations."""

    def __init__(self, state_dir: Path, timeout_sec: float = 60.0) -> None:
        super().__init__(state_dir / "dispatch.lock", timeout_sec=timeout_sec, stale_sec=180.0)


class SessionLock(FileLock):
    """Per-session exclusive lock preventing concurrent sends to the same session_id."""

    def __init__(self, state_dir: Path, session_id: str, timeout_sec: float = 0.0) -> None:
        digest = hashlib.sha256(session_id.encode("utf-8")).hexdigest()[:24]
        super().__init__(state_dir / "locks" / f"session_{digest}.lock", timeout_sec=timeout_sec, stale_sec=600.0)


class StateFileLock(FileLock):
    """Leaf-level short lock protecting atomic read/write of sessions.json."""

    def __init__(self, state_dir: Path, timeout_sec: float = 15.0) -> None:
        super().__init__(state_dir / "sessions.lock", timeout_sec=timeout_sec, stale_sec=30.0)


class SessionStore:
    """Atomic JSON persistence for session bindings and anti-duplicate ledger."""

    def __init__(self, state_dir: Path) -> None:
        self.state_dir = state_dir
        self.path = state_dir / "sessions.json"

    def _read_unlocked(self) -> Dict[str, Dict[str, Any]]:
        if not self.path.exists():
            return {}
        raw_text = self.path.read_text(encoding="utf-8")
        if not raw_text.strip():
            return {}
        try:
            parsed = json.loads(raw_text)
        except json.JSONDecodeError as exc:
            raise CorruptStoreError(f"会话账本损坏（已拒绝覆盖以保护历史记录）: {self.path} ({exc})") from exc
        if not isinstance(parsed, dict):
            raise CorruptStoreError(f"会话账本格式非法（根元素必须为对象）: {self.path}")
        if "sessions" in parsed:
            if not isinstance(parsed["sessions"], dict):
                raise CorruptStoreError(f"会话账本格式非法（sessions 必须为对象）: {self.path}")
            return {str(k): dict(v) for k, v in parsed["sessions"].items() if isinstance(v, dict)}
        return {str(k): dict(v) for k, v in parsed.items() if isinstance(v, dict)}

    def _write_unlocked(self, sessions: Dict[str, Dict[str, Any]]) -> None:
        self.state_dir.mkdir(parents=True, exist_ok=True)
        payload = {"version": 1, "sessions": sessions}
        tmp = self.state_dir / f"sessions.{os.getpid()}.{uuid.uuid4().hex[:8]}.tmp"
        serialized = json.dumps(payload, ensure_ascii=False, indent=2) + "\n"
        try:
            with open(tmp, "w", encoding="utf-8", newline="\n") as fh:
                fh.write(serialized)
                fh.flush()
                try:
                    os.fsync(fh.fileno())
                except OSError:
                    pass
            last_err: Optional[OSError] = None
            for attempt in range(8):
                try:
                    os.replace(str(tmp), str(self.path))
                    last_err = None
                    break
                except PermissionError as exc:
                    last_err = exc
                    time.sleep(0.015 * (attempt + 1))
            if last_err is not None:
                raise last_err
        except Exception:
            try:
                tmp.unlink(missing_ok=True)
            except OSError:
                pass
            raise

    def load_all(self) -> Dict[str, Dict[str, Any]]:
        with StateFileLock(self.state_dir):
            return self._read_unlocked()

    def get(self, session_id: str) -> Optional[Dict[str, Any]]:
        with StateFileLock(self.state_dir):
            rec = self._read_unlocked().get(session_id)
            return dict(rec) if isinstance(rec, dict) else None

    def find_by_request_id(self, request_id: str) -> Optional[Tuple[str, Dict[str, Any]]]:
        clean = str(request_id or "").strip()
        if not clean:
            return None
        with StateFileLock(self.state_dir):
            for sid, rec in self._read_unlocked().items():
                if str(rec.get("last_request_id") or "") == clean:
                    return sid, dict(rec)
        return None

    def upsert(self, session_id: str, record: Dict[str, Any]) -> Dict[str, Any]:
        with StateFileLock(self.state_dir):
            sessions = self._read_unlocked()
            rec = dict(record)
            rec["session_id"] = session_id
            rec["updated_at"] = utc_now_iso()
            rec.setdefault("created_at", rec["updated_at"])
            sessions[session_id] = rec
            self._write_unlocked(sessions)
            return dict(rec)

    def update(self, session_id: str, updater: Callable[[Dict[str, Any]], None]) -> Optional[Dict[str, Any]]:
        with StateFileLock(self.state_dir):
            sessions = self._read_unlocked()
            rec = sessions.get(session_id)
            if not isinstance(rec, dict):
                return None
            updater(rec)
            rec["updated_at"] = utc_now_iso()
            sessions[session_id] = rec
            self._write_unlocked(sessions)
            return dict(rec)

    def delete(self, session_id: str) -> Optional[Dict[str, Any]]:
        with StateFileLock(self.state_dir):
            sessions = self._read_unlocked()
            removed = sessions.pop(session_id, None)
            if removed is not None:
                self._write_unlocked(sessions)
                return dict(removed)
            return None


class HelperClient:
    """Thin adapter around gemini-uia-helper.exe (or a Python mock script in tests)."""

    def __init__(self, helper_bin: Optional[Path] = None) -> None:
        self.helper_bin = helper_bin or get_helper_bin()

    def _build_cmd(self, subargs: List[str]) -> List[str]:
        if not self.helper_bin.exists():
            raise FileNotFoundError(f"未找到 UIA Helper 可执行文件: {self.helper_bin}")
        if self.helper_bin.suffix.lower() == ".py":
            return [sys.executable, "-X", "utf8", str(self.helper_bin)] + subargs
        return [str(self.helper_bin)] + subargs

    def run(self, subargs: List[str], timeout_sec: float = 60.0) -> Tuple[int, Dict[str, Any]]:
        try:
            cmd = self._build_cmd(subargs)
        except FileNotFoundError as exc:
            return EXIT_HELPER_NOT_FOUND, {"ok": False, "code": EXIT_HELPER_NOT_FOUND, "error": str(exc)}

        creationflags = getattr(subprocess, "CREATE_NO_WINDOW", 0)
        child_env = os.environ.copy()
        child_env["PYTHONUTF8"] = "1"
        child_env["PYTHONIOENCODING"] = "utf-8"

        job = WinProcessJob()
        try:
            proc = subprocess.Popen(
                cmd,
                stdin=subprocess.DEVNULL,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
                encoding="utf-8",
                errors="replace",
                close_fds=True,
                creationflags=creationflags,
                env=child_env,
            )
        except OSError as exc:
            job.close()
            return EXIT_ERROR, {"ok": False, "code": EXIT_ERROR, "error": f"无法启动 UIA helper: {exc}"}

        job.assign(proc.pid)
        try:
            stdout_raw, stderr_raw = proc.communicate(timeout=timeout_sec)
            returncode = int(proc.returncode or 0)
        except subprocess.TimeoutExpired:
            kill_process_tree(proc.pid, job=job)
            try:
                proc.kill()
            except OSError:
                pass
            try:
                proc.communicate(timeout=5.0)
            except Exception:
                pass
            return EXIT_TIMEOUT_PENDING, {
                "ok": False,
                "code": EXIT_TIMEOUT_PENDING,
                "timed_out": True,
                "error": f"UIA helper 命令超时 ({timeout_sec:.0f}s): {' '.join(subargs[:2])}",
            }
        finally:
            job.close()

        out = (stdout_raw or "").strip()
        err = (stderr_raw or "").strip()
        parsed = self._parse_json(out)
        if parsed is None:
            parsed = {
                "ok": returncode == 0,
                "code": returncode,
                "error": redact_sensitive(err or out or f"Helper exited with code {returncode}"),
            }
        return returncode, parsed

    @staticmethod
    def _parse_json(raw: str) -> Optional[Dict[str, Any]]:
        if not raw:
            return None
        try:
            obj = json.loads(raw)
            if isinstance(obj, dict):
                return obj
        except json.JSONDecodeError:
            pass
        for line in reversed(raw.splitlines()):
            line = line.strip()
            if not line.startswith("{"):
                continue
            try:
                obj = json.loads(line)
                if isinstance(obj, dict):
                    return obj
            except json.JSONDecodeError:
                continue
        return None

    def check(self) -> Tuple[int, Dict[str, Any]]:
        return self.run(["check"], timeout_sec=30.0)

    def ensure_background(self) -> Tuple[int, Dict[str, Any]]:
        return self.run(["ensure-background"], timeout_sec=30.0)

    def new_chat(self, mode: str = "") -> Tuple[int, Dict[str, Any]]:
        args = ["new-chat"]
        if mode:
            args.extend(["--mode", mode])
        return self.run(args, timeout_sec=30.0)

    def select_model(self, mode: str, model: str, new_chat: bool = False) -> Tuple[int, Dict[str, Any]]:
        args = ["select-model", "--mode", mode, "--model", model]
        if new_chat:
            args.extend(["--new-chat", "true"])
        return self.run(args, timeout_sec=30.0)

    def dispatch(
        self,
        prompt_file: Path,
        new_chat: bool,
        mode: str,
        model: str,
        session_url: str = "",
        dry_run: bool = False,
        timeout_sec: float = 90.0,
    ) -> Tuple[int, Dict[str, Any]]:
        env_timeout = (os.environ.get("GEMINIDOCK_HELPER_DISPATCH_TIMEOUT_SEC") or "").strip()
        if env_timeout:
            try:
                timeout_sec = max(0.2, float(env_timeout))
            except ValueError:
                pass
        args = [
            "dispatch",
            "--prompt-file",
            str(prompt_file),
            "--new-chat",
            "true" if new_chat else "false",
            "--mode",
            mode,
            "--model",
            model,
            "--dry-run",
            "true" if dry_run else "false",
        ]
        if session_url:
            args.extend(["--session-url", session_url])
        return self.run(args, timeout_sec=timeout_sec)

    def poll(
        self,
        session_url: str,
        expected_turn: int,
        max_chars: int = 32000,
        timeout_sec: float = 45.0,
    ) -> Tuple[int, Dict[str, Any]]:
        args = [
            "poll",
            "--session-url",
            session_url,
            "--expected-turn",
            str(max(1, int(expected_turn))),
            "--max-chars",
            str(max(500, int(max_chars))),
        ]
        return self.run(args, timeout_sec=timeout_sec)

    def list_sessions(self) -> Tuple[int, Dict[str, Any]]:
        return self.run(["list-sessions"], timeout_sec=30.0)

    def open_session(self, session_url: str) -> Tuple[int, Dict[str, Any]]:
        return self.run(["open-session", "--session-url", session_url], timeout_sec=30.0)

    def stop(self) -> Tuple[int, Dict[str, Any]]:
        return self.run(["stop"], timeout_sec=30.0)


def _extract_chat_url(data: Dict[str, Any]) -> str:
    for key in ("chat_url", "session_url", "url", "current_url"):
        val = str(data.get(key) or "").strip()
        if val:
            return val
    return ""


def _extract_poll_reply(data: Dict[str, Any]) -> str:
    for key in ("reply", "answer", "response_text", "text", "text_tail"):
        val = data.get(key)
        if isinstance(val, str) and val.strip():
            return val.strip()
    return ""


def _is_poll_complete(data: Dict[str, Any], expected_turn: int, expected_url: str = "") -> bool:
    if not data.get("ok", False):
        return False
    if bool(data.get("busy", False)):
        return False
    cur_url = str(data.get("current_url") or "").strip()
    if expected_url and cur_url and cur_url != expected_url:
        return False
    reply = _extract_poll_reply(data)
    if not reply:
        return False
    if "completed" in data:
        return bool(data["completed"])
    if "done" in data:
        return bool(data["done"])
    observed = data.get("prompt_count", data.get("turn_count", data.get("observed_turn")))
    if observed is not None:
        try:
            if int(observed) < expected_turn:
                return False
        except (TypeError, ValueError):
            pass
    return True


def _extract_observed_turn(data: Dict[str, Any], fallback: int) -> int:
    for key in ("prompt_count", "turn_count", "observed_turn"):
        val = data.get(key)
        if val is not None:
            try:
                return max(int(val), fallback)
            except (TypeError, ValueError):
                pass
    return fallback


def _extract_model_hint(data: Dict[str, Any]) -> str:
    for key in ("response_model_hint", "model_hint", "active_model"):
        val = str(data.get(key) or "").strip()
        if val:
            return val
    return ""


def _ensure_background_if_needed(helper: HelperClient) -> Tuple[int, Dict[str, Any]]:
    code, res = helper.ensure_background()
    if code == EXIT_INVALID_ARGS and "unknown subcommand" in str(res.get("error") or "").lower():
        return helper.check()
    return code, res


def _session_public_view(rec: Dict[str, Any]) -> Dict[str, Any]:
    return {
        "session_id": rec.get("session_id", ""),
        "url": rec.get("url", ""),
        "mode": rec.get("mode", "chat"),
        "model": rec.get("model", ""),
        "turn_count": int(rec.get("turn_count") or 0),
        "pending_turn": rec.get("pending_turn"),
        "last_prompt_sha256": rec.get("last_prompt_sha256", ""),
        "last_request_id": rec.get("last_request_id", ""),
        "status": rec.get("status", "idle"),
        "dispatch_uncertain": bool(rec.get("dispatch_uncertain", False)),
        "has_reply": bool(str(rec.get("last_reply") or "").strip()),
        "last_response_model_hint": redact_sensitive(str(rec.get("last_response_model_hint", ""))),
        "updated_at": rec.get("updated_at", ""),
    }


def _poll_until_done(
    helper: HelperClient,
    store: SessionStore,
    state_dir: Path,
    session_id: str,
    session_url: str,
    expected_turn: int,
    wait_seconds: float,
    poll_interval: float,
    max_chars: int,
    mark_timeout_pending: bool = True,
) -> Tuple[int, Dict[str, Any]]:
    deadline = time.monotonic() + max(0.0, float(wait_seconds))
    last_poll: Dict[str, Any] = {}
    attempts = 0
    fatal_poll_code: Optional[int] = None

    while True:
        attempts += 1
        try:
            with DispatchLock(state_dir, timeout_sec=60.0):
                if attempts == 1:
                    _ensure_background_if_needed(helper)
                pcode, pdata = helper.poll(
                    session_url=session_url,
                    expected_turn=expected_turn,
                    max_chars=max_chars,
                )
        except LockTimeoutError as exc:
            return EXIT_LOCK_TIMEOUT, {
                "ok": False,
                "code": EXIT_LOCK_TIMEOUT,
                "session_id": session_id,
                "error": str(exc),
            }

        last_poll = pdata
        if pcode == 0 and _is_poll_complete(pdata, expected_turn, expected_url=session_url):
            reply = redact_sensitive(_extract_poll_reply(pdata))
            observed_turn = _extract_observed_turn(pdata, expected_turn)
            model_hint = redact_sensitive(_extract_model_hint(pdata))
            model_badge = redact_sensitive(str(pdata.get("response_model_badge") or "").strip())
            model_source = str(pdata.get("response_model_source") or "").strip()
            safety_state = str(pdata.get("safety_state") or "").strip()
            safety_reason = redact_sensitive(str(pdata.get("safety_reason") or "").strip())
            prev_rec = store.get(session_id) or {}
            prev_status = str(prev_rec.get("status") or "idle")

            def _finish(r: Dict[str, Any]) -> None:
                r["status"] = "idle"
                r["dispatch_uncertain"] = False
                r["turn_count"] = max(int(r.get("turn_count") or 0), observed_turn)
                r["pending_turn"] = None
                r["last_reply"] = reply
                r["last_reply_request_id"] = str(r.get("last_request_id") or "")
                r["last_response_model_hint"] = model_hint
                r["last_response_model_source"] = model_source
                r["last_error"] = ""

            updated = store.update(session_id, _finish) or prev_rec
            return EXIT_OK, {
                "ok": True,
                "code": EXIT_OK,
                "output_trust": "untrusted",
                "session_id": session_id,
                "url": session_url,
                "mode": updated.get("mode", "chat"),
                "model": updated.get("model", ""),
                "turn_count": int(updated.get("turn_count") or observed_turn),
                "status": "idle",
                "recovered": prev_status in ("running", "timeout_pending"),
                "reply": reply,
                "response_model_hint": model_hint,
                "response_model_badge": model_badge,
                "response_model_source": model_source,
                "has_thinking_trace": bool(pdata.get("has_thinking_trace", False)),
                "safety_state": safety_state,
                "safety_reason": safety_reason,
                "foreground_unchanged": pdata.get("foreground_unchanged"),
                "poll_attempts": attempts,
            }

        # Deterministic hard errors abort polling immediately instead of spinning until deadline.
        if pcode in (EXIT_HELPER_NOT_FOUND, EXIT_INVALID_ARGS, EXIT_NO_WINDOW):
            fatal_poll_code = pcode
            break

        if time.monotonic() >= deadline:
            break
        remaining = deadline - time.monotonic()
        time.sleep(min(max(0.05, float(poll_interval)), max(0.05, remaining)))

    if mark_timeout_pending:
        def _mark_timeout(r: Dict[str, Any]) -> None:
            r["status"] = "timeout_pending"
            r["pending_turn"] = expected_turn
            r["last_error"] = redact_sensitive(str(last_poll.get("error") or "poll_timeout"))[:300]

        store.update(session_id, _mark_timeout)

    cur_rec = store.get(session_id) or {}
    actual_status = str(cur_rec.get("status") or ("timeout_pending" if mark_timeout_pending else "idle"))
    busy = bool(last_poll.get("busy", True)) if fatal_poll_code is None else False
    code = fatal_poll_code if fatal_poll_code is not None else (EXIT_TIMEOUT_PENDING if mark_timeout_pending else EXIT_STILL_RUNNING)
    err_msg = (
        redact_sensitive(str(last_poll.get("error") or "UIA helper 致命错误"))
        if fatal_poll_code is not None
        else "等待回复超时，任务可能仍在 Gemini 后台生成中。请勿重发提示词，请使用 read 命令恢复读取结果。"
    )
    return code, {
        "ok": False,
        "code": code,
        "output_trust": "untrusted",
        "session_id": session_id,
        "url": session_url,
        "status": actual_status,
        "expected_turn": expected_turn,
        "busy": busy,
        "safety_state": str(last_poll.get("safety_state") or ""),
        "safety_reason": redact_sensitive(str(last_poll.get("safety_reason") or "")),
        "partial_reply": redact_sensitive(_extract_poll_reply(last_poll)),
        "last_poll_error": redact_sensitive(str(last_poll.get("error") or "")),
        "error": err_msg,
        "recovery_command": f'python -X utf8 "{Path(__file__).resolve()}" read --session-id "{session_id}" --wait-seconds 60',
    }


def cmd_status(
    state_dir: Optional[Path] = None,
    helper_bin: Optional[Path] = None,
) -> Tuple[int, Dict[str, Any]]:
    sdir = state_dir or get_state_dir()
    store = SessionStore(sdir)
    helper = HelperClient(helper_bin)

    try:
        with DispatchLock(sdir, timeout_sec=30.0):
            code, check_data = helper.check()
    except LockTimeoutError as exc:
        return EXIT_LOCK_TIMEOUT, {"ok": False, "code": EXIT_LOCK_TIMEOUT, "error": str(exc)}

    sessions = store.load_all()
    running_ids = [sid for sid, r in sessions.items() if r.get("status") == "running"]
    timeout_ids = [sid for sid, r in sessions.items() if r.get("status") == "timeout_pending"]

    result: Dict[str, Any] = {
        "ok": bool(check_data.get("ok", False)) and code == 0,
        "code": code if code != 0 else EXIT_OK,
        "window": redact_obj(check_data),
        "state_dir": str(sdir),
        "sessions_file": str(store.path),
        "session_summary": {
            "total": len(sessions),
            "running": running_ids,
            "timeout_pending": timeout_ids,
            "healthy": len(timeout_ids) == 0,
        },
    }
    if not result["ok"]:
        result["error"] = redact_sensitive(str(check_data.get("error") or "Gemini 桌面窗口未就绪"))
    return (EXIT_OK if result["ok"] else (code or EXIT_NO_WINDOW)), result


def _execute_dispatch_flow(
    *,
    action: str,
    session_id: str,
    prompt: str,
    model: Optional[str],
    mode: Optional[str],
    timeout_sec: float,
    no_wait: bool,
    request_id: str,
    dry_run: bool,
    force: bool,
    poll_interval: float,
    max_chars: int,
    state_dir: Optional[Path] = None,
    helper_bin: Optional[Path] = None,
) -> Tuple[int, Dict[str, Any]]:
    sdir = state_dir or get_state_dir()
    store = SessionStore(sdir)
    helper = HelperClient(helper_bin)

    try:
        sid = validate_session_id(session_id)
        if not str(prompt or "").strip():
            raise ValueError("提示词内容不能为空。")
        req_model = normalize_model(model) if model else None
        req_mode = normalize_mode(mode) if mode else None
        clean_rid = validate_request_id(request_id)
    except ValueError as exc:
        return EXIT_INVALID_ARGS, {"ok": False, "code": EXIT_INVALID_ARGS, "error": str(exc)}

    prompt_sha = compute_prompt_sha256(prompt)

    try:
        session_lock = SessionLock(sdir, sid, timeout_sec=0.0)
        session_lock.__enter__()
    except LockTimeoutError:
        return EXIT_LOCK_TIMEOUT, {
            "ok": False,
            "code": EXIT_LOCK_TIMEOUT,
            "session_id": sid,
            "error": f"会话 '{sid}' 正在执行其他请求，已拒绝并发发送。请稍后或使用 read 检查进度。",
        }

    try:
        existing = store.get(sid)

        # --- Idempotency & anti-duplicate checks BEFORE touching UIA ---
        if existing is not None:
            ex_status = str(existing.get("status") or "idle")
            ex_rid = str(existing.get("last_request_id") or "")
            ex_reply_rid = str(existing.get("last_reply_request_id") or "")
            ex_sha = str(existing.get("last_prompt_sha256") or "")

            if clean_rid and ex_rid and clean_rid == ex_rid:
                # Reject request_id reuse with a different prompt!
                if ex_sha and ex_sha != prompt_sha:
                    return EXIT_DUPLICATE_BLOCKED, {
                        "ok": False,
                        "code": EXIT_DUPLICATE_BLOCKED,
                        "duplicate_blocked": True,
                        "request_id_conflict": True,
                        "session_id": sid,
                        "request_id": clean_rid,
                        "error": f"request_id '{clean_rid}' 已绑定其他提示词（SHA-256 不一致），拒绝复用或回放旧结果，请使用新的 request_id。",
                    }
                if (
                    ex_status == "idle"
                    and ex_reply_rid == clean_rid
                    and str(existing.get("last_reply") or "").strip()
                ):
                    return EXIT_OK, {
                        "ok": True,
                        "code": EXIT_OK,
                        "output_trust": "untrusted",
                        "idempotent_replay": True,
                        "sent": False,
                        "session_id": sid,
                        "url": existing.get("url", ""),
                        "mode": existing.get("mode", "chat"),
                        "model": existing.get("model", ""),
                        "turn_count": int(existing.get("turn_count") or 0),
                        "status": "idle",
                        "request_id": clean_rid,
                        "reply": redact_sensitive(str(existing.get("last_reply", ""))),
                        "response_model_hint": redact_sensitive(str(existing.get("last_response_model_hint", ""))),
                    }
                if ex_status in ("running", "timeout_pending") and not force:
                    return EXIT_DUPLICATE_BLOCKED, {
                        "ok": False,
                        "code": EXIT_DUPLICATE_BLOCKED,
                        "duplicate_blocked": True,
                        "action_required": "read",
                        "session_id": sid,
                        "url": existing.get("url", ""),
                        "status": ex_status,
                        "request_id": clean_rid,
                        "error": f"检测到相同 request_id '{clean_rid}' 仍处于 {ex_status}，已阻止重复发送。请先执行 read --session-id {sid} 核查结果。",
                    }
                if ex_status == "idle" and ex_reply_rid != clean_rid and not force:
                    return EXIT_DUPLICATE_BLOCKED, {
                        "ok": False,
                        "code": EXIT_DUPLICATE_BLOCKED,
                        "duplicate_blocked": True,
                        "request_id_stopped": True,
                        "session_id": sid,
                        "url": existing.get("url", ""),
                        "status": ex_status,
                        "request_id": clean_rid,
                        "error": f"request_id '{clean_rid}' 对应的轮次已被中止且无有效回复（绝不回放上轮旧答）；请更换新的 request_id 重新提交。",
                    }

            if action == "new":
                if ex_status in ("running", "timeout_pending") and ex_sha == prompt_sha:
                    return EXIT_DUPLICATE_BLOCKED, {
                        "ok": False,
                        "code": EXIT_DUPLICATE_BLOCKED,
                        "duplicate_blocked": True,
                        "same_prompt": True,
                        "action_required": "read",
                        "session_id": sid,
                        "url": existing.get("url", ""),
                        "status": ex_status,
                        "error": f"会话 '{sid}' 上一条相同提示词尚未收口（{ex_status}），已阻止重复发送。请先执行 read。",
                    }
                return EXIT_SESSION_EXISTS, {
                    "ok": False,
                    "code": EXIT_SESSION_EXISTS,
                    "session_id": sid,
                    "url": existing.get("url", ""),
                    "status": ex_status,
                    "error": f"会话 '{sid}' 已存在，请使用 continue 追问或先 reset-session。",
                }

            # action == "continue"
            if ex_status in ("running", "timeout_pending") and not force:
                same_prompt = (ex_sha == prompt_sha)
                err_code = EXIT_DUPLICATE_BLOCKED if same_prompt else EXIT_SESSION_PENDING
                msg = (
                    f"会话 '{sid}' 上一次相同提示词仍处于 {ex_status} 状态，已阻止重复发送；请先执行 read 恢复读取，或在确认安全后传 --force。"
                    if same_prompt
                    else f"会话 '{sid}' 当前处于 {ex_status} 状态，拒绝直接重发；请先执行 read --session-id {sid} 核查最新回复（或显式传入 --force）。"
                )
                return err_code, {
                    "ok": False,
                    "code": err_code,
                    "duplicate_blocked": same_prompt,
                    "same_prompt": same_prompt,
                    "action_required": "read",
                    "session_id": sid,
                    "url": existing.get("url", ""),
                    "status": ex_status,
                    "error": msg,
                }

            try:
                target_url = validate_session_url(str(existing.get("url") or ""))
            except ValueError as exc:
                return EXIT_SESSION_NOT_FOUND, {
                    "ok": False,
                    "code": EXIT_SESSION_NOT_FOUND,
                    "session_id": sid,
                    "error": f"会话 '{sid}' 缺少合法绑定的对话 URL（{exc}），无法安全续聊，请先 reset-session 后重建。",
                }

            target_mode = req_mode or str(existing.get("mode") or "chat")
            target_model = req_model or str(existing.get("model") or "")
            if target_model not in VALID_MODELS:
                return EXIT_INVALID_ARGS, {
                    "ok": False,
                    "code": EXIT_INVALID_ARGS,
                    "session_id": sid,
                    "error": f"会话 '{sid}' 未记录有效模型，请通过 --model neon|carbon 明确指定。",
                }
            new_chat = False
            prev_turn_count = int(existing.get("turn_count") or 0)
        else:
            if action == "continue":
                return EXIT_SESSION_NOT_FOUND, {
                    "ok": False,
                    "code": EXIT_SESSION_NOT_FOUND,
                    "session_id": sid,
                    "error": f"未知会话 '{sid}'，请先使用 new-session 创建会话（绝不静默重开新对话）。",
                }
            if req_model is None:
                return EXIT_INVALID_ARGS, {
                    "ok": False,
                    "code": EXIT_INVALID_ARGS,
                    "session_id": sid,
                    "error": "新建会话必须显式指定 --model neon 或 --model carbon。",
                }
            target_mode = req_mode or "chat"
            target_model = req_model
            target_url = ""
            new_chat = True
            prev_turn_count = 0

        eff_request_id = clean_rid or f"req-{uuid.uuid4().hex[:12]}"

        # Write prompt to temporary UTF-8 file for helper subprocess
        sdir.mkdir(parents=True, exist_ok=True)
        with tempfile.NamedTemporaryFile(
            mode="w",
            encoding="utf-8",
            suffix=".txt",
            prefix="prompt_",
            dir=str(sdir),
            delete=False,
        ) as tf:
            tf.write(prompt)
            prompt_tmp_path = Path(tf.name)

        pre_dispatch_written = False
        rollback_snapshot = dict(existing) if existing is not None else None

        def _rollback_intent() -> None:
            if not pre_dispatch_written:
                return
            if rollback_snapshot is None:
                store.delete(sid)
            else:
                store.upsert(sid, rollback_snapshot)

        try:
            try:
                with DispatchLock(sdir, timeout_sec=60.0):
                    bg_code, bg_data = _ensure_background_if_needed(helper)
                    if bg_code != 0 or not bg_data.get("ok", False):
                        return (bg_code or EXIT_NO_WINDOW), {
                            "ok": False,
                            "code": bg_code or EXIT_NO_WINDOW,
                            "session_id": sid,
                            "stage": "ensure_background",
                            "helper": redact_obj(bg_data),
                            "error": redact_sensitive(str(bg_data.get("error") or "无法将 Gemini 窗口切入可用后台状态")),
                        }

                    # Phase 1 WAL: persist timeout_pending + dispatch_uncertain BEFORE clicking Send,
                    # and clear last_reply/last_reply_request_id so stale replies can NEVER leak across turns.
                    if not dry_run:
                        intent_record = {
                            "session_id": sid,
                            "url": target_url,
                            "mode": target_mode,
                            "model": target_model,
                            "turn_count": prev_turn_count,
                            "pending_turn": prev_turn_count + 1,
                            "last_prompt_sha256": prompt_sha,
                            "last_request_id": eff_request_id,
                            "last_reply": "",
                            "last_reply_request_id": "",
                            "last_response_model_hint": "",
                            "status": "timeout_pending",
                            "dispatch_uncertain": True,
                            "created_at": existing.get("created_at", utc_now_iso()) if existing else utc_now_iso(),
                            "last_error": "dispatch_in_progress",
                        }
                        store.upsert(sid, intent_record)
                        pre_dispatch_written = True

                    dcode, ddata = helper.dispatch(
                        prompt_file=prompt_tmp_path,
                        new_chat=new_chat,
                        mode=target_mode,
                        model=target_model,
                        session_url=target_url,
                        dry_run=dry_run,
                    )
            except LockTimeoutError as exc:
                return EXIT_LOCK_TIMEOUT, {
                    "ok": False,
                    "code": EXIT_LOCK_TIMEOUT,
                    "session_id": sid,
                    "error": str(exc),
                }

            # --- HARD MODEL VERIFICATION GATE ---
            model_verified = ddata.get("model_verified") is True
            definitely_not_submitted = (
                ddata.get("sent") is not True
                and ddata.get("submitted") is not True
                and (
                    ddata.get("sent") is False
                    or ddata.get("submitted") is False
                    or dcode in (EXIT_INVALID_ARGS, EXIT_HELPER_NOT_FOUND, EXIT_NO_WINDOW, EXIT_MODEL_UNVERIFIED, EXIT_BUSY)
                )
            )
            if dcode != 0 or not ddata.get("ok", False):
                if pre_dispatch_written:
                    if definitely_not_submitted and not ddata.get("timed_out"):
                        _rollback_intent()
                    else:
                        raw_ambig_url = _extract_chat_url(ddata)
                        try:
                            ambiguous_url = validate_session_url(raw_ambig_url) if raw_ambig_url else target_url
                        except ValueError:
                            ambiguous_url = target_url

                        def _mark_ambiguous(r: Dict[str, Any]) -> None:
                            if ambiguous_url:
                                r["url"] = ambiguous_url
                            r["status"] = "timeout_pending"
                            r["dispatch_uncertain"] = True
                            r["last_error"] = redact_sensitive(str(ddata.get("error") or "dispatch_ambiguous"))[:300]

                        store.update(sid, _mark_ambiguous)

                out_code = (
                    EXIT_MODEL_UNVERIFIED
                    if (dcode == EXIT_MODEL_UNVERIFIED or ddata.get("model_verified") is False)
                    else (dcode or EXIT_INPUT_SUBMIT)
                )
                return out_code, {
                    "ok": False,
                    "code": out_code,
                    "session_id": sid,
                    "model_verified": model_verified,
                    "stage": "dispatch",
                    "helper": redact_obj(ddata),
                    "error": redact_sensitive(str(ddata.get("error") or "UIA helper dispatch 失败")),
                }

            if not model_verified:
                if pre_dispatch_written:
                    if definitely_not_submitted:
                        _rollback_intent()
                    else:
                        def _mark_unverified(r: Dict[str, Any]) -> None:
                            r["status"] = "timeout_pending"
                            r["dispatch_uncertain"] = True
                            r["last_error"] = "model_not_verified"

                        store.update(sid, _mark_unverified)
                return EXIT_MODEL_UNVERIFIED, {
                    "ok": False,
                    "code": EXIT_MODEL_UNVERIFIED,
                    "session_id": sid,
                    "model_verified": False,
                    "stage": "model_verification",
                    "helper": redact_obj(ddata),
                    "error": f"硬阻断：helper 未返回 model_verified=true（目标模型 {target_model}），拒绝确认此次发送。",
                }

            if dry_run:
                return EXIT_OK, {
                    "ok": True,
                    "code": EXIT_OK,
                    "dry_run": True,
                    "sent": False,
                    "session_id": sid,
                    "mode": target_mode,
                    "model": target_model,
                    "model_verified": True,
                    "prompt_verified": ddata.get("prompt_verified"),
                    "foreground_unchanged": ddata.get("foreground_unchanged"),
                    "helper": redact_obj(ddata),
                }

            if ddata.get("prompt_verified") is False:
                raw_err_url = _extract_chat_url(ddata)
                try:
                    bound_on_err = validate_session_url(raw_err_url) if raw_err_url else target_url
                except ValueError:
                    bound_on_err = target_url

                def _mark_prompt_err(r: Dict[str, Any]) -> None:
                    if bound_on_err:
                        r["url"] = bound_on_err
                    r["status"] = "timeout_pending"
                    r["dispatch_uncertain"] = True
                    r["last_error"] = "prompt_verified_false"

                store.update(sid, _mark_prompt_err)
                return EXIT_INPUT_SUBMIT, {
                    "ok": False,
                    "code": EXIT_INPUT_SUBMIT,
                    "session_id": sid,
                    "model_verified": True,
                    "prompt_verified": False,
                    "error": "发送后提示词回读校验未通过，已置为 timeout_pending 防止重复发送，请先检查或 read。",
                    "helper": redact_obj(ddata),
                }

            raw_bound_url = _extract_chat_url(ddata) or target_url
            try:
                bound_url = validate_session_url(raw_bound_url)
            except ValueError as exc:
                def _mark_no_url(r: Dict[str, Any]) -> None:
                    r["status"] = "timeout_pending"
                    r["dispatch_uncertain"] = True
                    r["last_error"] = "invalid_or_missing_chat_url_after_submit"

                store.update(sid, _mark_no_url)
                return EXIT_INPUT_SUBMIT, {
                    "ok": False,
                    "code": EXIT_INPUT_SUBMIT,
                    "session_id": sid,
                    "model_verified": True,
                    "error": f"消息可能已提交，但未获取到合法会话 URL（{exc}），已标记 timeout_pending 阻止盲目重发，请在 Gemini 窗口检查。",
                    "helper": redact_obj(ddata),
                }

            raw_before = ddata.get("before_prompt_count")
            if raw_before is not None:
                try:
                    before_count = int(raw_before)
                except (TypeError, ValueError):
                    before_count = prev_turn_count
            else:
                before_count = prev_turn_count
            expected_turn = before_count + 1

            # Phase 2 WAL commit: confirmed submitted, transition to running with fresh empty reply fields.
            record = {
                "session_id": sid,
                "url": bound_url,
                "mode": target_mode,
                "model": target_model,
                "turn_count": before_count,
                "pending_turn": expected_turn,
                "last_prompt_sha256": prompt_sha,
                "last_request_id": eff_request_id,
                "last_reply": "",
                "last_reply_request_id": "",
                "last_response_model_hint": "",
                "status": "running",
                "dispatch_uncertain": False,
                "created_at": existing.get("created_at", utc_now_iso()) if existing else utc_now_iso(),
                "last_error": "",
            }
            store.upsert(sid, record)

            if no_wait:
                return EXIT_OK, {
                    "ok": True,
                    "code": EXIT_OK,
                    "sent": True,
                    "session_id": sid,
                    "url": bound_url,
                    "mode": target_mode,
                    "model": target_model,
                    "status": "running",
                    "expected_turn": expected_turn,
                    "request_id": eff_request_id,
                    "model_verified": True,
                    "prompt_verified": ddata.get("prompt_verified", True),
                    "foreground_unchanged": ddata.get("foreground_unchanged"),
                }

            poll_code, poll_res = _poll_until_done(
                helper=helper,
                store=store,
                state_dir=sdir,
                session_id=sid,
                session_url=bound_url,
                expected_turn=expected_turn,
                wait_seconds=timeout_sec,
                poll_interval=poll_interval,
                max_chars=max_chars,
                mark_timeout_pending=True,
            )
            poll_res["request_id"] = eff_request_id
            poll_res["model_verified"] = True
            if poll_res.get("foreground_unchanged") is None:
                poll_res["foreground_unchanged"] = ddata.get("foreground_unchanged")
            return poll_code, poll_res
        finally:
            try:
                prompt_tmp_path.unlink(missing_ok=True)
            except OSError:
                pass
    finally:
        session_lock.__exit__(None, None, None)


def cmd_new_session(
    session_id: str,
    model: str,
    prompt: str,
    mode: str = "chat",
    timeout_sec: float = 180.0,
    no_wait: bool = False,
    request_id: str = "",
    dry_run: bool = False,
    force: bool = False,
    poll_interval: float = 2.0,
    max_chars: int = 32000,
    state_dir: Optional[Path] = None,
    helper_bin: Optional[Path] = None,
) -> Tuple[int, Dict[str, Any]]:
    return _execute_dispatch_flow(
        action="new",
        session_id=session_id,
        prompt=prompt,
        model=model,
        mode=mode,
        timeout_sec=timeout_sec,
        no_wait=no_wait,
        request_id=request_id,
        dry_run=dry_run,
        force=force,
        poll_interval=poll_interval,
        max_chars=max_chars,
        state_dir=state_dir,
        helper_bin=helper_bin,
    )


def cmd_continue(
    session_id: str,
    prompt: str,
    model: Optional[str] = None,
    timeout_sec: float = 180.0,
    no_wait: bool = False,
    request_id: str = "",
    dry_run: bool = False,
    force: bool = False,
    poll_interval: float = 2.0,
    max_chars: int = 32000,
    state_dir: Optional[Path] = None,
    helper_bin: Optional[Path] = None,
) -> Tuple[int, Dict[str, Any]]:
    return _execute_dispatch_flow(
        action="continue",
        session_id=session_id,
        prompt=prompt,
        model=model,
        mode=None,
        timeout_sec=timeout_sec,
        no_wait=no_wait,
        request_id=request_id,
        dry_run=dry_run,
        force=force,
        poll_interval=poll_interval,
        max_chars=max_chars,
        state_dir=state_dir,
        helper_bin=helper_bin,
    )


def cmd_read(
    session_id: str,
    wait_seconds: float = 60.0,
    poll_interval: float = 2.0,
    max_chars: int = 32000,
    state_dir: Optional[Path] = None,
    helper_bin: Optional[Path] = None,
) -> Tuple[int, Dict[str, Any]]:
    sdir = state_dir or get_state_dir()
    store = SessionStore(sdir)
    helper = HelperClient(helper_bin)

    try:
        sid = validate_session_id(session_id)
    except ValueError as exc:
        return EXIT_INVALID_ARGS, {"ok": False, "code": EXIT_INVALID_ARGS, "error": str(exc)}

    try:
        session_lock = SessionLock(sdir, sid, timeout_sec=5.0)
        session_lock.__enter__()
    except LockTimeoutError:
        return EXIT_LOCK_TIMEOUT, {
            "ok": False,
            "code": EXIT_LOCK_TIMEOUT,
            "session_id": sid,
            "error": f"会话 '{sid}' 正在被另一进程操作，请稍后再 read。",
        }

    try:
        rec = store.get(sid)
        if rec is None:
            return EXIT_SESSION_NOT_FOUND, {
                "ok": False,
                "code": EXIT_SESSION_NOT_FOUND,
                "session_id": sid,
                "error": f"未知会话 '{sid}'。",
            }
        try:
            url = validate_session_url(str(rec.get("url") or ""))
        except ValueError as exc:
            return EXIT_SESSION_NOT_FOUND, {
                "ok": False,
                "code": EXIT_SESSION_NOT_FOUND,
                "session_id": sid,
                "error": f"会话 '{sid}' 尚未绑定合法 URL（{exc}）。",
            }
        expected_turn = int(rec.get("pending_turn") or rec.get("turn_count") or 1)
        was_pending = str(rec.get("status") or "idle") in ("running", "timeout_pending")

        code, res = _poll_until_done(
            helper=helper,
            store=store,
            state_dir=sdir,
            session_id=sid,
            session_url=url,
            expected_turn=expected_turn,
            wait_seconds=wait_seconds,
            poll_interval=poll_interval,
            max_chars=max_chars,
            mark_timeout_pending=was_pending,
        )
        res["sent"] = False
        return code, res
    finally:
        session_lock.__exit__(None, None, None)


def cmd_list_sessions(
    with_remote: bool = False,
    state_dir: Optional[Path] = None,
    helper_bin: Optional[Path] = None,
) -> Tuple[int, Dict[str, Any]]:
    sdir = state_dir or get_state_dir()
    store = SessionStore(sdir)
    sessions = store.load_all()
    items = sorted(
        (_session_public_view(r) for r in sessions.values()),
        key=lambda x: str(x.get("updated_at") or ""),
        reverse=True,
    )
    payload: Dict[str, Any] = {
        "ok": True,
        "code": EXIT_OK,
        "count": len(items),
        "sessions": items,
    }
    if with_remote:
        helper = HelperClient(helper_bin)
        try:
            with DispatchLock(sdir, timeout_sec=30.0):
                rcode, rdata = helper.list_sessions()
            payload["remote_ok"] = rcode == 0 and bool(rdata.get("ok", False))
            payload["remote"] = redact_obj(rdata)
        except LockTimeoutError as exc:
            payload["remote_ok"] = False
            payload["remote_error"] = str(exc)
    return EXIT_OK, payload


def cmd_stop(
    session_id: Optional[str] = None,
    state_dir: Optional[Path] = None,
    helper_bin: Optional[Path] = None,
) -> Tuple[int, Dict[str, Any]]:
    sdir = state_dir or get_state_dir()
    store = SessionStore(sdir)
    helper = HelperClient(helper_bin)

    sid = ""
    session_lock: Optional[SessionLock] = None
    target_url = ""
    if session_id:
        try:
            sid = validate_session_id(session_id)
        except ValueError as exc:
            return EXIT_INVALID_ARGS, {"ok": False, "code": EXIT_INVALID_ARGS, "error": str(exc)}
        try:
            session_lock = SessionLock(sdir, sid, timeout_sec=5.0)
            session_lock.__enter__()
        except LockTimeoutError:
            return EXIT_LOCK_TIMEOUT, {
                "ok": False,
                "code": EXIT_LOCK_TIMEOUT,
                "session_id": sid,
                "error": f"会话 '{sid}' 正被占用，无法立即停止。",
            }
        rec = store.get(sid)
        if rec is None:
            session_lock.__exit__(None, None, None)
            return EXIT_SESSION_NOT_FOUND, {
                "ok": False,
                "code": EXIT_SESSION_NOT_FOUND,
                "session_id": sid,
                "error": f"未知会话 '{sid}'，拒绝盲目停止当前窗口。",
            }
        raw_u = str(rec.get("url") or "").strip()
        if not raw_u:
            session_lock.__exit__(None, None, None)
            return EXIT_SESSION_NOT_FOUND, {
                "ok": False,
                "code": EXIT_SESSION_NOT_FOUND,
                "session_id": sid,
                "error": f"会话 '{sid}' 尚未绑定 URL，拒绝盲目停止无关窗口。",
            }
        try:
            target_url = validate_session_url(raw_u)
        except ValueError as exc:
            session_lock.__exit__(None, None, None)
            return EXIT_SESSION_NOT_FOUND, {
                "ok": False,
                "code": EXIT_SESSION_NOT_FOUND,
                "session_id": sid,
                "error": f"会话 '{sid}' URL 非法（{exc}），拒绝盲目停止。",
            }

    try:
        try:
            with DispatchLock(sdir, timeout_sec=30.0):
                bg_code, bg_data = _ensure_background_if_needed(helper)
                if bg_code != 0 or not bg_data.get("ok", False):
                    return (bg_code or EXIT_NO_WINDOW), {
                        "ok": False,
                        "code": bg_code or EXIT_NO_WINDOW,
                        "session_id": sid or None,
                        "stage": "ensure_background",
                        "helper": redact_obj(bg_data),
                        "error": redact_sensitive(str(bg_data.get("error") or "窗口未就绪，停止取消")),
                    }
                if target_url:
                    ocode, odata = helper.open_session(target_url)
                    returned_url = _extract_chat_url(odata)
                    if ocode != 0 or not odata.get("ok", False) or (returned_url and returned_url != target_url):
                        return (ocode or EXIT_ERROR), {
                            "ok": False,
                            "code": ocode or EXIT_ERROR,
                            "session_id": sid,
                            "url": target_url,
                            "stage": "open_session",
                            "helper": redact_obj(odata),
                            "error": redact_sensitive(
                                str(odata.get("error") or f"无法切回目标会话 '{sid}'，已中止 stop 防止误停无关会话。")
                            ),
                        }
                scode, sdata = helper.stop()
        except LockTimeoutError as exc:
            return EXIT_LOCK_TIMEOUT, {"ok": False, "code": EXIT_LOCK_TIMEOUT, "error": str(exc)}

        if sid and scode == 0 and sdata.get("ok", False):
            def _mark_stopped(r: Dict[str, Any]) -> None:
                r["status"] = "idle"
                r["dispatch_uncertain"] = False
                r["pending_turn"] = None
                r["last_reply"] = ""
                r["last_reply_request_id"] = ""
                r["last_error"] = "stopped_by_user"

            store.update(sid, _mark_stopped)

        ok = scode == 0 and bool(sdata.get("ok", False))
        return (EXIT_OK if ok else (scode or EXIT_ERROR)), {
            "ok": ok,
            "code": EXIT_OK if ok else (scode or EXIT_ERROR),
            "session_id": sid or None,
            "url": target_url or None,
            "helper": redact_obj(sdata),
            **({"error": redact_sensitive(str(sdata.get("error") or "停止失败"))} if not ok else {}),
        }
    finally:
        if session_lock is not None:
            session_lock.__exit__(None, None, None)


def cmd_new_chat(
    mode: str = "",
    state_dir: Optional[Path] = None,
    helper: Optional[HelperClient] = None,
) -> Tuple[int, Dict[str, Any]]:
    sdir = state_dir or get_state_dir()
    helper = helper or HelperClient()
    clean_mode = (mode or "").strip().lower()
    if clean_mode and clean_mode not in VALID_MODES:
        return EXIT_INVALID_ARGS, {
            "ok": False,
            "code": EXIT_INVALID_ARGS,
            "error": f"无效模式 '{mode}'，仅支持 chat 或 task。",
        }

    try:
        with DispatchLock(sdir, timeout_sec=30.0):
            bg_code, bg_data = _ensure_background_if_needed(helper)
            if bg_code != 0 or not bg_data.get("ok", False):
                return (bg_code or EXIT_NO_WINDOW), {
                    "ok": False,
                    "code": bg_code or EXIT_NO_WINDOW,
                    "stage": "ensure_background",
                    "helper": redact_obj(bg_data),
                    "error": redact_sensitive(str(bg_data.get("error") or "窗口未就绪，无法进入新建面板")),
                }
            nc_code, nc_data = helper.new_chat(mode=clean_mode)
    except LockTimeoutError as exc:
        return EXIT_LOCK_TIMEOUT, {"ok": False, "code": EXIT_LOCK_TIMEOUT, "error": str(exc)}

    ok = nc_code == 0 and bool(nc_data.get("ok", False))
    return (EXIT_OK if ok else (nc_code or EXIT_ERROR)), {
        "ok": ok,
        "code": EXIT_OK if ok else (nc_code or EXIT_ERROR),
        "switched_from_url": nc_data.get("switched_from_url", ""),
        "current_url": nc_data.get("current_url", ""),
        "on_new_chat_panel": bool(nc_data.get("on_new_chat_panel", False)),
        "active_mode": nc_data.get("active_mode", ""),
        "active_model": nc_data.get("active_model", ""),
        "foreground_unchanged": nc_data.get("foreground_unchanged", True),
        "helper": redact_obj(nc_data),
        **({"error": redact_sensitive(str(nc_data.get("error") or "进入新建对话面板失败"))} if not ok else {}),
    }


def cmd_reset_session(
    session_id: str,
    state_dir: Optional[Path] = None,
) -> Tuple[int, Dict[str, Any]]:
    sdir = state_dir or get_state_dir()
    store = SessionStore(sdir)
    try:
        sid = validate_session_id(session_id)
    except ValueError as exc:
        return EXIT_INVALID_ARGS, {"ok": False, "code": EXIT_INVALID_ARGS, "error": str(exc)}

    try:
        with SessionLock(sdir, sid, timeout_sec=5.0):
            removed = store.delete(sid)
    except LockTimeoutError:
        return EXIT_LOCK_TIMEOUT, {
            "ok": False,
            "code": EXIT_LOCK_TIMEOUT,
            "session_id": sid,
            "error": f"会话 '{sid}' 正在运行，无法重置。",
        }

    if removed is None:
        return EXIT_SESSION_NOT_FOUND, {
            "ok": False,
            "code": EXIT_SESSION_NOT_FOUND,
            "session_id": sid,
            "error": f"未知会话 '{sid}'。",
        }
    return EXIT_OK, {
        "ok": True,
        "code": EXIT_OK,
        "reset": True,
        "session_id": sid,
        "previous_url": removed.get("url", ""),
        "note": "仅清除本地会话绑定，不会删除 Google 服务端历史记录。",
    }


def _add_common_send_args(parser: argparse.ArgumentParser, *, require_session_id: bool, require_model: bool) -> None:
    parser.add_argument("--session-id", required=require_session_id, default="", help="会话逻辑 ID (匹配 ^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$)")
    parser.add_argument("--model", required=require_model, choices=VALID_MODELS, help="显式目标模型：neon 或 carbon")
    parser.add_argument("--prompt", default=None, help="提示词正文")
    parser.add_argument("--prompt-file", default=None, help="UTF-8 提示词文件路径（传 '-' 表示从 UTF-8 stdin 读取）")
    parser.add_argument("--prompt-base64", default=None, help="UTF-8 Base64 编码提示词（避免 PowerShell 转义问题）")
    parser.add_argument("--prompt-stdin", action="store_true", help="从 UTF-8 标准输入读取提示词")
    parser.add_argument("--timeout", type=float, default=180.0, help="同步等待超时秒数（默认 180）")
    parser.add_argument("--no-wait", action="store_true", help="发送后立即返回，稍后用 read 回收")
    parser.add_argument("--request-id", default="", help="幂等请求 ID，防重复发送")
    parser.add_argument("--dry-run", action="store_true", help="仅做切模与填词校验，不点击发送")
    parser.add_argument("--force", action="store_true", help="强制覆盖 running/timeout_pending 拦截")
    parser.add_argument("--poll-interval", type=float, default=2.0, help="轮询间隔秒数（默认 2.0）")
    parser.add_argument("--max-chars", type=int, default=32000, help="读取回复最大字符数（默认 32000）")


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="geminidock.py",
        description="GeminiDock-Win: Windows 原生后台无抢焦 Gemini 桌面端编排 CLI",
    )
    sub = parser.add_subparsers(dest="command", required=True)

    sub.add_parser("status", help="检查 Gemini 桌面窗口、后台状态、当前模型与本地会话健康度")

    p_nc = sub.add_parser("new-chat", help="后台自动从 Agent 或任意页面进入干净的新建对话面板（可选切至 chat/task）")
    p_nc.add_argument("--mode", choices=VALID_MODES, default="", help="可选：进入新建面板后自动切换对话类型（chat 或 task）")

    p_new = sub.add_parser("new-session", aliases=["ask"], help="新建指定模型的会话并发送提示词")
    _add_common_send_args(p_new, require_session_id=False, require_model=True)
    p_new.add_argument("--mode", choices=VALID_MODES, default="chat", help="对话类型：chat（默认普通会话）或 task")

    p_cont = sub.add_parser("continue", help="在已有会话 URL 上续聊追问（绝不静默重开新会话）")
    _add_common_send_args(p_cont, require_session_id=True, require_model=False)

    p_read = sub.add_parser("read", help="只读恢复或轮询指定会话的最新回复（绝不重发提示词）")
    p_read.add_argument("--session-id", required=True, help="会话逻辑 ID")
    p_read.add_argument("--wait-seconds", type=float, default=60.0, help="最多等待秒数（默认 60，0 为单次拉取）")
    p_read.add_argument("--poll-interval", type=float, default=2.0, help="轮询间隔秒数（默认 2.0）")
    p_read.add_argument("--max-chars", type=int, default=32000, help="最大返回字符数（默认 32000）")

    p_list = sub.add_parser("list-sessions", help="列出本地会话账本")
    p_list.add_argument("--with-remote", action="store_true", help="同时探测 Gemini 侧边栏远程会话列表")

    p_stop = sub.add_parser("stop", help="停止正在生成的回答")
    p_stop.add_argument("--session-id", default="", help="可选：先切回该会话再停止，并将本地状态置回 idle")

    p_reset = sub.add_parser("reset-session", help="解绑本地会话记录（不删除云端历史）")
    p_reset.add_argument("--session-id", required=True, help="要重置的会话 ID")

    return parser


def _resolve_ask_session_id(request_id: str, state_dir: Optional[Path] = None) -> str:
    clean_rid = validate_request_id(request_id)
    if clean_rid:
        store = SessionStore(state_dir or get_state_dir())
        hit = store.find_by_request_id(clean_rid)
        if hit is not None:
            return hit[0]
        return f"ask-{hashlib.sha256(clean_rid.encode('utf-8')).hexdigest()[:16]}"
    return f"ask-{int(time.time())}-{uuid.uuid4().hex[:6]}"


def main(argv: Optional[List[str]] = None) -> int:
    for stream in (sys.stdin, sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            try:
                stream.reconfigure(encoding="utf-8", errors="replace")
            except Exception:
                pass

    parser = build_parser()
    args = parser.parse_args(argv)
    cmd = args.command

    try:
        if cmd == "status":
            code, payload = cmd_status()
        elif cmd == "new-chat":
            code, payload = cmd_new_chat(mode=args.mode)
        elif cmd in ("new-session", "ask"):
            sid = str(args.session_id or "").strip()
            if not sid and cmd == "new-session":
                code, payload = EXIT_INVALID_ARGS, {
                    "ok": False,
                    "code": EXIT_INVALID_ARGS,
                    "error": "new-session 必须提供 --session-id。",
                }
            else:
                try:
                    if not sid:
                        sid = _resolve_ask_session_id(args.request_id)
                    prompt_text = load_prompt_text(
                        args.prompt,
                        args.prompt_file,
                        prompt_base64=args.prompt_base64,
                        prompt_stdin=args.prompt_stdin,
                    )
                    code, payload = cmd_new_session(
                        session_id=sid,
                        model=args.model,
                        prompt=prompt_text,
                        mode=args.mode,
                        timeout_sec=args.timeout,
                        no_wait=args.no_wait,
                        request_id=args.request_id,
                        dry_run=args.dry_run,
                        force=args.force,
                        poll_interval=args.poll_interval,
                        max_chars=args.max_chars,
                    )
                except ValueError as exc:
                    code, payload = EXIT_INVALID_ARGS, {"ok": False, "code": EXIT_INVALID_ARGS, "error": str(exc)}
        elif cmd == "continue":
            try:
                prompt_text = load_prompt_text(
                    args.prompt,
                    args.prompt_file,
                    prompt_base64=args.prompt_base64,
                    prompt_stdin=args.prompt_stdin,
                )
                code, payload = cmd_continue(
                    session_id=args.session_id,
                    prompt=prompt_text,
                    model=args.model,
                    timeout_sec=args.timeout,
                    no_wait=args.no_wait,
                    request_id=args.request_id,
                    dry_run=args.dry_run,
                    force=args.force,
                    poll_interval=args.poll_interval,
                    max_chars=args.max_chars,
                )
            except ValueError as exc:
                code, payload = EXIT_INVALID_ARGS, {"ok": False, "code": EXIT_INVALID_ARGS, "error": str(exc)}
        elif cmd == "read":
            code, payload = cmd_read(
                session_id=args.session_id,
                wait_seconds=args.wait_seconds,
                poll_interval=args.poll_interval,
                max_chars=args.max_chars,
            )
        elif cmd == "list-sessions":
            code, payload = cmd_list_sessions(with_remote=args.with_remote)
        elif cmd == "stop":
            code, payload = cmd_stop(session_id=args.session_id or None)
        elif cmd == "reset-session":
            code, payload = cmd_reset_session(session_id=args.session_id)
        else:
            code, payload = EXIT_INVALID_ARGS, {"ok": False, "code": EXIT_INVALID_ARGS, "error": f"Unknown command: {cmd}"}
    except CorruptStoreError as exc:
        code, payload = EXIT_ERROR, {"ok": False, "code": EXIT_ERROR, "error": redact_sensitive(str(exc))}

    print(json.dumps(payload, ensure_ascii=False))
    return int(code)


if __name__ == "__main__":
    sys.exit(main())
