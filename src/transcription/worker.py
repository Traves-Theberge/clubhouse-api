"""Private bounded JSON-line worker. Stdout is reserved for sanitized protocol data."""
import base64
import json
import logging
import math
import os
import re
import sys

MAX_INPUT = 214_000
MAX_PCM = 160_000
MAX_SEGMENTS = 128
MAX_TEXT = 8192

# Native libraries and Python exceptions cannot print paths, tokens or tracebacks
# onto the host process streams. Keep a separate descriptor for protocol output.
protocol_output = os.fdopen(os.dup(sys.stdout.fileno()), "w", encoding="utf-8", buffering=1)
with open(os.devnull, "w") as sink:
    os.dup2(sink.fileno(), 1)
    os.dup2(sink.fileno(), 2)
logging.disable(logging.CRITICAL)
for name, value in {
    "HF_HUB_OFFLINE": "1", "TRANSFORMERS_OFFLINE": "1",
    "HF_HUB_DISABLE_TELEMETRY": "1", "DO_NOT_TRACK": "1",
    "HF_HUB_DISABLE_PROGRESS_BARS": "1", "TOKENIZERS_PARALLELISM": "false",
}.items():
    os.environ[name] = value
for name in ("HF_TOKEN", "HUGGING_FACE_HUB_TOKEN"):
    os.environ.pop(name, None)


def emit(value):
    protocol_output.write(json.dumps(value, ensure_ascii=True, separators=(",", ":")) + "\n")
    protocol_output.flush()


def utf16_length(text, maximum):
    # Host limits use UTF-16 code units, not Python Unicode code points.
    length = 0
    for character in text:
        length += 2 if ord(character) > 0xFFFF else 1
        if length > maximum:
            raise ValueError("text")
    return length

def load_model(path):
    from importlib.metadata import version
    from faster_whisper import WhisperModel
    if version("faster-whisper") != "1.2.1":
        raise ValueError("version")
    return WhisperModel(path, device="cpu", compute_type="int8", local_files_only=True,
                        cpu_threads=min(8, os.cpu_count() or 1), num_workers=1)


def recognize(model, request):
    import numpy as np
    if set(request) != {"type", "id", "pcm", "sampleRate", "channels"}:
        raise ValueError("request")
    if request["type"] != "transcribe" or request["sampleRate"] != 16000 or request["channels"] != 1:
        raise ValueError("format")
    if not isinstance(request["pcm"], str):
        raise ValueError("pcm")
    pcm = base64.b64decode(request["pcm"], validate=True)
    if not pcm or len(pcm) > MAX_PCM or len(pcm) % 2 or base64.b64encode(pcm).decode("ascii") != request["pcm"]:
        raise ValueError("pcm")
    audio = np.frombuffer(pcm, dtype="<i2").astype(np.float32)
    audio /= 32768.0
    generated, info = model.transcribe(audio, beam_size=5, vad_filter=True,
                                       vad_parameters={"min_silence_duration_ms": 500},
                                       condition_on_previous_text=False)
    duration_ms = len(pcm) / 32
    segments = []
    previous_end = 0
    total_text = 0
    # The generator must be consumed: inference actually happens here.
    for segment in generated:
        if len(segments) >= MAX_SEGMENTS or not math.isfinite(segment.start) or not math.isfinite(segment.end):
            raise ValueError("segments")
        text = re.sub(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]", "", segment.text).strip()
        text_length = utf16_length(text, 2048)
        start = min(duration_ms, max(previous_end, 0, round(segment.start * 1000, 3)))
        end = min(duration_ms, max(start, round(segment.end * 1000, 3)))
        previous_end = end
        if not text:
            continue
        total_text += text_length + (1 if segments else 0)
        if total_text > MAX_TEXT:
            raise ValueError("text")
        segments.append({"startMs": start, "endMs": end, "text": text})
    language = info.language
    if language is not None and (not isinstance(language, str) or not re.fullmatch(r"[a-z]{2,3}", language)):
        raise ValueError("language")
    return {"type": "result", "id": request["id"], "language": language, "segments": segments}


def main():
    if len(sys.argv) != 2 or not os.path.isabs(sys.argv[1]):
        return 1
    try:
        model = load_model(sys.argv[1])
    except Exception:
        return 1
    emit({"type": "ready", "version": 1})
    while True:
        raw = sys.stdin.buffer.readline(MAX_INPUT + 1)
        if not raw:
            return 0
        if len(raw) > MAX_INPUT or not raw.endswith(b"\n"):
            return 1
        request_id = None
        try:
            request = json.loads(raw)
            request_id = request.get("id")
            if not isinstance(request_id, str) or not re.fullmatch(r"[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}", request_id):
                return 1
            emit(recognize(model, request))
        except Exception:
            if request_id is None:
                return 1
            emit({"type": "error", "id": request_id})
            return 1


if __name__ == "__main__":
    sys.exit(main())
