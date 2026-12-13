import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {PassThrough} from 'node:stream';
import {setImmediate} from 'node:timers/promises';
import test from 'node:test';
import {VoiceConnectionStatus, type VoiceConnection} from '@discordjs/voice';
import type {Client, VoiceState} from 'discord.js';
import {SessionSelectionChangedError, TranscriberSession} from '../src/session.js';
import type {Transcription} from '../src/stt.js';
import {config} from '../src/config.js';

const route = {guildId: 'guild', voiceChannelId: 'voice-a', logChannelId: 'text-a'};
const spoken: Transcription = {text: 'A useful sentence with enough words.', language: 'en', noSpeechProb: 0, avgLogprob: 0};
const hebrew: Transcription = {
	language: 'he', originalText: 'מה השעה?', text: 'What time is it?',
	languageProbability: 0.95, noSpeechProb: 0.03, avgLogprob: -0.3,
};
const pcm = Buffer.alloc(48_000 * 4 * 2);
const deferred = <T>() => {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>(res => { resolve = res; });
	return {promise, resolve};
};

function fixture(dependencies: ConstructorParameters<typeof TranscriberSession>[2] = {}, input: 'pcm' | 'opus' = 'pcm') {
	const sent: Array<{channelId: string; content: string}> = [];
	const destinations = new Map(['text-a', 'text-b'].map(id => [id, {
		id, isTextBased: () => true,
		send: async ({content}: {content: string}) => { sent.push({channelId: id, content}); },
		sendTyping: async () => undefined,
	}]));
	const payloads: unknown[] = [];
	const guild: any = {
		id: 'guild', members: {fetchMe: async () => ({voice: {channelId: null, deaf: false}})},
		voiceAdapterCreator: () => ({sendPayload: (payload: unknown) => { payloads.push(payload); return true; }, destroy: () => undefined}),
	};
	const channel = {id: 'voice-a', guild, isVoiceBased: () => true};
	guild.channels = {fetch: async () => channel};
	const client = {
		user: {id: 'bot'}, guilds: {fetch: async () => guild},
		channels: {fetch: async (id: string) => destinations.get(id)},
		users: {cache: new Map(), fetch: async (id: string) => ({id, bot: false})},
	} as unknown as Client;
	const speaking = Object.assign(new EventEmitter(), {users: new Map<string, number>()});
	const streams: PassThrough[] = [];
	const disconnects: boolean[] = [];
	const connection = Object.assign(new EventEmitter(), {
		state: {status: VoiceConnectionStatus.Connecting}, destroyed: false,
		receiver: {speaking, subscribe: () => { const stream = new PassThrough(); streams.push(stream); return stream; }},
		destroy(disconnect = true) { disconnects.push(disconnect); this.destroyed = true; this.state = {status: VoiceConnectionStatus.Destroyed}; },
	}) as unknown as VoiceConnection & {destroyed: boolean};
	let joins = 0;
	const session = new TranscriberSession(client, route, {
		join: () => { joins++; return connection; },
		waitForReady: async () => { connection.state = {status: VoiceConnectionStatus.Ready} as any; },
		...(input === 'pcm' && {createDecoder: () => new PassThrough()}),
		transcribe: async () => spoken,
		...dependencies,
	});
	return {session, client, guild, channel, connection, speaking, streams, destinations, sent, payloads, disconnects, joins: () => joins};
}

type SessionInternals = {
	finishSegment: (userId: string, pcm: Buffer, epoch: number) => Promise<void>;
	captureUser: (userId: string, connection: VoiceConnection) => Promise<void>;
	log: (content: string, epoch?: number) => void;
	sendQueue: Promise<void>;
};
const internals = (session: TranscriberSession) => session as unknown as SessionInternals;
const voiceState = (channelId: string | null, deaf = false) => ({id: 'bot', channelId, deaf}) as VoiceState;

async function beginCapture(f: ReturnType<typeof fixture>) {
	await f.session.start(false);
	f.speaking.users.set('human', Date.now());
	f.speaking.emit('start', 'human');
	await setImmediate();
	assert.equal(f.streams.length, 1);
	f.streams[0].write(pcm);
}

