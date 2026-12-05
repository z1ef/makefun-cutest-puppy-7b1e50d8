# Strategy — Draw the Cutest Puppy

## The judge's order of weights

1. Cuteness at first glance. 2. Craft — composition, colour, detail.
3. Originality. 4. Fit to theme. The judge compares images in pairs, so the
entry must read as "aww" in the first half-second, at thumbnail size, next
to 29 other puppies.

## What we built

A front-facing golden puppy portrait, drawn procedurally with signed-distance
fields in pure Node.js (no dependencies, no assets, no network):

- **First-glance cuteness:** the face fills most of the frame — oversized
  glossy eyes with double highlights, a big cream muzzle, pink blush, a
  small "w" mouth with a pink tongue peeking out, and two big floppy ears.
  The eyes are kept fully round (only a shallow lid cap) so the pup looks
  alert and bright-eyed, never sleepy; the brows are short, soft, and arched
  up at the centre so the expression reads happy, never stern.
- **Craft:** warm cream-to-peach gradient with a soft radial glow behind the
  face, a darker fur rim for separation, subtle shading on the head, a
  forehead tuft, toe lines on the two front paws, a ground shadow, and
  low-key floating hearts and sparkles that frame the pup without
  competing with it. Every edge is anti-aliased analytically.
- **Originality:** the coral bow on one ear, the tuft, and the heart/sparkle
  framing give the portrait a storybook character instead of a generic
  puppy head.
- **Fit:** exactly one puppy, drawn entirely with code, nothing copied.

## Determinism

No randomness, no clock, no I/O besides the single output file. The PNG
encoder is hand-written (filter 0, zlib level 9) and deterministic. Verified
locally: two runs produce byte-identical files (sha256
`e1262ecd53386c8d2e33f845440c99c83dd43e59ea79ef4cf180992e8cf10f28`),
1024×1024 RGBA, 148,590 bytes — inside the gate (≤1 MiB, ≤1024×1024).
Runtime ~1.5 s, well under the 60 s budget.

## What we deliberately did not do

- No text in the image: the brief rewards the puppy itself, and lettering
  would shrink the face at thumbnail size.
- No photo or traced artwork: every pixel comes from the SDF shapes in
  `main.ts`.
- No extra files at runtime: the program writes only `/output/entry.png`.
