#!/usr/bin/env python3
"""Interleaved electrobun desktop artifact matrix.

The desktop adapter owns packaging and process control only. It currently measures
installation, shell startup to the native bridge probe, and process-tree memory.
Authenticated UI/RPC traffic is intentionally not faked here; server flows belong
to server_matrix.py until the desktop bootstrap credential path has a supported
benchmark hook.
"""

from __future__ import annotations

import argparse
import json
import os
import platform
import re
import shutil
import statistics
import subprocess
import sys
import tempfile
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from server_matrix import (
    SCHEMA_VERSION,
    MemorySampler,
    extract_archive,
    git_commit,
    git_dirty,
    linux_pss_mb,
    machine_metadata,
    memory_mb,
    process_tree,
    sha256_file,
    stop_process,
    utc_now,
)

SHELL_OPEN = re.compile(r"\[shell\] opening http://127\.0\.0\.1:(\d+)/")
BRIDGE_PROBE = re.compile(r"\[shell\] desktopBridge probe:")
INSTALLER_NAMES = {"installer"}


@dataclass
class DesktopVariant:
    name: str
    artifact: Path
    extracted: Path
    installer: Path
    artifact_sha256: str
    artifact_bytes: int
    installer_sha256: str


def find_installer(root: Path) -> Path:
    matches = [path for path in root.rglob("*") if path.name in INSTALLER_NAMES and path.is_file()]
    if not matches:
        raise RuntimeError(f"no electrobun installer found under {root}")
    matches.sort(key=lambda path: (len(path.relative_to(root).parts), str(path)))
    installer = matches[0]
    installer.chmod(installer.stat().st_mode | 0o111)
    return installer


def prepare_desktop_variant(spec: str, workdir: Path) -> DesktopVariant:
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
    installer = find_installer(extracted)
    return DesktopVariant(
        name=name,
        artifact=artifact,
        extracted=extracted,
        installer=installer,
        artifact_sha256=sha256_file(artifact),
        artifact_bytes=artifact.stat().st_size,
        installer_sha256=sha256_file(installer),
    )


def clean_environment(home: Path) -> dict[str, str]:
    env = os.environ.copy()
    env.update(
        {
            "HOME": str(home),
            "T3CODE_HOME": str(home / ".t3"),
            "XDG_CACHE_HOME": str(home / ".cache"),
            "XDG_CONFIG_HOME": str(home / ".config"),
            "XDG_DATA_HOME": str(home / ".local" / "share"),
            "XDG_STATE_HOME": str(home / ".local" / "state"),
        }
    )
    return env


def install_desktop(variant: DesktopVariant, home: Path, log_path: Path) -> float:
    started = time.perf_counter()
    with log_path.open("ab") as log:
        result = subprocess.run(
            [str(variant.installer)],
            cwd=variant.installer.parent,
            env=clean_environment(home),
            stdout=log,
            stderr=subprocess.STDOUT,
            timeout=120,
        )
    if result.returncode != 0:
        raise RuntimeError(f"installer exited with {result.returncode}; log={log_path.read_text(errors='replace')[-1200:]}")
    return round((time.perf_counter() - started) * 1000, 1)


def find_installed_launcher(home: Path) -> Path:
    share = home / ".local" / "share"
    matches = sorted(share.glob("*/stable/app/bin/launcher"))
    if not matches:
        raise RuntimeError(f"installed electrobun launcher not found under {share}")
    launcher = matches[0]
    launcher.chmod(launcher.stat().st_mode | 0o111)
    return launcher


def launch_command(launcher: Path) -> list[str]:
    if platform.system() == "Linux" and shutil.which("xvfb-run"):
        return ["xvfb-run", "-a", str(launcher)]
    return [str(launcher)]


def launch_log_value(log_path: Path, pattern: re.Pattern[str]) -> re.Match[str] | None:
    try:
        text = log_path.read_text(errors="replace")
    except OSError:
        return None
    return pattern.search(text)


def app_memory_mb(root_pid: int) -> tuple[float | None, str]:
    if platform.system() != "Linux":
        return memory_mb(root_pid)
    pids = process_tree(root_pid)
    result = subprocess.run(
        ["ps", "-o", "pid=,comm=", "-p", ",".join(str(pid) for pid in pids)],
        capture_output=True,
        text=True,
    )
    app_pids: list[int] = []
    for line in result.stdout.splitlines():
        parts = line.split(None, 1)
        if len(parts) != 2:
            continue
        try:
            pid = int(parts[0])
        except ValueError:
            continue
        if parts[1].strip() != "Xvfb":
            app_pids.append(pid)
    return linux_pss_mb(app_pids), "linux-pss-app-tree-mb"