test('start connects the manager-selected room and waits for Ready without selecting by occupancy', async t => {
	const ready = deferred<void>();
	const f = fixture({waitForReady: () => ready.promise});
	t.after(() => f.session.stop(false));
	let complete = false;
	const start = f.session.start(false).then(() => { complete = true; });
	await setImmediate();
	assert.equal(f.joins(), 1);
	assert.equal(complete, false);
	f.connection.state = {status: VoiceConnectionStatus.Ready} as any;
	ready.resolve();
	await start;
	assert.equal(f.session.state, 'listening');
});

test('stop during channel lookup prevents a late connection', async () => {
	const f = fixture();
	const lookup = deferred<typeof f.channel>();
	f.guild.channels.fetch = () => lookup.promise;
	const start = f.session.start(false);
	const cancelled = assert.rejects(start, SessionSelectionChangedError);
	await setImmediate();
	await f.session.stop(false);
	lookup.resolve(f.channel);
	await cancelled;
	assert.equal(f.joins(), 0);
});

test('a stopped startup cannot become active when selection returns to the same room', async () => {
	let selected = true;
	const f = fixture({isSelected: () => selected});
	const lookup = deferred<any>();
	f.guild.members.fetchMe = () => lookup.promise;
	const start = f.session.start(true);
	const cancelled = assert.rejects(start, SessionSelectionChangedError);
	await setImmediate();
	selected = false;
	await f.session.stop(false, {disconnect: false});
	selected = true;
	lookup.resolve({voice: {channelId: null, deaf: false}});
	await cancelled;
	assert.equal(f.joins(), 0);
	assert.equal(f.session.state, 'stopped');
	assert.deepEqual(f.sent, []);
});

for (const lookupKind of ['channel', 'member'] as const) {
	test(`a selection change during ${lookupKind} lookup cancels the obsolete join`, async () => {
		let selected = true;
		const f = fixture({isSelected: () => selected});
		const lookup = deferred<any>();
		if (lookupKind === 'channel') f.guild.channels.fetch = () => lookup.promise;
		else f.guild.members.fetchMe = () => lookup.promise;
		const start = f.session.start(true);
		const cancelled = assert.rejects(start, SessionSelectionChangedError);
		await setImmediate();
		selected = false;
		lookup.resolve(lookupKind === 'channel' ? f.channel : {voice: {channelId: null, deaf: false}});
		await cancelled;
		assert.equal(f.joins(), 0);
		assert.deepEqual(f.sent, []);
		await f.session.stop(false);
	});
}

test('selection changes during Ready suppress capture and leave handoff control with the manager', async () => {
	let selected = true;
	const ready = deferred<void>();
	const f = fixture({isSelected: () => selected, waitForReady: () => ready.promise});
	const start = f.session.start(true);
	const cancelled = assert.rejects(start, SessionSelectionChangedError);
	await setImmediate();
	selected = false;
	f.speaking.emit('start', 'human');
	await setImmediate();
	assert.equal(f.streams.length, 0);
	f.connection.state = {status: VoiceConnectionStatus.Ready} as any;
	ready.resolve();
	await cancelled;
	assert.equal(f.connection.destroyed, false);
	assert.deepEqual(f.sent, []);
	await f.session.stop(false, {disconnect: false});
	assert.deepEqual(f.disconnects, [false]);
});

test('cached humans subscribe in time for the first packet and cached bots stay excluded', async t => {
	const f = fixture();
	t.after(() => f.session.stop(false));
	const lookup = t.mock.method(f.client.users, 'fetch');
	await f.session.start(false);
	for (const id of ['bot', 'human']) {
		f.client.users.cache.set(id, {id, bot: id === 'bot', partial: false} as any);
		f.speaking.users.set(id, Date.now());
		f.speaking.emit('start', id);
		assert.equal(f.streams.length, id === 'bot' ? 0 : 1);
	}
	assert.equal(lookup.mock.callCount(), 0);
});

test('partial and uncached users require a successful human lookup before capture', async t => {
	const f = fixture();
	t.after(() => f.session.stop(false));
	f.client.users.cache.set('partial', {partial: true} as any);
	f.client.users.fetch = (async (id: string) => {
		if (id === 'missing') throw new Error('Unknown user');
		return {id, bot: true};
	}) as any;
	await f.session.start(false);
	for (const id of ['partial', 'unknown-bot', 'missing']) {
		f.speaking.users.set(id, Date.now());
		f.speaking.emit('start', id);
	}
	await setImmediate();
	assert.equal(f.streams.length, 0);
});

