// Text to speech for the `say` action. Two kinds of speakers:
//   - audio speakers (sonos, upnp): the text goes to a TTS engine (Piper's HTTP server, default, or any OpenAI-compatible
//     /v1/audio/speech server, local or cloud), the audio is kept for a few minutes in the AudioStore and served at
//     /tts/<id>.<ext> by this server, and the speaker is told to play that URL.
//   - text speakers (mqtt, http): the text itself is sent on (Home Assistant tts.speak, ESPHome, node-sonos-http-api, ...).
// Per speaker, announcements run one after another; a speaker with a long backlog drops the newest.

import { randomUUID } from "node:crypto";
import { parseDuration, SOUND_FILE_TYPES, type SpeakerConfig, type SpeechConfig, type SpeechEngineConfig } from "../core/config";
import { metrics } from "../core/metrics";
import { render, renderString } from "../core/template";
import { isBuiltinSound, renderSound } from "./sounds";
import { sonosAnnounce, sonosCaller, upnpCaller, type AnnounceOptions } from "./sonos";
import type { PublishOptions } from "./mqtt";

export const MAX_TEXT = 600;
const MAX_AUDIO_BYTES = 10 * 1024 * 1024;
const MAX_QUEUE = 5;

const MIME = { mp3: "audio/mpeg", wav: "audio/wav" } as const;

interface Clip {
  bytes: Uint8Array;
  mime: string;
  at: number;
  key?: string;
}

/** Short-lived audio clips for the speakers to fetch. Ids are random: only a speaker that was told the URL can fetch it. */
export class AudioStore {
  private clips = new Map<string, Clip>();
  constructor(
    private ttlMs = 10 * 60_000,
    private max = 32,
    private now: () => number = Date.now,
  ) {}

  private sweep() {
    const t = this.now();
    for (const [id, c] of this.clips) if (t - c.at > this.ttlMs) this.clips.delete(id);
    while (this.clips.size > this.max) this.clips.delete(this.clips.keys().next().value!);
  }

  put(bytes: Uint8Array, mime: string, key?: string): string {
    this.sweep();
    const id = randomUUID().replaceAll("-", "");
    this.clips.set(id, { bytes, mime, at: this.now(), ...(key !== undefined && { key }) });
    this.sweep();
    return id;
  }

  /** The id of a still valid clip made for `key` (same text and voice), if any. */
  find(key: string): string | undefined {
    this.sweep();
    for (const [id, c] of this.clips) if (c.key === key) return id;
    return undefined;
  }

  get size() {
    this.sweep();
    return this.clips.size;
  }

  /** GET/HEAD /tts/<id>.<ext>, with the byte ranges some speakers ask for. */
  handle(req: Request, file: string): Response {
    this.sweep();
    const clip = this.clips.get(file.replace(/\.[a-z0-9]+$/i, ""));
    if (!clip) return new Response("not found", { status: 404 });
    if (req.method !== "GET" && req.method !== "HEAD") return new Response("method not allowed", { status: 405, headers: { allow: "GET, HEAD" } });
    const total = clip.bytes.length;
    const headers: Record<string, string> = { "content-type": clip.mime, "accept-ranges": "bytes", "cache-control": "no-store" };
    const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.get("range") ?? "");
    if (m && (m[1] || m[2])) {
      const start = m[1] ? Number(m[1]) : Math.max(0, total - Number(m[2]));
      const end = m[1] && m[2] ? Math.min(Number(m[2]), total - 1) : total - 1;
      if (start > end || start >= total) return new Response(null, { status: 416, headers: { "content-range": `bytes */${total}` } });
      return new Response(req.method === "HEAD" ? null : clip.bytes.slice(start, end + 1), {
        status: 206,
        headers: { ...headers, "content-range": `bytes ${start}-${end}/${total}`, "content-length": String(end - start + 1) },
      });
    }
    return new Response(req.method === "HEAD" ? null : clip.bytes, { headers: { ...headers, "content-length": String(total) } });
  }
}

