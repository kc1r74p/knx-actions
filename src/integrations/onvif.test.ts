import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { cleanTopic, deviceTime, digestAuth, messageState, onvifMatches, OnvifFeed, parseNotifications, usernameToken, type OnvifIO } from "./onvif";
import type { OnvifEvent } from "../core/events";
import { RuleEngine } from "../core/engine";
import { validate, type Config, type Rule } from "../core/config";
import type { ActionContext } from "../core/actions";

const env = (body: string, ns = "") =>
  `<?xml version="1.0"?><env:Envelope xmlns:env="http://www.w3.org/2003/05/soap-envelope" xmlns:tt="http://www.onvif.org/ver10/schema" xmlns:wsnt="http://docs.oasis-open.org/wsn/b-2" xmlns:tns1="http://www.onvif.org/ver10/topics" xmlns:tev="http://www.onvif.org/ver10/events/wsdl" xmlns:wsa5="http://www.w3.org/2005/08/addressing"${ns}><env:Body>${body}</env:Body></env:Envelope>`;

/** One notification as Reolink / Hikvision send it. */
const note = (topic: string, data: Record<string, string>, op = "Changed", source: Record<string, string> = { VideoSourceConfigurationToken: "000" }) =>
  `<wsnt:NotificationMessage><wsnt:Topic Dialect="http://www.onvif.org/ver10/tev/topicExpression/ConcreteSet">${topic}</wsnt:Topic>` +
  `<wsnt:Message><tt:Message UtcTime="2026-12-12T10:00:00Z" PropertyOperation="${op}"><tt:Source>` +
  Object.entries(source).map(([k, v]) => `<tt:SimpleItem Name="${k}" Value="${v}"/>`).join("") +
  `</tt:Source><tt:Key/><tt:Data>` +
  Object.entries(data).map(([k, v]) => `<tt:SimpleItem Value="${v}" Name="${k}"/>`).join("") +
  `</tt:Data></tt:Message></wsnt:Message></wsnt:NotificationMessage>`;
const pull = (...notes: string[]) => env(`<tev:PullMessagesResponse><tev:CurrentTime>2026-12-12T10:00:00Z</tev:CurrentTime>${notes.join("")}</tev:PullMessagesResponse>`);

