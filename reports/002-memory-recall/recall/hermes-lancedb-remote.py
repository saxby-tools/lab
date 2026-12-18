#!/usr/bin/env python3
"""Cell B6 again, with a remote body between the harness and the store.

Gate G1 of "one brain, two bodies". hermes-lancedb-facts.py opens the
store itself. This script leaves that to the plugin's serve mode. It
starts serve mode on a loopback port (the brain) and drives the
plugin's remote provider (the body) against it, the way a second
machine would:

    each note   sync_turn per paragraph, then on_session_end; the
                brain extracts the facts and stores them
    each query  lancedb_recall(kind="fact", mode="vector"), then
                lancedb_read to learn which note each hit came from

The body sends another machine's user id, so the brain's user mapping
is on the road too. Once the brain has closed, the script reads the
table once to check that every row sent is there.

Run it from a checkout of the plugin fork, in its dev environment:

    cd ~/Workspaces/hermes-agent-memory
    HERMES_HOME=<work dir> OLLAMA_API_KEY=ollama \
    uv run --locked --extra dev python <this file> \
        --plugin . --corpus <recall>/corpus/seed-1 \
        --out <recall>/results-remote/seed-1 \
        --facts-from <recall>/results/seed-1/facts-shim.json

--facts-from FILE answers the brain's extraction call with the facts
the B6 run saved, so the only thing that differs from B6 is the road
the rows travel. Without it the brain calls the chat model through
Saxby, about two minutes a note.

--notes N limits the run to the first N notes for a smoke test.

--local is the control: the same calls on the plugin's local provider,
with no brain and no HTTP. Rankings that match the remote run's show
that the road changes nothing.

Writes B6.jsonl in the shape score.py reads, and stored.json with
what the brain kept per note:

    score.py --results results-remote

One difference from B6 is the plugin's own: the provider skips a fact
whose text is already stored, where hermes-lancedb-facts.py added
every row. stored.json shows how many facts each note lost that way.

Licence: AGPL-3.0-or-later.
"""

import argparse
import contextlib
import copy
import importlib
import importlib.util
import json
import os
import shutil
import sys
import threading
import time
from pathlib import Path

import yaml

sys.path.insert(0, str(Path(__file__).resolve().parent))

from corpus import load_json  # noqa: E402

CELL = "B6"
KIND = "fact"
MODE = "vector"
LIMIT = 10
PRIMARY_K = 5

EMBED_BATCH = 32
EMBED_MODEL = "bge-m3"
EMBED_URL = "http://127.0.0.1:11434/v1"
API_KEY_ENV = "OLLAMA_API_KEY"

CHAT_MODEL = "saxby/gemma4:31b-128k"
CHAT_URL = "http://127.0.0.1:11435/v1"

PACKAGE = "hermes_agent_memory"
TABLE = "memories"
HERMES_CHECKOUT = "hermes-agent"

PROFILE = "bench"
WORKSPACE = "hermes"
TOKEN = "g1-harness-token"

# The second body's user id. No account on the brain has it, so a
# recall that returns anything proves the brain mapped it to its own.
BODY_USER = "uid:1000"

BODY_TIMEOUT = 120.0
EXTRACT_WAIT = 900.0
POLL_SECONDS = 0.05

CONFIG = {
    "model": {
        "provider": "custom",
        "default": CHAT_MODEL,
        "base_url": CHAT_URL,
        "api_key": "saxby-benchmark",
        "context_length": 131072,
    },
    "memory": {"provider": "lancedb"},
    "plugins": {
        "lancedb": {
            "embedding": {
                "provider": "openai",
                "model": EMBED_MODEL,
                "base_url": EMBED_URL,
                "api_key_env": API_KEY_ENV,
                "dimensions": None,
                "max_batch": EMBED_BATCH,
            },
            "retrieval": {
                "mode": MODE,
                "top_k": LIMIT,
                "search_kinds": [KIND],
                "reranker": {"type": "rrf"},
            },
            "extraction": {"enabled": True, "min_turns": 3},
            "maintenance": {"enabled": False},
        },
    },
}


