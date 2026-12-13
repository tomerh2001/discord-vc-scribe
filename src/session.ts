import {
	EndBehaviorType,
	entersState,
	joinVoiceChannel,
	VoiceConnectionStatus,
	type VoiceConnection,
} from '@discordjs/voice';
import type {Client, VoiceBasedChannel, VoiceState} from 'discord.js';
import type {Transform, TransformCallback} from 'node:stream';
import prism from 'prism-media';
import {pcmDurationMs, pcmToWavMono} from './audio.js';
import {config} from './config.js';
import type {Assignment} from './state.js';
import {transcribe, type Transcription} from './stt.js';

const TYPING_REFRESH_MS = 8000;
const LANGUAGE_HINT_MS = 45_000;
const MESSAGE_LIMIT = 2000;

class VoiceDecoder extends prism.opus.Decoder {
	override _transform(packet: Buffer, encoding: BufferEncoding, done: TransformCallback): void {
		super._transform(packet, encoding, error => {
			// @discordjs/opus reports OPUS_INVALID_PACKET as this TypeError.
			// Skip only that packet so the rest of the utterance survives.
			if (error instanceof TypeError && error.message === 'The compressed data passed is corrupted') return done();
			done(error);
		});
	}
}

const LANGUAGE_LABELS: Record<string, string> = {
	he: 'HEB', ru: 'RUS', es: 'SPA', ar: 'ARA', uk: 'UKR',
	fr: 'FRA', de: 'DEU', it: 'ITA', pt: 'POR', ja: 'JPN', ko: 'KOR', zh: 'ZHO',
};

function translationPrefix(language: string): string {
	if (config.sttTask !== 'translate' || language === 'en') return '';
	const label = LANGUAGE_LABELS[language]
		?? (/^[a-z]{2,3}$/.test(language) ? language.toUpperCase() : 'AUTO');
	return `\`${label} → ENG\` `;
}

type TranscriptMessage = {userId: string; language: string; text: string; original: string};

function truncate(text: string, limit: number): string {
	if (text.length <= limit) return text;
	return text.slice(0, limit - 1).replace(/[\uD800-\uDBFF]$/, '') + '…';
}

function formatTranscript({userId, language, text, original}: TranscriptMessage, room: string): string {
	const speaker = `${room}<@${userId}>`;
	const header = translationPrefix(language) + speaker;
	if (!original) return `${header} ${text}`;
	if (!/[a-z]/i.test(text) || normalize(text) === normalize(original)) {
		return `\`HEB\` ${speaker}\n${original}`;
	}

	// Reserve half for each language and give any unused space to the longer line.
	const available = MESSAGE_LIMIT - header.length - 2;
	const source = truncate(original, Math.max(Math.floor(available / 2), available - text.length));
	return `${header}\n${source}\n${truncate(text, available - source.length)}`;
}

/** Selection changed during an asynchronous lookup or connection handshake. */
export class SessionSelectionChangedError extends Error {
	constructor() {
		super('The selected voice channel changed before its connection was ready.');
		this.name = 'SessionSelectionChangedError';
	}
}

// Whisper's stock hallucinations on breath/noise segments, normalized to
// lowercase without punctuation. Only applied to short segments.
const HALLUCINATIONS = new Set([
	'thank you',
	'thanks for watching',
	'thank you for watching',
	'thank you so much for watching',
	'please subscribe',
	'subtitles by the amaraorg community',
	'you',
	'תודה',
	'תודה רבה',
	'תודה שצפיתם',
]);

function normalize(text: string): string {
	return text.toLowerCase().replaceAll(/[^\p{L}\p{N} ]/gu, '').replaceAll(/\s+/g, ' ').trim();
}

