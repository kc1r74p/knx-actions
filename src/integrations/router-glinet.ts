// GL.iNet routers, firmware 4.x: JSON-RPC at /rpc. Login is a challenge: `challenge` gives alg, salt, nonce (and
// `hash-method` since 4.8); the password is Unix-crypted with alg/salt, then hash-method(user:crypt:nonce) is sent
// to `login`, which returns the session id for `call` [sid, "clients", "get_list", {}]. Sessions expire when idle:
// an "access denied" logs in again once.

import { createHash } from "node:crypto";
import type { RouterConfig } from "../core/config";
import { baseUrl, httpError, json, type HttpIO, type RouterClient, type RouterSource } from "./routers";

const B64 = "./0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
const to64 = (v: number, n: number) => {
  let s = "";
  for (; n > 0; n--, v >>>= 6) s += B64[v & 63];
  return s;
};

/** MD5-crypt ($1$), as in FreeBSD/glibc. */
export function md5Crypt(password: string, salt: string): string {
  const pw = Buffer.from(password, "utf8");
  const s = Buffer.from(salt.slice(0, 8), "utf8");
  const md5 = () => createHash("md5");
  const alt = md5().update(pw).update(s).update(pw).digest();
  const ctx = md5().update(pw).update("$1$").update(s);
  for (let i = pw.length; i > 0; i -= 16) ctx.update(alt.subarray(0, Math.min(16, i)));
  for (let i = pw.length; i; i >>= 1) ctx.update(i & 1 ? Buffer.from([0]) : pw.subarray(0, 1));
  let f = ctx.digest();
  for (let i = 0; i < 1000; i++) {
    const c = md5().update(i & 1 ? pw : f);
    if (i % 3) c.update(s);
    if (i % 7) c.update(pw);
    f = c.update(i & 1 ? f : pw).digest();
  }
  let out = "";
  for (const [a, b, c] of [[0, 6, 12], [1, 7, 13], [2, 8, 14], [3, 9, 15], [4, 10, 5]] as const) out += to64((f[a]! << 16) | (f[b]! << 8) | f[c]!, 4);
  return `$1$${s.toString()}$${out}${to64(f[11]!, 2)}`;
}

/** SHA-256-crypt ($5$) / SHA-512-crypt ($6$), Drepper's spec, default 5000 rounds. */
export function shaCrypt(bits: 256 | 512, password: string, salt: string): string {
  const alg = bits === 256 ? "sha256" : "sha512";
  const len = bits / 8;
  const H = () => createHash(alg);
  const pw = Buffer.from(password, "utf8");
  const s = Buffer.from(salt.slice(0, 16), "utf8");
  const repeat = (d: Buffer, n: number) => {
    const out = Buffer.alloc(n);
    for (let i = 0; i < n; i += d.length) d.copy(out, i, 0, Math.min(d.length, n - i));
    return out;
  };
  const B = H().update(pw).update(s).update(pw).digest();
  const a = H().update(pw).update(s).update(repeat(B, pw.length));
  for (let i = pw.length; i > 0; i >>= 1) a.update(i & 1 ? B : pw);
  const A = a.digest();
  const dp = H();
  for (let i = 0; i < pw.length; i++) dp.update(pw);
  const P = repeat(dp.digest(), pw.length);
  const ds = H();
  for (let i = 0; i < 16 + A[0]!; i++) ds.update(s);
  const S = repeat(ds.digest(), s.length);
  let C = A;
  for (let i = 0; i < 5000; i++) {
    const h = H().update(i & 1 ? P : C);
    if (i % 3) h.update(S);
    if (i % 7) h.update(P);
    C = h.update(i & 1 ? C : P).digest();
  }
  // byte order of the encoding: groups of three, rotating
  let out = "";
  const n = len === 32 ? 10 : 21;
  for (let k = 0; k < n; k++) {
    const t = [k, k + n, k + 2 * n];
    const r = len === 32 ? (3 - (k % 3)) % 3 : k % 3; // sha256 rotates the other way round
    const [x, y, z] = [t[r]!, t[(r + 1) % 3]!, t[(r + 2) % 3]!];
    out += to64((C[x]! << 16) | (C[y]! << 8) | C[z]!, 4);
  }
  out += len === 32 ? to64((C[31]! << 8) | C[30]!, 3) : to64(C[63]!, 2);
  return `$${bits === 256 ? 5 : 6}$${s.toString()}$${out}`;
}

/** crypt(password, "$alg$salt$") for the alg numbers GL.iNet sends (1, 5, 6). */
export function unixCrypt(alg: number, password: string, salt: string): string {
  if (alg === 1) return md5Crypt(password, salt);
  if (alg === 5) return shaCrypt(256, password, salt);
  if (alg === 6) return shaCrypt(512, password, salt);
  throw new Error(`glinet: unknown password hash alg ${alg}`);
}

/** The login hash from a `challenge` result. */
export function glinetHash(user: string, password: string, ch: { alg: number; salt: string; nonce: string; "hash-method"?: string }): string {
  const method = (ch["hash-method"] ?? "md5").toLowerCase();
  if (method !== "md5" && method !== "sha256" && method !== "sha512") throw new Error(`glinet: unknown hash-method ${method}`);
  return createHash(method).update(`${user}:${unixCrypt(Number(ch.alg), password, ch.salt)}:${ch.nonce}`).digest("hex");
}

/** clients.get_list -> the online clients. */
export function parseGlinetClients(result: any): RouterClient[] {
  const list: any[] = Array.isArray(result?.clients) ? result.clients : [];
  return list
    .filter((c) => typeof c?.mac === "string" && c.online !== false)
    .map((c) => ({ mac: c.mac, ip: typeof c.ip === "string" && c.ip ? c.ip : undefined, name: typeof c.name === "string" && c.name ? c.name : undefined }));
}

class RpcError extends Error {
  constructor(
    message: string,
    readonly code?: number,
  ) {
    super(message);
  }
}

export function glinet(cfg: RouterConfig, io: HttpIO): RouterSource {
  const url = `${baseUrl(cfg.host, "https")}/rpc`;
  const user = cfg.user ?? "root";
  let sid: string | undefined;
  let id = 0;

  async function rpc(method: string, params: unknown): Promise<any> {
    const res = await io.request(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }) });
    if (res.status !== 200) throw httpError(res, `glinet ${method}`);
    const body = json(res, `glinet ${method}`);
    if (body?.error) throw new RpcError(`glinet ${method}: ${body.error.message ?? "error"} (${body.error.code})`, body.error.code);
    return body?.result;
  }

  async function login() {
    const ch = await rpc("challenge", { username: user });
    if (!ch?.salt || !ch?.nonce) throw new Error("glinet: challenge without salt/nonce (firmware 4.x needed)");
    const res = await rpc("login", { username: user, hash: glinetHash(user, cfg.password ?? "", ch) });
    if (typeof res?.sid !== "string") throw new Error("glinet: login returned no session");
    sid = res.sid;
  }

  return {
    async list() {
      for (let attempt = 0; ; attempt++) {
        if (!sid) await login();
        try {
          return parseGlinetClients(await rpc("call", [sid, "clients", "get_list", {}]));
        } catch (e) {
          sid = undefined; // expired session: -32000 access denied; anything else: a fresh login doesn't hurt
          if (attempt || !(e instanceof RpcError)) throw e;
        }
      }
    },
  };
}
