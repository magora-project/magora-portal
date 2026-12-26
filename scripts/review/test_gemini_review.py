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
        # A relative name could resolve through PATH to the real binary.
        if argv and (argv[0] == "/usr/bin/security" or not os.path.isabs(argv[0])):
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
                  '[ "$#" -eq 4 ] && [ "$1" = "find-generic-password" ] && [ "$2" = "-w" ] '
                  '&& [ "$3" = "-s" ] && [ "$4" = "gemini-magora" ] && [ -f "' + store + '" ] || exit 44\n'
                  'cat "' + store + '"\n'
                  'printf "\\n"\n')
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

    def test_the_guard_refuses_a_relative_executable(self) -> None:
        # A name no PATH entry holds, so a broken guard fails this test without
        # ever starting the real binary.
        with self.assertRaises(AssertionError):
            gr.subprocess.run(["magora-no-such-security-binary"], capture_output=True)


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

    def test_the_command_run_is_an_absolute_path(self) -> None:
        d = _fake_security(self, b"k-abc")
        seen: list = []
        current = gr.subprocess.run

        opts: list = []

        def spy(argv, *a, **kw):
            seen.append(argv[0])
            opts.append(kw)
            return current(argv, *a, **kw)

        with unittest.mock.patch.object(gr.subprocess, "run", spy):
            self.assertEqual(self._quiet_load(), "k-abc")
        self.assertEqual(seen, [os.path.join(d, "security")])
        self.assertTrue(os.path.isabs(seen[0]))
        # stdin closed, so a keychain prompt can never read from the terminal.
        self.assertIs(opts[0].get("stdin"), subprocess.DEVNULL)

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
        # Sleep, THEN print a valid key: only the timeout can refuse this.
        _fake_security(self, script="sleep 5\nprintf 'valid-key\\n'\n")
        with unittest.mock.patch.object(gr, "SECURITY_TIMEOUT", 1):
            with self.assertRaises(gr.KeyUnavailable) as cm:
                self._quiet_load()
        self.assertIn("timed out", str(cm.exception))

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

    def test_python_isspace_chars_are_internal_whitespace(self) -> None:
        # U+0085 and U+001F are whitespace to str.isspace(); the Node port pins the same set.
        self._both_branches("SENT\u0085SENT")
        self._both_branches("SENT\u001fSENT")

    def test_a_leading_bom_is_not_stripped_and_is_refused(self) -> None:
        # U+FEFF is not isspace(), so strip() keeps it, and it is above latin-1.
        self._both_branches("\ufeffSENT")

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
            raise FileNotFoundError(path)

        with unittest.mock.patch.object(gr.os, "lstat", record):
            self.assertEqual(self._quiet_load(), "env-key")
        self.assertEqual(seen, ["/usr/bin/security"])

    def test_lstat_error_other_than_absence_refuses(self) -> None:
        os.environ["GEMINI_API_KEY"] = "env-key"

        def denied(path):
            raise PermissionError(13, "Permission denied", path)

        ran: list = []
        with unittest.mock.patch.object(gr.os, "lstat", denied), \
                unittest.mock.patch.object(gr.subprocess, "run",
                                           lambda *a, **k: ran.append(a)):
            with self.assertRaises(gr.KeyUnavailable) as cm:
                self._quiet_load()
        self.assertIn("PermissionError", str(cm.exception))
        self.assertNotIn("env-key", str(cm.exception))
        self.assertEqual(ran, [])

    def test_not_a_directory_is_absence(self) -> None:
        os.environ["GEMINI_API_KEY"] = "env-key"

        def notdir(path):
            raise NotADirectoryError(20, "Not a directory", path)

        with unittest.mock.patch.object(gr.os, "lstat", notdir):
            self.assertEqual(self._quiet_load(), "env-key")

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


class _UnreadableStdin(io.StringIO):
    """stdin that fails the test if read: main() must refuse before reading the diff."""

    def read(self, *a, **kw):  # noqa: D401
        raise AssertionError("main() read stdin before refusing on the key")


class TestMain(unittest.TestCase):
    ENV_KEY = "env-key-SENTINEL"
    VALUE = "VALUE-SENTINEL"

    def _refuses(self, setup) -> None:
        # One ExitStack per case, closed at the end of the case: a cleanup
        # registered on the TestCase inside a subTest would run only at the end
        # of the whole test and leak one case's seam into the next.
        with contextlib.ExitStack() as scope:
            scope.enter_context(unittest.mock.patch.dict(
                os.environ, {"GEMINI_API_KEY": self.ENV_KEY, SEAM: SEAM_MISSING}))
            setup(scope)
            calls: list = []
            out, err = io.StringIO(), io.StringIO()
            with unittest.mock.patch.object(gr, "run_once", lambda *a, **kw: calls.append(a)), \
                 unittest.mock.patch("sys.stdin", _UnreadableStdin()), \
                 contextlib.redirect_stderr(err), contextlib.redirect_stdout(out):
                rc = gr.main(["t"])
        self.assertEqual(rc, 2)
        self.assertEqual(calls, [])
        for stream in (out.getvalue(), err.getvalue()):
            for secret in (self.ENV_KEY, self.VALUE, "SECRET-STDERR"):
                self.assertNotIn(secret, stream)
        self.assertEqual(out.getvalue(), "")
        self.assertIn("No Gemini key", err.getvalue())
        self.assertIn("gemini-magora", err.getvalue())

    def test_every_refusal_returns_2_sends_nothing_and_leaks_nothing(self) -> None:
        v = self.VALUE.encode()

        class Scope:  # what _fake_security needs of a test: addCleanup
            def __init__(self, stack): self.addCleanup = stack.callback

        def fake(**kw):
            return lambda scope: _fake_security(Scope(scope), **kw)

        def timeout(scope):
            _fake_security(Scope(scope), script="sleep 5\nprintf 'VALUE-SENTINEL\\n'\n")
            scope.enter_context(unittest.mock.patch.object(gr, "SECURITY_TIMEOUT", 1))

        def env_unset(scope):
            # the seam is the missing path (set by _refuses); only the key goes
            os.environ.pop("GEMINI_API_KEY", None)
            assert os.environ[SEAM] == SEAM_MISSING

        cases = {
            "missing item": fake(value=None),
            "empty": fake(value=b""),
            "timeout": timeout,
            "non-utf8": fake(value=b"\xff\xfe"),
            "whitespace": fake(value=v + b" x"),
            "non-latin-1": fake(value=v + "\u4e2d".encode()),
            "unlaunchable": fake(value=v, mode=0o600),
            "env branch unset": env_unset,
        }
        for label, setup in cases.items():
            with self.subTest(case=label):
                self._refuses(setup)


if __name__ == "__main__":
    unittest.main()
