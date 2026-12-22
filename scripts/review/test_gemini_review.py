"""Tests for key resolution in gemini_review.py (keychain item `gemini-magora`).

On a Mac the key is the keychain item and nothing else; where /usr/bin/security
does not exist it is GEMINI_API_KEY. Every test stays off the real keychain: the
module seam GEMINI_BILLING_SECURITY_BIN points at a missing path, and the
subprocess.run wrapper below fails any test that tries to run /usr/bin/security.

Run:  node scripts/review/gemini_review_py.test.mjs   (or `npm test`)
"""

from __future__ import annotations

import contextlib
import io
import os
import shutil
import subprocess
import tempfile
import unittest
import unittest.mock

import gemini_review as gr

SEAM = "GEMINI_BILLING_SECURITY_BIN"
SEAM_MISSING = "/nonexistent/gemini-billing-test/security"
_SAVED: list = []
_PATCHERS: list = []


def setUpModule() -> None:
    _SAVED.append(os.environ.get(SEAM))
    os.environ[SEAM] = SEAM_MISSING
    original = subprocess.run

    def guard(argv, *a, **kw):
        if argv and argv[0] == "/usr/bin/security":
            raise AssertionError("real keychain")
        return original(argv, *a, **kw)

    p = unittest.mock.patch.object(gr.subprocess, "run", guard)
    p.start()
    _PATCHERS.append(p)


def tearDownModule() -> None:
    _PATCHERS.pop().stop()
    prior = _SAVED.pop()
    if prior is None:
        os.environ.pop(SEAM, None)
    else:
        os.environ[SEAM] = prior


def _fake_security(test: unittest.TestCase, value: bytes | None = None,
                   script: str | None = None, mode: int = 0o700) -> str:
    """Write a fake `security`, point the seam at it for this test, return its dir.

    With `value` it serves `find-generic-password -w -s gemini-magora` (value
    plus newline), exits 44 for anything else, and writes SECRET-STDERR to its
    stderr. It records argv in <dir>/argv. With `script`, that sh body is used.
    """
    d = tempfile.mkdtemp(prefix="magora-security.")
    test.addCleanup(shutil.rmtree, d, True)
    if script is None:
        store = os.path.join(d, "value")
        if value is not None:
            with open(store, "wb") as fh:
                fh.write(value)
        script = ('printf "%s\\n" "$@" > "' + d + '/argv"\n'
                  'echo SECRET-STDERR >&2\n'
                  '[ "$4" = "gemini-magora" ] && [ -f "' + store + '" ] || exit 44\n'
                  'cat "' + store + '"\n')
    path = os.path.join(d, "security")
    with open(path, "w") as fh:
        fh.write("#!/bin/sh\n" + script)
    os.chmod(path, mode)  # nosemgrep: python.lang.security.audit.insecure-file-permissions.insecure-file-permissions — a test fake must be executable; owner-only, in a private mkdtemp dir
    patcher = unittest.mock.patch.dict(os.environ, {SEAM: path})
    patcher.start()
    test.addCleanup(patcher.stop)
    return d


class TestIsolation(unittest.TestCase):
    def test_the_seam_points_at_a_missing_path(self) -> None:
        self.assertEqual(os.environ[SEAM], SEAM_MISSING)
        self.assertFalse(os.path.lexists(SEAM_MISSING))