test('a lookup that outlasts the utterance leaves no idle subscription', async t => {
	const f = fixture();
	t.after(() => f.session.stop(false));
	await f.session.start(false);
	f.speaking.users.set('human', Date.now());
	f.speaking.emit('start', 'human');
	f.speaking.users.delete('human');
	await setImmediate();
	assert.equal(f.streams.length, 0);
});

test('a corrupt Opus packet leaves the audio on both sides in one segment', async t => {
	const lengths: number[] = [];
	const f = fixture({transcribe: async wav => { lengths.push(wav.length); return spoken; }}, 'opus');
	t.after(() => f.session.stop(false));
	await f.session.start(false);
	f.speaking.users.set('human', Date.now());
	f.speaking.emit('start', 'human');
	await setImmediate();
	const packet = Buffer.from([0xf8, 0xff, 0xfe]); // 20 ms of Opus silence
	for (let i = 0; i < 16; i++) f.streams[0].write(packet);
	f.streams[0].write(Buffer.from([0xff])); // truncated frame count
	for (let i = 0; i < 16; i++) f.streams[0].write(packet);
	f.speaking.users.delete('human');
	f.streams[0].end();
	await setImmediate();
	assert.deepEqual(lengths, [44 + 32 * 960 * 2]); // WAV header + mono PCM
});

test('duplicate speaking events share one user lookup and stop prevents a late subscription', async () => {
	const f = fixture();
	const lookup = deferred<any>();
	let lookups = 0;
	f.client.users.fetch = (() => { lookups++; return lookup.promise; }) as any;
	await f.session.start(false);
	f.speaking.users.set('human', Date.now());
	const first = internals(f.session).captureUser('human', f.connection);
	const second = internals(f.session).captureUser('human', f.connection);
	assert.equal(lookups, 1);
	await f.session.stop(false);
	lookup.resolve({id: 'human', bot: false});
	await Promise.all([first, second]);
	assert.equal(f.streams.length, 0);
});

test('a stale departure from the previous room cannot stop the selected connection', async t => {
	let lost = 0;
	const f = fixture({onConnectionLost: () => { lost++; }});
	t.after(() => f.session.stop(false));
	await f.session.start(false);
	f.session.onVoiceStateUpdate(voiceState('voice-b'), voiceState(null));
	assert.equal(f.connection.destroyed, false);
	assert.equal(lost, 0);
	f.session.onVoiceStateUpdate(voiceState('voice-a'), voiceState('voice-b'));
	assert.equal(f.connection.destroyed, true);
	assert.equal(lost, 1);
	f.connection.emit(VoiceConnectionStatus.Disconnected);
	assert.equal(lost, 1);
	assert.equal(f.joins(), 1);
});

test('the adapter blocks automatic library rejoins while allowing the initial join and leave', async t => {
	let adapter: any;
	let group: string | undefined;
	const f = fixture({join: options => {
		group = options.group;
		adapter = options.adapterCreator({onVoiceServerUpdate: () => undefined, onVoiceStateUpdate: () => undefined, destroy: () => undefined});
		return f.connection;
	}});
	t.after(() => f.session.stop(false));
	await f.session.start(false);
	const join = {op: 4, d: {guild_id: 'guild', channel_id: 'voice-a', self_deaf: false, self_mute: true}};
	assert.equal(group, 'bot');
	assert.equal(adapter.sendPayload(join), true);
	assert.equal(adapter.sendPayload(join), false);
	assert.equal(adapter.sendPayload({...join, d: {...join.d, channel_id: null}}), true);
	assert.equal(f.payloads.length, 2);
});

