"""Публичные входы Windows-уведомлений через границы Win32 и PowerShell."""

import base64
import ctypes
import hashlib
import io
import json
import os
import subprocess
import sys
import types
from unittest.mock import Mock, call

import notification
import notify_focus
import pytest

REAL_PLATFORM = sys.platform
WIN = pytest.mark.skipif(REAL_PLATFORM != "win32", reason="настоящий Win32 API")


def _wintypes_stub() -> types.ModuleType:
    stub = types.ModuleType("ctypes.wintypes")
    stub.DWORD = ctypes.c_uint32  # type: ignore[attr-defined]
    stub.LONG = ctypes.c_int32  # type: ignore[attr-defined]
    stub.BOOL = ctypes.c_int  # type: ignore[attr-defined]
    stub.UINT = ctypes.c_uint  # type: ignore[attr-defined]
    stub.WCHAR = ctypes.c_wchar  # type: ignore[attr-defined]
    stub.HANDLE = ctypes.c_void_p  # type: ignore[attr-defined]
    stub.HWND = ctypes.c_void_p  # type: ignore[attr-defined]
    stub.LPWSTR = ctypes.c_wchar_p  # type: ignore[attr-defined]
    stub.LPCWSTR = ctypes.c_wchar_p  # type: ignore[attr-defined]
    stub.LPVOID = ctypes.c_void_p  # type: ignore[attr-defined]

    class FILETIME(ctypes.Structure):
        _fields_ = [("dwLowDateTime", ctypes.c_uint32), ("dwHighDateTime", ctypes.c_uint32)]

    stub.FILETIME = FILETIME  # type: ignore[attr-defined]
    return stub


class Win32:
    def __init__(self, patch):
        self.patch = patch
        self.kernel = Mock()
        self.user = Mock()
        if REAL_PLATFORM != "win32":
            stub = _wintypes_stub()
            patch.setitem(sys.modules, "ctypes.wintypes", stub)
            patch.setattr(ctypes, "wintypes", stub, raising=False)
        patch.setattr(
            ctypes, "WinDLL", lambda name, **_: {"kernel32": self.kernel, "user32": self.user}[name], raising=False
        )
        self.kernel.AttachConsole.return_value = True
        self.kernel.GetConsoleWindow.return_value = 98
        self.user.GetAncestor.return_value = 99
        self.console("ConsoleWindowClass")
        self.processes({}, {})

    def console(self, kind):
        def set_text(buffer, value):
            buffer.value = value
            return len(value)

        self.kernel.GetConsoleTitleW.side_effect = lambda buf, size: set_text(buf, "Claude Code")
        self.user.GetClassNameW.side_effect = lambda hwnd, buf, size: set_text(buf, kind)

    def processes(self, tree, births):
        rows = iter(tree.items())

        def next_process(handle, ptr):
            row = next(rows, None)
            if row:
                pid, (parent, image) = row
                entry = ptr._obj
                entry.th32ProcessID, entry.th32ParentProcessID, entry.szExeFile = pid, parent, image
            return row is not None

        def process_times(pid, created, *_):
            created._obj.dwHighDateTime, created._obj.dwLowDateTime = divmod(births[pid], 2**32)
            return True

        self.kernel.CreateToolhelp32Snapshot.return_value = 100
        self.kernel.Process32FirstW.side_effect = self.kernel.Process32NextW.side_effect = next_process
        self.kernel.OpenProcess.side_effect = lambda access, inherit, pid: pid if births.get(pid) else 0
        self.kernel.GetExitCodeProcess.side_effect = lambda pid, code: setattr(code._obj, "value", 259) or True
        self.kernel.GetProcessTimes.side_effect = process_times


@pytest.fixture
def win32(monkeypatch):
    with monkeypatch.context() as patch:
        patch.setattr(sys, "platform", "win32")
        yield Win32(patch)


@pytest.fixture
def terminal(win32):
    for key in (
        "CLAUDE_CODE_ENTRYPOINT",
        "CLAUDE_AGENT_SDK_VERSION",
        "T3CODE_THREAD_ID",
        "CODEX_INTERNAL_ORIGINATOR_OVERRIDE",
    ):
        win32.patch.delenv(key, raising=False)
    return win32