function isLikelyHallucination(result: Transcription, original: string, durationMs: number): boolean {
	if (durationMs >= 3000) return false;
	const source = normalize(original);
	const output = normalize(result.text);
	// A one-word reply can have a weak language guess but a clear source
	// transcript. A zero mean log probability also represents missing metadata.
	const {avgLogprob, noSpeechProb, languageProbability = 0} = result;
	if (result.language === 'en' && output === 'thank you' && languageProbability >= 0.9
		&& avgLogprob < 0 && avgLogprob >= -0.45 && noSpeechProb <= 0.1) return false;
	const trustedThanks = /^תודה( רבה)?( לך| לכם| לכן)?$/.test(source) && avgLogprob < 0
		&& ((languageProbability >= 0.9 && noSpeechProb <= 0.2 && avgLogprob >= -0.7)
			|| (noSpeechProb <= 0.1 && avgLogprob >= -0.45));
	if (output === 'you' && /^(את|אתה|אתם|אתן)$/.test(source)
		&& avgLogprob < 0 && avgLogprob >= -0.45 && noSpeechProb <= 0.1) return false;
	if (trustedThanks && (output === 'thank you' || output === 'תודה' || output === 'תודה רבה')) return false;
	return HALLUCINATIONS.has(output) || (!trustedThanks && HALLUCINATIONS.has(source));
}

type SessionDependencies = {
	join: typeof joinVoiceChannel;
	waitForReady: (connection: VoiceConnection) => Promise<unknown>;
	transcribe: typeof transcribe;
	labelSource: (logChannelId: string) => boolean;
	onConnectionLost: () => void;
	isSelected: () => boolean;
	createDecoder: () => Transform;
	flushTimeoutMs: number;
};

export class TranscriberSession {
	private connection: VoiceConnection | undefined;
	private readonly lastLanguage = new Map<string, {language: string; at: number}>();
	private readonly capturing = new Map<string, number>();
	private readonly activeCaptures = new Set<(publish: boolean) => void>();
	private readonly dependencies: SessionDependencies;
	private deafened = false;
	private destroyed = false;
	private stopping = false;
	private connecting = false;
	private started = false;
	private problem: string | undefined;
	private logProblem: string | undefined;
	private epoch = 0;
	private sendQueue: Promise<void> = Promise.resolve();
	private lifecycle: Promise<void> = Promise.resolve();
	private readonly pendingSegments = new Set<Promise<void>>();
	private stopPromise: Promise<void> | undefined;
	private cancelDrain: (() => void) | undefined;
	private activeWork = 0;
	private typingTimer: NodeJS.Timeout | undefined;
	readonly assignment: Assignment;

	constructor(
		private readonly client: Client,
		assignment: Assignment,
		dependencies: Partial<SessionDependencies> = {},
	) {
		this.assignment = {...assignment};
		this.dependencies = {
			join: joinVoiceChannel,
			waitForReady: async connection => entersState(connection, VoiceConnectionStatus.Ready, 30_000),
			transcribe,
			labelSource: () => false,
			onConnectionLost: () => undefined,
			isSelected: () => true,
			createDecoder: () => new VoiceDecoder({rate: 48_000, channels: 2, frameSize: 960}),
			flushTimeoutMs: 3000,
			...dependencies,
		};
	}

	get state(): string {
		if (this.destroyed) return 'stopped';
		if (this.stopping) return 'stopping';
		if (this.error) return 'error';
		if (this.connecting || !this.connection || this.connection.state.status !== VoiceConnectionStatus.Ready) return 'connecting';
		return this.deafened ? 'paused' : 'listening';
	}

	get error(): string | undefined {
		return this.problem ?? this.logProblem;
	}

	get isDeafened(): boolean {
		return this.deafened;
	}

	async start(announce: boolean): Promise<void> {
		try {
			await this.reconcile();
		} catch (error) {
			if (this.destroyed || this.stopping) throw new SessionSelectionChangedError();
			throw error;
		}
		// A manager stop can interrupt an awaited lookup before join() is reached.
		// Reporting success here would make that stopped worker appear active and
		// could drop the manager's pending direct-move cleanup obligation.
		if (this.destroyed || this.stopping || !this.connection || !this.dependencies.isSelected()) {
			this.stopping = true;
			this.invalidateAudio();
			throw new SessionSelectionChangedError();
		}
		this.started = true;
		if (announce) await this.announceAssignment();
	}

