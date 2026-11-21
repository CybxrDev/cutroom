---
description: A narrated vertical story, 20 to 60 seconds, told with 3D characters and huge captions. A script or a voice is enough.
style: story-short
---
# Story short, told by a voice

**Goal:** a true or funny story that nobody scrolls away from. The picture changes with every thought, and the voice tells it like a person: in groups of lines, with room to breathe.

## Script
- First sentence: what went wrong or what is at stake, with a number or a name. No greeting.
- One thought per line, 4 to 12 words. A line longer than about 3 seconds becomes two.
- Order: disaster, how it started, it gets worse, the turn, the result. End on the last surprising fact.

## Voice
- Leave `speed` at 1. If the video is too long, cut a line instead of speeding up.
- `narrate` speaks two to four lines in one go, so the tone carries on, and rests 0.3 to 0.6 seconds between lines. One clip per line keeps those pauses: do not trim them.
- Put `[pause]` (0.8 seconds) before the turn and before the punchline, and `[alone]` in front of a reveal of a word or two, so that it gets its own tone: "Then he checks the score. [pause]", "[alone] Zero.". Two or three such places in a short; more and they stop working.
- With two voices, each narration knows only its own lines. Put `[pause]` or `[alone]` where the other voice comes in between.

## Picture
Format `short`, style `story-short`. One clip per line with a scene in `second`, and a different kind of picture each time:
- somebody does or feels something: `character-scene` with the `action` that acts the line out
- a comment, message or headline: `react-card`
- two people speak: `dialogue-3d`, with the same words as the voice
- a thing: `object-spin`; a sum: `big-number`; how something works: `world-tour`
- the key sentence itself: `statement` (it hides the captions while it is up)

{"from": "p0", "second": {"scene": "character-scene", "props": {"character": "kai", "set": "room", "action": "facepalm", "shot": "close", "flash": "#ff3030"}}}
{"from": "p1", "transition": "whip", "second": {"scene": "react-card", "props": {"author": "@admin", "text": "Your account has been deleted", "highlight": "deleted", "reaction": "shocked"}}}

- Keep one character for each person in the story, in every scene.
- `shot` close or medium. `full` only when the body is the joke, `wide` never for more than 2 seconds.
- `flash` in red for a loss, green for a win, at most three times. `transition` whip, blur or flash on a turn of the story, plain cuts otherwise.

## Captions
The style does it: two or three words in the upper middle, money green, danger red, names blue. Set `captions.colors` only where it is wrong: {"cold": "none", "vault": "good"}. Do not put a title over a character: the captions are the title.

## Sound
`whoosh` with a whip, `impact` on the disaster, `pop` or `ding` when something appears: one every second line. Music at 0.1 to 0.15.

## Check
Look at a frame of every line. With the sound off, does the picture alone tell what is being said? If not, change the scene, not the words.