def parse_args():
    parser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    parser.add_argument("--plugin", type=Path, required=True,
                        help="checkout of the plugin fork")
    parser.add_argument("--corpus", type=Path, required=True)
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--facts-from", type=Path, default=None)
    parser.add_argument("--notes", type=int, default=None)
    parser.add_argument("--local", action="store_true",
                        help="control: the local provider, no brain")
    return parser.parse_args()


def hermes_home():
    return Path(os.environ["HERMES_HOME"])


def write_config(home):
    home.mkdir(parents=True, exist_ok=True)
    (home / "config.yaml").write_text(
        yaml.safe_dump(CONFIG, sort_keys=False), encoding="utf-8")


def reset_store(home):
    path = home / "lancedb"

    if path.exists():
        shutil.rmtree(path)


def import_plugin(root):
    root = root.resolve()
    hermes = root.parent / HERMES_CHECKOUT

    if hermes.exists():
        sys.path.insert(0, str(hermes))

    spec = importlib.util.spec_from_file_location(
        PACKAGE, root / "__init__.py",
        submodule_search_locations=[str(root)],
    )
    module = importlib.util.module_from_spec(spec)
    sys.modules[PACKAGE] = module
    spec.loader.exec_module(module)
    return module


def part(plugin, name):
    return importlib.import_module(f"{plugin.__name__}.{name}")


def use_saved_facts(plugin, path):
    """Answer the brain's extraction call from a saved B6 run."""
    saved = {entry["note_id"]: entry["facts"] for entry in load_json(path)}

    def replay(messages, context=None):
        session_id = (context or {}).get("session_id", "")
        return copy.deepcopy(saved.get(session_id, []))

    part(plugin, "src.provider").extract = replay


def watch_extraction(plugin, done):
    """Note each session whose facts the brain has finished storing."""
    provider_class = plugin.LanceDBMemoryProvider
    real = provider_class._extract_and_store

    def watched(self, messages, *, source):
        try:
            rows = real(self, messages, source=source)
        except Exception as exc:
            done[self._session_id] = {"stored": 0, "error": repr(exc)}
            raise

        done[self._session_id] = {"stored": len(rows), "error": ""}
        return rows

    provider_class._extract_and_store = watched


@contextlib.contextmanager
def no_scope(home):
    """HERMES_HOME already names the one home this brain serves."""
    yield


def start_brain(plugin, home):
    server_mod = part(plugin, "src.server")
    brain = server_mod.Brain(homes=lambda name: home, scope=no_scope)
    server = server_mod.BrainHTTPServer(("127.0.0.1", 0), brain, TOKEN)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    return brain, server


def stop_brain(brain, server):
    server.shutdown()
    server.server_close()
    brain.close()


def new_body(plugin, url, session_id):
    """A remote provider set up as the second machine's Hermes would."""
    body = part(plugin, "remote.provider").RemoteMemoryProvider()
    body.initialize(
        session_id,
        hermes_home="",
        platform="cli",
        agent_context="primary",
        agent_identity=PROFILE,
        agent_workspace=WORKSPACE,
        user_id=BODY_USER,
    )
    body._client = part(plugin, "remote.client").BrainClient(
        url, TOKEN, timeout=BODY_TIMEOUT)
    return body


def new_local_body(plugin, home, session_id):
    """The control: the provider a body on the brain's machine uses."""
    body = plugin.LanceDBMemoryProvider()
    body.initialize(
        session_id,
        hermes_home=str(home),
        platform="cli",
        agent_context="primary",
        agent_identity=PROFILE,
        agent_workspace=WORKSPACE,
        user_id=f"uid:{os.getuid()}",
    )
    return body


def ask(body, tool, args):
    reply = json.loads(body.handle_tool_call(tool, args))

    if "error" in reply:
        raise RuntimeError(f"{tool} failed: {reply['error']}")

    return reply


def session_messages(note):
    messages = []

    for paragraph, ack in zip(note["paragraphs"], note["acks"]):
        messages.append({"role": "user", "content": paragraph})
        messages.append({"role": "assistant", "content": ack})

    return messages


def wait_for(check, seconds, what):
    deadline = time.time() + seconds

    while time.time() < deadline:
        if check():
            return

        time.sleep(POLL_SECONDS)

    raise TimeoutError(f"gave up waiting for {what}")