	async announceAssignment(): Promise<void> {
		this.log(!this.started || this.connection?.state.status !== VoiceConnectionStatus.Ready
			? `⚠️ Waiting to connect to <#${this.assignment.voiceChannelId}>. Transcription is paused.`
			: this.deafened
			? `🔇 Connected to <#${this.assignment.voiceChannelId}>. Transcription is paused while deafened.`
			: `🎙️ Now listening to <#${this.assignment.voiceChannelId}>. Transcripts are posted here.`);
		await this.sendQueue;
	}

	updateDestination(logChannelId: string): void {
		if (logChannelId === this.assignment.logChannelId) return;
		// Audio recorded for the previous destination must never be published here.
		this.invalidateAudio();
		this.assignment.logChannelId = logChannelId;
	}

	async stop(
		announce: boolean,
		{flushFinalAudio = false, disconnect = true}: {flushFinalAudio?: boolean; disconnect?: boolean} = {},
	): Promise<void> {
		if (this.stopPromise) {
			if (!flushFinalAudio) {
				this.destroyed = true;
				this.invalidateAudio();
				this.cancelDrain?.();
			}
			await this.stopPromise;
			return;
		}
		this.stopping = true;
		if (flushFinalAudio && !this.deafened) {
			// Seal each buffer while its original connection and destination are valid.
			for (const finish of [...this.activeCaptures]) finish(true);
		} else {
			this.destroyed = true;
			this.invalidateAudio();
		}
		this.destroyConnection(disconnect);
		this.stopPromise = (async () => {
			if (!this.destroyed && this.pendingSegments.size > 0) {
				let timer: NodeJS.Timeout | undefined;
				try {
					await Promise.race([
						Promise.allSettled([...this.pendingSegments]),
						new Promise<void>(resolve => {
							this.cancelDrain = resolve;
							timer = setTimeout(resolve, Math.max(0, Math.min(3000, this.dependencies.flushTimeoutMs)));
						}),
					]);
				} finally {
					clearTimeout(timer);
					this.cancelDrain = undefined;
				}
			}
			// Flush queued final transcripts before invalidating their epoch. Once the
			// deadline expires, unfinished STT is discarded and can never publish later.
			if (this.pendingSegments.size === 0 && !this.destroyed) await this.sendQueue;
			this.destroyed = true;
			this.invalidateAudio();
			if (announce && this.started) this.log(`⏹️ Stopped listening to <#${this.assignment.voiceChannelId}>.`, undefined, true);
			this.started = false;
			// A send already handed to Discord finishes before this worker is reused.
			await this.sendQueue;
		})();
		await this.stopPromise;
	}

	onVoiceStateUpdate(oldState: VoiceState, newState: VoiceState): void {
		if (this.destroyed) return;
		if (newState.id === this.client.user?.id) {
			this.onOwnVoiceStateUpdate(oldState, newState);
			return;
		}
		if (this.stopping) return;
		if (newState.member?.user.bot ?? oldState.member?.user.bot) return;
		const vcId = this.assignment.voiceChannelId;
		const joined = newState.channelId === vcId && oldState.channelId !== vcId;
		const left = oldState.channelId === vcId && newState.channelId !== vcId;
		if (joined) this.log(`➡️ <@${newState.id}> joined the call.`);
		if (left) this.log(`⬅️ <@${newState.id}> left the call.`);
	}

	private onOwnVoiceStateUpdate(oldState: VoiceState, state: VoiceState): void {
		if (this.stopping) {
			if (state.channelId === this.assignment.voiceChannelId && state.deaf) {
				this.deafened = true;
				this.invalidateAudio();
				this.cancelDrain?.();
			}
			return;
		}
		if (state.channelId && state.channelId !== this.assignment.voiceChannelId) {
			if (oldState.channelId !== this.assignment.voiceChannelId) return;
			// A manual move is not authorization to record a different room.
			this.connectionLost();
			return;
		}
		if (!state.channelId) {
			if (oldState.channelId === this.assignment.voiceChannelId) this.connectionLost();
			return;
		}
		const isDeaf = Boolean(state.deaf);
		if (isDeaf !== this.deafened) {
			this.deafened = isDeaf;
			this.invalidateAudio();
			this.log(isDeaf
				? '🔇 Deafened. Transcription paused. Undeafen me to resume.'
				: '🎙️ Undeafened. Transcription resumed.');
		}
	}

