import {config, isLanguageAllowed} from './config.js';

export type Transcription = {
	text: string;
	originalText?: string;
	languageProbability?: number;
	/** Source language reported by the model, normalized (e.g. "english" -> "en"), or "unknown". */
	language: string;
	/** Lowest per-segment no-speech probability — high values mean the clip is likely noise. */
	noSpeechProb: number;
	/** Mean per-segment average log-probability — very negative means low confidence. */
	avgLogprob: number;
};

type VerboseSegment = {avg_logprob?: number; no_speech_prob?: number};
type VerboseResponse = {
	text?: string;
	language?: string;
	original_text?: string;
	language_probability?: number;
	segments?: VerboseSegment[];
};

const LANGUAGE_ALIASES: Record<string, string> = {english: 'en', hebrew: 'he', iw: 'he'};

/**
 * Send a WAV buffer to an OpenAI-compatible audio endpoint. Translation
 * produces English text while preserving source-language and confidence metadata.
 */
export async function transcribe(wav: Buffer, recentLanguage?: string): Promise<Transcription> {
	const form = new FormData();
	form.append('file', new Blob([new Uint8Array(wav)], {type: 'audio/wav'}), 'audio.wav');
	form.append('model', config.sttModel);
	form.append('response_format', 'verbose_json');
	if (config.sttTask === 'transcribe' && config.sttLanguage && isLanguageAllowed(config.sttLanguage)) {
		form.append('language', config.sttLanguage);
	}
	if (config.sttLanguages.length) {
		form.append('allowed_languages', config.sttLanguages.join(','));
		if (config.sttTask === 'translate' && recentLanguage && isLanguageAllowed(recentLanguage)) {
			form.append('recent_language', recentLanguage);
		}
	}

	if (config.sttVad) {
		form.append('vad_filter', 'true');
	}

	const endpoint = config.sttTask === 'translate' ? '/v1/audio/translations' : '/v1/audio/transcriptions';
	const response = await fetch(new URL(endpoint, config.sttUrl), {
		method: 'POST',
		body: form,
		// A wedged STT server must fail fast — otherwise requests pile up and
		// the bot "types" forever without posting anything.
		signal: AbortSignal.timeout(90_000),
	});

	if (!response.ok) {
		throw new Error(`STT server returned ${response.status}: ${await response.text()}`);
	}

	const result = await response.json() as VerboseResponse;
	const segments = result.segments ?? [];
	const rawLanguage = (result.language ?? 'unknown').toLowerCase();

	return {
		text: (result.text ?? '').trim(),
		...(result.original_text && {originalText: result.original_text.trim()}),
		...(typeof result.language_probability === 'number' && {languageProbability: result.language_probability}),
		language: LANGUAGE_ALIASES[rawLanguage] ?? rawLanguage,
		noSpeechProb: segments.length > 0 ? Math.min(...segments.map(s => s.no_speech_prob ?? 1)) : 0,
		avgLogprob: segments.length > 0 && segments.every(s => s.avg_logprob !== undefined)
			? segments.reduce((sum, s) => sum + (s.avg_logprob ?? 0), 0) / segments.length
			: 0,
	};
}
