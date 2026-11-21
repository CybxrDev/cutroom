# Cutroom

A video editor for AI assistants that runs on your Mac. You give your assistant raw footage and say what you want. It reads the transcript, picks the best moments and takes, cuts, adds captions, graphics and b-roll, and renders. You mark changes on the video in Studio, and it makes the next version.

It handles talking videos, gameplay, devlogs and screen recordings, as shorts or long videos.

## Start

You need a Mac with Apple silicon and [Homebrew](https://brew.sh).

```sh
brew install node uv ffmpeg-full yt-dlp
npm install
npm link            # makes the `cutroom` command
cutroom setup       # speech model, browser and Studio; about 2 GB the first time
cutroom doctor      # checks everything and says how to fix it
```

`setup` ends by printing the lines that connect your assistant. See [docs/SETUP.md](docs/SETUP.md) for each one.

## Use

Ask in your own words. Name files by their full path.

> Make a 45 second TikTok from /Users/me/Movies/rant.mov. Start with the strongest line, use my best takes, and add b-roll where I talk about the old office.

> Make a devlog from the folder /Users/me/devlog-12. facecam.mp4 is me talking, the rest is game footage.

> From now on, never use zooms on my face, and keep captions yellow.

> Save that title as a scene called "episode card".

> Make the second clip match the first one's colours, steady it, and bleep the swear words.

> Put the word FREE in huge letters behind me when I say it.

> Cut a montage of my best parkour moments to song.mp3, on the beat.

> I left notes in Studio. Fix them.

> Make it ready to post.

> I want to finish it in DaVinci.

Some assistants also list ready prompts: make_short, make_long_form, make_devlog, make_from_script, make_ready_to_post and apply_notes.

A voice-over needs a picture for now: a sound-only recording can play under an edit, but cannot be cut or captioned.

**Studio** (`cutroom studio`, or the link your assistant gives) shows every edit and version. Play one, mark a moment or draw a box, write what should change, then tell your assistant to apply your notes. Old versions are kept.

## What you can shape

| | What it is | Built in |
|---|---|---|
| Formats | size, length, safe areas, pacing | `library/formats/` |
| Styles | colours, fonts, motion, caption look | `library/styles/` |
| Scenes | animated titles, graphics and captions | `library/scenes/` |
| Guides | how to cut a kind of video | `library/rules/` |

Your own go in `library/` inside the projects folder, and one with the same name replaces the built-in one. Your assistant can write them for you. [library/README.md](library/README.md) explains the files.

## Your files

- Projects are kept in `~/Movies/Cutroom`. Choose another folder with `cutroom setup --folder PATH` or in Studio, under Library; your files move along. Originals are never changed.
- Transcription, analysis and rendering happen on this computer. Your assistant sees the transcripts and the still frames it asks for, so those go to its provider.
- Stock searches go to the stock sites. Music and sounds need no key. Free keys for Pexels, Pixabay, GIPHY and Openverse are optional and go in `.env`; copy `.env.example`.
- Licences of fetched media are recorded. You are responsible for having the rights to what you publish.

## Work on it

```sh
scripts/check.sh                        # types and tests
scripts/check.sh 'src/mcp/**/*.test.ts' # one part
```
