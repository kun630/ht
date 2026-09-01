#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Generate small, valid WAV files carrying LIST/INFO metadata.

Android's MediaScanner reads the RIFF LIST/INFO chunk for WAV, so INAM/IART/
IPRD/IPRT become title/artist/album/track in MediaStore. That matters for a
music app: without album+artist the library groups everything into one
"unknown" bucket and the album/artist/playlist pages stay effectively empty
even though the content axis looks satisfied.

No external encoder needed (no ffmpeg on this host) — pure stdlib.
"""

from __future__ import annotations

import argparse
import math
import os
import struct

SAMPLE_RATE = 22050
CHANNELS = 1
BITS = 16


def _tone(seconds: float, freq: float) -> bytes:
    """A quiet fade-in/out sine tone as 16-bit mono PCM."""
    n = int(SAMPLE_RATE * seconds)
    out = bytearray()
    for i in range(n):
        # taper both ends so the clip doesn't click when the player loops it
        env = min(1.0, i / 400.0, (n - i) / 400.0)
        v = int(9000 * env * math.sin(2 * math.pi * freq * i / SAMPLE_RATE))
        out += struct.pack("<h", v)
    return bytes(out)


def _info_chunk(tags: dict[str, str]) -> bytes:
    """Build a RIFF LIST/INFO chunk from 4-char-id -> value pairs."""
    body = b"INFO"
    for cid, val in tags.items():
        raw = val.encode("utf-8") + b"\x00"
        if len(raw) % 2:  # RIFF fields are word-aligned
            raw += b"\x00"
        body += cid.encode("ascii") + struct.pack("<I", len(raw)) + raw
    return b"LIST" + struct.pack("<I", len(body)) + body


def write_wav(path: str, pcm: bytes, tags: dict[str, str]) -> None:
    byte_rate = SAMPLE_RATE * CHANNELS * BITS // 8
    fmt = (b"fmt " + struct.pack("<IHHIIHH", 16, 1, CHANNELS, SAMPLE_RATE,
                                 byte_rate, CHANNELS * BITS // 8, BITS))
    data = b"data" + struct.pack("<I", len(pcm)) + pcm
    info = _info_chunk(tags)
    payload = b"WAVE" + fmt + info + data
    with open(path, "wb") as fh:
        fh.write(b"RIFF" + struct.pack("<I", len(payload)) + payload)


# Two albums x two artists so album/artist/genre grouping pages have >1 row,
# and enough tracks that a list actually scrolls.
TRACKS = [
    ("utg_song_01.wav", "Blue Morning",   "UTG Test Artist", "UTG Album One", 1, 440.0),
    ("utg_song_02.wav", "Second Light",   "UTG Test Artist", "UTG Album One", 2, 494.0),
    ("utg_song_03.wav", "Third Signal",   "UTG Test Artist", "UTG Album One", 3, 523.0),
    ("utg_song_04.wav", "Quiet Harbor",   "UTG Test Artist", "UTG Album One", 4, 587.0),
    ("utg_song_05.wav", "Night Drive",    "Second Artist",   "UTG Album Two", 1, 349.0),
    ("utg_song_06.wav", "Slow Return",    "Second Artist",   "UTG Album Two", 2, 392.0),
    ("utg_song_07.wav", "Open Window",    "Second Artist",   "UTG Album Two", 3, 415.0),
    ("utg_song_08.wav", "Last Platform",  "Third Artist",    "UTG Album Three", 1, 466.0),
]


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", required=True, help="output directory")
    ap.add_argument("--seconds", type=float, default=3.0)
    args = ap.parse_args()

    os.makedirs(args.out, exist_ok=True)
    for name, title, artist, album, trackno, freq in TRACKS:
        pcm = _tone(args.seconds, freq)
        write_wav(os.path.join(args.out, name), pcm, {
            "INAM": title,
            "IART": artist,
            "IPRD": album,
            "IPRT": str(trackno),
            "IGNR": "Test Tone",
            "ICRD": "2024",
        })
        print(f"wrote {name}  {artist} / {album} / {title}")
    print(f"\n{len(TRACKS)} files in {args.out}")


if __name__ == "__main__":
    main()
