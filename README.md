<p align="center">
  <img src="docs/images/banner.png" alt="Cutroom: raw footage in, finished video out" width="100%">
</p>

<p align="center">
  <b>Video editing tools for the AI assistant you already use.</b><br>
  Hand it raw footage, say what you want, and mark up the result like you would with a human editor.
</p>

<p align="center">
  <img src="https://img.shields.io/badge/macOS-Apple%20silicon%20only-efb135?style=flat-square&labelColor=1d1f20" alt="macOS, Apple silicon only">
  <img src="https://img.shields.io/badge/protocol-MCP-efb135?style=flat-square&labelColor=1d1f20" alt="MCP">
  <img src="https://img.shields.io/badge/node-22.18%2B-efb135?style=flat-square&labelColor=1d1f20" alt="Node 22.18 or later">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-efb135?style=flat-square&labelColor=1d1f20" alt="MIT license"></a>
</p>

<p align="center">
  <a href="#install">Install</a> ·
  <a href="#things-to-ask-for">Things to ask for</a> ·
  <a href="#studio">Studio</a> ·
  <a href="#make-it-yours">Make it yours</a> ·
  <a href="#limitations">Limitations</a> ·
  <a href="docs/SETUP.md">Setup guide</a>
</p>

---

Cutroom is an [MCP](https://modelcontextprotocol.io) server. Your assistant reads the transcript, looks at frames, picks takes and decides on the cut. Cutroom does the exact parts: transcribing, cutting between words, captions, graphics, sound and rendering, all on your Mac.

It works on talking videos, gameplay, devlogs and screen recordings, as shorts or full-length videos.

## Install

> [!IMPORTANT]
> Cutroom only runs on Macs with Apple silicon (M1 or later) right now. Speech recognition, the local voices and background removal are built on Apple's own frameworks. There is no Windows, Linux or Intel Mac version yet.

You need [Homebrew](https://brew.sh) and about 2 GB for the models and browser.

```sh
brew install node uv ffmpeg-full yt-dlp

git clone https://github.com/CybxrDev/cutroom.git
cd cutroom
npm install
npm link            # makes the `cutroom` command
cutroom setup       # speech model, browser and Studio
cutroom doctor      # checks everything and says how to fix it
```

`setup` ends by printing the lines that connect your assistant. For Claude Code it looks like this:

```sh
claude mcp add --scope user cutroom -- /opt/homebrew/bin/node /path/to/cutroom/src/cli.ts mcp
```

Codex, Claude Desktop, Cursor and others are in the [setup guide](docs/SETUP.md).

## Things to ask for

Use your own words, and give files by their full path.

> Make a 45 second TikTok from /Users/me/Movies/rant.mov. Start with the strongest line, use my best takes, and add b-roll where I talk about the old office.

> Cut a montage of my best parkour moments to song.mp3, with every landing on the beat.

> Put the word FREE in huge letters behind me when I say it.

> Make the second clip match the first one's colours, steady it, and bleep the swear words.

> Turn this match into a funny short with a calm AI narrator.

> From now on, never use zooms on my face, and keep captions yellow.

> Make it ready to post.

That last one gives you a folder with the video, thumbnails, subtitles, chapters, a description and the credits your media needs. To finish by hand instead, ask for a DaVinci Resolve or Final Cut Pro project.

### What's in the box

| Area | What you get |
|---|---|
| **Cutting** | Word-level transcripts, repeated takes grouped together, highlights in gameplay, cuts that land between words |
| **Look** | Captions, animated 2D and 3D scenes, reframing for vertical, colour matching, steadying, green screen, text behind the speaker |
| **Sound** | Separate mic and game levels, music ducking, sound effects, noise reduction, cuts on the beat |
| **Voice** | Narration from a script with a local voice, or your own recording matched to it. ElevenLabs is optional |
| **Media** | Free music, images and stock video, with source, author and licence saved for each file |

## Studio

<p align="center">
  <img src="docs/images/studio.png" alt="Studio, with a box drawn on the video and a note being written" width="100%">
</p>

`cutroom studio` opens the review app in your browser. Pause anywhere, drag across the timeline or draw a box on the picture, and write what should change. Tell your assistant "I left notes in Studio, fix them" and the next version shows up beside the old one. Every version is kept.

Press <kbd>H</kbd> on a moment that should land on the beat.

## Make it yours

Everything that decides how a video looks is a plain file, and your assistant can write new ones for you.

| Kind | What it is | Built in |
|---|---|---|
| Formats | size, length, safe areas, pacing | [`library/formats`](library/formats) |
| Styles | colours, fonts, motion, caption look | [`library/styles`](library/styles) |
| Scenes | animated titles, graphics and captions, in HTML | [`library/scenes`](library/scenes) |
| Guides | how to cut a kind of video | [`library/rules`](library/rules) |

Your own go in `library/` inside your projects folder. One with the same name replaces the built-in one. [library/README.md](library/README.md) explains the files.

## What leaves your computer

- Footage is read where it is and never changed. Projects are kept in `~/Movies/Cutroom`, or a folder you choose.
- Transcription, analysis and rendering are local.
- Your assistant sees transcripts and the still frames it asks for, so those go to whoever runs it.
- Stock searches go to the stock sites. If you pick an ElevenLabs voice, the script goes to ElevenLabs.

No API keys are required. Free ones for Pexels, Pixabay, GIPHY and Openverse add more media: copy `.env.example` to `.env`.

## Limitations

- **Apple silicon only**, as above.
- **Speed.** 8 GB of memory is enough, but heavy jobs run one at a time, and 3D scenes and long videos take a while.
- **English first.** Narration, and the detection of filler words and stutters, are English only.
- **The result depends on the assistant.** Cutroom gives it evidence and precise tools, but the taste is the model's. Expect to leave notes after the first draft.
- **Check bleeps before you post.** A word the transcript missed can't be covered.
- **Still experimental:** project export to DaVinci Resolve and Final Cut Pro, ElevenLabs voices, and Studio in Safari or Firefox.
- **Clients.** Claude Code has the best support right now. Other MCP apps should work, but expect some rough edges.

You are responsible for the rights to what you publish. Cutroom records licences, but it can't clear them for you.

## Development

```sh
scripts/check.sh                        # types and tests
scripts/check.sh 'src/mcp/**/*.test.ts' # one part
```

The server is TypeScript run directly by Node, with no build step. Speech and vision live in a small Python worker, scenes are drawn by headless Chromium, and FFmpeg puts it all together.

| Path | What it does |
|---|---|
| `src/core` | timeline, storage, jobs |
| `src/analyze`, `worker` | transcripts, takes, highlights, faces |
| `src/render`, `src/scenes` | video, graphics, audio mix |
| `src/repair`, `src/voice`, `src/media`, `src/publish` | fixes, narration, stock media, export |
| `src/mcp` | the tools your assistant sees |
| `src/studio`, `studio-ui` | the review app |

## License

[MIT](LICENSE). Bundled fonts, models and three.js keep their own licences, which sit next to them in the repo.
