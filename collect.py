#!/usr/bin/env python3
"""Download completed public Quest games to a local JSON file; no dependencies."""
import argparse
import json
import re
import time
from pathlib import Path
from urllib.request import Request, urlopen
from urllib.parse import quote
from urllib.error import HTTPError, URLError

BASE = "https://questgames.net"
def get(path):
    req = Request(BASE + path, headers={"Accept": "application/json", "User-Agent": "OthelloScout/1.0 research"})
    with urlopen(req, timeout=20) as response:
        return json.load(response)

def main():
    p = argparse.ArgumentParser()
    p.add_argument("user")
    p.add_argument("--mode", choices=["reversi", "reversi1"], default="reversi")
    p.add_argument("--limit", type=int, default=30)
    p.add_argument("--out", type=Path)
    a = p.parse_args()
    if not re.fullmatch(r"[\w:.@-]{1,80}", a.user) or not 1 <= a.limit <= 100:
        p.error("Invalid user or limit (1-100)")
    out = a.out or Path("quest-games-" + re.sub(r"[^a-zA-Z0-9_-]", "_", a.user) + "-" + a.mode + ".json")
    existing = json.loads(out.read_text(encoding="utf-8")) if out.exists() else []
    if not isinstance(existing, list):
        p.error("Existing output must be a JSON array")
    cache = {g["id"]: g for g in existing if isinstance(g, dict) and "id" in g and g.get("finished")}
    def save():
        tmp = out.with_suffix(out.suffix + ".tmp")
        tmp.write_text(json.dumps(list(cache.values()), ensure_ascii=False, indent=2), encoding="utf-8")
        tmp.replace(out)
    try:
        data = get("/games/" + a.mode + "/" + quote(a.user, safe="") + ".json")
        games = data if isinstance(data, list) else data.get("games")
        if not isinstance(games, list):
            raise ValueError("Unexpected game-list JSON")
        ids = list(dict.fromkeys(g["id"] for g in games if isinstance(g, dict) and isinstance(g.get("id"), str) and re.fullmatch(r"[a-zA-Z0-9_-]{1,100}", g["id"])))[:a.limit]
        print("Available:", len(games), "selected:", len(ids))
        for i, gid in enumerate(ids, 1):
            if gid in cache:
                print(i, "/", len(ids), "cached", gid)
                continue
            time.sleep(1)
            try:
                g = get("/game/" + quote(gid, safe="") + ".json")
            except HTTPError as e:
                if e.code == 404:
                    print("Unavailable:", gid)
                    continue
                raise
            if isinstance(g, dict) and g.get("id") == gid and g.get("finished") and isinstance(g.get("position", {}).get("moves"), list):
                cache[gid] = g
                save()
                print(i, "/", len(ids), "saved", gid)
    except (HTTPError, URLError, ValueError, TimeoutError, KeyboardInterrupt) as e:
        print("Stopped:", e)
    if cache:
        save()
        print("Saved", len(cache), "games:", out)
    else:
        print("No completed games saved.")

if __name__ == "__main__":
    main()
