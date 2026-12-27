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


# stderr that is not exactly one well-formed `password: "<V>"` line. The Node
# tests carry the same twelve values.
UNEXPECTED = [
    b"", b"SENT\n", b'password: "SENT\n', b'password: "\n', b'password: ""\n',
    b"password:\n", b"password: SENT\n", b'password: "SENT"\r\n', b' password: "SENT"\n',
    b'\xef\xbb\xbfpassword: "SENT"\n', b'password: "SENT"\npassword: "SENT"\n',
    b'password: "SENT"\npassword: 0x090A\n',
]


def _render_g(value: bytes) -> bytes:
    """The `password:` line `security ... -g` prints for a stored value (spec §3
    item 2, measured on macOS 27.0.1)."""
    if not value:
        return b"password: \n"
    if all(0x20 <= b <= 0x7E and b != 0x5C for b in value):
        return _quoted(value)
    return b"password: 0x" + value.hex().upper().encode() + b"\n"


def _quoted(value: bytes) -> bytes:
    """The quoted form whatever the bytes, including ones the CLI would encode."""
    return b'password: "' + value + b'"\n'


def _fake_security(test: unittest.TestCase, value: bytes | None = None,
                   script: str | None = None, mode: int = 0o700,
                   stderr: bytes | None = None) -> str:
    """Write a fake `security`, point the seam at it for this test, return its dir.

    With `value` or `stderr` it serves `find-generic-password -g -s gemini-magora`
    and exits 44 for anything else. It prints attribute lines (SECRET-ATTR) on
    stdout; on stderr it prints `stderr` verbatim if given, else SECRET-STDERR
    and then the value as `-g` renders it. It records argv in <dir>/argv. With
    `script`, that sh body is used.
    """
    d = tempfile.mkdtemp(prefix="magora-security.")
    test.addCleanup(shutil.rmtree, d, True)
    if script is None:
        store = os.path.join(d, "stderr")
        if stderr is None and value is not None:
            stderr = b"SECRET-STDERR\n" + _render_g(value)
        if stderr is not None:
            with open(store, "wb") as fh:
                fh.write(stderr)
        script = ('printf "%s\\n" "$@" > "' + d + '/argv"\n'
                  '[ "$#" -eq 4 ] && [ "$1" = "find-generic-password" ] && [ "$2" = "-g" ] '
                  '&& [ "$3" = "-s" ] && [ "$4" = "gemini-magora" ] && [ -f "' + store + '" ] '
                  '|| { echo SECRET-STDERR >&2; exit 44; }\n'
                  'echo \'keychain: "SECRET-ATTR"\'\n'
                  'echo \'    "svce"<blob>="gemini-magora"\'\n'
                  'cat "' + store + '" >&2\n')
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
                             ["find-generic-password", "-g", "-s", "gemini-magora"])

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
        self._refuses_with("item is empty", value=b"")

    def test_timeout_refuses(self) -> None:
        # Sleep, THEN print a valid key: only the timeout can refuse this.
        _fake_security(self, script="sleep 5\necho 'password: \"valid-key\"' >&2\n")
        with unittest.mock.patch.object(gr, "SECURITY_TIMEOUT", 1):
            with self.assertRaises(gr.KeyUnavailable) as cm:
                self._quiet_load()
        self.assertIn("timed out", str(cm.exception))

    def _refuses_with(self, cause: str, **fake) -> str:
        """The keychain branch refuses with this cause, no env fallback, no leak."""
        _fake_security(self, **fake)
        os.environ["GEMINI_API_KEY"] = "env-key"
        with self.assertRaises(gr.KeyUnavailable) as cm:
            self._quiet_load()
        message = str(cm.exception)
        self.assertIn(cause, message)
        for secret in ("env-key", "SENT", "SECRET"):
            self.assertNotIn(secret, message)
        return message

    def test_non_utf8_refuses(self) -> None:
        self._refuses_with("not UTF-8", stderr=_quoted(b"\xff\xfe"))

    def test_hex_form_refuses(self) -> None:
        for value in (b"\t\n", b"SENT\x7f", b"SENT\\x", "SENT\u4e2d".encode()):
            with self.subTest(value=value):
                message = self._refuses_with("not printable ASCII", value=value)
                self.assertNotIn(value.hex().upper(), message)
        # The CLI sometimes appends an escaped rendering, so the line ends in a quote.
        self._refuses_with("not printable ASCII",
                           stderr=b'password: 0x090A  "\\011\\012"\n')

    def test_quoted_form_is_returned_verbatim(self) -> None:
        for value in ("090a", "0x41", 'a"b"c', '"'):
            with self.subTest(value=value):
                _fake_security(self, value.encode())
                self.assertEqual(self._quiet_load(), value)

    def test_edge_space_is_not_stripped(self) -> None:
        for value in (b" abc", b"abc "):
            with self.subTest(value=value):
                self._refuses_with("length=4)", value=value)

    def test_unexpected_output_refuses(self) -> None:
        self.assertEqual(len(UNEXPECTED), 12)
        for stderr in UNEXPECTED:
            with self.subTest(stderr=stderr):
                self._refuses_with("unexpected output", stderr=stderr)

    def test_control_characters_refuse_in_both_branches(self) -> None:
        for value in ("SENT\x01SENT", "SENT\x7fSENT"):
            self._both_branches(value, "control character (length=9)")
        # An environment variable cannot hold NUL, so this is keychain only.
        self._refuses_with("control character (length=9)",
                           stderr=_quoted(b"SENT\x00SENT"))

    def _both_branches(self, value: str, cause: str = "length=") -> None:
        for source in ("keychain", "env"):
            with self.subTest(source=source):
                if source == "keychain":
                    # Quoted whatever the bytes, so the value reaches _check.
                    _fake_security(self, stderr=_quoted(value.encode("utf-8")))
                else:
                    os.environ[SEAM] = SEAM_MISSING
                    os.environ["GEMINI_API_KEY"] = value
                with self.assertRaises(gr.KeyUnavailable) as cm:
                    self._quiet_load()
                self.assertIn(cause, str(cm.exception))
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
            ("non-utf8", dict(stderr=_quoted(b"\xff\xfe")), gr.KeyUnavailable),
            ("hex", dict(value=secret.encode() + b"\t"), gr.KeyUnavailable),
            ("unexpected", dict(stderr=b'password: "' + secret.encode() + b"\n"),
             gr.KeyUnavailable),
            ("control", dict(stderr=_quoted(secret.encode() + b"\x01")), gr.KeyUnavailable),
            ("whitespace", dict(value=(secret + " x").encode()), gr.KeyUnavailable),
            ("unlaunchable", dict(value=secret.encode(), mode=0o600), gr.KeyUnavailable),
            ("failing", dict(script="echo 'password: \"" + secret + "\"' >&2; exit 1\n"),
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
            for secret in (self.ENV_KEY, self.VALUE, "SECRET-STDERR", "SECRET-ATTR"):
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
            _fake_security(Scope(scope), script="sleep 5\necho 'password: \"VALUE-SENTINEL\"' >&2\n")
            scope.enter_context(unittest.mock.patch.object(gr, "SECURITY_TIMEOUT", 1))

        def env_unset(scope):
            # the seam is the missing path (set by _refuses); only the key goes
            os.environ.pop("GEMINI_API_KEY", None)
            assert os.environ[SEAM] == SEAM_MISSING

        def env_key(value):
            return lambda scope: os.environ.__setitem__("GEMINI_API_KEY", value)

        cases = {
            "missing item": fake(value=None),
            "empty": fake(value=b""),
            "timeout": timeout,
            "non-utf8": fake(stderr=_quoted(b"\xff\xfe")),
            "whitespace": fake(value=v + b" x"),
            "non-latin-1, hex form": fake(value=v + "\u4e2d".encode()),
            "non-latin-1, quoted": fake(stderr=_quoted(v + "\u4e2d".encode())),
            "hex form": fake(value=v + b"\t"),
            "unexpected output": fake(stderr=b'password: "' + v + b"\n"),
            "NUL": fake(stderr=_quoted(v + b"\x00b")),
            "env U+0001": env_key(self.VALUE + "\x01"),
            "env U+007F": env_key(self.VALUE + "\x7f"),
            "unlaunchable": fake(value=v, mode=0o600),
            "env branch unset": env_unset,
        }
        for label, setup in cases.items():
            with self.subTest(case=label):
                self._refuses(setup)


if __name__ == "__main__":
    unittest.main()
