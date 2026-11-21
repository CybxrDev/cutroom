# Connect an assistant

First do the steps under "Start" in the [README](../README.md). `cutroom setup` then prints the exact lines for this computer. It never edits another program's settings.

Below, replace `/path/to/cutroom` with this folder. If `node` is not at `/opt/homebrew/bin/node`, use the path that `cutroom setup` prints. Use full paths, because apps opened from the Dock do not know your shell's `PATH`.

| Client | Support |
|---|---|
| Claude Code | Best supported |
| Codex CLI | Should work |
| Claude Desktop, Cursor, others | Should work. The steps follow their documentation |
| ChatGPT | Experimental. Needs a tunnel |

## Claude Code

```sh
claude mcp add --scope user cutroom -- /opt/homebrew/bin/node /path/to/cutroom/src/cli.ts mcp
```

Check with `claude mcp list`, or `/mcp` in a session.

## Codex CLI

```sh
codex mcp add cutroom -- /opt/homebrew/bin/node /path/to/cutroom/src/cli.ts mcp
```

Or in `~/.codex/config.toml`:

```toml
[mcp_servers.cutroom]
command = "/opt/homebrew/bin/node"
args = ["/path/to/cutroom/src/cli.ts", "mcp"]
```

Keep `tool_timeout_sec` at 60 (the default) or more: Cutroom answers within about 45 seconds and hands longer work back as a job.

## Claude Desktop

Open Settings > Developer > Edit Config. That opens `~/Library/Application Support/Claude/claude_desktop_config.json`. Add:

```json
{
  "mcpServers": {
    "cutroom": {
      "command": "/opt/homebrew/bin/node",
      "args": ["/path/to/cutroom/src/cli.ts", "mcp"]
    }
  }
}
```

Quit Claude completely and open it again. If Cutroom is missing, look in `~/Library/Logs/Claude`.

## Cursor

Put the same JSON in `~/.cursor/mcp.json`, or in `.cursor/mcp.json` inside one project.

## Other clients

Any client that supports MCP can start the command above over stdio.

For clients that take an address instead, run `cutroom http` and use `http://127.0.0.1:4748/mcp`. It accepts connections from this computer only. Any program on this computer can then use it; set `CUTROOM_TOKEN` to ask for a bearer token as well.

## ChatGPT

ChatGPT cannot start programs on your computer, so it needs a tunnel. Two ways, both experimental:

**OpenAI's Secure MCP Tunnel** can run a local command, so nothing is opened to the internet by Cutroom. It needs a tunnel id and an API key from OpenAI. Follow OpenAI's guide for `tunnel-client`, and give it this as the MCP command:

```sh
/opt/homebrew/bin/node /path/to/cutroom/src/cli.ts mcp
```

**Your own HTTPS tunnel** to `cutroom http`:

```sh
export CUTROOM_TOKEN="$(openssl rand -hex 32)"
cutroom http --allow-host your-name.example.com
```

Cutroom refuses to start with `--allow-host` unless a token is set, and refuses requests that came through a proxy without one. This suits clients that can send `Authorization: Bearer <token>`. A wrong token is answered slowly. OpenAI's documentation offers OAuth or no authentication for ChatGPT and does not mention bearer tokens, so this way probably does not work there. Do not remove the token to make it work: whoever finds the address could then read your footage and import files from your computer.

### What the token protects

Whoever holds the token can do everything your assistant can: read your projects, transcripts and notes, look at frames of any footage, import any media file your user account can read, download files into your projects, start renders, and change edits, rules and your library. There is no read-only token and no list of who used it. Treat it like a password: do not paste it into a chat or commit it, and restart `cutroom http` with a new one if it may have leaked.

Never point a tunnel or proxy at Cutroom without a token. Cutroom refuses requests that show signs of a proxy, but a tunnel that passes only raw connections leaves no sign, and then anyone with the address would have that access.

## Settings

| Variable | Meaning |
|---|---|
| `CUTROOM_HOME` | Projects folder. Goes before the one chosen with `cutroom setup --folder PATH` or in Studio, under Library. Default `~/Movies/Cutroom` |
| `CUTROOM_TOKEN` | Bearer token for `cutroom http`, at least 16 characters |
| `PEXELS_API_KEY`, `PIXABAY_API_KEY`, `GIPHY_API_KEY` | Optional stock sources, in `.env` |
| `OPENVERSE_CLIENT_ID`, `OPENVERSE_CLIENT_SECRET` | Optional, in `.env`: more searches a day on Openverse, see below |

## Your own music and sounds

Put files in `library/music` and `library/sounds` in your projects folder. Every project can use them, and the assistant is told to prefer them. It can also search for free music and sounds, without any key:

