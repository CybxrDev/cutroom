---
description: Clips cut to music, without commentary. Gameplay montages, travel, sport, product and recap videos.
---
# Montage

**Goal:** picture and music feel like one thing. The music sets the plan; the clips fill it.

## Plan with the music first
1. Import the track with role music and call `find_highlights` on it: tempo, drops and breaks. If it says there is no steady beat, cut on movement and on the changes instead, and do not run `beat`.
2. Pick the stretch to use. Up to 30 seconds need one build-up and one drop; longer videos need a break and a second drop.
3. The best shot belongs on the drop. Music `from` = time of the drop minus the time its clip starts in the edit.

## Choose the clips
- One idea per clip, clear in half a second. Look at the frames before using a moment.
- Neighbours should differ in size, place or direction of movement. Never two alike in a row, unless the movement carries on from one into the other.
- Start a clip when the movement starts, not before it. The hit, landing or turn should be seen on a beat.

## Cutting
- Lengths at 120 beats a minute: 4 beats (2s) in the build-up, 2 beats (1s) before the drop, one long clip of 4 to 8 beats on the drop itself. Then vary. Every cut on every beat tires quickly.
- Give the lengths roughly, then end the operations with `{"op":"beat"}`. It moves cuts of clips without speech to the nearest beat, prefers bars and drops, and says what it changed. Run it again after any change of length.
- Speed 1.5 to 3 for ways and waiting, 0.4 to 0.5 for the single best moment.
- Plain cuts. One `flash` or `whip` on the drop at most. `zoom: "snap"` on a hit, two or three times in the whole video.
- `freeze` for a name or a score, on a beat, 0.8 to 1.5 seconds.

## Sound
- Music 0.6 to 0.9, with duck false when nobody speaks. Clip volume 0.1 to 0.3, and 0.6 to 1 for two or three sounds worth hearing.
- `riser` ending on the drop and `impact` on it, once. End on a break or on the last beat, not in the middle of a bar.

## Words
- Captions off. One title in the first two seconds, a place or a number where it helps, nothing else.

## Before the user sees it
- `check_frames` on both sides of each cut. The tempo is measured, not heard: ask the user to listen to the first three cuts and the drop.
