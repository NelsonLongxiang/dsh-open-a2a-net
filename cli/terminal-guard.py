"""Private DSH terminal-bash launcher on 64-bit Windows. Run only via A2A's host adapter.

The PTY, stdin and output all belong to DSH. This process owns one unnamed job.
Its handle is never inherited. Closing it also kills detached descendants.
"""
import ctypes as c
from ctypes import byref, sizeof
import json
import os
from pathlib import Path
import signal
import subprocess
import sys
import time

kernel = c.WinDLL("kernel32", use_last_error=True)
D, U, H, W, BOOL = c.c_uint32, c.c_uint64, c.c_void_p, c.c_wchar_p, c.c_int32


def api(name, result, *args):
    fn = getattr(kernel, name)
    fn.argtypes = args
    fn.restype = result
    return fn


def checked(result):
    if not result:
        raise c.WinError(c.get_last_error())
    return result


def struct(name, *groups):
    fields = [(kind_name, kind) for kind, names in groups for kind_name in names.split()]
    return type(name, (c.Structure,), {"_fields_": fields})


Basic = struct("Basic", (U, "processTime jobTime"), (D, "flags"), (U, "minWS maxWS"),
               (D, "active"), (U, "affinity"), (D, "priority scheduling"))
Limits = struct("Limits", (Basic, "base"), (U * 6, "io"), (U, "processMem jobMem peakProc peakJob"))
Notify = struct("Notify", (U, "r w time jobMem"), (D, "tolerance interval flags"))
Port = struct("Port", (H, "key port"))
Startup = struct("Startup", (D, "cb"), (W, "reserved desktop title"),
                 (D, "x y cx cy countX countY fill flags"), (c.c_uint16, "show reserved2"),
                 (H, "ptr inH outH errH"))
StartupEx = struct("StartupEx", (Startup, "si"), (H, "attributes"))
Process = struct("Process", (H, "process thread"), (D, "pid tid"))
Members = struct("Members", (D, "count given"), (U * 64, "ids"))

create_job = api("CreateJobObjectW", H, H, W)
set_info = api("SetInformationJobObject", BOOL, H, D, H, D)
query = api("QueryInformationJobObject", BOOL, H, D, H, D, H)
terminate = api("TerminateJobObject", BOOL, H, D)
close = api("CloseHandle", BOOL, H)
make_port = api("CreateIoCompletionPort", H, H, H, U, D)
receive = api("GetQueuedCompletionStatus", BOOL, H, H, H, H, D)
init = api("InitializeProcThreadAttributeList", BOOL, H, D, D, H)
update = api("UpdateProcThreadAttribute", BOOL, H, D, U, H, U, H, H)
release = api("DeleteProcThreadAttributeList", None, H)
launch = api("CreateProcessW", BOOL, W, W, H, H, BOOL, D, H, W, H, H)
resume = api("ResumeThread", D, H)
open_process = api("OpenProcess", H, D, BOOL, D)
wait = api("WaitForSingleObject", D, H, D)
exit_code = api("GetExitCodeProcess", BOOL, H, H)
process_times = api("GetProcessTimes", BOOL, H, H, H, H, H)
image_name = api("QueryFullProcessImageNameW", BOOL, H, D, W, H)
in_job = api("IsProcessInJob", BOOL, H, H, H)

JOB_MEMORY, ACTIVE_PROCESS, KILL_ON_CLOSE = 0x200, 0x8, 0x2000
JOB_LIST = 0x2000D
EXTENDED_STARTUPINFO, UNICODE_ENVIRONMENT, SUSPENDED = 0x80000, 0x400, 4


def alive(handle):
    status = wait(handle, 0)
    if status not in (0, 258):
        raise c.WinError(c.get_last_error())
    return status == 258


