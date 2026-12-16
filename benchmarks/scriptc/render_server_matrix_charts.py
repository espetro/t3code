#!/usr/bin/env python3
"""Render schema-v1 server-matrix JSON as dependency-free SVG bar charts."""

from __future__ import annotations

import argparse
import html
import json
import statistics
import sys
from pathlib import Path
from typing import Any, Callable

COLORS = ["#2563eb", "#dc2626", "#16a34a", "#9333ea", "#ea580c", "#0891b2"]


def esc(value: object) -> str:
    return html.escape(str(value), quote=True)


def median(values: list[float]) -> float | None:
    return round(statistics.median(values), 2) if values else None


def variant_color(index: int) -> str:
    return COLORS[index % len(COLORS)]


def measurement_values(data: dict[str, Any], picker: Callable[[dict[str, Any]], float | None]) -> dict[str, float | None]:
    values: dict[str, float | None] = {}
    for variant in data["variants"]:
        picked = [value for row in variant["measurements"] if (value := picker(row)) is not None]
        values[variant["name"]] = median(picked)
    return values


def summary_values(data: dict[str, Any], key: str) -> dict[str, float | None]:
    return {
        variant["name"]: (variant.get("summary", {}).get(key) or {}).get("median")
        for variant in data["variants"]
    }


def scenario_values(data: dict[str, Any], metric: str) -> tuple[list[str], dict[str, dict[str, float | None]]]:
    scenarios: list[str] = []
    for variant in data["variants"]:
        for row in variant["measurements"]:
            for scenario in row["scenarios"]:
                if scenario["scenario"] not in scenarios:
                    scenarios.append(scenario["scenario"])
    by_variant: dict[str, dict[str, float | None]] = {}
    for variant in data["variants"]:
        by_scenario: dict[str, float | None] = {}
        for name in scenarios:
            values: list[float] = []
            for row in variant["measurements"]:
                for scenario in row["scenarios"]:
                    if scenario["scenario"] != name:
                        continue
                    if metric == "throughput":
                        duration = float(scenario.get("durationMs") or data["run"]["durationMs"]) / 1000
                        values.append(float(scenario["requests"]) / duration if duration > 0 else 0.0)
                    else:
                        values.append(float(scenario[metric]))
            by_scenario[name] = median(values)
        by_variant[variant["name"]] = by_scenario
    return scenarios, by_variant


def metadata_lines(data: dict[str, Any]) -> list[str]:
    variants = []
    for variant in data["variants"]:
        artifact = variant["artifact"]
        variants.append(f"{variant['name']}: artifact {artifact['sha256'][:12]}, executable {artifact['executableSha256'][:12]}")
    errors = sum(
        int(scenario["errors"])
        for variant in data["variants"]
        for row in variant["measurements"]
        for scenario in row["scenarios"]
    )
    return [
        " | ".join(
            [
                f"schema v{data['schemaVersion']}",
                f"commit {str(data['repository'].get('commit') or 'unknown')[:12]}",
                f"build {data['build']['shape']}/{data['build']['libnodeShape']}",
                f"{data['machine']['system']} {data['machine']['machine']}",
                f"{data['run']['runs']} interleaved runs",
                f"{errors} request errors",
            ]
        ),
        " | ".join(variants),
        "Compare absolute values only within this platform/runner cell.",
    ]


def text(x: float, y: float, value: object, size: int = 12, anchor: str = "start", weight: str | None = None, fill: str = "#111827") -> str:
    weight_attr = f' font-weight="{weight}"' if weight else ""
    return f'<text x="{x:.1f}" y="{y:.1f}" font-size="{size}" text-anchor="{anchor}" fill="{fill}"{weight_attr}>{esc(value)}</text>'


def rect(x: float, y: float, width: float, height: float, fill: str) -> str:
    return f'<rect x="{x:.1f}" y="{y:.1f}" width="{max(0.0, width):.1f}" height="{height:.1f}" fill="{fill}" rx="2"/>'


def fmt_value(value: float | None, unit: str) -> str:
    if value is None:
        return "n/a"
    if abs(value) >= 100:
        number = f"{value:.0f}"
    elif abs(value) >= 10:
        number = f"{value:.1f}"
    else:
        number = f"{value:.2f}"
    return f"{number} {unit}".strip()


