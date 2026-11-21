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
- Footage recorded at 60 frames a second: create the edit with `fps: 60`. Movement is smoother and hits land twice as exactly.
- One idea per clip, clear in half a second. Look at the frames before using a moment.
- Neighbours should differ in size, place or direction of movement. Never two alike in a row, unless the movement carries on from one into the other.
- Start a clip when the movement starts, not before it, and leave half a second of footage free around it, so that it can move.

## Mark the hits
What makes a montage feel locked to the song is the shot, landing or turn on the beat, more than the cut.
1. For each clip find the one moment that hits: the shot, the landing, the splash, the burst out of a tunnel. Look at it with `look_at_footage` over about one second, count 16 to 24: up to 2 seconds the times are exact. Then once more over 0.3 seconds when it still falls between two frames.
2. Take the first frame that shows it: the muzzle flash, the feet on the block. The jump in the sound is a hint only.
3. Write it on the clip: `"hits": [{"at": 127.0}, {"at": 127.5}]`. Two or three in one clip work when they follow each other by 0.3 seconds or more; the footage between them is sped up or slowed to fit.
4. Give one hit `strong: true`: it goes for the drop. With `ramp: true` the clip runs at double speed up to it and at half speed after it. Once or twice per video.
5. `{"op":"beat"}` places them and lists where each landed. Marks the user made in Studio are used as well, and win.

## Cutting
- Lengths at 120 beats a minute: 4 beats (2s) in the build-up, 2 beats (1s) before the drop, one long clip of 4 to 8 beats on the drop itself. Then vary. Every cut on every beat tires quickly.
- Give the lengths roughly, then end the operations with `{"op":"beat"}`. It moves cuts and hits of clips without speech to beats, prefers bars and drops, uses strong accents between the beats for hits, and says what it changed. If it names another `from` for the music that puts the strong hit on the drop, use it and run `beat` again. Run it again after any change of length.
- Speed 1.5 to 3 for ways and waiting, 0.4 to 0.5 for the single best moment.
- Plain cuts. One `flash` or `whip` on the drop at most. `zoom: "snap"` two or three times in the whole video: with a marked hit it jumps on the hit.
- `freeze` for a name or a score, on a beat, 0.8 to 1.5 seconds.

## Sound
- Music 0.6 to 0.9, with duck false when nobody speaks. Clip volume 0.1 to 0.3, and 0.6 to 1 for two or three sounds worth hearing.
- `riser` ending on the drop and `impact` on it, once. End on a break or on the last beat, not in the middle of a bar.

## Words
- Captions off. One title in the first two seconds, a place or a number where it helps, nothing else.

## Before the user sees it
- `check_frames` at the time of each hit and one frame before it, and on both sides of a few cuts. The tempo is measured, not heard: ask the user to listen to the first three cuts and the drop.
