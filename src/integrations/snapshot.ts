// Camera snapshots for push messages and mail: the top-level `snapshots` name a URL that answers with a picture (Frigate's
// latest.jpg or event snapshot, an ONVIF/IP camera's snapshot URL, go2rtc, a doorbell's JPEG), and `attach: <name>` on a notify
// or email action sends it along. Fetched when the message is sent, never stored. A failing camera never stops the message.

import { parseDuration, type SnapshotConfig } from "../core/config";

export interface SnapshotImage {
  bytes: Uint8Array;
  mime: string;
  name: string; // file name for the attachment
}

export const MAX_SNAPSHOT_BYTES = 5 * 1024 * 1024; // Pushover's own limit; Telegram and ntfy take more
const EXT: Record<string, string> = { "image/jpeg": "jpg", "image/png": "png", "image/gif": "gif", "image/webp": "webp" };

/** GET the picture. Throws a short reason (no URL with its token: it may carry one). */
export async function fetchSnapshot(def: SnapshotConfig, url: string, fetchFn: typeof fetch = fetch): Promise<SnapshotImage> {
  if (!/^https?:\/\//i.test(url)) throw new Error("the snapshot url must start with http:// or https://");
  const host = (() => {
    try {
      return new URL(url).host;
    } catch {
      throw new Error("the snapshot url is not a valid URL");
    }
  })();
  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(def.headers ?? {})) headers[k.toLowerCase()] = v;
  let res: Response;
  try {
    res = await fetchFn(url, { headers, signal: AbortSignal.timeout(parseDuration(def.timeout ?? "10s")!) });
  } catch (e) {
    throw new Error(`${host}: ${(e as Error).name === "TimeoutError" ? "no answer (timeout)" : (e as Error).message}`);
  }
  if (!res.ok) throw new Error(`${host} -> HTTP ${res.status}`);
  const mime = (res.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
  if (!EXT[mime]) throw new Error(`${host} answered ${mime || "no content type"}, not a jpeg, png, gif or webp picture`);
  const declared = Number(res.headers.get("content-length") ?? 0);
  if (declared > MAX_SNAPSHOT_BYTES) throw new Error(`${host}: the picture is ${Math.round(declared / 1024)} KB, the limit is ${MAX_SNAPSHOT_BYTES / 1024 / 1024} MB`);
  const bytes = new Uint8Array(await res.arrayBuffer());
  if (!bytes.length) throw new Error(`${host} sent an empty picture`);
  if (bytes.length > MAX_SNAPSHOT_BYTES) throw new Error(`${host}: the picture is ${Math.round(bytes.length / 1024)} KB, the limit is ${MAX_SNAPSHOT_BYTES / 1024 / 1024} MB`);
  return { bytes, mime, name: `snapshot.${EXT[mime]}` };
}