/** The engine's audio format: Piper's HTTP server always answers WAV, OpenAI-style servers mp3 (default) or wav. */
export const engineFormat = (e: SpeechEngineConfig): "mp3" | "wav" => ((e.type ?? "piper") === "piper" ? "wav" : (e.format ?? "mp3"));

/** URL and JSON body of one synthesis request. */
export function speechRequest(e: SpeechEngineConfig, text: string, voice?: string): { url: string; body: Record<string, unknown> } {
  if ((e.type ?? "piper") === "piper") {
    // https://github.com/OHF-Voice/piper1-gpl docs/API_HTTP.md: POST /synthesize { text, voice?, speaker?, length_scale? }
    return {
      url: `${e.url.replace(/\/+$/, "")}/synthesize`,
      body: {
        text,
        ...((voice ?? e.voice) !== undefined && { voice: voice ?? e.voice }),
        ...(e.speaker !== undefined && { speaker: e.speaker }),
        ...(e.speed !== undefined && { length_scale: Math.round((1 / e.speed) * 1000) / 1000 }), // speed 1.25 = 20 % shorter
      },
    };
  }
  return {
    url: e.url,
    body: {
      model: e.model ?? "tts-1",
      input: text,
      voice: voice ?? e.voice ?? "alloy",
      response_format: e.format ?? "mp3",
      ...(e.speed !== undefined && { speed: e.speed }),
    },
  };
}

/** Text -> audio bytes through the configured engine. */
export async function synthesize(e: SpeechEngineConfig, text: string, voice?: string, fetchFn: typeof fetch = fetch): Promise<{ bytes: Uint8Array; mime: string; ext: "mp3" | "wav" }> {
  const ext = engineFormat(e);
  const req = speechRequest(e, text, voice);
  const res = await fetchFn(req.url, {
    method: "POST",
    headers: { "content-type": "application/json", ...(e.apiKey && { authorization: `Bearer ${e.apiKey}` }) },
    body: JSON.stringify(req.body),
    signal: AbortSignal.timeout(parseDuration(e.timeout ?? "30s")!),
  });
  if (!res.ok) throw new Error(`tts engine ${req.url} -> HTTP ${res.status}`);
  const bytes = new Uint8Array(await res.arrayBuffer());
  if (!bytes.length) throw new Error(`tts engine ${req.url} returned no audio`);
  if (bytes.length > MAX_AUDIO_BYTES) throw new Error(`tts engine ${req.url} returned more than ${MAX_AUDIO_BYTES / 1024 / 1024} MB of audio`);
  return { bytes, mime: MIME[ext], ext };
}

export interface SpeechDeps {
  audio: AudioStore;
  publish?: (topic: string, payload: string, opts?: PublishOptions) => Promise<void>;
  fetch?: typeof fetch;
  /** Plays a clip URL on a Sonos (host) or UPnP renderer (description URL) speaker (default: sonosAnnounce); replaced in tests. */
  announce?: (host: string, url: string, o: AnnounceOptions) => Promise<void>;
}

/** What to play: exactly one of a built-in sound, a file path, a URL. */
export interface SoundSpec {
  sound?: string;
  file?: string;
  url?: string;
}

const FILE_MIME: Record<string, string> = { mp3: "audio/mpeg", wav: "audio/wav", flac: "audio/flac", ogg: "audio/ogg", m4a: "audio/mp4", aac: "audio/aac" };

export interface SayOptions {
  volume?: number;
  voice?: string;
}

export class Speech {
  private queues = new Map<string, { tail: Promise<void>; depth: number }>();

  constructor(
    private cfg: SpeechConfig,
    private deps: SpeechDeps,
  ) {}

  /** Names of the configured speakers. */
  get speakers(): string[] {
    return Object.keys(this.cfg.speakers);
  }

