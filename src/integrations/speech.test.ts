import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dryRunText, runAction, type ActionContext } from "../core/actions";
import { validate, type Action, type Config, type SpeechConfig } from "../core/config";
import { AudioStore, Speech, speechRequest, synthesize } from "./speech";

const WAV = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);

/** A fake engine: records the requests, answers audio (or a status). */
function fakeFetch(status = 200) {
  const requests: { url: string; method: string; headers: Record<string, string>; body: unknown }[] = [];
  const fn = (async (url: string, init: RequestInit) => {
    requests.push({ url, method: init.method ?? "GET", headers: Object.fromEntries(Object.entries((init.headers ?? {}) as Record<string, string>)), body: init.body ? JSON.parse(init.body as string) : undefined });
    return status === 200 ? new Response(WAV) : new Response("no", { status });
  }) as unknown as typeof fetch;
  return { fn, requests };
}

const piper = { type: "piper", url: "http://tts:5000/", voice: "en_US-amy-medium" } as const;

describe("AudioStore", () => {
  test("serves a clip, with HEAD and ranges", async () => {
    const a = new AudioStore();
    const id = a.put(WAV, "audio/wav");
    const get = a.handle(new Request("http://x/tts/" + id + ".wav"), `${id}.wav`);
    expect(get.headers.get("content-type")).toBe("audio/wav");
    expect(new Uint8Array(await get.arrayBuffer())).toEqual(WAV);
    const head = a.handle(new Request("http://x/", { method: "HEAD" }), `${id}.wav`);
    expect(head.headers.get("content-length")).toBe("10");
    expect(await head.text()).toBe("");
    const part = a.handle(new Request("http://x/", { headers: { range: "bytes=2-4" } }), `${id}.wav`);
    expect(part.status).toBe(206);
    expect(part.headers.get("content-range")).toBe("bytes 2-4/10");
    expect([...new Uint8Array(await part.arrayBuffer())]).toEqual([3, 4, 5]);
    expect(a.handle(new Request("http://x/", { headers: { range: "bytes=50-60" } }), `${id}.wav`).status).toBe(416);
    expect([...new Uint8Array(await a.handle(new Request("http://x/", { headers: { range: "bytes=-3" } }), `${id}.wav`).arrayBuffer())]).toEqual([8, 9, 10]);
  });
  test("unknown ids, wrong methods and expired clips are refused", () => {
    let now = 0;
    const a = new AudioStore(1000, 32, () => now);
    const id = a.put(WAV, "audio/wav");
    expect(a.handle(new Request("http://x/"), "nope.wav").status).toBe(404);
    expect(a.handle(new Request("http://x/", { method: "POST" }), `${id}.wav`).status).toBe(405);
    now = 1500;
    expect(a.handle(new Request("http://x/"), `${id}.wav`).status).toBe(404);
    expect(a.size).toBe(0);
  });
  test("the oldest clips go first; ids are unguessable (32 hex)", () => {
    const a = new AudioStore(60_000, 2);
    const ids = [1, 2, 3].map((n) => a.put(new Uint8Array([n]), "audio/wav"));
    expect(a.size).toBe(2);
    expect(a.handle(new Request("http://x/"), `${ids[0]}.wav`).status).toBe(404);
    expect(ids[2]).toMatch(/^[0-9a-f]{32}$/);
  });
  test("find() returns a clip made for the same key", () => {
    const a = new AudioStore();
    const id = a.put(WAV, "audio/wav", "k");
    expect(a.find("k")).toBe(id);
    expect(a.find("other")).toBeUndefined();
  });
});

