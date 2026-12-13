import 'dotenv/config';

function required(name: string): string {
	const value = process.env[name];
	if (!value) {
		throw new Error(`Missing required environment variable: ${name}`);
	}

	return value;
}

function sttTask(): 'translate' | 'transcribe' {
	const value = process.env.STT_TASK ?? 'translate';
	if (value !== 'translate' && value !== 'transcribe') {
		throw new Error('STT_TASK must be "translate" or "transcribe"');
	}

	return value;
}

const vad = ['1', 'true', 'yes'].includes((process.env.STT_VAD ?? '').toLowerCase());
const languages = (process.env.STT_LANGUAGES ?? '').split(',').map(code => code.trim().toLowerCase()).filter(Boolean);
const task = sttTask();

export const config = {
	token: required('DISCORD_TOKEN'),
	/** Base URL of an OpenAI-compatible transcription server (speaches, faster-whisper-server, etc.). */
	sttUrl: process.env.STT_URL ?? 'http://localhost:8000',
	sttModel: process.env.STT_MODEL ?? 'Systran/faster-whisper-small',
	/** Translate all detected speech to English, or transcribe in the source language. */
	sttTask: task,
	/** Transcription-only ISO 639-1 language hint (e.g. "en", "he"). Translation always auto-detects. */
	sttLanguage: process.env.STT_LANGUAGE || undefined,
	/** Allowed source languages for both tasks. An empty list permits all languages. */
	sttLanguages: languages,
	sttVad: vad,
	/** Comma-separated guild IDs allowed to use the bot; it leaves any other guild. Empty = allow all. */
	allowedGuildIds: (process.env.ALLOWED_GUILD_IDS ?? '')
		.split(',')
		.map(id => id.trim())
		.filter(Boolean),
	/** Segments shorter than this are discarded as noise. */
	minSpeechMs: Number(process.env.MIN_SPEECH_MS ?? (vad && task === 'translate' && languages.includes('he') ? 350 : 600)),
	/** How long a pause ends a speech segment. */
	silenceMs: Number(process.env.SILENCE_MS ?? 1200),
	/** Continuous speech is flushed to the transcriber in chunks of at most this length. */
	maxSegmentMs: Number(process.env.MAX_SEGMENT_MS ?? 45_000),
	dataDir: process.env.DATA_DIR ?? './data',
};

export function isLanguageAllowed(language: string): boolean {
	return config.sttLanguages.length === 0 || (language !== 'unknown' && config.sttLanguages.includes(language));
}
