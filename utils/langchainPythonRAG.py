"""Semantic search over the LFGCollect Qdrant collection.

Usage: python langchainPythonRAG.py "<question>"

Prints a JSON array to stdout: [{"text": ..., "score": ...}, ...], or
[{"text": "no lore found"}] when nothing scores above RAG_MIN_SCORE.
Exits non-zero (with the reason on stderr) on any error.

Runs from the repo's own venv (see requirements.txt), so it never shares
packages with the system or ~/.local Python.
"""
import os

# Keep stdout/stderr clean: freeAI.js parses stdout as JSON.
os.environ.setdefault("HF_HUB_DISABLE_PROGRESS_BARS", "1")
os.environ.setdefault("HF_HUB_VERBOSITY", "error")
os.environ.setdefault("TRANSFORMERS_VERBOSITY", "error")
os.environ.setdefault("TQDM_DISABLE", "1")

import json
import sys
import urllib.request
import warnings

warnings.filterwarnings("ignore")

from sentence_transformers import SentenceTransformer  # noqa: E402

QDRANT_HOST = (os.environ.get("QDRANT_HOST") or "localhost").strip()
QDRANT_PORT = int((os.environ.get("QDRANT_PORT") or "6333").strip())
COLLECTION = "LFGCollect"
# Must match the model the collection was built with (768-dim vectors).
EMBED_MODEL = "sentence-transformers/all-mpnet-base-v2"
MIN_SCORE = float(os.environ.get("RAG_MIN_SCORE", "0.3"))
LIMIT = 5
NO_LORE = [{"text": "no lore found"}]


def semantic_search(query: str):
    model = SentenceTransformer(EMBED_MODEL, trust_remote_code=False)
    vector = model.encode(query, show_progress_bar=False).tolist()

    # Qdrant's REST search endpoint: works on the 1.8 server we run and on newer ones,
    # without pinning a qdrant-client version to a server version.
    body = json.dumps({
        "vector": vector,
        "limit": LIMIT,
        "with_payload": True,
        "score_threshold": MIN_SCORE,
    }).encode()
    req = urllib.request.Request(
        f"http://{QDRANT_HOST}:{QDRANT_PORT}/collections/{COLLECTION}/points/search",
        data=body,
        headers={"Content-Type": "application/json"},
    )
    with urllib.request.urlopen(req, timeout=15) as resp:
        return json.load(resp)["result"]


def main():
    if len(sys.argv) < 2 or not sys.argv[1].strip():
        print('Usage: python langchainPythonRAG.py "<question>"', file=sys.stderr)
        sys.exit(2)

    results = []
    for point in semantic_search(sys.argv[1]):
        text = (point.get("payload") or {}).get("text")
        if isinstance(text, str) and text.strip():
            results.append({"text": text, "score": round(point["score"], 3)})

    print(json.dumps(results or NO_LORE))


if __name__ == "__main__":
    main()
