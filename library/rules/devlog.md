---
description: Game or software development update that mixes a voice with game footage, screen recordings and code. Short or long.
---
# Devlog

**Goal:** a story about a problem, not a changelog. Viewers stay to see whether it works.

## Structure
1. Open on the best-looking or most broken moment of the game, with a line that sets up the problem. Not on an editor window.
2. State the goal of this episode in one sentence.
3. Then repeat: what I wanted, what went wrong, what I tried, how it looks now. Two or three such loops in a long video, one in a short.
4. End on the current state in motion, then the next goal.

## Picture
- Show the game more than the speaker: roughly two thirds of the time. The voice carries on underneath.
- The picture must show the thing being said within half a second of it being said. If no footage shows it, use `code-snippet`, `screenshot-frame` or the face, never unrelated gameplay.
- With a camera recording: use split in vertical video (game about 60%, face 40%) or pip in landscape, in a corner without game interface.
- For vertical video crop the game to the action, not to the centre by habit. Check that health bars and text are not half cut.
- Speed up building, placing and typing 2 to 6 times. Never speed up the result: play it at normal speed for at least 2 seconds.
- Before and after is the strongest shot in a devlog. Same camera position, old then new, or `compare`.

## Graphics
- `day-counter` at each jump in time, always with the same total. `chapter-card` between parts in videos over four minutes.
- `code-snippet`: 3 to 8 lines, only when the code is the point or the joke. Light the one line that matters and keep it up 3 seconds or more.
- `callout` when the change is small on screen. Bugs often are.
- `list-build` with marker check for a list of finished work, under 8 seconds.
- Styles that suit: `workbench` for technical, `arcade` for pixel games, `clean` otherwise. One style for the whole series.

## Rhythm and sound
- Short: a new shot every 2 to 3 seconds. Long: every 4 to 8 seconds, slower while explaining.
- Keep some game sound at volume 0.15 to 0.3 under the voice, and let it rise to full for a second when something impressive happens.
- Hold on a funny bug one second longer than feels right, without talking over it.

## Publishing
- Title and thumbnail: the bug, the number or the before and after, not "Devlog #12". Make them with `render` and `publish`.

## Avoid
- Long stretches of editor windows, unreadable code, lists of features without a problem, apologising for not uploading, music that competes with the game.
