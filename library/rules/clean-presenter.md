---
description: One person explains, with a screen recording or gameplay, on calm deep blue. Tutorials, business, software, how I did it.
style: blueprint
---
# Clean presenter

**Goal:** calm and expensive. Every picture has one thing to look at, and that thing is what is being said.

## The three pictures
1. **Me.** `fill`. For the hook, for opinions, and for the last line.
2. **What I show, with me in the corner.** `"layout": "corner", "second": {"media": "m2", "from": 12}`. The change from 1 to 2 animates by itself: I shrink into the circle and grow back.
3. **A card.** `statement` for the sentence that matters, `step-grid` for how many steps and which one we are at, `big-number`, `compare`, `list-build`. As overlays on the words, 2 to 4 seconds: {"scene": "statement", "at": "p3", "until": "p3", "props": {"text": "Two hours beat *seven days*"}}. The style's blue comes with them.

A usual order: me, card, corner, card, corner, me. Never the same picture for more than 8 seconds, or 4 in a short.

The blue is the look, so it has to be seen: a full-screen card about every 8 seconds, one within the first 10, and a third of the pictures or more in blue. A 30 second video has at least three full-screen cards. A small `big-number` on the footage is not one of them; as the whole picture it is. Take the cards from the speaker's own words: the claim, the number, the turn, the lesson.

## Details
- `step-grid`: give all steps every time and move `current` on by one. It is the map of the video.
- In `statement` mark one or two words with *asterisks*. Never a whole sentence.
- Screen recordings: `zoom` "in", or a fixed zoom on the part that is talked about. A whole desktop is unreadable on a phone.
- `transition` blur into and out of cards that are clips. Otherwise plain cuts. No flashes.
- Cut away before the presenter looks down or breathes in.

## Captions and sound
Landscape: captions off unless the user wants them. Vertical: on, `lower`. A soft `whoosh` at the move into the corner, `click` for a step. Music at 0.1.

## Check
A card must not cover the face, and the circle must not cover what is being shown. Move it with `box` if it does.