  /** Audio for a text (made once per text and voice while the clip is kept). Returns the URL speakers fetch. */
  private async clipUrl(text: string, voice?: string): Promise<string> {
    const e = this.cfg.engine;
    if (!e || !this.cfg.baseUrl) throw new Error("speech.engine and speech.baseUrl are needed for audio speakers");
    const key = [e.type ?? "piper", e.url, e.model ?? "", voice ?? e.voice ?? "", e.speaker ?? "", e.speed ?? "", engineFormat(e), text].join("\n");
    let id = this.deps.audio.find(key);
    if (id) metrics.speechSynth.inc({ result: "cached" });
    else {
      try {
        const a = await synthesize(e, text, voice, this.deps.fetch);
        id = this.deps.audio.put(a.bytes, a.mime, key);
        metrics.speechSynth.inc({ result: "ok" });
      } catch (err) {
        metrics.speechSynth.inc({ result: "error" });
        throw err;
      }
    }
    return `${this.cfg.baseUrl.replace(/\/+$/, "")}/tts/${id}.${engineFormat(e)}`;
  }

  /** Run `job` on each named speaker (at the same time; per speaker in order). One error names the speakers that failed. */
  private async onSpeakers(names: string[], what: string, signal: AbortSignal | undefined, job: (name: string, s: SpeakerConfig) => Promise<void>): Promise<void> {
    const speakers = names.map((n) => {
      const s = this.cfg.speakers[n];
      if (!s) throw new Error(`${what}: unknown speaker "${n}"`);
      return [n, s] as const;
    });
    const results = await Promise.allSettled(
      speakers.map(([name, s]) =>
        this.enqueue(name, async () => {
          if (signal?.aborted) throw new Error("canceled");
          await job(name, s);
        }),
      ),
    );
    const failed = results.flatMap((r, i) => (r.status === "rejected" ? [`${speakers[i]![0]}: ${(r.reason as Error).message}`] : []));
    for (const [i, r] of results.entries()) metrics.speeches.inc({ speaker: speakers[i]![0], result: r.status === "fulfilled" ? "ok" : "error" });
    if (failed.length) throw new Error(`${what} failed on ${failed.join("; ")}`);
  }

  /**
   * Say `text` on the named speakers (all at the same time). Resolves when every one is done; throws one error
   * naming the speakers that failed (the others still spoke).
   */
  async say(names: string[], text: string, o: SayOptions = {}, signal?: AbortSignal): Promise<void> {
    text = text.trim();
    if (!text) throw new Error("say: the text is empty");
    if (text.length > MAX_TEXT) throw new Error(`say: the text is ${text.length} characters, the limit is ${MAX_TEXT}`);
    let url: Promise<string> | undefined; // made once for all audio speakers
    await this.onSpeakers(names, "say", signal, (name, s) => this.speak(name, s, text, o, () => (url ??= this.clipUrl(text, o.voice))));
  }

  /** The URL of a sound clip: a built-in sound or a file is served by this server, a url is played from where it is. */
  private async soundUrl(spec: SoundSpec): Promise<string> {
    if (spec.url) return spec.url;
    if (!this.cfg.baseUrl) throw new Error("speech.baseUrl is needed to play sounds");
    const base = this.cfg.baseUrl.replace(/\/+$/, "");
    if (spec.sound !== undefined) {
      if (!isBuiltinSound(spec.sound)) throw new Error(`unknown sound "${spec.sound}"`);
      const key = `builtin:${spec.sound}`;
      const id = this.deps.audio.find(key) ?? this.deps.audio.put(renderSound(spec.sound), "audio/wav", key);
      return `${base}/tts/${id}.wav`;
    }
    const path = spec.file!;
    const ext = /\.([a-z0-9]+)$/i.exec(path)?.[1]?.toLowerCase() ?? "";
    if (!(SOUND_FILE_TYPES as readonly string[]).includes(ext)) throw new Error(`sound file must be one of: ${SOUND_FILE_TYPES.join(", ")}`);
    const f = Bun.file(path);
    if (!(await f.exists())) throw new Error(`sound file ${path} not found (in the container: mount the folder, e.g. ./config:/config)`);
    if (f.size > MAX_AUDIO_BYTES) throw new Error(`sound file ${path} is larger than ${MAX_AUDIO_BYTES / 1024 / 1024} MB`);
    const key = `file:${path}:${f.lastModified}:${f.size}`;
    const id = this.deps.audio.find(key) ?? this.deps.audio.put(new Uint8Array(await f.arrayBuffer()), FILE_MIME[ext]!, key);
    return `${base}/tts/${id}.${ext}`;
  }