def legend(names: list[str], x: float, y: float) -> tuple[str, float]:
    parts = []
    cursor = x
    for index, name in enumerate(names):
        parts.append(rect(cursor, y - 10, 12, 12, variant_color(index)))
        parts.append(text(cursor + 17, y + 1, name, 12))
        cursor += 34 + len(name) * 6.5
    return "".join(parts), cursor


def horizontal_panel(title: str, groups: list[str], values: dict[str, dict[str, float | None]], names: list[str], unit: str, x: float, y: float, width: float) -> tuple[str, float]:
    label_width = 150.0
    chart_width = width - label_width - 130.0
    row_height = 19.0
    group_gap = 14.0
    max_value = max((value for per_group in values.values() for value in per_group.values() if value is not None), default=1.0)
    max_value = max(max_value, 0.000001)
    parts = [text(x, y, title, 16, weight="600")]
    cursor_y = y + 15
    for group in groups:
        cursor_y += 13
        parts.append(text(x, cursor_y + 8, group, 12, weight="600", fill="#374151"))
        cursor_y += 16
        for index, name in enumerate(names):
            value = values.get(name, {}).get(group)
            bar_y = cursor_y + index * row_height
            bar_width = chart_width * (value or 0) / max_value
            parts.append(text(x + 8, bar_y + 12, name, 11, fill="#4b5563"))
            parts.append(rect(x + label_width, bar_y, bar_width, 13, variant_color(index)))
            parts.append(text(x + label_width + bar_width + 6, bar_y + 11, fmt_value(value, unit), 11, fill="#111827"))
        cursor_y += len(names) * row_height + group_gap
    axis_y = cursor_y - group_gap + 5
    parts.append(f'<line x1="{x + label_width}" y1="{axis_y}" x2="{x + label_width + chart_width}" y2="{axis_y}" stroke="#d1d5db"/>')
    parts.append(text(x + label_width + chart_width, axis_y + 16, fmt_value(max_value, unit), 10, anchor="end", fill="#6b7280"))
    return "".join(parts), cursor_y + 28


def vertical_panel(title: str, groups: list[str], values: dict[str, dict[str, float | None]], names: list[str], unit: str, x: float, y: float, width: float, height: float) -> str:
    top = y + 20.0
    bottom = y + height - 50.0
    chart_height = bottom - top
    max_value = max((value for per_group in values.values() for value in per_group.values() if value is not None), default=1.0)
    max_value = max(max_value, 0.000001)
    group_width = width / max(1, len(groups))
    bar_width = min(22.0, (group_width - 28) / max(1, len(names)))
    parts = [text(x, y, title, 16, weight="600")]
    parts.append(f'<line x1="{x + 28}" y1="{bottom}" x2="{x + width - 12}" y2="{bottom}" stroke="#d1d5db"/>')
    parts.append(text(x + 28, top - 4, fmt_value(max_value, unit), 10, fill="#6b7280"))
    for group_index, group in enumerate(groups):
        center = x + group_width * group_index + group_width / 2
        start = center - (len(names) * bar_width) / 2
        for index, name in enumerate(names):
            value = values.get(name, {}).get(group)
            bar_height = chart_height * (value or 0) / max_value
            bar_x = start + index * bar_width
            parts.append(rect(bar_x, bottom - bar_height, bar_width - 3, bar_height, variant_color(index)))
            if value is not None and bar_height > 24:
                parts.append(text(bar_x + (bar_width - 3) / 2, bottom - bar_height - 4, fmt_value(value, unit), 9, anchor="middle"))
        label = group if len(group) <= 18 else group[:17] + "…"
        parts.append(text(center, bottom + 17, label, 11, anchor="middle", fill="#374151"))
    return "".join(parts)


