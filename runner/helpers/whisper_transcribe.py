#!/usr/bin/env python3
"""Whisper for the runner: one audio file in, JSON lines out.

Uses faster-whisper (CTranslate2), which picks the best instruction set the CPU has when it
starts and really uses the threads it is given. The whisper.cpp addon it replaces did neither on
Linux, and its faster build stopped with "Illegal instruction" on a CPU without AVX-512.

stdout: {"progress": <0-100>} as segments come, then {"text": "..."} last. The model is downloaded
once into --models (a volume) and read from there afterwards, network or not.
"""
import argparse
import json


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("wav")
    parser.add_argument("--model", default="small")
    parser.add_argument("--models", required=True)
    parser.add_argument("--threads", type=int, default=2)
    args = parser.parse_args()

    from faster_whisper import WhisperModel

    model = WhisperModel(args.model, device="cpu", compute_type="int8", cpu_threads=args.threads, download_root=args.models)
    # Greedy, language detected: what the runner asked of whisper.cpp. The library's own retries at a
    # higher temperature stay on (they get whisper out of a loop of repeated words).
    segments, info = model.transcribe(args.wav, beam_size=1)
    parts = []
    for segment in segments:  # decoded as the loop asks for them
        parts.append(segment.text.strip())
        if info.duration:
            print(json.dumps({"progress": round(min(100.0, 100 * segment.end / info.duration), 1)}), flush=True)
    print(json.dumps({"text": " ".join(parts)}), flush=True)


if __name__ == "__main__":
    main()
