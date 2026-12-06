"""Stage 0R process observer. Runs the UNMODIFIED application (app.main:app) in one uvicorn
process and records, from a daemon thread, cgroup v2 counters, process RSS, CPU time,
event-loop scheduling lag and a cumulative SQL statement count. It does not patch gateway,
pipeline or image code paths. Synthetic diagnostics only; no bodies or credentials logged."""
import asyncio
import json
import os
import resource
import threading
import time
from pathlib import Path

import uvicorn
from sqlalchemy import event
from sqlalchemy.engine import Engine

CG = Path("/sys/fs/cgroup")  # samples go to stdout (log pipe): no page cache added to the cgroup


def emit(row):
    os.write(1, (json.dumps(row) + "\n").encode())
state = {"sql": 0, "loop": None, "pending": None, "lags": []}


@event.listens_for(Engine, "before_cursor_execute")
def _count(conn, cursor, statement, parameters, context, executemany):
    state["sql"] += 1


_serve = uvicorn.Server.serve


async def serve(self, sockets=None):
    state["loop"] = asyncio.get_running_loop()
    return await _serve(self, sockets)


uvicorn.Server.serve = serve


def cg(name):
    try:
        return (CG / name).read_text().strip()
    except OSError:
        return None


def usage():
    row = {"time": time.time(), "pid": os.getpid()}
    try:
        for line in Path("/proc/self/status").read_text().splitlines():
            if line.startswith(("VmRSS:", "VmHWM:")):
                row[line.split(":")[0]] = int(line.split()[1]) * 1024
        row["current"] = int(cg("memory.current"))
        row["peak"] = int(cg("memory.peak"))
        stat = dict(line.split() for line in cg("memory.stat").splitlines())
        for key in ("anon", "file", "kernel", "shmem", "inactive_file", "active_file", "file_dirty"):
            row[key] = int(stat.get(key, 0))
    except (OSError, ValueError, TypeError):
        pass
    r = resource.getrusage(resource.RUSAGE_SELF)
    row.update(cpu_user=r.ru_utime, cpu_system=r.ru_stime, sql=state["sql"])
    return row


def pong(sent):
    state["lags"].append(time.monotonic() - sent)
    state["pending"] = None


def sampler():
    tick = 0
    emit({"event": "observer_ready", **usage(), "max": cg("memory.max"),
          "swap_max": cg("memory.swap.max"), "cpu_max": cg("cpu.max")})
    while True:
        time.sleep(0.05)
        tick += 1
        now = time.monotonic()
        loop = state["loop"]
        if loop is not None and state["pending"] is None and tick % 2 == 0:
            state["pending"] = now
            try:
                loop.call_soon_threadsafe(pong, now)
            except RuntimeError:
                state["pending"] = None
        row = usage()
        lags, state["lags"] = state["lags"], []
        pending = state["pending"]
        outstanding = now - pending if pending is not None else 0.0
        row["lag_s"] = round(max(lags + [outstanding]), 4)
        if tick % 20 == 0:
            row["events"] = cg("memory.events")
        emit({"event": "sample", **row})


threading.Thread(target=sampler, daemon=True).start()
uvicorn.run("app.main:app", host="0.0.0.0", port=8000, access_log=False)
