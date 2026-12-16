#!/usr/bin/env python3
"""Interleaved server benchmark matrix for already-built t3code artifacts.

The runner intentionally knows only process control, memory measurement, and
artifact preparation. User-flow traffic lives in ws-load.ts so Linux and macOS
run the same authenticated RPC scenarios against the same artifact hash.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import platform
import re
import shutil
import signal
import statistics
import subprocess
import sys
import tarfile
import tempfile
import threading
import time
import urllib.error
import urllib.request
import zipfile
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

SCHEMA_VERSION = 1
EXECUTABLE_NAMES = {"t3", "t3-island"}


def utc_now() -> str:
    return datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def run_command(args: list[str], cwd: Path | None = None) -> str:
    result = subprocess.run(args, cwd=cwd, capture_output=True, text=True)
    if result.returncode != 0:
        raise RuntimeError(f"command failed: {' '.join(args)}\n{result.stderr[-1000:]}")
    return result.stdout


def git_commit(repo: Path) -> str | None:
    try:
        return run_command(["git", "rev-parse", "HEAD"], repo).strip()
    except Exception:
        return None


def git_dirty(repo: Path) -> bool | None:
    try:
        return bool(run_command(["git", "status", "--porcelain"], repo).strip())
    except Exception:
        return None


def extract_archive(archive: Path, target: Path) -> None:
    target.mkdir(parents=True, exist_ok=True)
    with archive.open("rb") as handle:
        magic = handle.read(4)
    if magic.startswith(b"PK\x03\x04"):
        with zipfile.ZipFile(archive) as zf:
            for info in zf.infolist():
                extracted = zf.extract(info, target)
                mode = info.external_attr >> 16
                if mode:
                    os.chmod(extracted, mode)
        return
    try:
        with tarfile.open(archive) as tf:
            tf.extractall(target)
        return
    except tarfile.TarError:
        pass
    # Python tarfile has no zstd filter on every supported runner. Defer that shape
    # to the platform tar where the runner image provides zstd support.
    result = subprocess.run(["tar", "-xf", str(archive), "-C", str(target)], capture_output=True, text=True)
    if result.returncode != 0:
        raise RuntimeError(f"could not extract {archive}: {result.stderr[-800:]}")


def find_server_executable(root: Path) -> Path:
    matches: list[Path] = []
    for path in root.rglob("*"):
        if path.name in EXECUTABLE_NAMES and path.is_file():
            matches.append(path)
    if not matches:
        raise RuntimeError(f"no t3/t3-island executable found under {root}")
    matches.sort(key=lambda path: (len(path.relative_to(root).parts), path.name != "t3-island", str(path)))
    executable = matches[0]
    executable.chmod(executable.stat().st_mode | 0o111)
    return executable


def free_port() -> int:
    import socket

    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return int(sock.getsockname()[1])


def http_ready(port: int, timeout: float = 1.0) -> bool:
    try:
        with urllib.request.urlopen(f"http://127.0.0.1:{port}/pair", timeout=timeout) as response:
            return response.status == 200
    except (OSError, urllib.error.URLError):
        return False


def process_tree(root_pid: int) -> list[int]:
    result = subprocess.run(["ps", "-eo", "pid=,ppid="], capture_output=True, text=True)
    children: dict[int, list[int]] = {}
    for line in result.stdout.splitlines():
        parts = line.split()
        if len(parts) != 2:
            continue
        try:
            pid, ppid = int(parts[0]), int(parts[1])
        except ValueError:
            continue
        children.setdefault(ppid, []).append(pid)
    seen = {root_pid}
    stack = [root_pid]
    while stack:
        pid = stack.pop()
        for child in children.get(pid, []):
            if child not in seen:
                seen.add(child)
                stack.append(child)
    return sorted(seen)


def linux_pss_mb(pids: list[int]) -> float | None:
    total_kb = 0
    found = False
    for pid in pids:
        try:
            with open(f"/proc/{pid}/smaps_rollup") as handle:
                for line in handle:
                    if line.startswith("Pss:"):
                        total_kb += int(line.split()[1])
                        found = True
                        break
        except (OSError, ValueError, IndexError):
            continue
    return round(total_kb / 1024, 1) if found else None


def memory_amount_mb(value: float, unit: str) -> float:
    scale = {"B": 1 / (1024 * 1024), "KB": 1 / 1024, "MB": 1, "GB": 1024, "TB": 1024 * 1024}
    return value * scale[unit]


def darwin_physical_footprint_mb(pids: list[int]) -> float | None:
    total_mb = 0.0
    found = False
    pattern = re.compile(r"phys_footprint:\s*([0-9.]+)\s*([KMGT]?B)")
    for pid in pids:
        try:
            result = subprocess.run(
                ["footprint", "-p", str(pid)],
                capture_output=True,
                text=True,
                timeout=3,
            )
        except (OSError, subprocess.TimeoutExpired):
            continue
        match = pattern.search(result.stdout)
        if match is None:
            continue
        total_mb += memory_amount_mb(float(match.group(1)), match.group(2))
        found = True
    return round(total_mb, 1) if found else None


def ps_rss_mb(pids: list[int]) -> float | None:
    if not pids:
        return None
    result = subprocess.run(
        ["ps", "-o", "rss=", "-p", ",".join(str(pid) for pid in pids)],
        capture_output=True,
        text=True,
    )
    total_kb = 0
    found = False
    for line in result.stdout.splitlines():
        try:
            total_kb += int(line.strip())
            found = True
        except ValueError:
            continue
    return round(total_kb / 1024, 1) if found else None


def memory_mb(root_pid: int) -> tuple[float | None, str]:
    pids = process_tree(root_pid)
    if platform.system() == "Linux":
        return linux_pss_mb(pids), "linux-pss-tree-mb"
    if platform.system() == "Darwin":
        footprint_mb = darwin_physical_footprint_mb(pids)
        if footprint_mb is not None:
            return footprint_mb, "darwin-physical-footprint-tree-mb"
        return ps_rss_mb(pids), "darwin-rss-tree-mb"
    return ps_rss_mb(pids), "rss-tree-mb"


def read_pairing_token(log_path: Path, timeout_seconds: float = 10) -> str:
    deadline = time.monotonic() + timeout_seconds
    pattern = re.compile(r"token=([A-Za-z0-9_-]+)")
    while time.monotonic() < deadline:
        try:
            text = log_path.read_text(errors="replace")
        except OSError:
            text = ""
        match = pattern.search(text)
        if match:
            return match.group(1)
        time.sleep(0.1)
    raise RuntimeError(f"pairing token did not appear in {log_path}")


def percentile(samples: list[float], fraction: float) -> float | None:
    if not samples:
        return None
    ordered = sorted(samples)
    return round(ordered[min(len(ordered) - 1, int(len(ordered) * fraction))], 2)


@dataclass
class Variant:
    name: str
    artifact: Path
    extracted: Path
    executable: Path
    artifact_sha256: str
    artifact_bytes: int
    executable_sha256: str


def prepare_variant(spec: str, workdir: Path) -> Variant:
    if "=" not in spec:
        raise RuntimeError(f"variant must use name=path: {spec}")
    name, artifact_text = spec.split("=", 1)
    if not name or not artifact_text:
        raise RuntimeError(f"variant must use name=path: {spec}")
    artifact = Path(artifact_text).expanduser().resolve()
    if not artifact.is_file():
        raise RuntimeError(f"variant artifact is not a file: {artifact}")
    extracted = workdir / "artifacts" / name
    extract_archive(artifact, extracted)
    executable = find_server_executable(extracted)
    return Variant(
        name=name,
        artifact=artifact,
        extracted=extracted,
        executable=executable,
        artifact_sha256=sha256_file(artifact),
        artifact_bytes=artifact.stat().st_size,
        executable_sha256=sha256_file(executable),
    )


class MemorySampler:
    def __init__(self, pid: int, measure: Any = memory_mb):
        self.pid = pid
        self.measure = measure
        self.samples: list[float] = []
        self.errors = 0
        self.stop_event = threading.Event()
        self.thread = threading.Thread(target=self._run, daemon=True)

    def _run(self) -> None:
        while not self.stop_event.is_set():
            value, _unit = self.measure(self.pid)
            if value is None:
                self.errors += 1
            else:
                self.samples.append(value)
            self.stop_event.wait(0.2)

    def __enter__(self) -> "MemorySampler":
        self.thread.start()
        return self

    def __exit__(self, *_args: object) -> None:
        self.stop_event.set()
        self.thread.join(timeout=3)

    def summary(self) -> dict[str, Any]:
        return {
            "peakMb": round(max(self.samples), 1) if self.samples else None,
            "p95Mb": percentile(self.samples, 0.95),
            "sampleCount": len(self.samples),
            "sampleErrors": self.errors,
        }


def run_ws_load(
    repo: Path,
    port: int,
    pairing_token: str,
    scenarios: str,
    workers: int,
    duration_ms: int,
) -> list[dict[str, Any]]:
    vpx = repo / "node_modules" / ".bin" / "vpx"
    command = [str(vpx) if vpx.exists() else "vpx"]
    command += [
        str(repo / "benchmarks" / "scriptc" / "ws-load.ts"),
        "--origin",
        f"http://127.0.0.1:{port}",
        "--pairing-token",
        pairing_token,
        "--workers",
        str(workers),
        "--duration-ms",
        str(duration_ms),
        "--scenario",
        scenarios,
    ]
    result = subprocess.run(command, cwd=repo, capture_output=True, text=True, timeout=max(60, duration_ms * 4 // 1000))
    if result.returncode != 0:
        raise RuntimeError(f"ws-load failed\nstdout={result.stdout[-1000:]}\nstderr={result.stderr[-2000:]}")
    lines = [line for line in result.stdout.splitlines() if line.strip()]
    return json.loads(lines[-1])


def stop_process(process: subprocess.Popen[Any]) -> None:
    if process.poll() is not None:
        return
    try:
        os.killpg(process.pid, signal.SIGTERM)
    except (ProcessLookupError, PermissionError):
        process.terminate()
    try:
        process.wait(timeout=5)
    except subprocess.TimeoutExpired:
        try:
            os.killpg(process.pid, signal.SIGKILL)
        except (ProcessLookupError, PermissionError):
            process.kill()
        process.wait(timeout=5)


def measure_variant_run(
    variant: Variant,
    run_index: int,
    workdir: Path,
    repo: Path,
    scenarios: str,
    workers: int,
    duration_ms: int,
    idle_seconds: float,
    settle_seconds: float,
) -> dict[str, Any]:
    port = free_port()
    run_home = workdir / "homes" / f"{variant.name}-{run_index}"
    shutil.rmtree(run_home, ignore_errors=True)
    run_home.mkdir(parents=True)
    log_path = run_home / "server.log"
    env = os.environ.copy()
    env.update(
        {
            "HOME": str(run_home),
            "T3CODE_HOME": str(run_home / "t3code-home"),
            "XDG_CACHE_HOME": str(run_home / "cache"),
            "XDG_CONFIG_HOME": str(run_home / "config"),
            "XDG_DATA_HOME": str(run_home / "data"),
        }
    )
    started = time.perf_counter()
    with log_path.open("wb") as log:
        process = subprocess.Popen(
            [str(variant.executable), "serve", "--port", str(port)],
            cwd=variant.executable.parent,
            env=env,
            stdout=log,
            stderr=subprocess.STDOUT,
            start_new_session=True,
        )
        try:
            deadline = time.monotonic() + 30
            while time.monotonic() < deadline:
                if process.poll() is not None:
                    raise RuntimeError(f"server exited with {process.returncode}; log={log_path.read_text(errors='replace')[-1000:]}")
                if http_ready(port):
                    break
                time.sleep(0.025)
            else:
                raise RuntimeError(f"server did not become ready; log={log_path.read_text(errors='replace')[-1000:]}")
            startup_ms = round((time.perf_counter() - started) * 1000, 1)
            time.sleep(idle_seconds)
            idle_memory_mb, memory_metric = memory_mb(process.pid)
            token = read_pairing_token(log_path)
            before_load_mb, _ = memory_mb(process.pid)
            with MemorySampler(process.pid) as sampler:
                scenario_rows = run_ws_load(repo, port, token, scenarios, workers, duration_ms)
            load_memory = sampler.summary()
            time.sleep(settle_seconds)
            after_load_mb, _ = memory_mb(process.pid)
            return {
                "runIndex": run_index,
                "port": port,
                "startupMs": startup_ms,
                "memoryMetric": memory_metric,
                "idleMemoryMb": idle_memory_mb,
                "beforeLoadMemoryMb": before_load_mb,
                "loadMemory": load_memory,
                "afterLoadMemoryMb": after_load_mb,
                "scenarios": scenario_rows,
                "logSha256": sha256_file(log_path),
            }
        finally:
            stop_process(process)


def summarize_measurements(measurements: list[dict[str, Any]]) -> dict[str, Any]:
    startup = [float(row["startupMs"]) for row in measurements]
    idle = [float(row["idleMemoryMb"]) for row in measurements if row["idleMemoryMb"] is not None]
    after = [float(row["afterLoadMemoryMb"]) for row in measurements if row["afterLoadMemoryMb"] is not None]
    errors = sum(int(scenario["errors"]) for row in measurements for scenario in row["scenarios"])
    return {
        "startupMs": {"median": round(statistics.median(startup), 1), "values": startup},
        "idleMemoryMb": {"median": round(statistics.median(idle), 1), "values": idle} if idle else None,
        "afterLoadMemoryMb": {"median": round(statistics.median(after), 1), "values": after} if after else None,
        "scenarioErrors": errors,
    }


def machine_metadata() -> dict[str, Any]:
    in_container = Path("/.dockerenv").exists() or Path("/run/.containerenv").exists() or bool(os.environ.get("container"))
    return {
        "system": platform.system(),
        "release": platform.release(),
        "machine": platform.machine(),
        "python": platform.python_version(),
        "cpuCount": os.cpu_count(),
        "container": in_container,
        "display": os.environ.get("DISPLAY") or None,
        "sessionType": os.environ.get("XDG_SESSION_TYPE") or None,
    }


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--variant", action="append", required=True, help="name=/path/server-archive.tar.xz")
    parser.add_argument("--repo", type=Path, default=Path(__file__).resolve().parents[2])
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--runs", type=int, default=3)
    parser.add_argument("--workers", type=int, default=8)
    parser.add_argument("--duration-ms", type=int, default=2500)
    parser.add_argument("--idle-seconds", type=float, default=3)
    parser.add_argument("--settle-seconds", type=float, default=3)
    parser.add_argument("--scenarios", default="probe,config,project-list,terminal-churn")
    parser.add_argument("--build-shape", default="unspecified")
    parser.add_argument("--libnode-shape", default="unspecified")
    parser.add_argument("--benchmark-revision", default=None)
    parser.add_argument("--artifact-commit", default=None)
    parser.add_argument("--environment-label", default=None)
    args = parser.parse_args()

    repo = args.repo.resolve()
    variants: list[Variant] = []
    measurements: dict[str, list[dict[str, Any]]] = {}
    with tempfile.TemporaryDirectory(prefix="t3-scriptc-bench-") as temp:
        workdir = Path(temp)
        for spec in args.variant:
            variant = prepare_variant(spec, workdir)
            variants.append(variant)
            measurements[variant.name] = []
        started_at = utc_now()
        for run_index in range(args.runs):
            for variant in variants:
                row = measure_variant_run(
                    variant,
                    run_index,
                    workdir,
                    repo,
                    args.scenarios,
                    args.workers,
                    args.duration_ms,
                    args.idle_seconds,
                    args.settle_seconds,
                )
                measurements[variant.name].append(row)
                print(json.dumps({"variant": variant.name, "runIndex": run_index, "startupMs": row["startupMs"]}))

    result = {
        "schemaVersion": SCHEMA_VERSION,
        "generatedAt": utc_now(),
        "startedAt": started_at,
        "comparisonScope": "within-platform-only",
        "benchmarkRevision": args.benchmark_revision,
        "repository": {
            "path": str(repo),
            "commit": git_commit(repo),
            "dirty": git_dirty(repo),
        },
        "build": {
            "shape": args.build_shape,
            "libnodeShape": args.libnode_shape,
            "sourceCommit": args.artifact_commit,
        },
        "machine": {**machine_metadata(), "environmentLabel": args.environment_label},
        "run": {
            "runs": args.runs,
            "order": "interleaved-run-index-then-variant",
            "workers": args.workers,
            "durationMs": args.duration_ms,
            "idleSeconds": args.idle_seconds,
            "settleSeconds": args.settle_seconds,
            "scenarios": args.scenarios.split(","),
        },
        "variants": [
            {
                "name": variant.name,
                "artifact": {
                    "path": str(variant.artifact),
                    "sha256": variant.artifact_sha256,
                    "bytes": variant.artifact_bytes,
                    "executable": str(variant.executable.relative_to(variant.extracted)),
                    "executableSha256": variant.executable_sha256,
                },
                "measurements": measurements[variant.name],
                "summary": summarize_measurements(measurements[variant.name]),
            }
            for variant in variants
        ],
    }
    args.out.parent.mkdir(parents=True, exist_ok=True)
    args.out.write_text(json.dumps(result, indent=2) + "\n")
    print(f"wrote {args.out}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
