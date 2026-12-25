#!/usr/bin/env python3
"""Comprehensive offline unit & adversarial mock-subprocess tests for GeminiDock-Win (never touches real Gemini.exe)."""

from __future__ import annotations

import base64
import io
import json
import os
import subprocess
import sys
import tempfile
import textwrap
import threading
import time
import unittest
from pathlib import Path
from typing import Any, Dict, List

TESTS_DIR = Path(__file__).resolve().parent
PROJECT_ROOT = TESTS_DIR.parent
SRC_DIR = PROJECT_ROOT / "src"
sys.path.insert(0, str(SRC_DIR))

import geminidock as gd  # noqa: E402
import mcp_server  # noqa: E402


def _make_mock_helper(script_dir: Path, state_file: Path, extra_behavior: str = "") -> Path:
    """Create a stateful mock gemini-uia-helper.py subprocess for offline testing."""
    helper_path = script_dir / "mock_uia_helper.py"
    code = textwrap.dedent(
        f"""
        import json, sys, time
        from pathlib import Path

        STATE_FILE = Path({str(state_file)!r})

        def load_state():
            defaults = {{
                "calls": [],
                "dispatch_count": 0,
                "poll_count": 0,
                "stop_count": 0,
                "chat_counter": 0,
                "chats": {{}},
                "model_verified": True,
                "prompt_verified": True,
                "omit_chat_url": False,
                "bad_chat_url": "",
                "fail_pre_send_14": False,
                "fail_post_send_14": False,
                "open_session_ok": True,
                "poll_busy_until": 0,
                "poll_delay_sec": 0.0,
                "dispatch_delay_sec": 0.0,
                "check_ok": True,
                "active_model": "Carbon",
                "active_mode": "chat",
                "response_model_hint": "Neon",
                "inject_secret_in_reply": "",
                "inject_secret_in_check": "",
                "pid_file": "",
            }}
            if STATE_FILE.exists():
                saved = json.loads(STATE_FILE.read_text(encoding="utf-8"))
                defaults.update(saved)
            return defaults

        def save_state(st):
            STATE_FILE.parent.mkdir(parents=True, exist_ok=True)
            tmp = STATE_FILE.with_suffix(".tmp")
            tmp.write_text(json.dumps(st, ensure_ascii=False), encoding="utf-8")
            tmp.replace(STATE_FILE)

        def parse_opts(argv):
            opts = {{}}
            i = 0
            while i < len(argv):
                a = argv[i]
                if a.startswith("--"):
                    k = a[2:]
                    if i + 1 < len(argv) and not argv[i + 1].startswith("--"):
                        opts[k] = argv[i + 1]
                        i += 2
                    else:
                        opts[k] = "true"
                        i += 1
                else:
                    i += 1
            return opts

        cmd = sys.argv[1] if len(sys.argv) > 1 else ""
        opts = parse_opts(sys.argv[2:])
        st = load_state()
        if st.get("pid_file") and cmd == "dispatch":
            Path(st["pid_file"]).write_text(str(os.getpid()) if "os" in globals() else str(__import__("os").getpid()), encoding="utf-8")
        st["calls"].append({{"cmd": cmd, "opts": opts}})
        save_state(st)

        {extra_behavior}

        if cmd == "check":
            if not st.get("check_ok", True):
                print(json.dumps({{"ok": False, "code": 11, "error": "Gemini window not found"}}))
                sys.exit(11)
            extra = {{}}
            if st.get("inject_secret_in_check"):
                extra["diag"] = st["inject_secret_in_check"]
            print(json.dumps({{
                "ok": True,
                "pid": 12345,
                "hwnd": 67890,
                "minimized": False,
                "cloaked": 0,
                "in_other_virtual_desktop": False,
                "desktop_mode": "background_bottom",
                "current_url": "",
                "active_mode": st.get("active_mode", "chat"),
                "active_model": st.get("active_model", "Carbon"),
                "busy": False,
                "has_draft": False,
                "editor_found": True,
                "foreground_unchanged": True,
                **extra,
            }}, ensure_ascii=False))
            sys.exit(0)

        if cmd == "ensure-background":
            print(json.dumps({{"ok": True, "desktop_mode": "background_bottom", "foreground_unchanged": True}}))
            sys.exit(0)

        if cmd == "new-chat":
            req_mode = opts.get("mode", "") or "chat"
            print(json.dumps({{
                "ok": True,
                "switched_from_url": "https://gemini.google.com/agent",
                "current_url": "https://gemini.google.com/app",
                "on_new_chat_panel": True,
                "in_agent_panel": False,
                "active_mode": req_mode,
                "mode_detail": "switched_on",
                "active_model": st.get("active_model", "Carbon"),
                "mode_picker_text": f"打开模式选择器，当前模式为“{{st.get('active_model', 'Carbon')}}”",
                "foreground_unchanged": True,
            }}, ensure_ascii=False))
            sys.exit(0)

        if cmd == "dispatch":
            delay = float(st.get("dispatch_delay_sec") or 0.0)
            if delay > 0:
                time.sleep(delay)
            st = load_state()
            prompt_text = Path(opts["prompt-file"]).read_text(encoding="utf-8")
            new_chat = opts.get("new-chat", "true").lower() == "true"
            dry_run = opts.get("dry-run", "false").lower() == "true"
            model = opts.get("model", "")
            mode = opts.get("mode", "chat")
            req_url = opts.get("session-url", "")

            if st.get("model_verified") is False:
                print(json.dumps({{
                    "ok": False,
                    "code": 12,
                    "sent": False,
                    "model_verified": False,
                    "error": f"model mismatch: wanted {{model}}",
                    "foreground_unchanged": True,
                }}, ensure_ascii=False))
                sys.exit(12)

            if st.get("model_verified") == "omit":
                print(json.dumps({{
                    "ok": True,
                    "sent": False,
                    "before_prompt_count": 0,
                    "foreground_unchanged": True,
                }}, ensure_ascii=False))
                sys.exit(0)

            if st.get("fail_pre_send_14"):
                print(json.dumps({{
                    "ok": False,
                    "code": 14,
                    "sent": False,
                    "error": "has unsent draft",
                    "foreground_unchanged": True,
                }}, ensure_ascii=False))
                sys.exit(14)

            if st.get("fail_post_send_14"):
                print(json.dumps({{
                    "ok": False,
                    "code": 14,
                    "sent": True,
                    "submitted": False,
                    "chat_url": "https://gemini.google.com/app/postsend14",
                    "error": "timed out waiting for user bubble",
                    "foreground_unchanged": True,
                }}, ensure_ascii=False))
                sys.exit(14)

            if dry_run:
                print(json.dumps({{
                    "ok": True,
                    "dry_run": True,
                    "model_verified": True,
                    "prompt_verified": True,
                    "active_model": model.capitalize(),
                    "active_mode": mode,
                    "foreground_unchanged": True,
                }}, ensure_ascii=False))
                sys.exit(0)

            st["dispatch_count"] = int(st.get("dispatch_count", 0)) + 1
            if new_chat:
                st["chat_counter"] = int(st.get("chat_counter", 0)) + 1
                url = f"https://gemini.google.com/app/mockchat{{st['chat_counter']:03d}}"
                before = 0
                st["chats"][url] = {{"turns": [], "model": model, "mode": mode}}
            else:
                url = req_url
                chat = st["chats"].setdefault(url, {{"turns": [], "model": model, "mode": mode}})
                before = len(chat["turns"])
                chat["model"] = model

            turn_idx = before + 1
            reply_text = f"[{{model.upper()}}/{{mode}}] turn={{turn_idx}} reply_to={{prompt_text.strip()}}"
            if st.get("inject_secret_in_reply"):
                reply_text += " " + st["inject_secret_in_reply"]
            st["chats"][url]["turns"].append({{"prompt": prompt_text.strip(), "reply": reply_text, "model": model}})
            save_state(st)

            out_url = "" if st.get("omit_chat_url") else (st.get("bad_chat_url") or url)
            print(json.dumps({{
                "ok": True,
                "submitted": True,
                "sent": True,
                "chat_url": out_url,
                "session_url": out_url,
                "before_prompt_count": before,
                "observed_turn": turn_idx,
                "mode": mode,
                "model_verified": True,
                "prompt_verified": bool(st.get("prompt_verified", True)),
                "foreground_unchanged": True,
                "active_model": model.capitalize(),
            }}, ensure_ascii=False))
            sys.exit(0)

        if cmd == "poll":
            delay = float(st.get("poll_delay_sec") or 0.0)
            if delay > 0:
                time.sleep(delay)
            st = load_state()
            st["poll_count"] = int(st.get("poll_count", 0)) + 1
            url = opts.get("session-url", "")
            expected_turn = int(opts.get("expected-turn", "1"))
            busy_until = int(st.get("poll_busy_until", 0))
            save_state(st)

            if st["poll_count"] <= busy_until:
                print(json.dumps({{
                    "ok": True,
                    "busy": True,
                    "completed": False,
                    "chat_url": url,
                    "prompt_count": expected_turn,
                    "reply": "",
                    "foreground_unchanged": True,
                }}, ensure_ascii=False))
                sys.exit(0)

            chat = st["chats"].get(url)
            if not chat or len(chat["turns"]) < expected_turn:
                print(json.dumps({{
                    "ok": True,
                    "busy": True,
                    "completed": False,
                    "chat_url": url,
                    "prompt_count": len(chat["turns"]) if chat else 0,
                    "reply": "",
                    "foreground_unchanged": True,
                }}, ensure_ascii=False))
                sys.exit(0)

            turn_data = chat["turns"][expected_turn - 1]
            print(json.dumps({{
                "ok": True,
                "busy": False,
                "completed": True,
                "done": True,
                "current_url": url,
                "session_url": url,
                "chat_url": url,
                "expected_turn": expected_turn,
                "prompt_count": len(chat["turns"]),
                "turn_count": len(chat["turns"]),
                "observed_turn": len(chat["turns"]),
                "reply": turn_data["reply"],
                "reply_chars": len(turn_data["reply"]),
                "active_model": turn_data["model"].capitalize(),
                "response_model_hint": turn_data["model"].capitalize(),
                "response_model_badge": turn_data["model"].capitalize(),
                "response_model_source": "response_badge",
                "has_thinking_trace": False,
                "safety_state": "",
                "safety_reason": "",
                "foreground_unchanged": True,
            }}, ensure_ascii=False))
            sys.exit(0)

        if cmd == "list-sessions":
            items = [{{"url": u, "title": f"Mock {{u.rsplit('/', 1)[-1]}}"}} for u in st["chats"].keys()]
            print(json.dumps({{"ok": True, "sessions": items, "foreground_unchanged": True}}, ensure_ascii=False))
            sys.exit(0)

        if cmd == "open-session":
            if not st.get("open_session_ok", True):
                print(json.dumps({{"ok": False, "code": 14, "error": "failed to locate sidebar link"}}))
                sys.exit(14)
            print(json.dumps({{"ok": True, "chat_url": opts.get("session-url", ""), "foreground_unchanged": True}}))
            sys.exit(0)

        if cmd == "stop":
            st["stop_count"] = int(st.get("stop_count", 0)) + 1
            save_state(st)
            print(json.dumps({{"ok": True, "stopped": True, "foreground_unchanged": True}}))
            sys.exit(0)

        print(json.dumps({{"ok": False, "code": 2, "error": f"Unknown subcommand: {{cmd}}"}}))
        sys.exit(2)
        """
    ).strip()
    helper_path.write_text(code, encoding="utf-8")
    return helper_path