describe("engine requests", () => {
  test("piper: POST <base>/synthesize, speed becomes length_scale", () => {
    expect(speechRequest(piper, "Hello")).toEqual({ url: "http://tts:5000/synthesize", body: { text: "Hello", voice: "en_US-amy-medium" } });
    expect(speechRequest({ ...piper, speed: 1.25, speaker: 2 }, "Hi", "other").body).toEqual({ text: "Hi", voice: "other", speaker: 2, length_scale: 0.8 });
    expect(speechRequest({ url: "http://tts:5000" }, "Hi").body).toEqual({ text: "Hi" }); // no voice: the server's -m voice
  });
  test("openai: the full URL, model, input, voice, format", () => {
    expect(speechRequest({ type: "openai", url: "http://tts:8000/v1/audio/speech", speed: 1.1 }, "Hi").body).toEqual({ model: "tts-1", input: "Hi", voice: "alloy", response_format: "mp3", speed: 1.1 });
  });
  test("synthesize returns bytes, sends the API key, and reports HTTP errors", async () => {
    const f = fakeFetch();
    const a = await synthesize({ type: "openai", url: "http://tts/v1/audio/speech", apiKey: "sk", format: "wav" }, "Hi", undefined, f.fn);
    expect(a).toEqual({ bytes: WAV, mime: "audio/wav", ext: "wav" });
    expect(f.requests[0]!.headers.authorization).toBe("Bearer sk");
    expect((await synthesize(piper, "Hi", undefined, fakeFetch().fn)).ext).toBe("wav");
    await expect(synthesize(piper, "Hi", undefined, fakeFetch(500).fn)).rejects.toThrow(/HTTP 500/);
  });
});