def collect_panels(data: dict[str, Any]) -> list[tuple[str, list[str], dict[str, dict[str, float | None]], str]]:
    names = [variant["name"] for variant in data["variants"]]
    scenarios, throughput = scenario_values(data, "throughput")
    _, p95 = scenario_values(data, "p95")
    peak = measurement_values(
        data,
        lambda row: (row.get("loadMemory") or {}).get("peakMb"),
    )
    memory = {
        name: {
            "idle": (summary_values(data, "idleMemoryMb").get(name)),
            "load peak": peak.get(name),
            "settled after load": (summary_values(data, "afterLoadMemoryMb").get(name)),
        }
        for name in names
    }
    startup = {
        name: {"server startup": (summary_values(data, "startupMs").get(name))}
        for name in names
    }
    panels = [
        ("Startup", ["server startup"], startup, "ms"),
        ("Process-tree memory", ["idle", "load peak", "settled after load"], memory, "MB"),
    ]
    if scenarios:
        panels.extend(
            [
                ("Authenticated RPC throughput", scenarios, throughput, "req/s"),
                ("Authenticated RPC p95 latency", scenarios, p95, "ms"),
            ]
        )
    return panels


def svg_document(data: dict[str, Any], orientation: str) -> str:
    names = [variant["name"] for variant in data["variants"]]
    panels = collect_panels(data)
    title = f"t3code scriptc {data.get('target', 'server')} matrix"
    width = 1180 if orientation == "horizontal" else 1420
    parts = []
    if orientation == "horizontal":
        heights = []
        for _title, groups, _values, _unit in panels:
            heights.append(70 + len(groups) * (len(names) * 19 + 44))
        height = 125 + sum(heights) + 72
        parts.append(f'<svg xmlns="http://www.w3.org/2000/svg" width="{width}" height="{height}" viewBox="0 0 {width} {height}" font-family="Inter, ui-sans-serif, system-ui, sans-serif">')
        parts.append(rect(0, 0, width, height, "#ffffff"))
        parts.append(text(34, 34, title, 22, weight="700"))
        legend_svg, _ = legend(names, 34, 61)
        parts.append(legend_svg)
        y = 92.0
        for (title, groups, values, unit), panel_height in zip(panels, heights):
            panel_svg, end_y = horizontal_panel(title, groups, values, names, unit, 34, y, width - 68)
            parts.append(panel_svg)
            y = max(end_y, y + panel_height) + 8
    else:
        panel_height = 340.0
        height = int(112 + panel_height * ((len(panels) + 1) // 2) + 76)
        parts.append(f'<svg xmlns="http://www.w3.org/2000/svg" width="{width}" height="{height}" viewBox="0 0 {width} {height}" font-family="Inter, ui-sans-serif, system-ui, sans-serif">')
        parts.append(rect(0, 0, width, height, "#ffffff"))
        parts.append(text(34, 34, title, 22, weight="700"))
        legend_svg, _ = legend(names, 34, 61)
        parts.append(legend_svg)
        for index, (title, groups, values, unit) in enumerate(panels):
            col = index % 2
            row = index // 2
            x = 34 + col * ((width - 68) / 2)
            y = 100 + row * panel_height
            parts.append(vertical_panel(title, groups, values, names, unit, x, y, (width - 68) / 2 - 18, panel_height - 12))
    footer_y = height - 54
    for line in metadata_lines(data):
        parts.append(text(34, footer_y, line, 11, fill="#4b5563"))
        footer_y += 17
    parts.append("</svg>")
    return "".join(parts)


def validate_input(data: dict[str, Any]) -> None:
    if data.get("schemaVersion") != 1:
        raise RuntimeError(f"unsupported schemaVersion: {data.get('schemaVersion')!r}")
    if data.get("comparisonScope") != "within-platform-only":
        raise RuntimeError(f"unsupported comparisonScope: {data.get('comparisonScope')!r}")
    if not data.get("variants"):
        raise RuntimeError("result has no variants")


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--input", type=Path, required=True)
    parser.add_argument("--out-dir", type=Path, required=True)
    parser.add_argument("--basename", default="server-matrix")
    args = parser.parse_args()
    data = json.loads(args.input.read_text())
    validate_input(data)
    args.out_dir.mkdir(parents=True, exist_ok=True)
    for orientation in ("horizontal", "vertical"):
        output = args.out_dir / f"{args.basename}-{orientation}.svg"
        output.write_text(svg_document(data, orientation))
        print(f"wrote {output}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