describe("onvif parsing", () => {
  test("notifications: topic without prefixes, source, data, operation (attributes in any order)", () => {
    const msgs = parseNotifications(pull(note("tns1:RuleEngine/CellMotionDetector/Motion", { IsMotion: "true" }, "Initialized"), note("tns1:RuleEngine/tnsaxis:VMD3/vmd3_video_1", { active: "1" })));
    expect(msgs).toEqual([
      { topic: "RuleEngine/CellMotionDetector/Motion", operation: "Initialized", time: "2026-12-12T10:00:00Z", source: { VideoSourceConfigurationToken: "000" }, data: { IsMotion: "true" } },
      { topic: "RuleEngine/VMD3/vmd3_video_1", operation: "Changed", time: "2026-12-12T10:00:00Z", source: { VideoSourceConfigurationToken: "000" }, data: { active: "1" } },
    ]);
    expect(parseNotifications(pull())).toEqual([]);
    expect(cleanTopic(" tns1:Device/Trigger/DigitalInput ")).toBe("Device/Trigger/DigitalInput");
  });

  test("state: IsMotion/State/LogicalState first, else any boolean-looking item; stateless = undefined", () => {
    expect(messageState({ IsMotion: "true" })).toBe(true);
    expect(messageState({ ObjectId: "1", State: "false" })).toBe(false);
    expect(messageState({ LogicalState: "1" })).toBe(true);
    expect(messageState({ ObjectId: "7" })).toBeUndefined();
    expect(messageState({})).toBeUndefined();
  });

  test("detect / topic / source filters", () => {
    const ev = (topic: string, source: Record<string, string> = {}) => ({ topic, source });
    expect(onvifMatches(ev("RuleEngine/CellMotionDetector/Motion"), { detect: "motion" })).toBe(true);
    expect(onvifMatches(ev("VideoSource/MotionAlarm"), { detect: "motion" })).toBe(true);
    expect(onvifMatches(ev("RuleEngine/MyRuleDetector/PeopleDetect"), { detect: "person" })).toBe(true);
    expect(onvifMatches(ev("RuleEngine/MyRuleDetector/PeopleDetect"), { detect: "motion" })).toBe(false);
    expect(onvifMatches(ev("RuleEngine/MyRuleDetector/Visitor"), { detect: "visitor" })).toBe(true);
    expect(onvifMatches(ev("RuleEngine/MyRuleDetector/DogCatDetect"), { detect: "animal" })).toBe(true);
    expect(onvifMatches(ev("Device/Trigger/DigitalInput"), { detect: "input" })).toBe(true);
    expect(onvifMatches(ev("RuleEngine/LineDetector/Crossed"), { detect: "line" })).toBe(true);
    expect(onvifMatches(ev("Monitoring/ProcessorUsage"), { detect: "visitor" })).toBe(false);
    expect(onvifMatches(ev("anything"), { detect: "any" })).toBe(true);
    expect(onvifMatches(ev("RuleEngine/MyRuleDetector/PeopleDetect"), { topic: "peopledetect" })).toBe(true);
    expect(onvifMatches(ev("x", { VideoSourceConfigurationToken: "001" }), { source: "001" })).toBe(true);
    expect(onvifMatches(ev("x", { VideoSourceConfigurationToken: "000" }), { source: "001" })).toBe(false);
  });

  test("device time from GetSystemDateAndTime", () => {
    const xml = env(
      "<tds:GetSystemDateAndTimeResponse><tds:SystemDateAndTime><tt:UTCDateTime><tt:Time><tt:Hour>9</tt:Hour><tt:Minute>5</tt:Minute><tt:Second>7</tt:Second></tt:Time><tt:Date><tt:Year>2026</tt:Year><tt:Month>12</tt:Month><tt:Day>12</tt:Day></tt:Date></tt:UTCDateTime></tds:SystemDateAndTime></tds:GetSystemDateAndTimeResponse>",
    );
    expect(deviceTime(xml)).toBe(Date.UTC(2026, 11, 12, 9, 5, 7));
    expect(deviceTime(env("<x/>"))).toBeUndefined();
  });

  test("WS-Security digest = base64(sha1(nonce + created + password))", () => {
    const nonce = Buffer.from("0123456789abcdef");
    const xml = usernameToken("admin", "pa<ss", new Date("2026-12-12T10:00:00.123Z"), nonce);
    const want = createHash("sha1").update(Buffer.concat([nonce, Buffer.from("2026-12-12T10:00:00Zpa<ss")])).digest("base64");
    expect(xml).toContain(`#PasswordDigest">${want}</wsse:Password>`);
    expect(xml).toContain(`<wsse:Nonce EncodingType="http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-soap-message-security-1.0#Base64Binary">${nonce.toString("base64")}</wsse:Nonce>`);
    expect(xml).toContain("<wsu:Created>2026-12-12T10:00:00Z</wsu:Created>");
    expect(xml).not.toContain("pa<ss");
  });

  test("HTTP Digest: the RFC 2617 example", () => {
    const h = digestAuth('Digest realm="testrealm@host.com", qop="auth,auth-int", nonce="dcd98b7102dd2f0e8b11d0f600bfb0c093", opaque="5ccc069c403ebaf9f0171e9517f40e41"', "Mufasa", "Circle Of Life", "GET", "/dir/index.html", "0a4f113b");
    expect(h).toContain('response="6629fae49393a05397450978507c4ef1"');
    expect(h).toContain('opaque="5ccc069c403ebaf9f0171e9517f40e41"');
    expect(digestAuth('Basic realm="x"', "a", "b", "GET", "/")).toBeUndefined();
  });
});

