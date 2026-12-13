# VC Scribe

A self-hosted Discord transcription bot that watches any number of voice-to-chat mappings. One bot joins one call at a time per server, writes to that room's destination, and picks another occupied mapped room when the current call ends. Optional person-following gives one person's mapped room priority.

- **Transcripts with speakers:** each received speech segment becomes a message attributed to its speaker.
- **Flexible destinations:** map a voice or stage channel to text, announcement, thread, or voice-channel chat destinations.
- **Automatic joining:** the bot joins occupied mapped rooms when idle and leaves empty rooms.
- **Optional following:** follow one person between mapped rooms; following starts off.
- **Persistent settings:** mappings and the follow target survive restarts. Server-deafen the bot to pause transcription.

Speech is translated into English by default, with automatic source-language detection. English speech stays in English. Set `STT_TASK=transcribe` to retain the original spoken language instead. Use a multilingual model that supports translation, such as Whisper small, medium, or large-v3.

Translated messages start with a compact code-style language label, such as `HEB → ENG`, before the voice-channel and speaker labels. English speech has no translation label. If no language filter is set and the speech server omits the source language, `AUTO → ENG` identifies automatic translation without guessing the language.

The optional [Hebrew and English worker](#hebrew-and-english) posts the Hebrew transcript and its English translation together. English speech still appears once.

Transcript messages render mentions without pinging anyone. With a local speech-to-text server, received audio stays on your hardware after Discord delivers it to the bot.

## How it works

```mermaid
flowchart LR
    MAP[Saved voice-to-chat mappings] --> PICK[Choose one occupied room]
    FOLLOW[Optional followed person] --> PICK
    PICK --> BOT[VC Scribe]
    BOT -->|48kHz mono WAV per speaker| STT[Speech-to-text server]
    STT -->|transcript| BOT
    BOT --> LOG[Selected room's chat destination]
```

Discord delivers a separate audio stream per speaker. The bot decodes each stream, splits speech at pauses, and sends it to an OpenAI-compatible transcription server such as [speaches](https://github.com/speaches-ai/speaches).

### Choosing a call

The bot watches saved mappings even while disconnected from voice. When a mapped room becomes occupied and the bot is idle, it joins. If several rooms are occupied, the others wait. Only the room the bot has joined is transcribed; waiting rooms are not recorded or transcribed later.

With following off, another occupied room does not interrupt the current call. When the current room has no people left, the bot joins an occupied waiting room. If all mapped rooms are empty, it disconnects and waits.

With following on, the followed person's mapped voice channel takes priority. The bot can leave an ongoing call to join that person's mapped room. It never follows them into an unmapped room. If the person goes offline, leaves voice, or enters an unmapped room, the current call continues while other people remain. When that room becomes empty, the normal waiting-room selection resumes. Turning following off also leaves the current call running.

Each voice channel has one destination. Running `/scribe assign` again updates that mapping. To keep every transcript in one log, assign each watched voice channel to the same destination. Transcript lines identify the source voice channel when destinations are shared.

Successful joins, including after restart, post a notice naming the room being heard. Leaving a room posts a stopped-listening notice after its final transcript messages. Connection losses post a paused notice, and a successful reconnect posts a fresh listening notice. A failed or cancelled join never claims the bot is listening.

## Setup

### 1. Create the Discord app

1. Open the [Discord Developer Portal](https://discord.com/developers/applications) and create an application.
2. In its **Bot** tab, disable **Public Bot** if only you should be able to invite it. Copy its bot token.
3. Invite the bot with the `bot` and `applications.commands` scopes and **View Channels**, **Connect**, and **Send Messages** permissions. No privileged intents are needed.

Replace `YOUR_APP_ID` in this invite URL:

```text
https://discord.com/api/oauth2/authorize?client_id=YOUR_APP_ID&scope=bot%20applications.commands&permissions=1051648
```

### 2. Run it

```bash
git clone https://github.com/tomerh2001/discord-vc-scribe.git
cd discord-vc-scribe
cp .env.example .env
# Set DISCORD_TOKEN in .env.
docker compose up -d --build
```

The speech-to-text server downloads its model on first use; startup time depends on the model and connection speed.

<details>
<summary>Run without Docker</summary>

Install Node.js 24 or newer, then run:

```bash
npm ci
npm run build
STT_URL=http://your-stt-server:8000 node dist/index.js
```

Set `DISCORD_TOKEN` in `.env`. Point `STT_URL` at a server supporting the OpenAI-compatible `/v1/audio/translations` endpoint, or `/v1/audio/transcriptions` for `STT_TASK=transcribe`.

</details>

### 3. Map rooms and choose optional following

| Action | Command |
|---|---|
| Watch a room and choose its transcript destination | `/scribe assign voice_channel:#General log_channel:#transcript` |
| Remove one mapping | `/scribe unassign voice_channel:#General` |
| Follow a person between mapped rooms | `/scribe follow user:@person` |
| Turn following off without interrupting the call | `/scribe unfollow` |
| See mappings, current states, and follow target | `/scribe status` |

Repeat `/scribe assign` for each voice-to-chat pair. A mapping can be saved while another mapped room is active. Server-deafen the bot to pause transcription; undeafen it to resume.

Status distinguishes **active**, **waiting** (occupied while another room is active), and **idle** (empty) mappings. It also shows connecting, paused, or error states when applicable. Following is off until an administrator explicitly enables it, and its saved setting applies only to that server.

All commands require **Manage Server**, checked when each command runs. The person selected for following must be a member of the server and cannot be a bot.

The caller must be able to view both selected channels. The bot needs **View Channel** and **Connect** in each mapped voice channel, plus **View Channel** and **Send Messages** in its destination. Threads require **Send Messages in Threads** and must be open and unlocked. Private threads also require caller and bot membership, unless they have **Manage Threads**. Channel permission overrides apply to public and private rooms alike.

Dragging the bot to another room does not create or change a mapping. Use the commands to change the rooms it watches. Disconnecting it manually does not remove a mapping; it can reconnect to an occupied mapped room.

## Hebrew and English

The CUDA worker recognizes Hebrew with Whisper and translates the resulting text locally with [Helsinki-NLP OPUS-MT](https://huggingface.co/Helsinki-NLP/opus-mt-tc-big-he-en). A Hebrew message contains the speaker, original words and English translation. If translation fails, the bot keeps the Hebrew under a `HEB` label. The bilingual worker only decodes English and Hebrew. English speech stays on one line.

1. On Linux, run `uv run speech/prepare_model.py /path/to/cache/he-en` once. The script checks the downloaded weights and creates a CPU translation model. Give the worker read access to this directory.
2. Run `ghcr.io/tomerh2001/discord-vc-scribe:stt-cuda` with NVIDIA GPU access and mount the cache at `/cache`. Set `HF_HOME=/cache`. Use a multilingual model such as `Systran/faster-whisper-large-v3`. Keep this worker on the bot's internal network.
3. Point the bot's `STT_URL` at the worker on port 8000. Set `STT_TASK=translate`, `STT_LANGUAGES=en,he` and `STT_VAD=true`.

The worker checks speech activity before language detection. It discards language scores outside the configured set before selecting a transcript. On ambiguous clips it compares the Hebrew and English transcripts. A confident language detection can guide that speaker's short replies for 45 seconds. Only the language code goes to the worker. The bot clears hints when audio is invalidated, including on deafening or a destination change.

With an allowlist set, the bot discards responses with missing or unlisted language labels before saving a speaker hint or posting. The stock Speaches translations endpoint accepts no source-language override and omits the language probability. The bundled worker handles `/v1/audio/translations` for the bot and returns `original_text` for Hebrew, `language_probability` for the selected language and confidence scores for the source. Other endpoints go to Speaches.

## Configuration

Set configuration in `.env`; see [.env.example](.env.example).

| Variable | Default | Meaning |
|---|---|---|
| `DISCORD_TOKEN` | required | The bot's token |
| `STT_URL` | `http://localhost:8000` | OpenAI-compatible transcription server |
| `STT_MODEL` | `Systran/faster-whisper-small` | Transcription model |
| `STT_TASK` | `translate` | `translate` produces English; `transcribe` retains the source language |
| `STT_LANGUAGE` | auto-detect | Optional source-language hint for transcription only |
| `STT_LANGUAGES` | all | Comma-separated list of allowed source languages for both tasks. The bilingual worker supports only `en` and `he` |
| `STT_VAD` | off | Enable server voice-activity detection with `true`, `yes`, or `1` |
| `ALLOWED_GUILD_IDS` | allow all | Comma-separated server IDs; the bot leaves other servers |
| `SILENCE_MS` | `1200` | Pause length that ends a speech segment |
| `MIN_SPEECH_MS` | `600` | Discard shorter audio segments. Defaults to `350` for translation with Hebrew enabled and VAD on |
| `MAX_SEGMENT_MS` | `45000` | Split continuous speech into bounded segments |
| `DATA_DIR` | `./data` | Directory containing saved mappings and follow settings |

## Development

Node.js 24 or newer is required. Run `npm ci`, `npm run build`, and `npm test`. Tests use fake Discord clients to cover persistence, room selection, following, command permissions, and session lifecycle. Run `python3 -m unittest discover -s speech` to test language selection. CI runs both suites before publishing the bot (`latest`) and speech worker (`stt-cuda`) from `main`.

For an audio check, use short 48 kHz mono clips round-tripped through Opus. Include Hebrew replies under 600 ms, an English switch by the same speaker and silence. Compare both the Hebrew transcript and the English meaning, especially numbers and weekdays. A raw language guess on a clip where VAD removed all speech is not a spoken-language sample.

Mappings are saved in `assignments.json` and follow settings in `settings.json`, both under `DATA_DIR`. Saved state is validated on load and written by atomic replacement. A corrupt file fails startup without erasing saved settings. Do not run multiple service processes with the same token or data directory. Failed mappings remain visible in status; repair permissions and reassign the room or restart to retry.

When a room empties, the bot waits up to three seconds for its final speech to finish transcribing before moving on. Unfinished transcription work is then discarded. A message already submitted to Discord must finish sending before the move, so a slow Discord response can delay the handoff further. Deafening, destination changes, removal, and a follow-priority move discard pending audio and queued transcripts. Audio from the previous room cannot be sent to the next room's destination.

## Recording

Tell participants that the bot transcribes the call. Voice reception depends on Discord and the receiving library; only audio received while the bot is connected can be transcribed.

## License

[MIT](LICENSE)
