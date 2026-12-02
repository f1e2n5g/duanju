#!/usr/bin/env python3
"""Run on the Guangzhou VPS alongside the existing anonymized Nginx statistics."""
import json
import os
import shutil
import subprocess
from collections import defaultdict
from datetime import datetime, timedelta, timezone
from pathlib import Path
from runpy import run_path
from urllib.request import Request, urlopen
from zoneinfo import ZoneInfo

LOCAL = ZoneInfo("Asia/Shanghai")
START = datetime(2026, 11, 24, tzinfo=LOCAL)
END = datetime(2026, 12, 24, 17, 40, tzinfo=LOCAL)
AUTH = Path("/etc/wkkw-guangzhou-stats.key")
URL = "https://duanju.example.com/api/v1/internal/guangzhou/stats"
CACHE_RESULTS = {"HIT", "MISS", "EXPIRED", "STALE", "REVALIDATED", "UPDATING"}


class Metrics:
    def __init__(self):
        self.members = set()
        self.starts = 0
        self.bytes = 0
        self.hits = 0
        self.segments = 0
        self.requests = 0
        self.errors = 0

    def add(self, member, kind, status, sent, cache):
        self.requests += 1
        self.bytes += sent
        if member and member != "-":
            self.members.add(member)
        if kind == "play_start" and status in (200, 201):
            self.starts += 1
        if kind == "media" and cache in CACHE_RESULTS:
            self.segments += 1
            self.hits += cache == "HIT"
        self.errors += 500 <= status < 600

    def snapshot(self):
        return {**vars(self), "members": len(self.members)}


def main():
    now = datetime.now(LOCAL)
    if now > END + timedelta(hours=1):
        return
    collector = run_path("/usr/local/bin/wkkw-gz-stats")
    days = defaultdict(Metrics)
    hours = defaultdict(Metrics)
    trial, live = Metrics(), Metrics()
    logging_since = None
    live_since = now - timedelta(minutes=15)
    for line in collector["iter_lines"]():
        parts = line.rstrip("\r\n").split("\t")
        if len(parts) < 9:
            continue
        ts, member, _, kind, _, status, sent, cache, _ = parts[:9]
        try:
            when = datetime.fromisoformat(ts).astimezone(LOCAL)
            args = (member, kind, int(status), int(sent), cache)
        except ValueError:
            continue
        if not START <= when <= min(now, END):
            continue
        logging_since = when if logging_since is None else min(when, logging_since)
        trial.add(*args)
        days[when.date().isoformat()].add(*args)
        hours[when.strftime("%Y-%m-%d %H:00")].add(*args)
        if when >= live_since:
            live.add(*args)

    peaks = sorted(hours.items(), key=lambda item: (item[1].starts, item[1].requests), reverse=True)
    cache = subprocess.run(["du", "-s", "-B1", collector["CACHE_DIR"]], capture_output=True, text=True)
    snapshot = {
        "collected_at": now.astimezone(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z"),
        "logging_since": logging_since.isoformat(timespec="seconds") if logging_since else None,
        "free_bytes": shutil.disk_usage("/").free,
        "cache_bytes": int(cache.stdout.split()[0]) if cache.returncode == 0 else None,
        "live": live.snapshot(),
        "trial": trial.snapshot(),
        "days": [{"date": day, **row.snapshot()} for day, row in sorted(days.items(), reverse=True)],
        "peaks": [{"hour": hour, **row.snapshot()} for hour, row in peaks[:8] if row.starts],
    }
    if os.environ.get("WKKW_STATS_PREVIEW") == "1":
        print(json.dumps(snapshot))
        return
    request = Request(URL, json.dumps(snapshot).encode(), {
        "Content-Type": "application/json",
        "User-Agent": "WKKW-Guangzhou-Stats/1.0",
        "X-Guangzhou-Stats-Auth": AUTH.read_text().strip(),
    }, method="PUT")
    with urlopen(request, timeout=20) as response:
        if json.load(response).get("data", {}).get("received") is not True:
            raise RuntimeError("The platform did not acknowledge the statistics snapshot")


if __name__ == "__main__":
    main()