describe("Speech", () => {
  const cfg = (extra: Partial<SpeechConfig> = {}): SpeechConfig => ({
    engine: piper,
    baseUrl: "http://192.168.1.5:8080/",
    speakers: {
      kitchen: { type: "sonos", host: "192.168.1.60", volume: 35 },
      living: { type: "sonos", host: "192.168.1.61" },
      hall: { type: "mqtt", topic: "speakers/{{speaker}}/say", payload: { text: "{{text}}", volume: "{{volume}}" } },
      ha: { type: "http", url: "http://ha:8123/api/services/tts/speak", headers: { Authorization: "Bearer ${T}" }, body: { message: "{{text}}", entity_id: "{{speaker}}" } },
    },
    ...extra,
  });
  const make = (c = cfg()) => {
    const f = fakeFetch();
    const announced: { host: string; url: string; volume?: number; resume?: boolean }[] = [];
    const published: { topic: string; payload: string }[] = [];
    const audio = new AudioStore();
    const s = new Speech(c, {
      audio,
      fetch: f.fn,
      announce: async (host, url, o) => void announced.push({ host, url, ...o }),
      publish: async (topic, payload) => void published.push({ topic, payload }),
    });
    return { s, f, announced, published, audio };
  };

  test("a sonos speaker gets a URL for the synthesized clip, with its volume; the clip is served", async () => {
    const { s, f, announced, audio } = make();
    await s.say(["kitchen"], "Washing machine is done");
    expect(f.requests).toHaveLength(1);
    expect(f.requests[0]!.url).toBe("http://tts:5000/synthesize");
    expect(announced).toHaveLength(1);
    expect(announced[0]).toMatchObject({ host: "192.168.1.60", volume: 35 });
    const m = /^http:\/\/192\.168\.1\.5:8080\/tts\/([0-9a-f]{32})\.wav$/.exec(announced[0]!.url);
    expect(m).not.toBeNull();
    expect(audio.handle(new Request("http://x/"), `${m![1]}.wav`).status).toBe(200);
  });

  test("an upnp speaker is announced on its description url, with its volume", async () => {
    const { s, announced } = make(cfg({ speakers: { den: { type: "upnp", url: "http://192.168.1.70:49152/description.xml", volume: 20, resume: false } } }));
    await s.say(["den"], "Dinner");
    await s.sound(["den"], { sound: "chime" });
    expect(announced).toHaveLength(2);
    expect(announced[0]).toMatchObject({ host: "http://192.168.1.70:49152/description.xml", volume: 20, resume: false });
    expect(announced[1]!.url).toMatch(/\/tts\/[0-9a-f]{32}\.wav$/);
  });

  test("one clip for several speakers, and again for the same text; the action's volume wins", async () => {
    const { s, f, announced } = make();
    await s.say(["kitchen", "living"], "Dinner", { volume: 60 });
    await s.say(["kitchen"], "Dinner");
    expect(f.requests).toHaveLength(1); // made once
    expect(announced.map((a) => a.volume)).toEqual([60, 60, 35]);
    expect(new Set(announced.map((a) => a.url)).size).toBe(1);
    await s.say(["kitchen"], "Dinner", { voice: "other" });
    expect(f.requests).toHaveLength(2); // another voice, another clip
  });

  test("mqtt and http speakers get the text, without needing the engine", async () => {
    const { s, f, published } = make();
    await s.say(["hall"], "Door open", { volume: 20 });
    expect(published).toEqual([{ topic: "speakers/hall/say", payload: JSON.stringify({ text: "Door open", volume: 20 }) }]);
    await s.say(["ha"], "Door open");
    expect(f.requests).toHaveLength(1);
    expect(f.requests[0]).toMatchObject({ url: "http://ha:8123/api/services/tts/speak", method: "POST", body: { message: "Door open", entity_id: "ha" } });
  });

  test("announcements on one speaker run one after another", async () => {
    const f = fakeFetch();
    const log: string[] = [];
    let release!: () => void;
    const first = new Promise<void>((r) => (release = r));
    const s = new Speech(cfg(), {
      audio: new AudioStore(),
      fetch: f.fn,
      announce: async (_h, url) => {
        log.push("start");
        if (!log.includes("first-done")) await first;
        log.push("end");
        void url;
      },
    });
    const a = s.say(["kitchen"], "one");
    const b = s.say(["kitchen"], "two");
    await new Promise((r) => setTimeout(r, 20));
    expect(log).toEqual(["start"]); // the second waits
    log.push("first-done");
    release();
    await Promise.all([a, b]);
    expect(log).toEqual(["start", "first-done", "end", "start", "end"]);
  });

  test("a backlog of more than 5 drops the newest", async () => {
    const s = new Speech(cfg(), { audio: new AudioStore(), fetch: fakeFetch().fn, announce: () => new Promise(() => {}) });
    const runs = Array.from({ length: 6 }, (_, i) => s.say(["kitchen"], `text ${i}`));
    const last = await Promise.allSettled([runs[5]!]);
    expect(last[0]!.status).toBe("rejected");
    expect(String((last[0] as PromiseRejectedResult).reason)).toMatch(/already waiting/);
  });

  test("one failing speaker doesn't stop the others; the error names it", async () => {
    const f = fakeFetch();
    const spoke: string[] = [];
    const s = new Speech(cfg(), {
      audio: new AudioStore(),
      fetch: f.fn,
      announce: async (host) => {
        if (host === "192.168.1.60") throw new Error("group member");
        spoke.push(host);
      },
    });
    await expect(s.say(["kitchen", "living"], "Hi")).rejects.toThrow(/kitchen: group member/);
    expect(spoke).toEqual(["192.168.1.61"]);
  });

  test("bad input: empty text, too long, unknown speaker, engine down, canceled", async () => {
    const { s } = make();
    await expect(s.say(["kitchen"], "  ")).rejects.toThrow(/empty/);
    await expect(s.say(["kitchen"], "x".repeat(601))).rejects.toThrow(/limit is 600/);
    await expect(s.say(["attic"], "Hi")).rejects.toThrow(/unknown speaker "attic"/);
    const down = new Speech(cfg(), { audio: new AudioStore(), fetch: fakeFetch(500).fn, announce: async () => {} });
    await expect(down.say(["kitchen"], "Hi")).rejects.toThrow(/HTTP 500/);
    const c = new AbortController();
    c.abort();
    await expect(s.say(["kitchen"], "Hi", {}, c.signal)).rejects.toThrow(/canceled/);
  });

  test("mqtt speaker without a broker says so", async () => {
    const s = new Speech(cfg(), { audio: new AudioStore(), fetch: fakeFetch().fn });
    await expect(s.say(["hall"], "Hi")).rejects.toThrow(/mqtt is not configured/);
  });
});

