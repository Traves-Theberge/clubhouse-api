"""Operator-only download and CPU/VAD load validation; never automatic at runtime."""
import hashlib
import json
import logging
import os
from pathlib import Path
import re
import sys

FILES = ("config.json", "model.bin", "tokenizer.json", "vocabulary.txt")
MAX_MODEL_BYTES = 256 * 1024 * 1024
protocol_output = os.fdopen(os.dup(sys.stdout.fileno()), "w", encoding="utf-8", buffering=1)
with open(os.devnull, "w") as sink:
    os.dup2(sink.fileno(), 1)
    os.dup2(sink.fileno(), 2)
logging.disable(logging.CRITICAL)
for name, value in {
    "HF_HUB_DISABLE_TELEMETRY": "1", "DO_NOT_TRACK": "1", "HF_HUB_DISABLE_PROGRESS_BARS": "1",
    "HF_HUB_DISABLE_XET": "1", "TOKENIZERS_PARALLELISM": "false",
    "HF_HUB_ETAG_TIMEOUT": "30", "HF_HUB_DOWNLOAD_TIMEOUT": "30",
}.items():
    os.environ[name] = value
for name in ("HF_TOKEN", "HUGGING_FACE_HUB_TOKEN", "HF_HUB_OFFLINE", "TRANSFORMERS_OFFLINE"):
    os.environ.pop(name, None)


def main():
    from importlib.metadata import version
    from huggingface_hub import HfApi, hf_hub_download
    from faster_whisper import WhisperModel
    import numpy as np
    if version("faster-whisper") != "1.2.1" or len(sys.argv) != 2:
        return 1
    destination = Path(sys.argv[1])
    if not destination.is_absolute() or not destination.is_dir() or destination.is_symlink():
        return 1
    repository = "Systran/faster-whisper-base"
    revision = HfApi(token=False).model_info(repository).sha
    if not isinstance(revision, str) or not re.fullmatch(r"[a-f0-9]{40}", revision):
        return 1
    manifest = []
    total = 0
    for name in FILES:
        path = Path(hf_hub_download(repository, filename=name, revision=revision,
                                    local_dir=str(destination), token=False, force_download=True))
        if path != destination / name or path.is_symlink() or not path.is_file():
            return 1
        size = path.stat().st_size
        total += size
        if size < 1 or total > MAX_MODEL_BYTES:
            return 1
        digest = hashlib.sha256()
        with path.open("rb") as source:
            for block in iter(lambda: source.read(1024 * 1024), b""):
                digest.update(block)
        manifest.append({"name": name, "size": size, "sha256": digest.hexdigest()})
    os.environ["HF_HUB_OFFLINE"] = "1"
    os.environ["TRANSFORMERS_OFFLINE"] = "1"
    model = WhisperModel(str(destination), device="cpu", compute_type="int8", local_files_only=True,
                         cpu_threads=min(8, os.cpu_count() or 1), num_workers=1)
    segments, _ = model.transcribe(np.zeros(16000, dtype=np.float32), vad_filter=True,
                                  vad_parameters={"min_silence_duration_ms": 500},
                                  condition_on_previous_text=False)
    if list(segments):
        return 1
    protocol_output.write(json.dumps({"revision": revision, "files": manifest}, separators=(",", ":")) + "\n")
    protocol_output.flush()
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception:
        sys.exit(1)