/** A fake ONVIF device: answers by SOAP action, hands out queued PullMessages responses. */
function fakeDevice(opts: { digest?: boolean; renewFault?: boolean } = {}) {
  const pulls: (string | Error)[] = [];
  const calls: { url: string; action: string; body: string; auth?: string }[] = [];
  let subs = 0;
  const io: OnvifIO = {
    async post(url, body, headers) {
      const action = /action="([^"]+)"/.exec(headers["content-type"]!)![1]!.split("/").pop()!;
      calls.push({ url, action, body, auth: headers.authorization });
      const fault = (text: string) => ({ status: 400, text: env(`<env:Fault><env:Code><env:Value>env:Sender</env:Value><env:Subcode><env:Value>ter:ActionNotSupported</env:Value></env:Subcode></env:Code><env:Reason><env:Text xml:lang="en">${text}</env:Text></env:Reason></env:Fault>`) });
      if (action === "GetSystemDateAndTime") return { status: 200, text: env("<tds:GetSystemDateAndTimeResponse/>") };
      const authed = body.includes("#PasswordDigest") && body.includes("<wsse:Username>admin</wsse:Username>");
      if (!authed) return fault("not authorized");
      if (opts.digest && !headers.authorization) return { status: 401, text: "", challenge: 'Digest realm="cam", qop="auth", nonce="abc"' };
      if (action === "GetCapabilities")
        return { status: 200, text: env("<tds:GetCapabilitiesResponse><tds:Capabilities><tt:Events><tt:XAddr>http://10.0.0.99/onvif/event_service</tt:XAddr></tt:Events></tds:Capabilities></tds:GetCapabilitiesResponse>") };
      if (action === "CreatePullPointSubscriptionRequest") {
        subs++;
        return {
          status: 200,
          text: env(`<tev:CreatePullPointSubscriptionResponse><tev:SubscriptionReference><wsa5:Address>http://10.0.0.99:8000/onvif/Subscription?Idx=${subs}</wsa5:Address><wsa5:ReferenceParameters><dom0:SubscriptionId>${subs}</dom0:SubscriptionId></wsa5:ReferenceParameters></tev:SubscriptionReference></tev:CreatePullPointSubscriptionResponse>`, ' xmlns:dom0="http://www.axis.com/2009/event"'),
        };
      }
      if (action === "RenewRequest") return opts.renewFault ? fault("Renew not supported") : { status: 200, text: env("<wsnt:RenewResponse/>") };
      if (action === "UnsubscribeRequest") return { status: 200, text: env("<wsnt:UnsubscribeResponse/>") };
      if (action === "PullMessagesRequest") {
        const next = pulls.shift();
        if (next instanceof Error) return fault(next.message);
        if (next === undefined) await Bun.sleep(5); // a long poll without news
        return { status: 200, text: next ?? pull() };
      }
      return fault(`unexpected ${action}`);
    },
  };
  return { io, pulls, calls, subs: () => subs };
}

async function until(cond: () => boolean, ms = 2000) {
  const end = Date.now() + ms;
  while (!cond() && Date.now() < end) await Bun.sleep(5);
  expect(cond()).toBe(true);
}