	private async fetchVoiceChannel(): Promise<VoiceBasedChannel> {
		const guild = await this.client.guilds.fetch(this.assignment.guildId);
		const channel = await guild.channels.fetch(this.assignment.voiceChannelId);
		if (!channel?.isVoiceBased()) throw new Error('The assigned voice channel is unavailable.');
		return channel;
	}

	private connectionLost(): void {
		if (this.destroyed || this.stopping || !this.connection) return;
		this.invalidateAudio();
		this.destroyConnection();
		this.problem = 'Voice connection lost. Waiting to reconnect.';
		if (this.started) this.log(`⚠️ Lost connection to <#${this.assignment.voiceChannelId}>. Transcription is paused while reconnecting.`, undefined, true);
		this.started = false;
		this.dependencies.onConnectionLost();
	}

	private async reconcile(): Promise<void> {
		const pending = this.lifecycle.catch(() => undefined).then(async () => {
			if (this.destroyed || this.stopping) return;
			const channel = await this.fetchVoiceChannel();
			if (this.destroyed || this.stopping) return;
			const me = await channel.guild.members.fetchMe();
			if (this.destroyed || this.stopping) return;
			const nextDeafened = Boolean(me.voice.channelId === channel.id && me.voice.deaf);
			if (nextDeafened !== this.deafened) this.invalidateAudio();
			this.deafened = nextDeafened;
			if (!this.connection) await this.join(channel);
			this.problem = undefined;
		});
		this.lifecycle = pending;
		await pending;
	}

	private async join(channel: VoiceBasedChannel): Promise<void> {
		if (this.destroyed || this.stopping || this.connection) return;
		// Channel and member fetches above can outlive a follow/occupancy change.
		// Nothing asynchronous may intervene between this check and the join.
		if (!this.dependencies.isSelected()) throw new SessionSelectionChangedError();
		this.connecting = true;
		let connection: VoiceConnection;
		try {
			connection = this.dependencies.join({
				channelId: channel.id,
				guildId: channel.guild.id,
				adapterCreator: methods => {
					const adapter = channel.guild.voiceAdapterCreator(methods);
					let joined = false;
					return {
						...adapter,
						sendPayload: payload => {
							if (payload.d.channel_id !== null) {
								// @discordjs/voice otherwise retries joins internally. The
								// manager must choose whether this room is still eligible.
								if (joined || this.stopping || this.destroyed) return false;
								joined = true;
							}
							return adapter.sendPayload(payload);
						},
					};
				},
				// Keep this client's connection isolated from other clients in this process.
				group: this.client.user!.id,
				selfDeaf: false,
				selfMute: true,
			});
		} catch (error) {
			this.connecting = false;
			throw error;
		}
		this.connection = connection;
		connection.receiver.speaking.on('start', userId => {
			if (this.connection === connection) void this.captureUser(userId, connection);
		});
		connection.on('stateChange', (oldState, newState) => {
			console.log(`[voice:${this.assignment.guildId}:${this.assignment.voiceChannelId}] ${oldState.status} -> ${newState.status}`);
		});
		if (process.env.VOICE_DEBUG) {
			connection.on('debug', message => console.log(`[voice-debug:${this.assignment.guildId}] ${message}`));
		}
		connection.on('error', error => {
			console.error(`[voice:${this.assignment.guildId}:${this.assignment.voiceChannelId}]`, error);
		});
		connection.on(VoiceConnectionStatus.Disconnected, () => {
			if (this.connection === connection) this.connectionLost();
		});
		try {
			await this.dependencies.waitForReady(connection);
			if (this.destroyed || this.connection !== connection) throw new Error('Voice connection was interrupted.');
			if (!this.dependencies.isSelected()) {
				this.stopping = true;
				this.invalidateAudio();
				throw new SessionSelectionChangedError();
			}
			this.problem = undefined;
		} catch (error) {
			// The manager decides whether cancellation needs a direct move or leave.
			if (!(error instanceof SessionSelectionChangedError) && this.connection === connection) this.destroyConnection();
			throw error;
		} finally {
			if (this.connection === connection || !this.connection) this.connecting = false;
		}
	}