def configure(job, port, amount):
    def set_value(kind, value):
        checked(set_info(job, kind, byref(value), sizeof(value)))

    limits = Limits()
    limits.base.flags = KILL_ON_CLOSE | JOB_MEMORY | ACTIVE_PROCESS
    limits.base.active = 64
    limits.jobMem = amount
    set_value(9, limits)
    set_value(7, Port(1, port))
    # Notification before the hard limit catches steady growth as well as a rejected allocation.
    notify = Notify()
    notify.jobMem = amount * 95 // 100
    notify.flags = JOB_MEMORY
    set_value(12, notify)


def members(job):
    ids = Members()
    checked(query(job, 3, byref(ids), sizeof(ids), None))
    if ids.count != ids.given:
        raise RuntimeError("incomplete job observation")
    return list(ids.ids[:ids.given])


def observe(job, held):
    """Keep object handles and creation times so a reused PID never counts as a survivor."""
    for identity, handle in list(held.items()):
        if not alive(handle):
            close(handle)
            del held[identity]
    known = {pid for pid, _, _ in held}
    for pid in members(job):
        if pid in known:
            continue
        handle = open_process(0x101000, False, pid)  # SYNCHRONIZE | QUERY_LIMITED_INFORMATION
        if not handle:
            if pid in members(job):
                raise c.WinError(c.get_last_error())
            continue
        try:
            belongs = BOOL()
            checked(in_job(handle, job, byref(belongs)))
            if not belongs.value or not alive(handle):
                continue
            created, end, system, user = U(), U(), U(), U()
            checked(process_times(handle, byref(created), byref(end), byref(system), byref(user)))
            name, length = c.create_unicode_buffer(32768), D(32768)
            filename = Path(name.value).name if image_name(handle, 0, name, byref(length)) else "unknown"
            held[(pid, created.value, filename)] = handle
            handle = None
        finally:
            if handle:
                close(handle)


def start(job, bash, pi, control):
    # Only DSH's prompt markers and an explicit environment enter Bash. No ambient auth variables.
    env = {k: os.environ[k] for k in ("SystemRoot", "WINDIR", "TEMP", "TMP", "PS1", "PROMPT_COMMAND")
           if k in os.environ}
    env.update(TERM="dumb", PAGER="cat", GIT_PAGER="cat", HOME=os.getcwd(), HISTFILE="/dev/null",
               LANG="C.UTF-8", MSYSTEM="MINGW64", CHERE_INVOKING="1",
               PATH=os.pathsep.join((str(bash.parent), str(bash.parents[2] / "mingw64" / "bin"),
                                      os.path.join(os.environ["SystemRoot"], "System32"))))
    # A created process can still die during MSYS console allocation. Only Bash's first
    # prompt acknowledges readiness. The path stays in an environment value, never shell code.
    env["A2A_READY"] = (control / "ready").as_posix()
    env["PROMPT_COMMAND"] = (env.get("PROMPT_COMMAND") or ":") + (
        '; if [[ -n ${A2A_READY-} ]]; then printf 1 > "$A2A_READY"; unset A2A_READY; fi')
    block = c.create_unicode_buffer("\0".join(k + "=" + v for k, v in sorted(env.items(), key=lambda kv: kv[0].upper())) + "\0\0")
    command = c.create_unicode_buffer(subprocess.list2cmdline(
        [str(bash), "--noprofile", "--norc", "--noediting", "-i"]))
    length = U()
    init(None, 1, 0, byref(length))
    checked(length.value)
    attrs = c.create_string_buffer(length.value)
    checked(init(attrs, 1, 0, byref(length)))
    try:
        # Atomic job assignment at creation. Never fall back to starting an unguarded shell.
        jobs = (H * 1)(job)
        checked(update(attrs, 0, JOB_LIST, jobs, sizeof(jobs), None, None))
        info = StartupEx()
        info.si.cb = sizeof(info)
        info.si.flags = 1  # STARTF_USESHOWWINDOW, SW_HIDE
        info.attributes = c.addressof(attrs)
        checked(launch(str(bash), command, None, None, False,
                       EXTENDED_STARTUPINFO | UNICODE_ENVIRONMENT | SUSPENDED,
                       block, os.getcwd(), byref(info), byref(pi)))
    finally:
        release(attrs)
    try:
        if members(job) != [pi.pid]:
            raise RuntimeError("unexpected job")
        if resume(pi.thread) == 0xFFFFFFFF:
            raise c.WinError(c.get_last_error())
    finally:
        close(pi.thread)