describe("OnvifFeed against a fake device", () => {
  const cam = { host: "192.168.1.50", user: "admin", password: "secret" };

  test("initial state is the baseline; changes become start/end; stateless events start each time", async () => {
    const dev = fakeDevice();
    const events: OnvifEvent[] = [];
    dev.pulls.push(
      pull(note("tns1:RuleEngine/CellMotionDetector/Motion", { IsMotion: "false" }, "Initialized"), note("tns1:RuleEngine/MyRuleDetector/PeopleDetect", { State: "true" }, "Initialized")),
      pull(note("tns1:RuleEngine/CellMotionDetector/Motion", { IsMotion: "true" }), note("tns1:RuleEngine/CellMotionDetector/Motion", { IsMotion: "true" })),
      pull(note("tns1:RuleEngine/CellMotionDetector/Motion", { IsMotion: "false" }), note("tns1:RuleEngine/LineDetector/Crossed", { ObjectId: "4" })),
    );
    const feed = new OnvifFeed({ front: cam }, (ev) => void events.push(ev), dev.io, { pullSeconds: 1, retryMs: 10 });
    feed.start();
    await until(() => events.length === 3);
    feed.stop();
    expect(events.map((e) => [e.topic, e.event, e.value])).toEqual([
      ["RuleEngine/CellMotionDetector/Motion", "start", true],
      ["RuleEngine/CellMotionDetector/Motion", "end", false],
      ["RuleEngine/LineDetector/Crossed", "start", "4"],
    ]);
    expect(events[0]).toMatchObject({ kind: "onvif", camera: "front", source: { VideoSourceConfigurationToken: "000" } });
    // the device's own idea of its address is replaced by the configured host
    const pullCall = dev.calls.find((c) => c.action === "PullMessagesRequest")!;
    expect(pullCall.url).toBe("http://192.168.1.50/onvif/Subscription?Idx=1");
    expect(dev.calls.find((c) => c.action === "CreatePullPointSubscriptionRequest")!.url).toBe("http://192.168.1.50/onvif/event_service");
    // ReferenceParameters echoed as a header, with the namespace it uses
    expect(pullCall.body).toContain('<dom0:SubscriptionId xmlns:env="http://www.w3.org/2003/05/soap-envelope"');
    expect(pullCall.body).toContain('xmlns:dom0="http://www.axis.com/2009/event">1</dom0:SubscriptionId>');
    expect(feed.status().front).toMatchObject({ connected: false, topics: { "RuleEngine/LineDetector/Crossed": { data: { ObjectId: "4" } } } });
    await until(() => dev.calls.some((c) => c.action === "UnsubscribeRequest"));
  });

  test("a failed pull resubscribes; after that the device's initial state is compared, not a baseline", async () => {
    const dev = fakeDevice();
    const events: OnvifEvent[] = [];
    dev.pulls.push(
      pull(note("tns1:RuleEngine/CellMotionDetector/Motion", { IsMotion: "false" }, "Initialized")),
      new Error("subscription gone"),
      pull(note("tns1:RuleEngine/CellMotionDetector/Motion", { IsMotion: "true" }, "Initialized")),
    );
    const feed = new OnvifFeed({ front: cam }, (ev) => void events.push(ev), dev.io, { pullSeconds: 1, retryMs: 10 });
    feed.start();
    await until(() => events.length === 1);
    expect(dev.subs()).toBe(2);
    expect(feed.status().front).toMatchObject({ connected: true });
    feed.stop();
    expect(events[0]).toMatchObject({ event: "start", value: true });
  });

  test("HTTP Digest after a 401; Renew refused = keep pulling", async () => {
    const dev = fakeDevice({ digest: true, renewFault: true });
    const events: OnvifEvent[] = [];
    dev.pulls.push(pull(), pull(note("tns1:RuleEngine/MyRuleDetector/Visitor", { State: "true" })));
    const feed = new OnvifFeed({ door: { ...cam, port: 8000 } }, (ev) => void events.push(ev), dev.io, { pullSeconds: 1, retryMs: 10, renewMs: 0 });
    feed.start();
    await until(() => events.length === 1);
    feed.stop();
    expect(dev.subs()).toBe(1);
    expect(dev.calls.filter((c) => c.action === "RenewRequest").length).toBe(1);
    expect(dev.calls.find((c) => c.action === "PullMessagesRequest")!.auth).toMatch(/^Digest username="admin", realm="cam", nonce="abc", uri="\/onvif\/Subscription\?Idx=1"/);
    expect(dev.calls.find((c) => c.action === "PullMessagesRequest")!.url).toStartWith("http://192.168.1.50:8000/");
  });

  test("wrong password: an error in the status, retried", async () => {
    const dev = fakeDevice();
    const feed = new OnvifFeed({ front: { ...cam, user: "nobody" } }, () => {}, dev.io, { pullSeconds: 1, retryMs: 10 });
    feed.start();
    await until(() => dev.calls.filter((c) => c.action === "GetCapabilities").length >= 2);
    feed.stop();
    expect(feed.status().front).toMatchObject({ connected: false, error: "HTTP 400: not authorized (ActionNotSupported)" });
  });
});