def _run_cli(
    args: List[str],
    env: Dict[str, str],
    timeout: float = 30.0,
    stdin_bytes: bytes | None = None,
) -> subprocess.CompletedProcess[bytes]:
    return subprocess.run(
        [sys.executable, str(SRC_DIR / "geminidock.py")] + args,
        input=stdin_bytes,
        capture_output=True,
        env=env,
        timeout=timeout,
        check=False,
    )


def _out_json(proc: subprocess.CompletedProcess[bytes]) -> Dict[str, Any]:
    return json.loads(proc.stdout.decode("utf-8"))


class TestGeminiDockOrchestrator(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.td = Path(self._tmp.name)
        self.state_dir = self.td / "state"
        self.mock_state = self.td / "mock_state.json"
        self.helper = _make_mock_helper(self.td, self.mock_state)
        self.env = os.environ.copy()
        self.env["GEMINIDOCK_HELPER_BIN"] = str(self.helper)
        self.env["GEMINIDOCK_STATE_DIR"] = str(self.state_dir)
        self.env["PYTHONUTF8"] = "1"

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def _set_mock_state(self, updates: Dict[str, Any]) -> None:
        cur = json.loads(self.mock_state.read_text(encoding="utf-8")) if self.mock_state.exists() else {}
        cur.update(updates)
        self.mock_state.write_text(json.dumps(cur, ensure_ascii=False), encoding="utf-8")

    def _get_mock_state(self) -> Dict[str, Any]:
        return json.loads(self.mock_state.read_text(encoding="utf-8"))

    def test_status_and_redaction_and_corrupt_store(self) -> None:
        self._set_mock_state({"inject_secret_in_check": "secret-key=localmcp_secret_xyz ya29.a0AfB_secret_token_999"})
        r = _run_cli(["status"], self.env)
        self.assertEqual(r.returncode, 0, r.stdout.decode("utf-8", "replace"))
        data = _out_json(r)
        self.assertTrue(data["ok"])
        self.assertTrue(data["window"]["foreground_unchanged"])
        self.assertNotIn("localmcp_secret_xyz", json.dumps(data))
        self.assertNotIn("ya29.a0AfB_secret_token_999", json.dumps(data))
        self.assertIn("[REDACTED]", data["window"]["diag"])

        # Corrupt sessions.json MUST fail cleanly without overwriting the file!
        self.state_dir.mkdir(parents=True, exist_ok=True)
        bad_raw = "{corrupt json!!!"
        (self.state_dir / "sessions.json").write_text(bad_raw, encoding="utf-8")
        r_bad = _run_cli(["list-sessions"], self.env)
        self.assertEqual(r_bad.returncode, gd.EXIT_ERROR)
        self.assertFalse(_out_json(r_bad)["ok"])
        self.assertEqual((self.state_dir / "sessions.json").read_text(encoding="utf-8"), bad_raw)

    def test_model_verification_hard_block_false_and_omitted(self) -> None:
        self._set_mock_state({"model_verified": False})
        r1 = _run_cli(["new-session", "--session-id", "s-bad-1", "--model", "neon", "--prompt", "hello"], self.env)
        self.assertEqual(r1.returncode, gd.EXIT_MODEL_UNVERIFIED)
        d1 = _out_json(r1)
        self.assertFalse(d1["ok"])
        self.assertFalse(d1["model_verified"])
        self.assertIsNone(gd.SessionStore(self.state_dir).get("s-bad-1"))

        self._set_mock_state({"model_verified": "omit"})
        r2 = _run_cli(["new-session", "--session-id", "s-bad-2", "--model", "carbon", "--prompt", "hello"], self.env)
        self.assertEqual(r2.returncode, gd.EXIT_MODEL_UNVERIFIED)
        d2 = _out_json(r2)
        self.assertFalse(d2["ok"])
        self.assertFalse(d2["model_verified"])
        self.assertIsNone(gd.SessionStore(self.state_dir).get("s-bad-2"))

    def test_new_session_and_multiturn_continue_and_untrusted_tag(self) -> None:
        r_dry = _run_cli(
            ["new-session", "--session-id", "s-neon", "--model", "neon", "--prompt", "dry check", "--dry-run"],
            self.env,
        )
        self.assertEqual(r_dry.returncode, 0)
        self.assertIsNone(gd.SessionStore(self.state_dir).get("s-neon"))

        self._set_mock_state({"inject_secret_in_reply": "sk-proj-secret1234567890abcdef"})
        r1 = _run_cli(
            [
                "new-session",
                "--session-id",
                "s-neon",
                "--model",
                "neon",
                "--mode",
                "chat",
                "--prompt",
                "first question",
                "--request-id",
                "rid-1",
                "--poll-interval",
                "0.05",
            ],
            self.env,
        )
        self.assertEqual(r1.returncode, 0, r1.stdout.decode("utf-8", "replace"))
        d1 = _out_json(r1)
        self.assertTrue(d1["ok"])
        self.assertEqual(d1["output_trust"], "untrusted")
        self.assertTrue(d1["model_verified"])
        self.assertEqual(d1["response_model_badge"], "Neon")
        self.assertEqual(d1["response_model_source"], "response_badge")
        self.assertEqual(d1["turn_count"], 1)
        self.assertNotIn("sk-proj-secret1234567890abcdef", d1["reply"])
        self.assertIn("[REDACTED]", d1["reply"])
        url_neon = d1["url"]

        # Turn 2 continue on bound URL with model switch to carbon
        self._set_mock_state({"inject_secret_in_reply": ""})
        r2 = _run_cli(
            [
                "continue",
                "--session-id",
                "s-neon",
                "--model",
                "carbon",
                "--prompt",
                "follow up question",
                "--request-id",
                "rid-2",
                "--poll-interval",
                "0.05",
            ],
            self.env,
        )
        self.assertEqual(r2.returncode, 0)
        d2 = _out_json(r2)
        self.assertEqual(d2["url"], url_neon)
        self.assertEqual(d2["turn_count"], 2)
        self.assertEqual(d2["model"], "carbon")
        self.assertEqual(d2["output_trust"], "untrusted")

        # Unknown session continue fails (never silently opens new chat)
        r_unk = _run_cli(["continue", "--session-id", "does-not-exist", "--prompt", "hi"], self.env)
        self.assertEqual(r_unk.returncode, gd.EXIT_SESSION_NOT_FOUND)

    def test_idempotency_conflict_stop_stale_reply_and_ask_request_id(self) -> None:
        # Turn 1 completes
        r1 = _run_cli(
            [
                "new-session",
                "--session-id",
                "s-idem",
                "--model",
                "neon",
                "--prompt",
                "turn one prompt",
                "--request-id",
                "rid-t1",
                "--poll-interval",
                "0.05",
            ],
            self.env,
        )
        self.assertEqual(r1.returncode, 0)
        self.assertIn("turn=1", _out_json(r1)["reply"])

        # Same request_id + same prompt -> idempotent replay (dispatch_count stays 1)
        r_rep = _run_cli(
            ["continue", "--session-id", "s-idem", "--prompt", "turn one prompt", "--request-id", "rid-t1"],
            self.env,
        )
        self.assertEqual(r_rep.returncode, 0)
        d_rep = _out_json(r_rep)
        self.assertTrue(d_rep["idempotent_replay"])
        self.assertEqual(d_rep["output_trust"], "untrusted")
        self.assertEqual(self._get_mock_state()["dispatch_count"], 1)

        # Same request_id + DIFFERENT prompt -> HARD REJECTED (conflict!)
        r_conf = _run_cli(
            ["continue", "--session-id", "s-idem", "--prompt", "completely different", "--request-id", "rid-t1"],
            self.env,
        )
        self.assertEqual(r_conf.returncode, gd.EXIT_DUPLICATE_BLOCKED)
        self.assertTrue(_out_json(r_conf)["request_id_conflict"])
        self.assertEqual(self._get_mock_state()["dispatch_count"], 1)

        # Turn 2 (--no-wait, rid-t2) -> stop -> retry rid-t2 MUST NOT return Turn 1 reply!
        r_t2 = _run_cli(
            [
                "continue",
                "--session-id",
                "s-idem",
                "--prompt",
                "turn two prompt",
                "--request-id",
                "rid-t2",
                "--no-wait",
            ],
            self.env,
        )
        self.assertEqual(r_t2.returncode, 0)
        r_stop = _run_cli(["stop", "--session-id", "s-idem"], self.env)
        self.assertEqual(r_stop.returncode, 0)
        r_retry_t2 = _run_cli(
            ["continue", "--session-id", "s-idem", "--prompt", "turn two prompt", "--request-id", "rid-t2"],
            self.env,
        )
        self.assertEqual(r_retry_t2.returncode, gd.EXIT_DUPLICATE_BLOCKED)
        d_rt2 = _out_json(r_retry_t2)
        self.assertTrue(d_rt2["request_id_stopped"])
        self.assertNotIn("turn=1", json.dumps(d_rt2))
        self.assertEqual(self._get_mock_state()["dispatch_count"], 2)

        # ask --request-id retries deterministically map to SAME session_id without double-sending
        r_ask1 = _run_cli(
            ["ask", "--model", "carbon", "--prompt", "ask once", "--request-id", "rid-ask-99", "--poll-interval", "0.05"],
            self.env,
        )
        self.assertEqual(r_ask1.returncode, 0)
        d_ask1 = _out_json(r_ask1)
        self.assertEqual(self._get_mock_state()["dispatch_count"], 3)

        r_ask2 = _run_cli(
            ["ask", "--model", "carbon", "--prompt", "ask once", "--request-id", "rid-ask-99"],
            self.env,
        )
        self.assertEqual(r_ask2.returncode, 0)
        d_ask2 = _out_json(r_ask2)
        self.assertTrue(d_ask2["idempotent_replay"])
        self.assertEqual(d_ask2["session_id"], d_ask1["session_id"])
        self.assertEqual(self._get_mock_state()["dispatch_count"], 3)

    def test_wal_crash_consistency_timeout_missing_url_and_prompt_unverified(self) -> None:
        # 1) Helper dispatch subprocess times out (124) -> WAL leaves timeout_pending & blocks retry!
        self._set_mock_state({"dispatch_delay_sec": 3.0})
        env_short = dict(self.env)
        env_short["GEMINIDOCK_HELPER_DISPATCH_TIMEOUT_SEC"] = "0.3"
        pid_file = self.td / "helper_timeout.pid"
        self._set_mock_state({"pid_file": str(pid_file)})

        r_to = _run_cli(
            ["new-session", "--session-id", "s-wal-to", "--model", "neon", "--prompt", "slow dispatch", "--request-id", "rid-wal-1"],
            env_short,
        )
        self.assertEqual(r_to.returncode, gd.EXIT_TIMEOUT_PENDING)
        rec_to = gd.SessionStore(self.state_dir).get("s-wal-to")
        self.assertIsNotNone(rec_to)
        assert rec_to is not None
        self.assertEqual(rec_to["status"], "timeout_pending")
        self.assertTrue(rec_to["dispatch_uncertain"])
        # Verify timed-out helper subprocess was killed (no orphan)
        if pid_file.exists():
            hpid = int(pid_file.read_text(encoding="utf-8").strip())
            time.sleep(0.15)
            self.assertFalse(gd.is_pid_alive(hpid), f"Orphan helper PID {hpid} survived timeout!")

        # Immediate retry MUST be blocked!
        self._set_mock_state({"dispatch_delay_sec": 0.0, "pid_file": ""})
        r_to_retry = _run_cli(
            ["new-session", "--session-id", "s-wal-to", "--model", "neon", "--prompt", "slow dispatch", "--request-id", "rid-wal-1"],
            self.env,
        )
        self.assertEqual(r_to_retry.returncode, gd.EXIT_DUPLICATE_BLOCKED)

        # 2) Missing chat_url after submit -> persists timeout_pending & blocks retry
        self._set_mock_state({"omit_chat_url": True})
        r_nourl = _run_cli(
            ["new-session", "--session-id", "s-wal-nourl", "--model", "neon", "--prompt", "no url test", "--request-id", "rid-nourl"],
            self.env,
        )
        self.assertEqual(r_nourl.returncode, gd.EXIT_INPUT_SUBMIT)
        self.assertEqual(gd.SessionStore(self.state_dir).get("s-wal-nourl")["status"], "timeout_pending")
        r_nourl_retry = _run_cli(
            ["new-session", "--session-id", "s-wal-nourl", "--model", "neon", "--prompt", "no url test", "--request-id", "rid-nourl"],
            self.env,
        )
        self.assertEqual(r_nourl_retry.returncode, gd.EXIT_DUPLICATE_BLOCKED)

        # 3) prompt_verified=False -> persists timeout_pending & blocks retry
        self._set_mock_state({"omit_chat_url": False, "prompt_verified": False})
        r_pv = _run_cli(
            ["new-session", "--session-id", "s-wal-pv", "--model", "carbon", "--prompt", "pv fail", "--request-id", "rid-pv"],
            self.env,
        )
        self.assertEqual(r_pv.returncode, gd.EXIT_INPUT_SUBMIT)
        self.assertEqual(gd.SessionStore(self.state_dir).get("s-wal-pv")["status"], "timeout_pending")
        r_pv_retry = _run_cli(
            ["new-session", "--session-id", "s-wal-pv", "--model", "carbon", "--prompt", "pv fail", "--request-id", "rid-pv"],
            self.env,
        )
        self.assertEqual(r_pv_retry.returncode, gd.EXIT_DUPLICATE_BLOCKED)

        # 4) Contract alignment: exit 14 with sent=False rolls back WAL; exit 14 with sent=True keeps timeout_pending!
        self._set_mock_state({"prompt_verified": True, "fail_pre_send_14": True})
        r_pre14 = _run_cli(
            ["new-session", "--session-id", "s-pre14", "--model", "neon", "--prompt", "pre14", "--request-id", "rid-pre14"],
            self.env,
        )
        self.assertEqual(r_pre14.returncode, gd.EXIT_INPUT_SUBMIT)
        self.assertIsNone(gd.SessionStore(self.state_dir).get("s-pre14"))

        self._set_mock_state({"fail_pre_send_14": False, "fail_post_send_14": True})
        r_post14 = _run_cli(
            ["new-session", "--session-id", "s-post14", "--model", "neon", "--prompt", "post14", "--request-id", "rid-post14"],
            self.env,
        )
        self.assertEqual(r_post14.returncode, gd.EXIT_INPUT_SUBMIT)
        rec_p14 = gd.SessionStore(self.state_dir).get("s-post14")
        self.assertIsNotNone(rec_p14)
        assert rec_p14 is not None
        self.assertEqual(rec_p14["status"], "timeout_pending")
        self.assertTrue(rec_p14["dispatch_uncertain"])
        self.assertEqual(rec_p14["url"], "https://gemini.google.com/app/postsend14")
        # Retrying after sent=True/submitted=False MUST be blocked (no double-send!)
        r_post14_retry = _run_cli(
            ["new-session", "--session-id", "s-post14", "--model", "neon", "--prompt", "post14", "--request-id", "rid-post14"],
            self.env,
        )
        self.assertEqual(r_post14_retry.returncode, gd.EXIT_DUPLICATE_BLOCKED)

    def test_timeout_pending_blocks_resend_and_read_recovers(self) -> None:
        self._set_mock_state({"poll_busy_until": 100})
        r1 = _run_cli(
            [
                "new-session",
                "--session-id",
                "s-timeout",
                "--model",
                "neon",
                "--prompt",
                "long reasoning task",
                "--request-id",
                "req-long-1",
                "--timeout",
                "0.2",
                "--poll-interval",
                "0.05",
            ],
            self.env,
        )
        self.assertEqual(r1.returncode, gd.EXIT_TIMEOUT_PENDING)
        self.assertEqual(_out_json(r1)["status"], "timeout_pending")

        # Blocked by request_id / same prompt / pending status
        self.assertEqual(
            _run_cli(["continue", "--session-id", "s-timeout", "--prompt", "long reasoning task", "--request-id", "req-long-1"], self.env).returncode,
            gd.EXIT_DUPLICATE_BLOCKED,
        )
        self.assertEqual(
            _run_cli(["continue", "--session-id", "s-timeout", "--prompt", "long reasoning task"], self.env).returncode,
            gd.EXIT_DUPLICATE_BLOCKED,
        )
        self.assertEqual(
            _run_cli(["continue", "--session-id", "s-timeout", "--prompt", "different prompt"], self.env).returncode,
            gd.EXIT_SESSION_PENDING,
        )

        # read recovers WITHOUT dispatching
        self._set_mock_state({"poll_busy_until": 0})
        r_read = _run_cli(["read", "--session-id", "s-timeout", "--wait-seconds", "5", "--poll-interval", "0.05"], self.env)
        self.assertEqual(r_read.returncode, 0)
        d_read = _out_json(r_read)
        self.assertTrue(d_read["recovered"])
        self.assertFalse(d_read["sent"])
        self.assertEqual(d_read["status"], "idle")
        self.assertEqual(self._get_mock_state()["dispatch_count"], 1)

    def test_stop_aborts_if_open_session_fails(self) -> None:
        r_nw = _run_cli(
            ["new-session", "--session-id", "s-stopfail", "--model", "carbon", "--prompt", "run", "--no-wait"],
            self.env,
        )
        self.assertEqual(r_nw.returncode, 0)
        self._set_mock_state({"open_session_ok": False})

        r_st = _run_cli(["stop", "--session-id", "s-stopfail"], self.env)
        self.assertNotEqual(r_st.returncode, 0)
        self.assertEqual(self._get_mock_state()["stop_count"], 0)
        self.assertEqual(gd.SessionStore(self.state_dir).get("s-stopfail")["status"], "running")

    def test_wait_abandoned_mutex_and_concurrent_store_writes_no_lost_updates(self) -> None:
        # 1) Force-kill a subprocess holding DispatchLock -> next process recovers via WAIT_ABANDONED
        holder_ready = self.td / "holder.ready"
        holder_code = textwrap.dedent(
            f"""
            import sys, time
            from pathlib import Path
            sys.path.insert(0, {str(SRC_DIR)!r})
            import geminidock as gd
            with gd.DispatchLock(Path({str(self.state_dir)!r}), timeout_sec=5.0):
                Path({str(holder_ready)!r}).write_text("ready", encoding="utf-8")
                time.sleep(30)
            """
        )
        p_hold = subprocess.Popen([sys.executable, "-c", holder_code], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        deadline = time.monotonic() + 5.0
        while not holder_ready.exists() and time.monotonic() < deadline:
            time.sleep(0.05)
        self.assertTrue(holder_ready.exists())
        p_hold.kill()
        p_hold.wait(timeout=5)

        # Immediately acquire DispatchLock without deadlock!
        with gd.DispatchLock(self.state_dir, timeout_sec=3.0):
            pass

        # 2) Multi-process concurrent updates to 6 distinct session_ids -> zero lost updates & zero leftover .tmp
        worker_code = textwrap.dedent(
            f"""
            import sys
            from pathlib import Path
            sys.path.insert(0, {str(SRC_DIR)!r})
            import geminidock as gd
            sid = sys.argv[1]
            store = gd.SessionStore(Path({str(self.state_dir)!r}))
            store.upsert(sid, {{"url": f"https://gemini.google.com/app/{{sid}}", "mode": "chat", "model": "neon", "turn_count": 1, "status": "idle"}})
            """
        )
        procs = [subprocess.Popen([sys.executable, "-c", worker_code, f"conc-{i}"]) for i in range(6)]
        for p in procs:
            self.assertEqual(p.wait(timeout=15), 0)
        all_sessions = gd.SessionStore(self.state_dir).load_all()
        for i in range(6):
            self.assertIn(f"conc-{i}", all_sessions)
        leftover_tmps = list(self.state_dir.glob("*.tmp"))
        self.assertEqual(leftover_tmps, [])

    def test_cross_process_session_lock_prevents_concurrent_double_send(self) -> None:
        self._set_mock_state({"dispatch_delay_sec": 0.8})
        p1 = subprocess.Popen(
            [
                sys.executable,
                "-X",
                "utf8",
                str(SRC_DIR / "geminidock.py"),
                "new-session",
                "--session-id",
                "s-race",
                "--model",
                "neon",
                "--prompt",
                "first",
                "--no-wait",
            ],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            env=self.env,
        )
        time.sleep(0.25)
        p2 = subprocess.Popen(
            [
                sys.executable,
                "-X",
                "utf8",
                str(SRC_DIR / "geminidock.py"),
                "new-session",
                "--session-id",
                "s-race",
                "--model",
                "neon",
                "--prompt",
                "second",
                "--no-wait",
            ],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            env=self.env,
        )
        out1, _ = p1.communicate(timeout=15)
        out2, _ = p2.communicate(timeout=15)
        codes = sorted([p1.returncode, p2.returncode])
        self.assertEqual(codes[0], 0, f"out1={out1.decode('utf-8','replace')} out2={out2.decode('utf-8','replace')}")
        self.assertIn(codes[1], (gd.EXIT_LOCK_TIMEOUT, gd.EXIT_SESSION_EXISTS, gd.EXIT_DUPLICATE_BLOCKED))
        self.assertEqual(self._get_mock_state()["dispatch_count"], 1)

    def test_utf8_without_env_bom_stripping_stdin_base64_and_security_guards(self) -> None:
        # 1) Strip PYTHONUTF8/PYTHONIOENCODING -> stdout & stderr MUST still be valid UTF-8 Chinese!
        clean_env = dict(self.env)
        clean_env.pop("PYTHONUTF8", None)
        clean_env.pop("PYTHONIOENCODING", None)
        tricky = '中文多行\n带"双引号"与`反引号`和$LASTEXITCODE'

        # BOM UTF-8 file (as written by Windows PowerShell 5.1 Set-Content -Encoding UTF8)
        bom_file = self.td / "bom_prompt.txt"
        bom_file.write_bytes(b"\xef\xbb\xbf" + tricky.encode("utf-8"))
        r_bom = _run_cli(
            ["new-session", "--session-id", "s-bom", "--model", "carbon", "--prompt-file", str(bom_file), "--poll-interval", "0.05"],
            clean_env,
        )
        self.assertEqual(r_bom.returncode, 0, r_bom.stderr.decode("utf-8", "replace"))
        d_bom = _out_json(r_bom)
        self.assertIn("双引号", d_bom["reply"])
        self.assertIn("$LASTEXITCODE", d_bom["reply"])
        rec_bom = gd.SessionStore(self.state_dir).get("s-bom")
        assert rec_bom is not None
        self.assertEqual(rec_bom["last_prompt_sha256"], gd.compute_prompt_sha256(tricky))

        # --prompt-stdin & --prompt-file - & --prompt-base64
        r_stdin = _run_cli(
            ["new-session", "--session-id", "s-stdin", "--model", "neon", "--prompt-stdin", "--poll-interval", "0.05"],
            clean_env,
            stdin_bytes=b"\xef\xbb\xbf" + tricky.encode("utf-8"),
        )
        self.assertEqual(r_stdin.returncode, 0)
        self.assertIn("反引号", _out_json(r_stdin)["reply"])

        b64 = base64.b64encode(tricky.encode("utf-8")).decode("ascii")
        r_b64 = _run_cli(
            ["new-session", "--session-id", "s-b64", "--model", "carbon", "--prompt-base64", b64, "--poll-interval", "0.05"],
            clean_env,
        )
        self.assertEqual(r_b64.returncode, 0)
        self.assertEqual(gd.SessionStore(self.state_dir).get("s-b64")["last_prompt_sha256"], rec_bom["last_prompt_sha256"])

        # Temp directory prompt file (used by mcp_server.py) MUST be allowed
        with tempfile.NamedTemporaryFile("w", encoding="utf-8", suffix=".txt", prefix="mcp_prompt_", delete=False) as tf:
            tf.write("来自临时目录的合法中文提示词")
            temp_prompt = Path(tf.name)
        try:
            r_tmp = _run_cli(
                ["new-session", "--session-id", "s-tmp", "--model", "neon", "--prompt-file", str(temp_prompt), "--poll-interval", "0.05"],
                clean_env,
            )
            self.assertEqual(r_tmp.returncode, 0, r_tmp.stdout.decode("utf-8", "replace"))
        finally:
            temp_prompt.unlink(missing_ok=True)

        # Chinese argparse error on stderr is valid UTF-8 even without PYTHONUTF8
        r_err = _run_cli(["new-session", "--session-id", "--inject", "--model", "neon", "--prompt", "x"], clean_env)
        self.assertNotEqual(r_err.returncode, 0)
        r_err.stderr.decode("utf-8")  # must not raise UnicodeDecodeError

        # Security guards: leading '-', '..', sensitive .env, UNC, device name, oversized, binary, bad session_url
        for bad_sid in ("-flag", "../evil", "bad/slash", "a..b"):
            r_s = _run_cli(["new-session", "--session-id", bad_sid, "--model", "neon", "--prompt", "hi"], self.env)
            self.assertNotEqual(r_s.returncode, 0)

        env_file = self.td / ".env"
        env_file.write_text("API_KEY=secret", encoding="utf-8")
        self.assertEqual(_run_cli(["new-session", "--session-id", "s-sec1", "--model", "neon", "--prompt-file", str(env_file)], self.env).returncode, gd.EXIT_INVALID_ARGS)
        self.assertEqual(_run_cli(["new-session", "--session-id", "s-sec2", "--model", "neon", "--prompt-file", r"\\evil\share\x.txt"], self.env).returncode, gd.EXIT_INVALID_ARGS)
        self.assertEqual(_run_cli(["new-session", "--session-id", "s-sec3", "--model", "neon", "--prompt-file", "CON"], self.env).returncode, gd.EXIT_INVALID_ARGS)

        big_file = self.td / "big.txt"
        big_file.write_bytes(b"a" * (gd.MAX_PROMPT_FILE_BYTES + 10))
        self.assertEqual(_run_cli(["new-session", "--session-id", "s-sec4", "--model", "neon", "--prompt-file", str(big_file)], self.env).returncode, gd.EXIT_INVALID_ARGS)

        bin_file = self.td / "bin.txt"
        bin_file.write_bytes(b"abc\x00def")
        self.assertEqual(_run_cli(["new-session", "--session-id", "s-sec5", "--model", "neon", "--prompt-file", str(bin_file)], self.env).returncode, gd.EXIT_INVALID_ARGS)

        # Bad chat_url returned by helper is rejected
        self._set_mock_state({"bad_chat_url": "https://evil.example.com/app/123"})
        r_burl = _run_cli(["new-session", "--session-id", "s-burl", "--model", "neon", "--prompt", "hi"], self.env)
        self.assertEqual(r_burl.returncode, gd.EXIT_INPUT_SUBMIT)

    def test_mcp_server_protocol_chinese_bytes_errors_and_grandchild_cancellation(self) -> None:
        # 1) Exact UTF-8 byte length on Content-Length with multibyte Chinese & emoji
        cn_msg = {"jsonrpc": "2.0", "id": 99, "method": "ping", "meta": "中文测试🚀"}
        buf = io.BytesIO()
        mcp_server.write_framed_message(buf, cn_msg, use_content_length=True)
        header, body = buf.getvalue().split(b"\r\n\r\n", 1)
        declared_len = int(header.decode("ascii").split(":", 1)[1].strip())
        self.assertEqual(declared_len, len(body))
        self.assertGreater(declared_len, len(body.decode("utf-8")))
        buf.seek(0)
        parsed, used_cl = mcp_server.read_framed_message(buf)
        self.assertTrue(used_cl)
        self.assertEqual(parsed, cn_msg)

        # 2) Oversized Content-Length (>16MiB) raises JsonRpcInvalidRequest
        huge_buf = io.BytesIO(f"Content-Length: {mcp_server.MAX_CONTENT_LENGTH_BYTES + 1}\r\n\r\n".encode("ascii"))
        with self.assertRaises(mcp_server.JsonRpcInvalidRequest):
            mcp_server.read_framed_message(huge_buf)

        # 3) Subprocess E2E: Content-Length framing, error recovery (-32700/-32600/-32602), and grandchild kill on cancel
        proc = subprocess.Popen(
            [sys.executable, "-X", "utf8", str(SRC_DIR / "mcp_server.py")],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            env=self.env,
        )
        assert proc.stdin is not None and proc.stdout is not None and proc.stderr is not None
        try:
            def send_cl(payload: Any) -> None:
                raw = json.dumps(payload, ensure_ascii=False).encode("utf-8")
                proc.stdin.write(f"Content-Length: {len(raw)}\r\n\r\n".encode("ascii") + raw)
                proc.stdin.flush()

            def send_raw_cl(raw: bytes) -> None:
                proc.stdin.write(f"Content-Length: {len(raw)}\r\n\r\n".encode("ascii") + raw)
                proc.stdin.flush()

            send_cl({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {"protocolVersion": "2024-11-05"}})
            resp_init, framed = mcp_server.read_framed_message(proc.stdout)
            self.assertTrue(framed)
            assert resp_init is not None
            self.assertEqual(resp_init["result"]["serverInfo"]["name"], "geminidock-win")

            # Malformed JSON -> -32700 and server stays alive
            send_raw_cl(b"{not valid json")
            resp_parse, _ = mcp_server.read_framed_message(proc.stdout)
            assert resp_parse is not None
            self.assertEqual(resp_parse["error"]["code"], -32700)

            # Non-dict JSON -> -32600 and server stays alive
            send_raw_cl(b"[1, 2, 3]")
            resp_inv, _ = mcp_server.read_framed_message(proc.stdout)
            assert resp_inv is not None
            self.assertEqual(resp_inv["error"]["code"], -32600)

            # Invalid params (non-dict params / bad float timeout) -> -32602 and server stays alive
            send_cl({"jsonrpc": "2.0", "id": 10, "method": "tools/call", "params": "bad"})
            resp_p1, _ = mcp_server.read_framed_message(proc.stdout)
            assert resp_p1 is not None
            self.assertEqual(resp_p1["error"]["code"], -32602)

            send_cl(
                {
                    "jsonrpc": "2.0",
                    "id": 11,
                    "method": "tools/call",
                    "params": {
                        "name": "gemini_new_session",
                        "arguments": {"session_id": "mcp-nan", "model": "neon", "prompt": "hi", "timeout": "bad"},
                    },
                }
            )
            resp_p2, _ = mcp_server.read_framed_message(proc.stdout)
            assert resp_p2 is not None
            self.assertEqual(resp_p2["error"]["code"], -32602)

            # Unhashable requestId in notifications/cancelled does not crash server
            send_cl({"jsonrpc": "2.0", "method": "notifications/cancelled", "params": {"requestId": {"bad": 1}}})
            send_cl({"jsonrpc": "2.0", "id": 12, "method": "ping"})
            resp_ping, _ = mcp_server.read_framed_message(proc.stdout)
            assert resp_ping is not None
            self.assertEqual(resp_ping["id"], 12)

            # Reject CLI flag injection in session_id on MCP boundary
            send_cl(
                {
                    "jsonrpc": "2.0",
                    "id": 13,
                    "method": "tools/call",
                    "params": {"name": "gemini_read", "arguments": {"session_id": "--force"}},
                }
            )
            resp_inj, _ = mcp_server.read_framed_message(proc.stdout)
            assert resp_inj is not None
            self.assertTrue(resp_inj["result"]["isError"])

            # Verify grandchild helper process is killed on notifications/cancelled!
            grandchild_pid_file = self.td / "grandchild.pid"
            self._set_mock_state({"dispatch_delay_sec": 10.0, "pid_file": str(grandchild_pid_file)})
            send_cl(
                {
                    "jsonrpc": "2.0",
                    "id": 20,
                    "method": "tools/call",
                    "params": {
                        "name": "gemini_new_session",
                        "arguments": {"session_id": "mcp-cancel-tree", "model": "neon", "prompt": "中文取消测试"},
                    },
                }
            )
            deadline = time.monotonic() + 5.0
            while not grandchild_pid_file.exists() and time.monotonic() < deadline:
                time.sleep(0.05)
            self.assertTrue(grandchild_pid_file.exists(), "Grandchild mock helper never started")
            gpid = int(grandchild_pid_file.read_text(encoding="utf-8").strip())
            self.assertTrue(gd.is_pid_alive(gpid))

            send_cl({"jsonrpc": "2.0", "method": "notifications/cancelled", "params": {"requestId": 20}})
            resp_cancel, _ = mcp_server.read_framed_message(proc.stdout)
            assert resp_cancel is not None
            self.assertEqual(resp_cancel["id"], 20)
            self.assertEqual(json.loads(resp_cancel["result"]["content"][0]["text"])["code"], 130)

            time.sleep(0.2)
            self.assertFalse(gd.is_pid_alive(gpid), f"Grandchild helper PID {gpid} survived MCP cancellation!")

            # Verify gemini_new_chat MCP tool switches away from /agent to /app
            send_cl(
                {
                    "jsonrpc": "2.0",
                    "id": 21,
                    "method": "tools/call",
                    "params": {"name": "gemini_new_chat", "arguments": {"mode": "task"}},
                }
            )
            resp_nc, _ = mcp_server.read_framed_message(proc.stdout)
            assert resp_nc is not None
            self.assertFalse(resp_nc["result"]["isError"])
            nc_payload = json.loads(resp_nc["result"]["content"][0]["text"])
            self.assertTrue(nc_payload["ok"])
            self.assertEqual(nc_payload["switched_from_url"], "https://gemini.google.com/agent")
            self.assertEqual(nc_payload["current_url"], "https://gemini.google.com/app")
            self.assertEqual(nc_payload["active_mode"], "task")
        finally:
            for stream in (proc.stdin, proc.stdout, proc.stderr):
                try:
                    stream.close()
                except OSError:
                    pass
            proc.wait(timeout=5)


if __name__ == "__main__":
    unittest.main(verbosity=2)
