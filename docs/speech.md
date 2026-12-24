# Speech and sounds

## Speech (text to speech)

The `say` action speaks a text on speakers, so the house can talk to people: "The washing machine is done", "Someone is at
the front door", "The garage door has been open for 10 minutes".

```yaml
speech:
  baseUrl: http://192.168.1.5:8080          # this server as the speakers reach it: they fetch the audio there
  engine: { url: "http://localhost:5000", voice: en_US-joe-medium }   # Piper's HTTP server (see below)
  speakers:
    kitchen: { type: sonos, host: 192.168.1.60, volume: 35 }
    living:  { type: sonos, host: 192.168.1.61 }
    hall:    { type: mqtt, topic: speakers/hall/say }                  # gets the text, e.g. an ESPHome speaker

rules:
  - name: Washing machine done - say it in the kitchen
    when: { type: appliance, appliance: washer }
    then:
      - { action: say, speaker: kitchen, text: "The washing machine is done" }

  - name: Doorbell - everywhere, a bit louder
    when: { type: telegram, ga: 1/3/1, value: true }
    then:
      - { action: say, speaker: [kitchen, living, hall], text: "Someone is at the front door", volume: 50 }
```

### The speakers

| `type` | What happens | Needs |
| --- | --- | --- |
| `sonos` | The text becomes audio (the engine), this server serves it at `/tts/<random id>.wav`, and the speaker is told to play that URL over UPnP (port 1400). Afterwards the old volume comes back and a queue or radio station that was playing resumes where it was. Also plays [sounds](#sounds-the-sound-action). | `speech.baseUrl`; the speaker's IP; for `say`: `speech.engine` |
| `upnp` | Any other UPnP/DLNA media renderer (Denon/Marantz HEOS and many AV receivers, Kodi, Yamaha MusicCast, smart TVs, ...) with the same flow as `sonos`: `url` is the renderer's **device description** (e.g. `http://192.168.1.70:49152/description.xml`; the control URLs are read from it once). Volume and the previous source come back afterwards. Plays [sounds](#sounds-the-sound-action) too. A renderer that can't be reached or has no `AVTransport` service says so in the error. | `speech.baseUrl`; `url`; for `say`: `speech.engine` |
| `mqtt` | Publishes the text to `topic`. `payload` defaults to the text; set an object to send JSON. Placeholders: `{{text}}`, `{{volume}}`, `{{speaker}}`. `retain` optional. | the top-level `mqtt` |
| `http` | Sends the text to `url` (`method` POST, `headers`, `body` default `{ "text": "..." }`, `timeout` `10s`); same placeholders. Fits Home Assistant `tts.speak`, node-sonos-http-api (`/sayall/{{text}}`), anything with a REST call. | nothing else |

`mqtt` and `http` speakers hand the text to something that does the speaking, so they need no engine.

### The `say` action

| Field | |
| --- | --- |
| `speaker` | a name from `speech.speakers`, or a list (they speak at the same time) |
| `text` | up to 600 characters; `{{placeholders}}` work (`"Garage open for {{minutes}} minutes"`) |
| `volume` | 0-100; a Sonos returns to its old volume afterwards. Default: the speaker's `volume`, else unchanged |
| `voice` | for this announcement only: overrides `engine.voice` |

- **Order:** announcements on one speaker run one after another (the action waits until its text was spoken). More than
  5 waiting on one speaker are dropped with an error.
- **Failures:** if one speaker fails, the others still speak, and the action fails naming the speaker (the rule's
  trace and the log show it). For something that must reach people, add a `notify` as well.
- **Quiet hours:** a plain condition does it: `if: { between: ["08:00", "22:00"] }`, or a house-mode variable.
- **Dry run:** only logs `say kitchen at 35 %: "..."`. Nothing is synthesized or sent.
- **Sonos groups:** a speaker that is a group member (it plays another speaker's stream) is refused, because changing
  its source would take it out of the group. Use the group's coordinator (the speaker the group was started from).
- Metrics: `knx_actions_speeches_total{speaker,result}`, `knx_actions_speech_synth_total{result}` (a repeated text is `cached`).

- **UPnP renderers:** find the description URL in your router's device list, the renderer's web UI, or with a UPnP browser
  (it is the `LOCATION` of the device). The renderer must be able to fetch `speech.baseUrl`. Not every renderer restores what it
  played: a radio stream it can't resume stays stopped (set `resume: false` to leave it alone). Tested against a fake renderer, not
  on every brand: please report what yours answers. Snapcast, AirPlay and Chromecast aren't supported (they can't be told to play a URL
  without extra software on their side).

### Sounds: the `sound` action

A chime before an announcement, a doorbell, an alarm: the `sound` action plays a sound on **Sonos** and **UPnP** speakers, with the same
volume handling and "music comes back afterwards" as `say`. It needs no TTS engine, only a sonos speaker and `speech.baseUrl`.

```yaml
rules:
  - name: Doorbell - chime in the kitchen and living room
    when: { type: telegram, ga: 1/3/1, value: true }
    then:
      - { action: sound, speaker: [kitchen, living], sound: doorbell, volume: 50 }

  - name: Water leak - alarm in every room, then say it
    when: { type: telegram, ga: 8/0/3, value: true }
    then:
      - { action: sound, speaker: [kitchen, living, bedroom], sound: alarm, volume: 70 }
      - { action: say, speaker: [kitchen, living, bedroom], text: "Water leak in the basement", volume: 70 }
```

Exactly one of:

| Field | What is played |
| --- | --- |
| `sound` | a built-in sound, generated in code (no files, nothing to license): `chime` (a soft ding-dong), `doorbell` (louder, twice), `beep` (one short beep), `alarm` (two alternating tones, about 3 seconds), `success` (three rising notes). May be a `{{placeholder}}`, e.g. from a webhook |
| `file` | your own file: an absolute path to an `mp3`, `wav`, `flac`, `ogg`, `m4a` or `aac` file, up to 10 MB. This server serves it to the speaker, like the speech audio. In Docker the folder must be mounted: `./config:/config` is, so `/config/sounds/doorbell.mp3` works. **No placeholders in the path:** an incoming message must never pick which file is read |
| `url` | an `http(s)` URL the speaker fetches itself (a clip on your NAS). The speaker plays it to its end (at most 2 minutes), so no live radio streams |

Also `speaker` (a sonos speaker or a list) and `volume` (0-100; default the speaker's own). Only `sonos` and `upnp` speakers play sounds: MQTT and
HTTP speakers get text, so use `say` or an `mqtt` / `webhook` action for them.

- **One after another:** sounds and announcements to one speaker queue in order (a `sound` then a `say` is "chime, then the words").
  Each of them restores the music afterwards, so between the two it may flicker back for a moment; a sound with the words in one clip isn't possible yet.
- **Dry run:** only logs `sound kitchen, living: doorbell at 50 %`.
- Metrics: the same `knx_actions_speeches_total{speaker,result}` as `say`.

### The engine

`speech.engine` is needed by `say` on `sonos` speakers (`sound` doesn't need it). Two kinds:

| `type` | `url` | Fields |
| --- | --- | --- |
| `piper` (default) | the base URL of [Piper's HTTP server](https://github.com/OHF-Voice/piper1-gpl/blob/main/docs/API_HTTP.md) (`/synthesize` is added) | `voice` (a voice name; left out: the one the server was started with), `speaker` (multi-speaker voices), `speed` (1 = normal, 1.25 = faster) |
| `openai` | the full endpoint of an OpenAI-compatible server (`.../v1/audio/speech`), local or a cloud API | `model` (`tts-1`), `voice` (`alloy`), `format` (`mp3` default, or `wav`), `speed`, `apiKey` (`${TTS_API_KEY}`) |

Both take `timeout` (`30s`). Audio is cached: the same text and voice is made once while the clip is kept (10 minutes).

**A cloud engine sends your texts to that company.** Texts contain what happens in your house ("front door", names, who
is home). The default is a local Piper for that reason.

### Local engine: Piper in a container

[Piper](https://github.com/OHF-Voice/piper1-gpl) is a fast local neural voice that runs on a Raspberry Pi. The repository
has a `tts/` folder with a small Dockerfile that builds it from PyPI on your machine, and an optional compose service:

```sh
docker compose --profile tts up -d --build      # first start downloads the voice (about 60 MB) into ./tts-data
curl -X POST -H 'Content-Type: application/json' -d '{"text":"Hello"}' -o test.wav localhost:5000/synthesize
```

`PIPER_VOICE` in `compose.yaml` picks the voice (`en_US-joe-medium` by default, `de_DE-thorsten-medium` for German;
[all voices](https://github.com/OHF-Voice/piper1-gpl/blob/main/docs/VOICES.md)). The port is published on `127.0.0.1`
only, and knx-actions (host networking) reaches it at `http://localhost:5000`. With Kubernetes, run the same image as
its own deployment and use its service URL.

**Licenses:** Piper itself is GPL-3.0. It runs as a separate program that knx-actions only talks to over HTTP; nothing
of it is in the knx-actions image or chart, which stay MIT. **Voices have their own licenses**, and many popular
ones (the `lessac` family) limit use to research and non-commercial use. For a home that is usually fine, but read the
voice's `MODEL_CARD` and Piper's [voice licensing](https://github.com/OHF-Voice/piper1-gpl/blob/main/docs/LICENSING.md)
notes, especially if you use it in a business. The default voices above have a chain of CC0 recordings.

### How the Sonos gets the audio

The speaker downloads the clip from this server, so `baseUrl` must be an address the **speaker** can reach (the LAN IP of
the host and the `http.port`, `http://192.168.1.5:8080`), not `localhost`. The URL contains a random 32-character id, lives for
10 minutes and answers GET/HEAD only; nobody who wasn't told the URL can fetch a clip. Don't expose `/tts/` to the internet.
If a Sonos stays silent, open the URL from the log's error message in a browser on another device.