@pytest.mark.parametrize(
    ("title", "body"),
    [("проект: вопрос", 'Путь "C:\\x\\y" и $(rm) `whoami`'), ("a'b", "строка; & | > <")],
)
@pytest.mark.parametrize("with_host", [False, True])
def test_popup_arguments_are_data(win32, title, body, with_host):
    born = 133000000000000001
    if with_host:
        win32.processes({12: (4321, "python.exe"), 4321: (0, "claude.exe")}, {12: born + 1, 4321: born})
        win32.patch.setattr(os, "getpid", lambda: 12)
    start = Mock()
    win32.patch.setattr(subprocess, "Popen", start)
    notification.show(title, body, "sess-1")
    start.assert_called_once()
    cmd = start.call_args.args[0]
    assert isinstance(cmd, list) and not start.call_args.kwargs.get("shell")
    args = dict(zip(cmd[cmd.index("-Title") :: 2], cmd[cmd.index("-Title") + 1 :: 2]))
    assert [base64.b64decode(args[key]).decode() for key in ("-Title", "-Body")] == [title, body]
    assert args["-Session"] == hashlib.sha256(b"sess-1").hexdigest()
    assert args["-FocusPython"] == "python"
    assert (args.get("-FocusPid"), args.get("-FocusBorn")) == (("4321", str(born)) if with_host else (None, None))


@pytest.mark.parametrize("failures", [0, 1, 2])
def test_popup_launch_fallback(win32, failures):
    start = Mock(side_effect=[OSError("fixture")] * failures + [None])
    win32.patch.setattr(subprocess, "Popen", start)
    if failures == 2:
        with pytest.raises(OSError):
            notification.show("t", "b", "sess-1")
    else:
        notification.show("t", "b", "sess-1")
    flags = [invocation.kwargs["creationflags"] for invocation in start.call_args_list]
    assert len(flags) == min(failures + 1, 2)
    assert all(flag & 0x08000000 for flag in flags)
    assert [bool(flag & 0x01000000) for flag in flags] == [True, False][: len(flags)]


def test_popup_failure_is_quiet(terminal, capsys):
    raw = b'{"hook_event_name":"Notification","session_id":"sess-1","message":"ready"}'
    terminal.patch.setattr(sys, "stdin", io.TextIOWrapper(io.BytesIO(raw), encoding="utf-8"))
    start = Mock(side_effect=OSError("fixture"))
    terminal.patch.setattr(subprocess, "Popen", start)
    assert notification.main() == 0
    assert capsys.readouterr() == ("", "harness hooks: notification unavailable\n")
    assert start.call_count == 2


def test_submit_closes_only_own_session(terminal, capsys):
    win32 = terminal
    start = Mock()
    win32.patch.setattr(subprocess, "Popen", start)
    win32.kernel.OpenEventW.return_value = 42
    for sid, hosted in [("sess-A", False), ("sess-A", False), ("sess-B", True)]:
        if hosted:
            win32.patch.setenv("CLAUDE_CODE_ENTRYPOINT", "sdk-cli")
        raw = json.dumps({"hook_event_name": "UserPromptSubmit", "session_id": sid}).encode()
        win32.patch.setattr(sys, "stdin", io.TextIOWrapper(io.BytesIO(raw), encoding="utf-8"))
        assert notification.main() == 0
    key = hashlib.sha256(b"sess-A").hexdigest()
    assert win32.kernel.OpenEventW.call_args_list == [call(0x0002, False, "Local\\ClaudeAlert-" + key)] * 2
    assert win32.kernel.SetEvent.call_args_list == win32.kernel.CloseHandle.call_args_list == [call(42)] * 2
    start.assert_not_called()
    assert capsys.readouterr() == ("", "")


@WIN
def test_close_session_signals_only_own_window():
    import ctypes
    from ctypes import wintypes

    k32 = ctypes.WinDLL("kernel32", use_last_error=True)
    k32.CreateEventW.restype = wintypes.HANDLE
    k32.CreateEventW.argtypes = [wintypes.LPVOID, wintypes.BOOL, wintypes.BOOL, wintypes.LPCWSTR]
    k32.WaitForSingleObject.argtypes = [wintypes.HANDLE, wintypes.DWORD]
    k32.CloseHandle.argtypes = [wintypes.HANDLE]
    tag = f"test-{os.getpid()}"
    own, other = (
        k32.CreateEventW(None, True, False, "Local\\ClaudeAlert-" + hashlib.sha256(f"{tag}-{s}".encode()).hexdigest())
        for s in ("A", "B")
    )
    try:
        notification.close_session(f"{tag}-A")
        notification.close_session(f"{tag}-A")
        notification.close_session(f"{tag}-C")  # окна нет - тихо
        assert (k32.WaitForSingleObject(own, 0), k32.WaitForSingleObject(other, 0)) == (0, 0x102)
    finally:
        k32.CloseHandle(own)
        k32.CloseHandle(other)