describe("Speech.sound", () => {
  const speech = (extra: object = {}) => {
    const announced: { host: string; url: string; volume?: number }[] = [];
    const audio = new AudioStore();
    const s = new Speech(
      { baseUrl: "http://192.168.1.5:8080/", speakers: { kitchen: { type: "sonos", host: "192.168.1.60", volume: 35 }, living: { type: "sonos", host: "192.168.1.61" }, hall: { type: "mqtt", topic: "a/b" } }, ...extra },
      { audio, announce: async (host, url, o) => void announced.push({ host, url, ...o }) },
    );
    return { s, announced, audio };
  };
  const dir = mkdtempSync(join(tmpdir(), "knx-sound-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  test("a built-in sound is served by this server, once for all speakers, with each speaker's volume", async () => {
    const { s, announced, audio } = speech();
    await s.sound(["kitchen", "living"], { sound: "chime" }, {});
    expect(announced).toHaveLength(2);
    expect(announced.map((a) => a.volume)).toEqual([35, undefined]);
    const m = /^http:\/\/192\.168\.1\.5:8080\/tts\/([0-9a-f]{32})\.wav$/.exec(announced[0]!.url);
    expect(m).not.toBeNull();
    expect(announced[1]!.url).toBe(announced[0]!.url);
    const res = audio.handle(new Request("http://x/"), `${m![1]}.wav`);
    expect(res.headers.get("content-type")).toBe("audio/wav");
    expect(new TextDecoder().decode((await res.bytes()).slice(0, 4))).toBe("RIFF");
    await s.sound(["kitchen"], { sound: "chime" }, { volume: 80 });
    expect(announced[2]).toMatchObject({ url: announced[0]!.url, volume: 80 }); // the clip is reused
  });

  test("a file is served with its type; a changed file is a new clip", async () => {
    const f = join(dir, "bell.mp3");
    writeFileSync(f, new Uint8Array([1, 2, 3, 4]));
    const { s, announced, audio } = speech();
    await s.sound(["kitchen"], { file: f }, {});
    const id = /tts\/([0-9a-f]{32})\.mp3$/.exec(announced[0]!.url)![1]!;
    expect(audio.handle(new Request("http://x/"), `${id}.mp3`).headers.get("content-type")).toBe("audio/mpeg");
    writeFileSync(f, new Uint8Array([9, 9, 9, 9, 9]));
    await s.sound(["kitchen"], { file: f }, {});
    expect(announced[1]!.url).not.toBe(announced[0]!.url);
  });

  test("a url is played where it is", async () => {
    const { s, announced } = speech();
    await s.sound(["kitchen"], { url: "http://192.168.1.9/chime.mp3" }, {});
    expect(announced[0]!.url).toBe("http://192.168.1.9/chime.mp3");
  });

  test("errors: unknown sound, missing or wrong file, text speaker, no baseUrl", async () => {
    const { s } = speech();
    await expect(s.sound(["kitchen"], { sound: "laser" }, {})).rejects.toThrow(/unknown sound "laser"/);
    await expect(s.sound(["kitchen"], { file: join(dir, "nope.mp3") }, {})).rejects.toThrow(/not found/);
    await expect(s.sound(["kitchen"], { file: join(dir, "x.txt") }, {})).rejects.toThrow(/must be one of/);
    await expect(s.sound(["hall"], { sound: "beep" }, {})).rejects.toThrow(/only sonos and upnp speakers play sounds/);
    await expect(s.sound(["attic"], { sound: "beep" }, {})).rejects.toThrow(/unknown speaker "attic"/);
    await expect(speech({ baseUrl: undefined }).s.sound(["kitchen"], { sound: "beep" }, {})).rejects.toThrow(/baseUrl is needed/);
  });
});

