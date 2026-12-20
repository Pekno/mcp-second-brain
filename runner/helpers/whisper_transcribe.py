#!/usr/bin/env python3
"""Whisper for the runner: one 16 kHz mono 16-bit wav in, JSON lines out.

Uses faster-whisper (CTranslate2), which picks the best instruction set the CPU has when it
starts and really uses the threads it is given. The whisper.cpp addon it replaces did neither on
Linux, and its faster build stopped with "Illegal instruction" on a CPU without AVX-512.

stdout: {"progress": <0-100>} as segments come, then {"text": "..."} last. The model is downloaded
once into --models (a volume) and read from there afterwards, without asking the network.
"""
import argparse
import json
import os
import sys
import tempfile
import wave

import numpy as np

RATE = 16000
# faster-whisper holds the whole audio it is given, and its spectrogram, in memory: about 45 MB a
# minute on top of the model (2.8 GB for 42 minutes, measured). Five minutes at a time keeps the
# process near 1 GB whatever the video's length; the container is limited to 2 GB.
SLICE = 300 * RATE


def slices(path):
    """The wav in pieces of about five minutes, as (samples, frames read so far)."""
    with wave.open(path, "rb") as wav:
        if (wav.getframerate(), wav.getnchannels(), wav.getsampwidth()) != (RATE, 1, 2):
            raise SystemExit("expected a 16 kHz mono 16-bit wav")
        done = 0
        rest = np.zeros(0, dtype=np.int16)
        while True:
            read = np.frombuffer(wav.readframes(SLICE), dtype=np.int16)
            audio = np.concatenate([rest, read])
            if audio.size == 0:
                return
            cut = audio.size
            if read.size == SLICE:
                # Not the end: cut at the quietest tenth of a second of the last five, so between
                # two words and not inside one. What is after the cut opens the next piece.
                tenth = RATE // 10
                loudness = np.abs(audio[-50 * tenth :].astype(np.int32)).reshape(50, tenth).sum(axis=1)
                cut = audio.size - (50 - int(loudness.argmin())) * tenth + tenth // 2
            rest = audio[cut:]
            done += cut
            yield audio[:cut].astype(np.float32) / 32768.0, done
            if read.size < SLICE:
                return


def self_test() -> None:
    """Run when the image is built: the libraries load on this architecture, and a cut neither loses nor repeats a sample."""
    import faster_whisper  # noqa: F401

    for frames in (0, 1000, SLICE, 2 * SLICE + 12345):
        samples = (np.arange(frames) % 30000).astype(np.int16)
        with tempfile.TemporaryDirectory() as tmp:
            path = os.path.join(tmp, "t.wav")
            with wave.open(path, "wb") as wav:
                wav.setnchannels(1)
                wav.setsampwidth(2)
                wav.setframerate(RATE)
                wav.writeframes(samples.tobytes())
            pieces = list(slices(path))
        heard = np.concatenate([np.rint(audio * 32768).astype(np.int16) for audio, _ in pieces] or [samples[:0]])
        assert np.array_equal(heard, samples), frames
        assert [done for _, done in pieces][-1:] == ([frames] if frames else []), frames
        assert all(audio.size <= SLICE + 5 * RATE for audio, _ in pieces), frames
    print("ok")


def main() -> None:
    if sys.argv[1:] == ["--self-test"]:
        return self_test()
    parser = argparse.ArgumentParser()
    parser.add_argument("wav")
    parser.add_argument("--model", default="small")
    parser.add_argument("--models", required=True)
    parser.add_argument("--threads", type=int, default=2)
    args = parser.parse_args()

    from faster_whisper import WhisperModel

    options = dict(device="cpu", compute_type="int8", cpu_threads=args.threads, download_root=args.models)
    try:
        model = WhisperModel(args.model, local_files_only=True, **options)
    except Exception:  # not in --models yet: the first run downloads it
        model = WhisperModel(args.model, **options)

    with wave.open(args.wav, "rb") as wav:
        total = wav.getnframes()
    parts = []
    language = None  # detected on the first piece, kept for the others
    for audio, done in slices(args.wav):
        # Greedy: what the runner asked of whisper.cpp. The library's own retries at a higher
        # temperature stay on (they get whisper out of a loop of repeated words), with one candidate
        # each: the default five at once took the process from 950 MB to 1.5 GB (measured).
        segments, info = model.transcribe(audio, beam_size=1, best_of=1, language=language)
        language = info.language
        start = done - audio.size
        for segment in segments:  # decoded as the loop asks for them
            parts.append(segment.text.strip())
            print(json.dumps({"progress": round(min(100.0, 100 * (start + segment.end * RATE) / total), 1)}), flush=True)
    print(json.dumps({"text": " ".join(parts)}), flush=True)


if __name__ == "__main__":
    main()