def publish(control, **state):
    staging = control / "pending"
    staging.write_text(json.dumps(state), encoding="utf-8")
    staging.replace(control / "state")


def watch(job, port, owner, pi, control, until, held):
    event, key, value = D(), U(), H()
    reported = None
    while True:
        observe(job, held)
        if (reported is not None or (control / "ready").is_file()) and alive(pi.process):
            # Only the presence of another job member crosses this boundary, never its argv.
            programs = any(pid != pi.pid for pid, _, _ in held)
            if programs != reported:
                publish(control, running=True, programs=programs)
                reported = programs
        if receive(port, byref(event), byref(key), byref(value), 30):
            if event.value in (10, 11):  # JOB_MEMORY_LIMIT or the single configured NOTIFICATION_LIMIT
                return "memory", 137
        elif c.get_last_error() != 258:
            raise c.WinError(c.get_last_error())
        if not alive(owner):
            return "host-gone", 125
        if not alive(pi.process):
            code = D()
            checked(exit_code(pi.process, byref(code)))
            return "shell-exit", code.value
        if (control / "stop").exists():
            return "closed", 0
        if time.monotonic() >= until:
            return "deadline", 124


def main():
    program, parent, folder, memory, lifetime = sys.argv[1:]
    control = Path(folder)
    if sizeof(H) != 8 or os.getppid() != int(parent) or not control.is_absolute():
        raise RuntimeError("invalid supervisor")
    owner = checked(open_process(0x100000, False, int(parent)))  # SYNCHRONIZE, no kill rights
    group = (D * 4)()
    if kernel.GetConsoleProcessList(group, 4) != 1 or group[0] != os.getpid():
        raise RuntimeError("expected a private pseudoconsole")
    checked(kernel.SetConsoleCP(65001))
    checked(kernel.SetConsoleOutputCP(65001))
    signal.signal(signal.SIGINT, lambda *_: None)
    job = checked(create_job(None, None))
    port = checked(make_port(H(-1), None, 0, 1))
    pi = Process()
    held, leftovers = {}, []
    try:
        configure(job, port, int(memory) * 1024 * 1024)
        if not alive(owner):
            return 125
        start(job, Path(program), pi, control)
        reason, code = watch(job, port, owner, pi, control, time.monotonic() + int(lifetime) / 1000, held)
        observe(job, held)
        if members(job):
            checked(terminate(job, code))
        deadline = time.monotonic() + 2
        while members(job) or alive(pi.process) or any(alive(h) for h in held.values()):
            if time.monotonic() >= deadline:
                reason = "cleanup-unconfirmed"
                leftovers = [{"pid": pid, "name": name} for (pid, _, name), h in held.items() if alive(h)]
                break
            time.sleep(0.01)
    finally:
        close(job)
        close(port)
        for handle in held.values():
            close(handle)
        if pi.process:
            close(pi.process)
    publish(control, running=False, reason=reason, exitCode=code, leftovers=leftovers)
    # Keep ConPTY attached until DSH closes this specific session, with a bounded fallback.
    until = time.monotonic() + 5
    while alive(owner) and time.monotonic() < until:
        time.sleep(0.04)
    close(owner)
    return code


if __name__ == "__main__":
    try:
        status = main()
    except Exception:
        # The adapter will refuse to claim a clean stop without a positive receipt.
        status = 126
    sys.exit(status)
