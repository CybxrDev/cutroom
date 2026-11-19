---
description: Explains how something works inside one 3D block world, landscape or vertical, with a voice and no footage.
style: block-world
---
# 3D explainer, one world

**Goal:** the viewer sees the mechanism, not a list of facts.

## Script
1. A question or a claim that sounds wrong (3 to 5 seconds).
2. The parts, one at a time, each as a thing you could touch.
3. What happens when it breaks or is used.
4. The answer in one sentence.

## Picture
Style `block-world`, format `youtube`, or `short` for vertical.
- Open with `world-tour`: it starts inside a flat title, pulls back to a stage with a crowd, then whips to each stop. Give it the first two to four lines as one clip, and let `at` of each stop fall on the word it belongs to:

{"from": "p0", "to": "p2", "second": {"scene": "world-tour", "props": {"title": "How servers work", "stops": [{"at": 3.5, "set": "machines", "character": "nova", "do": "present", "items": ["Player", "Server", "Save"]}, {"at": 7, "set": "room", "character": "dev", "do": "type", "feel": "thinking"}]}}}

- Then one scene per line: `react-card` for a wrong belief, `object-spin` for a part, `character-scene` for somebody using it, `dialogue-3d` for question and answer.
- Stay with one or two characters. The same set for the same place.
- Labels on blocks are one or two words. A `statement` for the final answer.
- Between scenes: `whip`. No fades.

## Captions
In landscape turn them off, or keep them quiet and low: {"position": "lower"}. In vertical keep them, position `upper`.

## Check
Look at a frame of every stop. Labels readable, nobody in front of the title, the thing being named is what is in the picture.