describe("onvif trigger", () => {
  function setup(rules: Rule[]) {
    const out: unknown[] = [];
    const ctx: ActionContext = { defaultInterface: "h", write: async (_i, _g, v) => void out.push(v), read: async () => {}, waitFor: async () => null, publish: async () => {} };
    return { out, e: new RuleEngine(rules, ctx) };
  }
  const say = (text: string) => [{ action: "write" as const, ga: "0/0/1", value: text, dpt: "16.001" }];
  const ev = (topic: string, event: "start" | "end", source: Record<string, string> = {}): OnvifEvent => ({ kind: "onvif", camera: "front", topic, event, value: event === "start", source, data: {} });

  test("detect, event and source filter; placeholders", async () => {
    const { out, e } = setup([
      { name: "person", when: { type: "onvif", camera: "front", detect: "person" }, then: say("person on {{camera}}") },
      { name: "motion end", when: { type: "onvif", camera: "front", detect: "motion", event: "end" }, then: say("quiet") },
      { name: "channel 2", when: { type: "onvif", camera: "front", source: "001" }, then: say("ch2 {{topic}}") },
      { name: "other cam", when: { type: "onvif", camera: "back" }, then: say("back") },
    ]);
    await e.onOnvif(ev("RuleEngine/MyRuleDetector/PeopleDetect", "start"));
    await e.onOnvif(ev("RuleEngine/MyRuleDetector/PeopleDetect", "end"));
    await e.onOnvif(ev("RuleEngine/CellMotionDetector/Motion", "start"));
    await e.onOnvif(ev("RuleEngine/CellMotionDetector/Motion", "end"));
    await e.onOnvif(ev("RuleEngine/CellMotionDetector/Motion", "start", { VideoSourceConfigurationToken: "001" }));
    expect(out).toEqual(["person on front", "quiet", "ch2 RuleEngine/CellMotionDetector/Motion"]);
  });

  test("validation", () => {
    const cfg = (when: object, onvif: object | null = { front: { host: "192.168.1.50", user: "admin", password: "x" } }) => ({ knxInterfaces: [], ...(onvif && { onvif }), rules: [{ name: "r", when, then: [] }] }) as unknown as Config;
    expect(() => validate(cfg({ type: "onvif", camera: "front", detect: "visitor", event: "end", source: "000", topic: "Visitor" }))).not.toThrow();
    expect(() => validate(cfg({ type: "onvif", camera: "back" }))).toThrow(/unknown onvif device "back"/);
    expect(() => validate(cfg({ type: "onvif", camera: "front", detect: "ghost" }))).toThrow(/detect must be one of/);
    expect(() => validate(cfg({ type: "onvif", camera: "front", event: "both" }))).toThrow(/start or end/);
    expect(() => validate(cfg({ type: "onvif", camera: "front" }, null))).toThrow(/needs the top-level "onvif"/);
    expect(() => validate(cfg({ type: "schedule", at: "07:00" }, { front: { host: "192.168.1.50:8000" } }))).toThrow(/port separately/);
    expect(() => validate(cfg({ type: "schedule", at: "07:00" }, { front: { host: "cam.local", port: 70000 } }))).toThrow(/port number/);
    expect(() => validate(cfg({ type: "schedule", at: "07:00" }, { front: { host: "cam.local", password: "x" } }))).toThrow(/password without user/);
    expect(() => validate(cfg({ type: "schedule", at: "07:00" }, { front: { host: "cam.local", path: "onvif" } }))).toThrow(/must start with \//);
    expect(() => validate(cfg({ type: "schedule", at: "07:00" }, {}))).toThrow(/at least one device/);
  });
});