	private destroyConnection(disconnect = true): void {
		const connection = this.connection;
		this.connection = undefined;
		this.connecting = false;
		try {
			// A handoff closes local audio without leaving the old room first. The
			// replacement session's join then moves this account directly to its room.
			connection?.destroy(disconnect);
		} catch {
			// Already destroyed.
		}
	}

	private invalidateAudio(): void {
		this.epoch++;
		this.lastLanguage.clear();
		for (const finish of [...this.activeCaptures]) finish(false);
		this.capturing.clear();
		if (this.typingTimer) clearInterval(this.typingTimer);
		this.typingTimer = undefined;
	}

	private audioIsCurrent(epoch: number, connection?: VoiceConnection): boolean {
		return !this.destroyed && !this.deafened && epoch === this.epoch
			&& (!connection || this.connection === connection);
	}

	private async captureUser(userId: string, connection: VoiceConnection): Promise<void> {
		const epoch = this.epoch;
		if (this.stopping || !this.dependencies.isSelected() || !this.audioIsCurrent(epoch, connection) || this.capturing.has(userId)) return;
		// Reserve before fetching the user: duplicate speaking events can overlap the fetch.
		this.capturing.set(userId, epoch);
		try {
			// The receiver delivers the first packet immediately after emitting
			// "start". Even awaiting a resolved lookup would miss that packet.
			const cached = this.client.users.cache.get(userId);
			const user = cached && !cached.partial ? cached : await this.client.users.fetch(userId).catch(() => null);
			if (!user || user.bot) return;
			// A cache miss can outlast the entire utterance. A subscription that
			// receives no packets never starts its silence timer.
			while (!this.stopping && this.dependencies.isSelected() && this.audioIsCurrent(epoch, connection)
				&& connection.receiver.speaking.users.has(userId)) {
				await this.captureSegment(userId, epoch, connection);
			}
		} catch (error) {
			console.error(`[capture:${userId}]`, error);
		} finally {
			if (this.capturing.get(userId) === epoch) this.capturing.delete(userId);
		}
	}

	private beginWork(): void {
		this.activeWork++;
		if (!this.typingTimer) {
			void this.sendTyping();
			this.typingTimer = setInterval(() => void this.sendTyping(), TYPING_REFRESH_MS);
		}
	}

	private endWork(): void {
		this.activeWork = Math.max(0, this.activeWork - 1);
		if (this.activeWork === 0 && this.typingTimer) {
			clearInterval(this.typingTimer);
			this.typingTimer = undefined;
		}
	}

	private async sendTyping(): Promise<void> {
		const epoch = this.epoch;
		if (!this.audioIsCurrent(epoch)) return;
		const channel = await this.client.channels.fetch(this.assignment.logChannelId).catch(() => null);
		if (this.audioIsCurrent(epoch) && channel?.isTextBased() && 'sendTyping' in channel) {
			await channel.sendTyping().catch(() => undefined);
		}
	}

	private async captureSegment(userId: string, epoch: number, connection: VoiceConnection): Promise<void> {
		if (this.stopping || !this.dependencies.isSelected() || !this.audioIsCurrent(epoch, connection)) return;
		this.beginWork();
		try {
			await new Promise<void>((resolve, reject) => {
				const opusStream = connection.receiver.subscribe(userId, {
					end: {behavior: EndBehaviorType.AfterSilence, duration: config.silenceMs},
				});
				let decoder: Transform;
				try {
					decoder = this.dependencies.createDecoder();
				} catch (error) {
					opusStream.destroy();
					reject(error);
					return;
				}
				const chunks: Buffer[] = [];
				let bytes = 0;
				let done = false;
				const maxBytes = 48_000 * 4 * (config.maxSegmentMs / 1000);
				const finish = (publish = true) => {
					if (done) return;
					done = true;
					this.activeCaptures.delete(finish);
					decoder.destroy();
					opusStream.destroy();
					if (publish && this.audioIsCurrent(epoch, connection)) {
						// STT work outlives the capture stream; it retains the original epoch.
						void this.finishSegment(userId, Buffer.concat(chunks), epoch);
					} else {
						this.endWork();
					}
					resolve();
				};
				this.activeCaptures.add(finish);
				decoder.on('data', (chunk: Buffer) => {
					chunks.push(chunk);
					bytes += chunk.length;
					if (bytes >= maxBytes) finish();
				});
				decoder.once('end', () => finish());
				decoder.once('error', error => {
					console.error(`[decode:${userId}]`, error);
					finish(false);
				});
				opusStream.once('close', () => finish());
				opusStream.once('error', error => {
					console.error(`[opus:${userId}]`, error);
					finish(false);
				});
				opusStream.pipe(decoder);
			});
		} catch (error) {
			this.endWork();
			throw error;
		}
	}