  /** Where an audio speaker is: a Sonos' host, or a UPnP renderer's description URL. */
  private play(s: Extract<SpeakerConfig, { type: "sonos" | "upnp" }>, clip: string, volume: number | undefined): Promise<void> {
    const opts = { ...(volume !== undefined && { volume }), ...(s.resume !== undefined && { resume: s.resume }) };
    const where = s.type === "sonos" ? s.host : s.url;
    if (this.deps.announce) return this.deps.announce(where, clip, opts);
    return sonosAnnounce(s.type === "sonos" ? sonosCaller(s.host, 5000, this.deps.fetch) : upnpCaller(s.url, 5000, this.deps.fetch), clip, opts);
  }

  /** Play a sound on Sonos / UPnP speakers (other speaker types can't). Like say: at the same time, per speaker in order. */
  async sound(names: string[], spec: SoundSpec, o: { volume?: number } = {}, signal?: AbortSignal): Promise<void> {
    let url: Promise<string> | undefined; // made once for all speakers
    await this.onSpeakers(names, "sound", signal, async (name, s) => {
      if (s.type !== "sonos" && s.type !== "upnp") throw new Error(`speaker "${name}" is of type ${s.type}: only sonos and upnp speakers play sounds`);
      await this.play(s, await (url ??= this.soundUrl(spec)), o.volume ?? s.volume);
    });
  }

  private enqueue(name: string, job: () => Promise<void>): Promise<void> {
    const q = this.queues.get(name) ?? { tail: Promise.resolve(), depth: 0 };
    this.queues.set(name, q);
    if (q.depth >= MAX_QUEUE) return Promise.reject(new Error(`${q.depth} announcements are already waiting`));
    q.depth++;
    const run = q.tail.then(job);
    q.tail = run.catch(() => {}).finally(() => void q.depth--);
    return run;
  }

  private async speak(name: string, s: SpeakerConfig, text: string, o: SayOptions, clip: () => Promise<string>): Promise<void> {
    const volume = o.volume ?? (s.type === "sonos" || s.type === "upnp" ? s.volume : undefined);
    if (s.type === "sonos" || s.type === "upnp") return this.play(s, await clip(), volume);
    const ev = { text, speaker: name, ...(volume !== undefined && { volume }) };
    if (s.type === "mqtt") {
      if (!this.deps.publish) throw new Error("mqtt is not configured");
      const p = render(s.payload === undefined ? "{{text}}" : s.payload, ev);
      return this.deps.publish(renderString(s.topic, ev), typeof p === "string" ? p : JSON.stringify(p), { retain: s.retain });
    }
    const method = (s.method ?? "POST").toUpperCase();
    const body = render(s.body === undefined ? { text } : s.body, ev);
    const headers: Record<string, string> = { "content-type": "application/json" };
    for (const [k, v] of Object.entries(s.headers ?? {})) headers[k.toLowerCase()] = renderString(v, ev);
    const url = renderString(s.url, ev);
    const res = await (this.deps.fetch ?? fetch)(url, {
      method,
      headers,
      body: method === "GET" || method === "HEAD" ? undefined : typeof body === "string" ? body : JSON.stringify(body),
      signal: AbortSignal.timeout(parseDuration(s.timeout ?? "10s")!),
    });
    if (!res.ok) throw new Error(`${method} ${url} -> HTTP ${res.status}`);
  }
}