class TestKeyResolution(unittest.TestCase):
    def setUp(self) -> None:
        patcher = unittest.mock.patch.dict(os.environ)
        patcher.start()
        self.addCleanup(patcher.stop)
        os.environ.pop("GEMINI_API_KEY", None)

    def _quiet_load(self) -> str:
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            try:
                return gr.load_key()
            finally:
                self.assertEqual((out.getvalue(), err.getvalue()), ("", ""))

    def test_keychain_value_is_returned_and_argv_is_exact(self) -> None:
        d = _fake_security(self, b"k-abc")
        self.assertEqual(self._quiet_load(), "k-abc")
        with open(os.path.join(d, "argv")) as fh:
            self.assertEqual(fh.read().split(),
                             ["find-generic-password", "-w", "-s", "gemini-magora"])

    def test_keychain_wins_over_the_environment(self) -> None:
        _fake_security(self, b"k-abc")
        os.environ["GEMINI_API_KEY"] = "env-key"
        self.assertEqual(self._quiet_load(), "k-abc")

    def test_missing_item_refuses_with_no_env_fallback(self) -> None:
        _fake_security(self, None)
        os.environ["GEMINI_API_KEY"] = "env-key"
        with self.assertRaises(gr.KeyUnavailable) as cm:
            self._quiet_load()
        self.assertIn("gemini-magora", str(cm.exception))
        self.assertNotIn("env-key", str(cm.exception))

    def test_empty_value_refuses(self) -> None:
        _fake_security(self, b"")
        with self.assertRaises(gr.KeyUnavailable):
            self._quiet_load()

    def test_timeout_refuses(self) -> None:
        _fake_security(self, script="exec sleep 5\n")
        with unittest.mock.patch.object(gr, "SECURITY_TIMEOUT", 1):
            with self.assertRaises(gr.KeyUnavailable):
                self._quiet_load()

    def test_non_utf8_refuses(self) -> None:
        _fake_security(self, b"\xff\xfe")
        with self.assertRaises(gr.KeyUnavailable):
            self._quiet_load()

    def _both_branches(self, value: str) -> None:
        for source in ("keychain", "env"):
            with self.subTest(source=source):
                if source == "keychain":
                    _fake_security(self, value.encode("utf-8"))
                else:
                    os.environ[SEAM] = SEAM_MISSING
                    os.environ["GEMINI_API_KEY"] = value
                with self.assertRaises(gr.KeyUnavailable) as cm:
                    self._quiet_load()
                self.assertIn("length=", str(cm.exception))
                self.assertNotIn(value, str(cm.exception))
                self.assertNotIn("SENT", str(cm.exception))

    def test_internal_whitespace_refuses_in_both_branches(self) -> None:
        self._both_branches("SENT1 SENT2")

    def test_non_latin1_refuses_in_both_branches(self) -> None:
        self._both_branches("SENT\u4e2d")

    def test_environment_branch_uses_GEMINI_API_KEY(self) -> None:
        os.environ["GEMINI_API_KEY"] = "env-key"
        self.assertEqual(self._quiet_load(), "env-key")

    def test_environment_branch_unset_refuses(self) -> None:
        with self.assertRaises(gr.KeyUnavailable) as cm:
            self._quiet_load()
        self.assertIn("GEMINI_API_KEY", str(cm.exception))

    def test_empty_seam_means_the_real_path(self) -> None:
        os.environ[SEAM] = ""
        os.environ["GEMINI_API_KEY"] = "env-key"
        seen: list = []

        def record(path):
            seen.append(path)
            return False

        with unittest.mock.patch.object(gr.os.path, "lexists", record):
            self.assertEqual(self._quiet_load(), "env-key")
        self.assertEqual(seen, ["/usr/bin/security"])

    def test_unlaunchable_seam_refuses(self) -> None:
        _fake_security(self, b"k-abc", mode=0o600)
        os.environ["GEMINI_API_KEY"] = "env-key"
        with self.assertRaises(gr.KeyUnavailable):
            self._quiet_load()

    def test_nothing_is_printed(self) -> None:
        secret = "SECRET-VALUE-9"
        cases = [
            ("success", dict(value=secret.encode()), None),
            ("missing", dict(value=None), gr.KeyUnavailable),
            ("empty", dict(value=b""), gr.KeyUnavailable),
            ("non-utf8", dict(value=b"\xff\xfe"), gr.KeyUnavailable),
            ("whitespace", dict(value=(secret + " x").encode()), gr.KeyUnavailable),
            ("unlaunchable", dict(value=secret.encode(), mode=0o600), gr.KeyUnavailable),
            ("failing", dict(script="echo " + secret + "; echo SECRET-STDERR >&2; exit 1\n"),
             gr.KeyUnavailable),
        ]
        for label, kwargs, exc_type in cases:
            with self.subTest(case=label):
                _fake_security(self, **kwargs)
                out, err = io.StringIO(), io.StringIO()
                with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
                    if exc_type is None:
                        gr.load_key()
                    else:
                        with self.assertRaises(exc_type) as cm:
                            gr.load_key()
                        self.assertNotIn("SECRET", str(cm.exception))
                self.assertEqual((out.getvalue(), err.getvalue()), ("", ""))


class TestMain(unittest.TestCase):
    def test_main_returns_2_and_sends_nothing(self) -> None:
        patcher = unittest.mock.patch.dict(os.environ, {"GEMINI_API_KEY": "env-key"})
        patcher.start()
        self.addCleanup(patcher.stop)
        _fake_security(self, None)

        def boom(*a, **kw):
            self.fail("run_once must not be called")

        err = io.StringIO()
        with unittest.mock.patch.object(gr, "run_once", boom), \
             unittest.mock.patch("sys.stdin", io.StringIO("diff --git a/x b/x\n")), \
             contextlib.redirect_stderr(err), contextlib.redirect_stdout(io.StringIO()):
            rc = gr.main(["t"])
        self.assertEqual(rc, 2)
        self.assertIn("gemini-magora", err.getvalue())
        self.assertNotIn("env-key", err.getvalue())
        self.assertNotIn("SECRET", err.getvalue())


if __name__ == "__main__":
    unittest.main()