	private async finishSegment(userId: string, pcm: Buffer, epoch: number): Promise<void> {
		const pending = this.transcribeSegment(userId, pcm, epoch);
		this.pendingSegments.add(pending);
		try {
			await pending;
		} finally {
			this.pendingSegments.delete(pending);
		}
	}

	private async transcribeSegment(userId: string, pcm: Buffer, epoch: number): Promise<void> {
		try {
			if (!this.audioIsCurrent(epoch)) return;
			const durationMs = Math.round(pcmDurationMs(pcm));
			if (durationMs < config.minSpeechMs) return;
			const at = Date.now();
			const previous = this.lastLanguage.get(userId);
			const hint = previous && at - previous.at < LANGUAGE_HINT_MS ? previous.language : undefined;
			const result = await this.dependencies.transcribe(pcmToWavMono(pcm), hint);
			if (!this.audioIsCurrent(epoch)) return;
			const {text, language, noSpeechProb, avgLogprob, originalText} = result;
			const original = config.sttTask === 'translate' && language === 'he' && originalText && /[א-ת]/.test(originalText)
				? originalText.trim() : '';
			if (!original && (!text || /^[\s.,!?\-–—'"«»()[\]]*$/.test(text))) return;
			if (config.sttTask === 'transcribe' && config.sttLanguages.length > 0 && !config.sttLanguages.includes(language)) return;
			if (noSpeechProb > 0.6 && avgLogprob < -0.7) return;
			if (isLikelyHallucination(result, original, durationMs)) return;
			// Only a confident detection can seed a hint. A corrected guess must
			// never reinforce itself, or an older request overwrite a newer one.
			if ((result.languageProbability ?? 0) >= 0.8 && at >= (this.lastLanguage.get(userId)?.at ?? 0)) {
				this.lastLanguage.set(userId, {language, at});
			}
			this.log({userId, language, text, original}, epoch);
		} catch (error) {
			console.error(`[stt:${this.assignment.guildId}:${this.assignment.voiceChannelId}]`, error);
		} finally {
			this.endWork();
		}
	}

	private log(message: string | TranscriptMessage, audioEpoch?: number, allowStopped = false): void {
		const destination = this.assignment.logChannelId;
		const room = this.dependencies.labelSource(destination) ? `<#${this.assignment.voiceChannelId}> ` : '';
		const content = truncate(typeof message === 'string' ? room + message : formatTranscript(message, room), MESSAGE_LIMIT);
		const canSend = () => (allowStopped || !this.destroyed)
			&& (audioEpoch === undefined || this.audioIsCurrent(audioEpoch));
		this.sendQueue = this.sendQueue.then(async () => {
			if (!canSend()) return;
			const channel = await this.client.channels.fetch(destination);
			if (!canSend()) return;
			if (!channel?.isTextBased() || !('send' in channel)) {
				throw new Error('The assigned destination no longer exists or cannot receive messages.');
			}
			await channel.send({content, allowedMentions: {parse: []}});
			this.logProblem = undefined;
		}).catch(error => {
			this.logProblem = 'Could not send messages to the assigned destination. Check channel permissions.';
			console.error(`[log:${this.assignment.guildId}:${destination}]`, error);
		});
	}
}