test('natural last-person departure flushes the captured ending to its original destination', async () => {
	const result = deferred<Transcription>();
	let transcriptions = 0;
	let selected = true;
	const f = fixture({isSelected: () => selected, transcribe: () => { transcriptions++; return result.promise; }});
	await beginCapture(f);
	// The old room stops being selected as its final human leaves, but its
	// already captured final words still belong to the completed call.
	selected = false;
	const stop = f.session.stop(false, {flushFinalAudio: true});
	assert.equal(f.connection.destroyed, true);
	assert.equal(transcriptions, 1);
	// Discord's acknowledgement of our intentional leave must not discard the ending.
	f.session.onVoiceStateUpdate(voiceState('voice-a'), voiceState(null));
	result.resolve(spoken);
	await stop;
	assert.deepEqual(f.sent, [{channelId: 'text-a', content: `<@human> ${spoken.text}`}]);
	assert.equal(f.session.state, 'stopped');
});

test('forced handoff discards unfinished capture without submitting it for transcription', async () => {
	let transcriptions = 0;
	const f = fixture({transcribe: async () => { transcriptions++; return spoken; }});
	await beginCapture(f);
	await f.session.stop(false);
	assert.equal(f.streams[0].destroyed, true);
	assert.equal(transcriptions, 0);
	assert.deepEqual(f.sent, []);
});

test('direct handoff closes local audio without sending a Discord leave and preserves final flush', async () => {
	const result = deferred<Transcription>();
	const f = fixture({transcribe: () => result.promise});
	await beginCapture(f);
	const stop = f.session.stop(false, {flushFinalAudio: true, disconnect: false});
	assert.deepEqual(f.disconnects, [false]);
	assert.equal(f.connection.destroyed, true);
	result.resolve(spoken);
	await stop;
	assert.deepEqual(f.sent, [{channelId: 'text-a', content: `<@human> ${spoken.text}`}]);
});

test('normal stop still leaves Discord voice', async () => {
	const f = fixture();
	await f.session.start(false);
	await f.session.stop(false);
	assert.deepEqual(f.disconnects, [true]);
});

test('slow final transcription has a bounded drain and cannot publish after stop', async () => {
	const result = deferred<Transcription>();
	const f = fixture({transcribe: () => result.promise, flushTimeoutMs: 15});
	await beginCapture(f);
	await f.session.stop(false, {flushFinalAudio: true});
	assert.equal(f.session.state, 'stopped');
	result.resolve(spoken);
	await setImmediate();
	assert.deepEqual(f.sent, []);
});

test('a forced stop interrupts an already draining natural ending', async () => {
	const result = deferred<Transcription>();
	const f = fixture({transcribe: () => result.promise});
	await beginCapture(f);
	const natural = f.session.stop(false, {flushFinalAudio: true});
	await f.session.stop(false);
	await natural;
	result.resolve(spoken);
	await setImmediate();
	assert.deepEqual(f.sent, []);
});

for (const action of ['stop', 'deafen-undeafen', 'destination-change'] as const) {
	test(`late transcription is discarded after ${action}`, async () => {
		const result = deferred<Transcription>();
		const f = fixture({transcribe: () => result.promise});
		const pending = internals(f.session).finishSegment('human', pcm, 0);
		await setImmediate();
		if (action === 'stop') await f.session.stop(false);
		else if (action === 'destination-change') f.session.updateDestination('text-b');
		else for (const deaf of [true, false]) f.session.onVoiceStateUpdate(voiceState('voice-a'), voiceState('voice-a', deaf));
		result.resolve(spoken);
		await pending;
		await internals(f.session).sendQueue;
		assert.equal(f.sent.some(message => message.content.includes(spoken.text)), false);
		await f.session.stop(false);
	});
}

test('destination changes cancel queued transcripts even after destination lookup started', async () => {
	const f = fixture();
	const lookup = deferred<any>();
	f.client.channels.fetch = (() => lookup.promise) as any;
	internals(f.session).log('Old transcript', 0);
	await setImmediate();
	f.session.updateDestination('text-b');
	lookup.resolve(f.destinations.get('text-a'));
	await internals(f.session).sendQueue;
	assert.deepEqual(f.sent, []);
	await f.session.stop(false);
});

test('stop waits for an already submitted Discord send before allowing worker reuse', async () => {
	const f = fixture();
	const send = deferred<void>();
	f.destinations.get('text-a')!.send = () => send.promise;
	internals(f.session).log('Already submitted', 0);
	await setImmediate();
	let stopped = false;
	const stop = f.session.stop(false).then(() => { stopped = true; });
	await setImmediate();
	assert.equal(stopped, false);
	send.resolve();
	await stop;
});

