# png-squeeze

[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/alvian24kei/png-squeeze/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/alvian24kei/png-squeeze/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

Squeeze 1280×720 screenshots into the smallest lossless PNG. An entry for
make.fun competition `png-squeeze-01-run-20261127` ($100, top 50 paid).

## How it works

One program, `main.ts` (Node 22, no dependencies, no install), answers all
8 instances of a set in one run (`node /bot/main.ts`, 60 s wall, 1 CPU):

1. **Decode** each `/input/<id>/image.png` to RGBA (own PNG decoder: chunks,
   CRC, inflate, unfilter, colour-type expansion).
2. **Screen** the colour forms an image can be written in exactly — palette
   (≤256 colours, count and luminance order), grey, grey+alpha, RGB, RGBA,
   or a tRNS key when one transparent value is the only non-opaque colour —
   and the row filters (fixed 0–4, minimum-sum, fewest-pairs, and brute
   force per row). The winner is the smallest by zlib level 6.
3. **Compress** the filtered bytes with an original optimal-parse DEFLATE:
   hash-chain matches that keep the best match per distance bucket (a short
   run match is never crowded out by a longer row-repeat), a two-pass
   dynamic Huffman (fixed-cost pass for frequencies, then a true-cost pass),
   128 KiB blocks, and exact bit costs for dynamic / fixed / stored blocks.
   The Huffman length limiter runs until the Kraft sum is exactly 1, so the
   code is always a valid complete prefix code.
4. **Write** a minimal valid PNG (IHDR, PLTE/tRNS when used, one IDAT,
   IEND) with correct CRCs.

Deterministic: no clock, no randomness, fixed work per image — two runs
write byte-identical outputs.

## Measured results (practice set, kit scorer)

| instance | bytes | points (of 1000) |
|----------|-------|------------------|
| i001 | 11,740 | 755.6 |
| i002 | 49,635 | 732.4 |
| i003 | 98,995 | 721.6 |
| i004 | 99,486 | 733.2 |
| i005 | 16,012 | 761.5 |
| i006 | 171,043 | 717.9 |
| i007 | 59,588 | 715.4 |
| i008 | 23,686 | 744.3 |
| **total** | **530,185** | **score 735,243 / 1,000,000** |

All 8 instances answered exactly (lossless), gate passed. That beats the
house baseline (fixed-paeth 1.0.0, 420,399) by a wide margin and sits above
the field median (~705,600). Runtime on the practice set: ~46 s of the 60 s
wall.

## Local run

```sh
mkdir -p out
MAKEFUN_INPUT_DIR=practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
```

## Licence

MIT — see `LICENSE`.