describe("sound action", () => {
  const ctx = (sound: ActionContext["sound"]): ActionContext => ({ defaultInterface: "house", write: async () => {}, read: async () => {}, waitFor: async () => null, publish: async () => {}, sound }) as ActionContext;
  const ev = { kind: "webhook", which: "alarm", vol: "60", where: "living" } as unknown as import("../core/events").TriggerEvent;

  test("fills placeholders and passes names, what to play and volume on", async () => {
    const got: unknown[] = [];
    await runAction({ action: "sound", speaker: ["kitchen", "{{where}}"], sound: "{{which}}", volume: "{{vol}}" }, ctx(async (...a) => void got.push(a)), ev);
    expect(got).toEqual([[["kitchen", "living"], { sound: "alarm" }, { volume: 60 }, undefined]]);
    await runAction({ action: "sound", speaker: "kitchen", file: "/config/sounds/{{which}}.mp3" }, ctx(async (...a) => void got.push(a)), ev);
    expect(got[1]).toEqual([["kitchen"], { file: "/config/sounds/{{which}}.mp3" }, {}, undefined]); // a file path is never filled in
  });
  test("a dry run describes it and plays nothing; no speech section fails", async () => {
    let played = false;
    const c = { ...ctx(async () => void (played = true)), dryRun: true };
    expect(await runAction({ action: "sound", speaker: "kitchen", sound: "chime", volume: 50 }, c)).toBe("dry run: sound kitchen: chime at 50 %");
    expect(played).toBe(false);
    await expect(runAction({ action: "sound", speaker: "kitchen", sound: "chime" }, ctx(undefined))).rejects.toThrow(/speech not configured/);
  });
});

describe("sound validation", () => {
  const base = (rules: unknown[], speakers: object = { kitchen: { type: "sonos", host: "192.168.1.60" }, hall: { type: "mqtt", topic: "a/b" } }) =>
    ({ knxInterfaces: [], mqtt: { url: "mqtt://b" }, speech: { baseUrl: "http://192.168.1.5:8080", speakers }, rules }) as unknown as Config;
  const r = (a: object) => ({ name: "r", when: { type: "schedule", at: "10:00" }, then: [{ action: "sound", ...a }] });
  const errs = (c: Config) => {
    try {
      validate(c);
      return "";
    } catch (e) {
      return (e as Error).message;
    }
  };
  test("good ones", () => {
    expect(errs(base([r({ speaker: "kitchen", sound: "chime", volume: 40 }), r({ speaker: ["kitchen"], file: "/config/sounds/bell.mp3" }), r({ speaker: "kitchen", url: "http://192.168.1.9/a.mp3" }), r({ speaker: "kitchen", sound: "{{which}}" })]))).toBe("");
  });
  test("exactly one source, known sound, safe file, sonos speakers only", () => {
    expect(errs(base([r({ speaker: "kitchen" })]))).toMatch(/exactly one of: sound \(chime, doorbell, beep, alarm, success\), file, url/);
    expect(errs(base([r({ speaker: "kitchen", sound: "chime", url: "http://a/b.mp3" })]))).toMatch(/exactly one of.*got sound, url/);
    expect(errs(base([r({ speaker: "kitchen", sound: "laser" })]))).toMatch(/not one of/);
    expect(errs(base([r({ speaker: "kitchen", file: "sounds/a.mp3" })]))).toMatch(/absolute path/);
    expect(errs(base([r({ speaker: "kitchen", file: "/config/{{x}}.mp3" })]))).toMatch(/fixed path/);
    expect(errs(base([r({ speaker: "kitchen", file: "/config/a.txt" })]))).toMatch(/must be one of: mp3, wav/);
    expect(errs(base([r({ speaker: "kitchen", url: "ftp://a/b" })]))).toMatch(/http\(s\) URL/);
    expect(errs(base([r({ speaker: "hall", sound: "chime" })]))).toMatch(/only sonos and upnp speakers play sounds/);
    expect(errs(base([r({ speaker: "attic", sound: "chime" })]))).toMatch(/unknown speaker "attic"/);
    expect(errs(base([r({ speaker: "kitchen", sound: "chime", volume: 101 })]))).toMatch(/volume must be 0-100/);
    expect(errs({ ...base([r({ speaker: "kitchen", sound: "chime" })]), speech: undefined } as unknown as Config)).toMatch(/needs the top-level "speech"/);
  });
});

