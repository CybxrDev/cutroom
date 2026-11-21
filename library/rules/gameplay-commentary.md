---
description: One match or run told by a voice, with jokes. The script is written around what happens in the footage. Shorts of 40 seconds to 3 minutes, funny gaming channels.
---
# Gameplay with a commentary

**Goal:** a match told as a story by someone who takes nonsense very seriously. Every line lands on the thing it talks about.

## 1. List what happens, before writing a word
Go through the footage with `find_highlights` and `look_at_footage`, and write a list with source times: score changes, near misses, mistakes, odd behaviour of other players, dead moments, how it ends. Two frames a second around each event. Name only what you have seen. If you cannot tell what happened, ask the user or leave it out: a joke about something that is not on screen ruins the video.

## 2. Find the story in the list
- One challenge with a number, said in the first 3 seconds: "five bots, one player, no weapons". Then a cast: the player, a rival, one helpless hero.
- Keep the order of the match. Score and clock on screen then tell the story too, so never crop them out or cut backwards.
- Cut everything between events. The end decides it: last second, or a sudden stop.

## 3. Write the lines on the events
- One event, one line, present tense, 1.5 to 4 seconds. The word that names it ("shot", "save", "gone") is said as it is seen, or up to 0.3 seconds before.
- Calm voice, absurd content: praise a mistake as strategy, a lucky bounce as training. Say the wrong thing about the picture with full confidence.
- **Running jokes** carry it. Choose two: a name for a move that returns three times and fails or grows the third time, and one friend who is praised for doing nothing. Set up, repeat, break.
- Never explain a joke, never say that something is funny, no jokes about who people are. Use the user's own phrases when their rules or other videos have some.
- Write three versions of the first line and of the last, and keep the best. Read the script with the events beside it, and delete every line that would fit any other video.

## 4. Voice, then cut
- Footage recorded at 60 frames a second: create the edit with `fps: 60`.
- `narrate` the lines. The clips follow the voice: start each clip so that its event falls on its word. Speed 1.2 to 2 on the way to an event, normal speed for the event itself.
- **Let the game answer.** Two or three times, no voice for 1 to 3 seconds: the goal, the crash, the silence after a big promise. Game sound at 1 there, 0.15 to 0.25 under the voice.

## 5. Point at the joke
- When a line says "look at him", the picture does: `freeze` or a hard zoom to 2.5 to 4 on that player for 1 to 2 seconds, captions off or small. Three to six times in a minute, always on the line that needs it.
- `callout` for something small. A still or a meme for at most a second, twice in the video, no more.
- Fit with a blurred background keeps score and clock in a vertical frame; fill for the zooms.
- Captions one to three words, in the middle, white with a dark edge. Colour only for names.
- Sound effects on zooms and impacts only. Music quiet and constant, 0.08 to 0.12, cut off for the best joke.

## Before the user sees it
Look at one frame per line, at the word that names the event: is it on screen? Then ask the user which jokes work. Humour is theirs to judge; offer two other lines for the weakest.