def store_note(make_body, note, done):
    """One note as one chat session on the body."""
    body = make_body(note["id"])
    started = time.perf_counter()

    for paragraph, ack in zip(note["paragraphs"], note["acks"]):
        body.sync_turn(paragraph, ack)

    body.on_session_end(session_messages(note))
    wait_for(lambda: note["id"] in done, EXTRACT_WAIT,
             f"the facts of {note['id']}")
    entry = dict(done[note["id"]])
    entry["note_id"] = note["id"]
    entry["elapsed_s"] = round(time.perf_counter() - started, 1)
    body.shutdown()
    return entry


def note_of(body, memory_id, seen):
    if memory_id not in seen:
        reply = ask(body, "lancedb_read", {"id": memory_id})
        seen[memory_id] = reply["memory"]["session_id"]

    return seen[memory_id]


def recall(body, text, seen):
    started = time.perf_counter()
    reply = ask(body, "lancedb_recall", {
        "query": text, "kind": KIND, "mode": MODE, "limit": LIMIT})
    elapsed_ms = (time.perf_counter() - started) * 1000
    rows = reply["results"]
    return ([note_of(body, row["id"], seen) for row in rows],
            [row["kind"] for row in rows], elapsed_ms)


def run_cell(body, queries, out):
    path = out / f"{CELL}.jsonl"
    seen = {}
    hits = 0

    with path.open("w", encoding="utf-8") as handle:
        for query in queries:
            ranked, kinds, elapsed_ms = recall(body, query["text"], seen)
            hits += query["note_id"] in ranked[:PRIMARY_K]
            handle.write(json.dumps({
                "cell": CELL,
                "qid": query["qid"],
                "note_id": query["note_id"],
                "text": query["text"],
                "sent": query["text"],
                "ranked": ranked,
                "kinds": kinds,
                "elapsed_ms": round(elapsed_ms, 1),
            }) + "\n")
            handle.flush()

    return path, hits


def count_rows(home):
    """Rows per kind, read from the table once the brain has closed.

    The one place this script opens the store: a check that no row
    was lost on the road, made after every answer is written.
    """
    import lancedb

    db = lancedb.connect(str(home / "lancedb"))
    table = db.open_table(TABLE)
    kinds = table.to_arrow().column("kind").to_pylist()
    return {kind: kinds.count(kind) for kind in set(kinds)}


def main():
    args = parse_args()
    home = hermes_home()
    notes = load_json(args.corpus / "sessions.json")
    queries = load_json(args.corpus / "queries.json")

    if args.notes:
        notes = notes[:args.notes]
        queries = [q for q in queries
                   if q["note_id"] in {n["id"] for n in notes}]

    write_config(home)
    reset_store(home)
    plugin = import_plugin(args.plugin)
    args.out.mkdir(parents=True, exist_ok=True)
    done = {}

    if args.facts_from:
        use_saved_facts(plugin, args.facts_from)

    watch_extraction(plugin, done)
    road = "the local provider"

    def make_body(session_id):
        return new_local_body(plugin, home, session_id)

    if not args.local:
        road = "remote mode"
        brain, server = start_brain(plugin, home)
        url = f"http://127.0.0.1:{server.server_address[1]}"

        def make_body(session_id):
            return new_body(plugin, url, session_id)

    stored = []

    for note in notes:
        entry = store_note(make_body, note, done)
        stored.append(entry)
        print(f"{note['id']}: {entry['stored']} facts in "
              f"{entry['elapsed_s']} s"
              + ("  ERROR" if entry["error"] else ""), flush=True)

    (args.out / "stored.json").write_text(
        json.dumps(stored, indent=1) + "\n", encoding="utf-8")

    body = make_body("g1-queries")
    path, hits = run_cell(body, queries, args.out)
    print(f"{CELL} through {road}: {hits} of {len(queries)} at "
          f"{PRIMARY_K} -> {path}", flush=True)
    body.shutdown()

    if not args.local:
        stop_brain(brain, server)

    sent = sum(len(note["paragraphs"]) * 2 for note in notes)
    kept = sum(entry["stored"] for entry in stored)
    counts = count_rows(home)
    print(f"turn rows: sent {sent}, in the table {counts.get('turn', 0)}; "
          f"fact rows: kept {kept}, in the table {counts.get(KIND, 0)}",
          flush=True)


if __name__ == "__main__":
    main()