- [Incompetech](https://incompetech.com/music/royalty-free/music.html), over 1,400 tracks by Kevin MacLeod under CC BY 4.0, by mood, tempo, style and instrument
- [Wikimedia Commons](https://commons.wikimedia.org), music and sounds under free licences
- [Openverse](https://openverse.org), asked only when the others have too little, because it allows about ten searches a day without an account

Only licences that allow use in videos that earn money are offered. The credit line is added to the description when you publish; most tracks require it, so keep it there. Some platforms may still claim music automatically; Incompetech explains [what to do on YouTube](https://incompetech.com/music/royalty-free/youtube-contentid.html).

For more Openverse searches, register for free yourself, with a name for your use, a short description and your email address, then confirm the email:

```sh
curl -X POST https://api.openverse.org/v1/auth_tokens/register/ -H 'content-type: application/json' \
  -d '{"name": "a name nobody else has", "description": "searches for my own videos", "email": "you@example.com"}'
```

Put the `client_id` and `client_secret` from the answer in `.env`. They are shown only once.

## Ready to post, or on to another editor

When you like an edit, say "make it ready to post". Your assistant writes a title and description, shows you thumbnails, and gives you a folder inside the project, `exports/<edit>-v001`, with:

- the final video, and subtitles as `.srt` and `.vtt`
- `description.txt` with your text, chapters for long videos, and the credits your media needs
- thumbnails under 2 MB

Doing it again renews Cutroom's own files. A file you changed stays, and the new one gets a number. Studio shows the folder beside Download. Cutroom does not upload anything.

Say "I want to finish it in DaVinci" (or Final Cut) to also get `editor/`, with an `.fcpxml` project and its media. In DaVinci Resolve 18.6 or later: File > Import > Timeline. In Final Cut Pro: File > Import > XML. Cuts, speeds, levels, framing, b-roll and markers can be changed there; captions and graphics arrive as pictures. `read me first.txt` in that folder says what differs. Bleeped words stay bleeped: those clips use copies of your footage without the word. The file follows Apple's published format; opening it in either editor is still experimental.

## Voices for a script

Give your assistant a script and ask for a video, or read the script yourself and give it the recording as well. Tell it which voice you want; there is one setting for all of them:

| Say | Kind | Where it runs | Needs |
|---|---|---|---|
| `af_heart`, `am_michael`, ... | small, the default | this computer | nothing more: `cutroom setup` downloads the model (330 MB) |
| `chatterbox` | larger | this computer | `cutroom setup --larger-voice` (3.9 GB), better with 16 GB of memory |
| `elevenlabs:NAME` | cloud | ElevenLabs | your own key; the script's text leaves this computer |
| `say:NAME` | voice of your Mac | this computer | nothing, but for personal use only |

To make one of them the standard, put `CUTROOM_VOICE=` and its name in `.env`. Nothing is downloaded or sent for a voice you have not chosen.

Lines are spoken two to four at a time, at normal speed, and rest 0.3 to 0.6 seconds in between. In your script, `[pause]` or `[pause 1.2]` at an end of a line makes a longer silence, and `[alone]` in front of a line has it voiced by itself, for a reveal.

- **Small voices** come from Kokoro-82M (Apache-2.0), in English only, and you may publish them. Good ones to start with: `af_heart`, `af_bella`, `am_michael`, `am_puck`, `am_fenrir`, `bf_emma`, `bm_george`. `am_puck` is quick by nature. Say how a name is pronounced and it is remembered for that narration.
- **The larger voice** is Chatterbox Turbo by Resemble AI (MIT), in English, with the one voice that comes with it. You may publish it. Its makers put an inaudible watermark into the sound, and Cutroom leaves it in. It runs on the graphics chip of a Mac with Apple silicon in an environment of its own (`worker/larger/`). It needs about 4 GB of memory, and is slow on a Mac with 8 GB. It does not tell when it says each word, so Cutroom listens to the result to find out. To remove it, delete `worker/larger/.venv` and the folder `models--ResembleAI--chatterbox-turbo` in `~/.cache/huggingface/hub`.
- **ElevenLabs**: put `ELEVENLABS_API_KEY=` and your key in `.env`, and restart your assistant. Every line you have voiced is sent there and uses your credits; when you reword a line, only that line is paid for again, and the lines around it are sent along as context. Its [free plan](https://elevenlabs.io/docs/help-center/legal/can-i-publish-the-content-i-generate-on-the-platform) does not allow commercial use and asks for credit to elevenlabs.io. `elevenlabs:` accepts a name or a voice id from your account. Support for it is still experimental.
- **Voices of your Mac** (`say:Samantha`, `say:Thomas`) also work, in other languages too, but Apple's licence allows them for personal, non-commercial use only. Use them for drafts. Cutroom warns about them.
- **Your own voice**: only as your recording. Cutroom does not copy anyone's voice.
- AI labels when you post: TikTok asks for one on realistic AI sound or pictures. [YouTube](https://support.google.com/youtube/answer/14328491) asks when AI content seems realistic, not for clearly animated content; its page does not mention plain narration voices. For other platforms, look up their own rules.

The parts used: `kokoro-mlx` (MIT), `misaki` (Apache-2.0) and spaCy (MIT) for pronunciation, `num2words` (LGPL, installed from its own page and not changed), and a small network from `g2p_en` (Apache-2.0) for unknown words. The usual espeak-ng (GPL-3) is left out on purpose.

## When something is wrong

- Run `cutroom doctor`. Each problem comes with its fix.
- **"Waiting for heavy work"**: one transcription or render runs at a time, across all assistants, to spare memory. It continues by itself.
- **A file cannot be read**: macOS may be blocking the app that runs your assistant. Allow it in System Settings > Privacy & Security > Files and Folders.
- **Studio's link does not open**: Studio runs in the background and ends after 12 hours without a viewer, or when the computer restarts. `cutroom studio` opens it again, usually at the same address. `cutroom studio --stop` ends it, and `cutroom studio --foreground` shows what it says. Its last messages are in `cache/studio.log` in your projects folder.