@pytest.mark.parametrize(("window", "expected"), [(98, 99), (0, 0)])
def test_classic_console_detaches(win32, window, expected):
    win32.kernel.GetConsoleWindow.return_value = window
    assert notify_focus.focus(123) == expected
    win32.kernel.AttachConsole.assert_called_once_with(123)
    assert win32.kernel.FreeConsole.call_count == 2


@pytest.mark.parametrize("error", [None, RuntimeError("fixture")])
def test_duplicate_title_restores_original(win32, error):
    win32.console("CASCADIA_HOSTING_WINDOW_CLASS")
    replies = [
        subprocess.CompletedProcess([], 0, stdout="many"),
        error or subprocess.CompletedProcess([], 0, stdout="selected"),
    ]
    run = Mock(side_effect=replies)
    win32.patch.setattr(subprocess, "run", run)
    if error:
        with pytest.raises(RuntimeError, match="fixture"):
            notify_focus.focus(123)
    else:
        assert notify_focus.focus(123) == 99
    token, restored = [invocation.args[0] for invocation in win32.kernel.SetConsoleTitleW.call_args_list]
    assert token.startswith("* claude-alert ") and restored == "Claude Code"
    for invocation, (title, timeout) in zip(run.call_args_list, [("Claude Code", 5), (token, 7)], strict=True):
        cmd = invocation.args[0]
        assert cmd[0] == "powershell.exe" and cmd[-2] == "-EncodedCommand"
        script = base64.b64decode(cmd[-1]).decode("utf-16-le")
        assert base64.b64encode(title.encode()).decode() in script
        assert invocation.kwargs["timeout"] == timeout
    assert win32.kernel.FreeConsole.call_count == 2


_CHAIN = {
    10: (20, "python.exe"),
    20: (30, "bash.exe"),
    30: (40, "claude.exe"),
    40: (50, "claude.exe"),
    50: (0, "wt.exe"),
}
_BORN = {10: 500, 20: 400, 30: 300, 40: 200, 50: 100}


def _long_chain(depth):
    """claude.exe - предок номер depth процесса 1."""
    procs = {pid: (pid + 1, "bash.exe") for pid in range(1, depth + 1)}
    procs[depth + 1] = (0, "claude.exe")
    return procs, {pid: 1000 - pid for pid in procs}, 1


@pytest.mark.parametrize(
    ("procs", "born", "start", "host"),
    [
        (_CHAIN, _BORN, 10, (30, 300)),  # ближайший claude.exe
        ({**_CHAIN, 30: (40, "Claude.EXE")}, _BORN, 10, (30, 300)),
        ({10: (20, "python.exe"), 20: (10, "bash.exe")}, {10: 2, 20: 1}, 10, None),  # цикл
        (*_long_chain(32), (33, 967)),
        (*_long_chain(33), None),  # дальше 32 предков
        ({10: (20, "python.exe")}, {10: 2}, 10, None),  # предка нет в снимке
        (_CHAIN, {**_BORN, 20: None}, 10, None),  # предок умер
        (_CHAIN, {**_BORN, 30: 600}, 10, None),  # PID родителя занят процессом новее потомка
    ],
)
def test_stale_focus_target_is_ignored(win32, procs, born, start, host):
    win32.processes(procs, born)
    win32.patch.setattr(os, "getpid", lambda: start)
    assert notify_focus.find_host() == host


_FOCUSED, _REFUSED = (0, "777", 1), (1, "", 0)  # код выхода, stdout, вызовов focus


@pytest.mark.parametrize(
    ("argv", "alive_born", "expected"),
    [
        (["--pid", "30", "--born", "300"], 300, _FOCUSED),
        (["--pid", "30", "--born", "300"], 301, _REFUSED),  # PID занят другим процессом
        (["--pid", "30", "--born", "300"], None, _REFUSED),  # процесс исчез
        (["sess-1"], 300, _REFUSED),  # позиционный session_id больше не поддерживается
        (["--pid", "-30", "--born", "300"], 300, _REFUSED),
        (["--pid", "30", "--born", "x"], 300, _REFUSED),
    ],
)
def test_focus_cli_checks_target(win32, capsys, argv, alive_born, expected):
    win32.processes({}, {30: alive_born})
    win32.user.GetAncestor.return_value = 777
    result = notify_focus.main(argv)
    assert (result, capsys.readouterr().out.strip(), win32.kernel.AttachConsole.call_count) == expected


@WIN
def test_native_process_queries():
    procs = notify_focus._snapshot()
    assert procs[os.getpid()][0] == os.getppid()
    born = notify_focus._birth(os.getpid())
    assert born is not None and born > 0
    assert notify_focus._birth(0) is None