describe("say action", () => {
  const ctx = (say: ActionContext["say"]): ActionContext => ({ defaultInterface: "house", write: async () => {}, read: async () => {}, waitFor: async () => null, publish: async () => {}, say }) as ActionContext;
  const act: Action = { action: "say", speaker: ["kitchen", "{{where}}"], text: "Washer done after {{minutes}} minutes", volume: "{{vol}}", voice: "amy" };
  const ev = { kind: "webhook", minutes: 62, where: "living", vol: "45" } as unknown as import("./../core/events").TriggerEvent;

  test("fills placeholders and passes names, text, volume and voice on", async () => {
    const got: unknown[] = [];
    await runAction(act, ctx(async (...a) => void got.push(a)), ev);
    expect(got).toEqual([[["kitchen", "living"], "Washer done after 62 minutes", { volume: 45, voice: "amy" }, undefined]]);
  });
  test("a volume outside 0-100 fails; no speech section fails", async () => {
    await expect(runAction(act, ctx(async () => {}), { ...ev, vol: "300" } as unknown as import("./../core/events").TriggerEvent)).rejects.toThrow(/not a number 0-100/);
    await expect(runAction(act, ctx(undefined), ev)).rejects.toThrow(/speech not configured/);
  });
  test("a dry run describes it and says nothing", async () => {
    let said = false;
    const c = { ...ctx(async () => void (said = true)), dryRun: true };
    expect(await runAction({ action: "say", speaker: "kitchen", text: "Hi", volume: 30 }, c)).toBe('dry run: say kitchen at 30 %: "Hi"');
    expect(said).toBe(false);
    expect(dryRunText({ action: "say", speaker: ["a", "b"], text: "Hi" }, c)).toBe('say a, b: "Hi"');
  });
});