test('deafening during final drain invalidates the pending ending', async () => {
	const result = deferred<Transcription>();
	const f = fixture({transcribe: () => result.promise});
	await beginCapture(f);
	const stop = f.session.stop(false, {flushFinalAudio: true});
	f.session.onVoiceStateUpdate(voiceState('voice-a'), voiceState('voice-a', true));
	await stop;
	result.resolve(spoken);
	await setImmediate();
	assert.deepEqual(f.sent, []);
});

test('shared destinations label the source without exceeding Discord message length', async () => {
	for (const shared of [false, true]) {
		const f = fixture({labelSource: () => shared});
		await internals(f.session).finishSegment('human', pcm, 0);
		await internals(f.session).sendQueue;
		assert.equal(f.sent[0].content, `${shared ? '<#voice-a> ' : ''}<@human> ${spoken.text}`);
		await f.session.stop(false);
	}
	const f = fixture({labelSource: () => true, transcribe: async () => ({...spoken, text: 'x'.repeat(2500)})});
	await internals(f.session).finishSegment('human', pcm, 0);
	await internals(f.session).sendQueue;
	assert.equal(f.sent[0].content.length, 2000);
	await f.session.stop(false);
});

test('successful sends clear destination errors and missing destinations remain visible', async () => {
	const f = fixture();
	const destination = f.destinations.get('text-a')!;
	const send = destination.send;
	destination.send = async () => { throw new Error('Missing Permissions'); };
	await f.session.start(true);
	assert.match(f.session.error!, /Could not send/);
	destination.send = send;
	await f.session.announceAssignment();
	assert.equal(f.session.state, 'listening');
	assert.equal(f.session.error, undefined);
	f.client.channels.fetch = (async () => null) as any;
	await f.session.announceAssignment();
	assert.match(f.session.error!, /Could not send/);
	await f.session.stop(false);
});

test('successful listening and stopping notices identify the voice channel in the saved destination', async () => {
	const f = fixture();
	await f.session.start(true);
	await f.session.stop(true);
	await f.session.stop(true);
	assert.deepEqual(f.sent, [
		{channelId: 'text-a', content: '🎙️ Now listening to <#voice-a>. Transcripts are posted here.'},
		{channelId: 'text-a', content: '⏹️ Stopped listening to <#voice-a>.'},
	]);
});