def measure_desktop_run(
    variant: DesktopVariant,
    run_index: int,
    workdir: Path,
    idle_seconds: float,
    settle_seconds: float,
) -> dict[str, Any]:
    if platform.system() not in {"Linux", "Darwin"}:
        raise RuntimeError(f"unsupported desktop benchmark platform: {platform.system()}")
    if platform.system() == "Darwin":
        raise RuntimeError("Darwin desktop packaging adapter is not implemented yet")
    run_home = workdir / "homes" / f"{variant.name}-{run_index}"
    shutil.rmtree(run_home, ignore_errors=True)
    run_home.mkdir(parents=True)
    log_path = run_home / "desktop.log"
    log_path.touch()
    install_ms = install_desktop(variant, run_home, log_path)
    launcher = find_installed_launcher(run_home)

    started = time.perf_counter()
    with log_path.open("ab") as log:
        process = subprocess.Popen(
            launch_command(launcher),
            cwd=launcher.parent,
            env=clean_environment(run_home),
            stdout=log,
            stderr=subprocess.STDOUT,
            start_new_session=True,
        )
        try:
            deadline = time.monotonic() + 30
            shell_open_ms: float | None = None
            bridge_probe_ms: float | None = None
            port: int | None = None
            while time.monotonic() < deadline:
                if process.poll() is not None:
                    raise RuntimeError(f"desktop exited with {process.returncode}; log={log_path.read_text(errors='replace')[-1600:]}")
                elapsed_ms = (time.perf_counter() - started) * 1000
                shell_match = launch_log_value(log_path, SHELL_OPEN)
                if shell_match and shell_open_ms is None:
                    shell_open_ms = round(elapsed_ms, 1)
                    port = int(shell_match.group(1))
                if launch_log_value(log_path, BRIDGE_PROBE):
                    bridge_probe_ms = round(elapsed_ms, 1)
                    break
                time.sleep(0.025)
            if bridge_probe_ms is None:
                raise RuntimeError(f"desktop bridge probe did not appear; log={log_path.read_text(errors='replace')[-1600:]}")

            time.sleep(idle_seconds)
            idle_memory_mb, memory_metric = app_memory_mb(process.pid)
            with MemorySampler(process.pid, app_memory_mb) as sampler:
                time.sleep(settle_seconds)
            steady_memory = sampler.summary()
            after_memory_mb, _ = app_memory_mb(process.pid)
            return {
                "runIndex": run_index,
                "port": port,
                "startupMs": bridge_probe_ms,
                "memoryMetric": memory_metric,
                "idleMemoryMb": idle_memory_mb,
                "beforeLoadMemoryMb": None,
                "loadMemory": {"peakMb": None, "p95Mb": None, "sampleCount": 0, "sampleErrors": 0},
                "afterLoadMemoryMb": after_memory_mb,
                "scenarios": [],
                "logSha256": sha256_file(log_path),
                "desktop": {
                    "adapter": "linux-electrobun-installer",
                    "installMs": install_ms,
                    "shellOpenMs": shell_open_ms,
                    "bridgeProbeMs": bridge_probe_ms,
                    "startupMilestone": "desktopBridge probe in launcher stdout, not first meaningful paint",
                    "steadyStateMemory": steady_memory,
                    "scenarioLoad": "not-run: no supported desktop bootstrap credential benchmark hook",
                },
            }
        finally:
            stop_process(process)


def summarize_desktop(measurements: list[dict[str, Any]]) -> dict[str, Any]:
    startup = [float(row["startupMs"]) for row in measurements]
    install = [float(row["desktop"]["installMs"]) for row in measurements]
    idle = [float(row["idleMemoryMb"]) for row in measurements if row["idleMemoryMb"] is not None]
    after = [float(row["afterLoadMemoryMb"]) for row in measurements if row["afterLoadMemoryMb"] is not None]
    return {
        "startupMs": {"median": round(statistics.median(startup), 1), "values": startup},
        "idleMemoryMb": {"median": round(statistics.median(idle), 1), "values": idle} if idle else None,
        "afterLoadMemoryMb": {"median": round(statistics.median(after), 1), "values": after} if after else None,
        "scenarioErrors": 0,
        "desktop": {
            "installMs": {"median": round(statistics.median(install), 1), "values": install},
        },
    }


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--variant", action="append", required=True, help="name=/path/desktop-archive.tar.xz")
    parser.add_argument("--repo", type=Path, default=Path(__file__).resolve().parents[2])
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--runs", type=int, default=3)
    parser.add_argument("--idle-seconds", type=float, default=3)
    parser.add_argument("--settle-seconds", type=float, default=5)
    parser.add_argument("--build-shape", default="electrobun-scriptc-island")
    parser.add_argument("--libnode-shape", default="embedded")
    parser.add_argument("--benchmark-revision", default=None)
    args = parser.parse_args()

    repo = args.repo.resolve()
    variants: list[DesktopVariant] = []
    measurements: dict[str, list[dict[str, Any]]] = {}
    with tempfile.TemporaryDirectory(prefix="t3-desktop-bench-") as temp:
        workdir = Path(temp)
        for spec in args.variant:
            variant = prepare_desktop_variant(spec, workdir)
            variants.append(variant)
            measurements[variant.name] = []
        started_at = utc_now()
        for run_index in range(args.runs):
            for variant in variants:
                row = measure_desktop_run(variant, run_index, workdir, args.idle_seconds, args.settle_seconds)
                measurements[variant.name].append(row)
                print(json.dumps({"variant": variant.name, "runIndex": run_index, "startupMs": row["startupMs"]}))

    result = {
        "schemaVersion": SCHEMA_VERSION,
        "generatedAt": utc_now(),
        "startedAt": started_at,
        "comparisonScope": "within-platform-only",
        "benchmarkRevision": args.benchmark_revision,
        "target": "desktop",
        "repository": {"path": str(repo), "commit": git_commit(repo), "dirty": git_dirty(repo)},
        "build": {"shape": args.build_shape, "libnodeShape": args.libnode_shape},
        "machine": machine_metadata(),
        "run": {
            "runs": args.runs,
            "order": "interleaved-run-index-then-variant",
            "workers": 0,
            "durationMs": 0,
            "idleSeconds": args.idle_seconds,
            "settleSeconds": args.settle_seconds,
            "scenarios": [],
        },
        "variants": [
            {
                "name": variant.name,
                "artifact": {
                    "path": str(variant.artifact),
                    "sha256": variant.artifact_sha256,
                    "bytes": variant.artifact_bytes,
                    "executable": str(variant.installer.relative_to(variant.extracted)),
                    "executableSha256": variant.installer_sha256,
                },
                "measurements": measurements[variant.name],
                "summary": summarize_desktop(measurements[variant.name]),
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