describe("config validation", () => {
  const base = (speech: unknown, rules: unknown[] = []) => ({ knxInterfaces: [], mqtt: { url: "mqtt://b" }, speech, rules }) as unknown as Config;
  const ok = { engine: { url: "http://tts:5000" }, baseUrl: "http://192.168.1.5:8080", speakers: { kitchen: { type: "sonos", host: "192.168.1.60", volume: 30 }, hall: { type: "mqtt", topic: "a/b" }, ha: { type: "http", url: "http://ha/api" } } };
  const rule = (a: object) => ({ name: "r", when: { type: "schedule", at: "10:00" }, then: [{ action: "say", ...a }] });
  const errs = (c: Config) => {
    try {
      validate(c);
      return "";
    } catch (e) {
      return (e as Error).message;
    }
  };

  test("a good section and rule", () => {
    expect(errs(base(ok, [rule({ speaker: ["kitchen", "hall"], text: "Hi", volume: 40 })]))).toBe("");
  });
  test("sonos needs baseUrl and a host; say on it needs the engine, sound does not", () => {
    expect(errs(base({ speakers: { k: { type: "sonos", host: "1.2.3.4" } } }))).toMatch(/speech\.baseUrl is needed/);
    const noEngine = { baseUrl: "http://192.168.1.5:8080", speakers: { k: { type: "sonos", host: "1.2.3.4" }, h: { type: "mqtt", topic: "a" } } };
    expect(errs(base(noEngine, [rule({ speaker: "k", text: "Hi" })]))).toMatch(/say on a sonos or upnp speaker needs speech\.engine/);
    expect(errs(base(noEngine, [rule({ speaker: "h", text: "Hi" })]))).toBe(""); // text speakers need no engine
    expect(errs(base(noEngine, [{ name: "r", when: { type: "schedule", at: "10:00" }, then: [{ action: "sound", speaker: "k", sound: "chime" }] }]))).toBe("");
    expect(errs(base({ ...ok, speakers: { k: { type: "sonos" } } }))).toMatch(/sonos needs "host"/);
    expect(errs(base({ ...ok, speakers: { k: { type: "sonos", host: "1.2.3.4", volume: 120 } } }))).toMatch(/volume must be 0-100/);
  });
  test("upnp speaker: needs the description url and baseUrl, plays say and sound", () => {
    const up = { baseUrl: "http://192.168.1.5:8080", engine: { url: "http://tts:5000" }, speakers: { d: { type: "upnp", url: "http://192.168.1.70:49152/description.xml", volume: 30 } } };
    expect(errs(base(up, [rule({ speaker: "d", text: "Hi" })]))).toBe("");
    expect(errs(base(up, [{ name: "r", when: { type: "schedule", at: "10:00" }, then: [{ action: "sound", speaker: "d", sound: "chime" }] }]))).toBe("");
    expect(errs(base({ ...up, speakers: { d: { type: "upnp" } } }))).toMatch(/upnp needs "url"/);
    expect(errs(base({ ...up, speakers: { d: { type: "upnp", url: "192.168.1.70" } } }))).toMatch(/upnp needs "url"/);
    expect(errs(base({ speakers: up.speakers }))).toMatch(/speech\.baseUrl is needed/);
    expect(errs(base({ baseUrl: up.baseUrl, speakers: up.speakers }, [rule({ speaker: "d", text: "Hi" })]))).toMatch(/needs speech\.engine/);
  });
  test("engine, baseUrl and speaker checks", () => {
    expect(errs(base({ ...ok, engine: { url: "tts:5000" } }))).toMatch(/engine\.url must be an http\(s\) URL/);
    expect(errs(base({ ...ok, engine: { type: "x", url: "http://t" } }))).toMatch(/engine\.type/);
    expect(errs(base({ ...ok, baseUrl: "192.168.1.5" }))).toMatch(/baseUrl must be an http\(s\) URL/);
    expect(errs(base({ ...ok, speakers: {} }))).toMatch(/needs at least one speaker/);
    expect(errs(base({ ...ok, speakers: { x: { type: "radio" } } }))).toMatch(/type must be sonos, upnp, mqtt or http/);
    expect(errs({ ...base({ speakers: { h: { type: "mqtt", topic: "a" } } }), mqtt: undefined } as unknown as Config)).toMatch(/needs the top-level "mqtt"/);
    expect(errs(base({ ...ok, extra: 1 }))).toMatch(/unknown field/);
  });
  test("say: needs the section, a text, known speakers, a volume in range", () => {
    expect(errs({ ...base(undefined, [rule({ speaker: "kitchen", text: "Hi" })]) })).toMatch(/needs the top-level "speech"/);
    expect(errs(base(ok, [rule({ speaker: "attic", text: "Hi" })]))).toMatch(/unknown speaker "attic" \(speech\.speakers has: kitchen, hall, ha\)/);
    expect(errs(base(ok, [rule({ speaker: "kitchen" })]))).toMatch(/needs "text"/);
    expect(errs(base(ok, [rule({ speaker: "kitchen", text: "Hi", volume: 101 })]))).toMatch(/volume must be 0-100/);
    expect(errs(base(ok, [rule({ speaker: "kitchen", text: "x".repeat(601) })]))).toMatch(/limit is 600/);
    expect(errs(base(ok, [rule({ speaker: [], text: "Hi" })]))).toMatch(/needs "speaker"/);
    expect(errs(base(ok, [rule({ speaker: "kitchen", text: "Hi {{value}}", volume: "{{vol}}" })]))).toBe(""); // placeholders are checked when it runs
  });
});