test('a deafened startup reports the room without claiming active transcription', async () => {
	const f = fixture();
	f.guild.members.fetchMe = async () => ({voice: {channelId: 'voice-a', deaf: true}});
	await f.session.start(true);
	assert.match(f.sent[0].content, /Connected to <#voice-a>.*paused/);
	await f.session.stop(false);
});

test('connection loss is announced once and does not produce a second stop notice', async () => {
	const f = fixture();
	await f.session.start(true);
	f.connection.emit(VoiceConnectionStatus.Disconnected);
	f.connection.emit(VoiceConnectionStatus.Disconnected);
	await f.session.stop(true);
	assert.equal(f.sent.length, 2);
	assert.match(f.sent[1].content, /Lost connection to <#voice-a>.*paused/);
});

test('changing destination during reconnect reports paused instead of claiming to listen', async () => {
	const f = fixture();
	await f.session.start(true);
	f.connection.emit(VoiceConnectionStatus.Disconnected);
	f.session.updateDestination('text-b');
	await f.session.announceAssignment();
	assert.deepEqual(f.sent.at(-1), {
		channelId: 'text-b', content: '⚠️ Waiting to connect to <#voice-a>. Transcription is paused.',
	});
	await f.session.stop(true);
});

test('final speech finishes before the channel stop notice', async () => {
	const result = deferred<Transcription>();
	const f = fixture({transcribe: () => result.promise});
	await beginCapture(f);
	const stop = f.session.stop(true, {flushFinalAudio: true});
	result.resolve(spoken);
	await stop;
	assert.deepEqual(f.sent, [
		{channelId: 'text-a', content: `<@human> ${spoken.text}`},
		{channelId: 'text-a', content: '⏹️ Stopped listening to <#voice-a>.'},
	]);
});

async function transcriptContent(result: Transcription, shared = false) {
	const f = fixture({transcribe: async () => result, labelSource: () => shared});
	await internals(f.session).finishSegment('human', pcm, 0);
	await internals(f.session).sendQueue;
	await f.session.stop(false);
	return f.sent.map(message => message.content);
}

test('Hebrew and English share a single attributed message without pinging anyone', async t => {
	const f = fixture({labelSource: () => true, transcribe: async () => ({...hebrew, text: 'Hello @everyone'})});
	t.after(() => f.session.stop(false));
	const send = t.mock.method(f.destinations.get('text-a')!, 'send');
	await internals(f.session).finishSegment('human', pcm, 0);
	await internals(f.session).sendQueue;
	assert.deepEqual(f.sent, [{channelId: 'text-a', content: '`HEB → ENG` <#voice-a> <@human>\nמה השעה?\nHello @everyone'}]);
	assert.deepEqual(send.mock.calls[0].arguments[0], {content: f.sent[0].content, allowedMentions: {parse: []}});
	assert.deepEqual(await transcriptContent(hebrew), ['`HEB → ENG` <@human>\nמה השעה?\nWhat time is it?']);
});

test('missing or repeated translations show just the Hebrew source', async () => {
	for (const text of ['', '...', 'מה השעה?', 'מה השעה']) {
		assert.deepEqual(await transcriptContent({...hebrew, text}), ['`HEB` <@human>\nמה השעה?']);
	}
	assert.deepEqual(await transcriptContent({...hebrew, originalText: 'שלום Dan', text: 'שלום Dan!'}), ['`HEB` <@human>\nשלום Dan']);
	assert.deepEqual(await transcriptContent({...hebrew, originalText: undefined, text: ''}), []);
});

test('only translated Hebrew with a Hebrew source uses two lines', async t => {
	const previous = {sttTask: config.sttTask, sttLanguages: config.sttLanguages};
	t.after(() => Object.assign(config, previous));
	config.sttLanguages = [];
	assert.deepEqual(await transcriptContent({...spoken, originalText: hebrew.originalText}), [`<@human> ${spoken.text}`]);
	assert.deepEqual(await transcriptContent({...hebrew, originalText: 'English'}), ['`HEB → ENG` <@human> What time is it?']);
	assert.deepEqual(await transcriptContent({...hebrew, language: 'ru'}), ['`RUS → ENG` <@human> What time is it?']);
	assert.deepEqual(await transcriptContent({...spoken, language: 'unknown'}), [`\`AUTO → ENG\` <@human> ${spoken.text}`]);
	config.sttTask = 'transcribe';
	assert.deepEqual(await transcriptContent({...hebrew, text: 'מה השעה?'}), ['<@human> מה השעה?']);
	assert.deepEqual(await transcriptContent({...spoken, language: 'ru'}), [`<@human> ${spoken.text}`]);
});

test('long bilingual messages keep both languages within the Discord limit', async () => {
	const longHebrew = 'שלום '.repeat(500);
	const longEnglish = 'hello '.repeat(500);
	for (const [originalText, text] of [[longHebrew, longEnglish], ['שלום', longEnglish], [longHebrew, 'hello']]) {
		const messages = await transcriptContent({...hebrew, originalText, text}, true);
		assert.equal(messages.length, 1);
		assert.equal(messages[0].length, 2000);
		const [header, source, translation] = messages[0].split('\n');
		assert.equal(header, '`HEB → ENG` <#voice-a> <@human>');
		assert.ok(source.startsWith('שלום'));
		assert.ok(translation.startsWith('hello'));
		assert.ok(source.length >= Math.min(originalText.length, 950));
		assert.ok(translation.length >= Math.min(text.length, 950));
	}
});

test('short Hebrew thanks require a matching source and strong language or source evidence', async () => {
	const thanks = {...hebrew, originalText: 'תודה.', text: 'Thank you!', languageProbability: 0.064, avgLogprob: -0.41, noSpeechProb: 0.01};
	assert.deepEqual(await transcriptContent(thanks), ['`HEB → ENG` <@human>\nתודה.\nThank you!']);
	const longer = {...thanks, originalText: 'תודה רבה!', avgLogprob: -0.6, languageProbability: 0.95, noSpeechProb: 0.15};
	assert.deepEqual(await transcriptContent(longer), ['`HEB → ENG` <@human>\nתודה רבה!\nThank you!']);
	assert.deepEqual(await transcriptContent({...longer, text: 'תודה רבה'}), ['`HEB` <@human>\nתודה רבה!']);
	for (const overrides of [
		{originalText: undefined}, {originalText: 'אחר'}, {originalText: 'תודה שצפיתם'},
		{avgLogprob: -0.6}, {avgLogprob: 0, languageProbability: undefined}, {noSpeechProb: 0.3},
		{text: 'Thanks for watching!'}, {text: '', avgLogprob: -0.9},
	]) assert.deepEqual(await transcriptContent({...thanks, ...overrides}), []);
});

test('a late Hebrew result cannot send either line after deafening', async t => {
	const result = deferred<Transcription>();
	const f = fixture({transcribe: () => result.promise});
	t.after(() => f.session.stop(false));
	const pending = internals(f.session).finishSegment('human', pcm, 0);
	f.session.onVoiceStateUpdate(voiceState('voice-a'), voiceState('voice-a', true));
	result.resolve(hebrew);
	await pending;
	await internals(f.session).sendQueue;
	assert.equal(f.sent.some(({content}) => content.includes(hebrew.text) || content.includes(hebrew.originalText!)), false);
});

for (const task of ['translate', 'transcribe'] as const) {
	test(`${task} rejects unsupported and missing languages before posting or changing speaker history`, async t => {
		const previous = {sttTask: config.sttTask, sttLanguages: config.sttLanguages};
		t.after(() => Object.assign(config, previous));
		config.sttTask = task;
		config.sttLanguages = ['en', 'he'];
		const hints: Array<string | undefined> = [];
		const guesses = ['ru', 'unknown', 'en', 'ar', '', 'he', 'fr', 'en'];
		const f = fixture({transcribe: async (_wav, hint) => {
			const language = guesses[hints.length];
			hints.push(hint);
			if (language === 'he') return task === 'translate' ? hebrew : {...hebrew, text: 'מה השעה?'};
			return {...spoken, language, languageProbability: 0.99};
		}});
		t.after(() => f.session.stop(false));
		for (const _ of guesses) await internals(f.session).finishSegment('human', pcm, 0);
		await internals(f.session).sendQueue;
		assert.deepEqual(hints, [undefined, undefined, undefined, 'en', 'en', 'en', 'he', 'he']);
		const english = `<@human> ${spoken.text}`;
		const translated = '`HEB → ENG` <@human>\nמה השעה?\nWhat time is it?';
		assert.deepEqual(f.sent.map(message => message.content), [
			english, task === 'translate' ? translated : '<@human> מה השעה?', english,
		]);
	});
}

test('language hints are per speaker, expire, and clear on destination changes', async t => {
	const hints: Array<string | undefined> = [];
	const f = fixture({transcribe: async (_wav, hint) => {
		hints.push(hint);
		return {...hebrew, languageProbability: hints.length === 3 ? 0.1 : 0.95};
	}});
	t.after(() => f.session.stop(false));
	let now = 10_000;
	t.mock.method(Date, 'now', () => now);
	const segment = (user: string, epoch = 0) => internals(f.session).finishSegment(user, pcm, epoch);
	await segment('A');
	await segment('B');
	now += 30_000;
	await segment('A');
	now += 20_000; // The weak third detection must not refresh A's hint.
	await segment('A');
	f.session.updateDestination('text-b');
	await segment('A', 1);
	assert.deepEqual(hints, [undefined, undefined, 'he', undefined, undefined]);
});

test('clear short replies survive the stock noise filter', async () => {
	const result = {...hebrew, avgLogprob: -0.34, noSpeechProb: 0.01, languageProbability: 0.99};
	assert.equal((await transcriptContent({...result, originalText: 'תודה לך', text: 'Thank you!'})).length, 1);
	assert.equal((await transcriptContent({...result, originalText: 'אתה?', text: 'You?'})).length, 1);
	const english = {...result, language: 'en', originalText: undefined, text: 'Thank you.'};
	assert.deepEqual(await transcriptContent(english), ['<@human> Thank you.']);
	assert.deepEqual(await transcriptContent({...english, languageProbability: 0.1}), []);
});
