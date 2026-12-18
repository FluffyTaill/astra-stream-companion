// Twitch: чат читается анонимно (justinfanNNNN), без ключей — нужно только имя канала.
// Сообщения, подписки, подарочные сабы, рейды и биты приходят в IRC. Фолловы в IRC не видны.
import { Backoff, type Connector, type Emit, type Log, type StreamEvent } from "./events";

export function parseTags(raw: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const kv of raw.split(";")) {
    const i = kv.indexOf("=");
    const k = i < 0 ? kv : kv.slice(0, i);
    const v = i < 0 ? "" : kv.slice(i + 1);
    out[k] = v.replace(/\\s/g, " ").replace(/\\:/g, ";").replace(/\\\\/g, "\\").replace(/\\r/g, "").replace(/\\n/g, "");
  }
  return out;
}

// Одна строка IRC → событие или null
export function parseLine(line: string, now = Date.now()): StreamEvent | null {
  const m = line.match(/^(?:@(\S+) )?:(\S+?)(?:!\S+)? (PRIVMSG|USERNOTICE) #\S+(?: :(.*))?$/);
  if (!m) return null;
  const tags = parseTags(m[1] || "");
  const user = tags["display-name"] || tags.login || m[2].split("!")[0];
  const text = m[4] || "";
  if (m[3] === "PRIVMSG") {
    const bits = Number(tags.bits || 0);
    if (bits > 0) return { platform: "twitch", kind: "donation", user, text: text.replace(/\b\w+\d+\b/g, "").replace(/\s+/g, " ").trim(), amount: bits, currency: "bits", at: now };
    return { platform: "twitch", kind: "message", user, text, at: now };
  }
  const id = tags["msg-id"] || "";
  if (id === "sub" || id === "resub") return { platform: "twitch", kind: "sub", user, text, count: Number(tags["msg-param-cumulative-months"] || 1), at: now };
  if (id === "subgift" || id === "anonsubgift") return { platform: "twitch", kind: "gift", user, text: tags["msg-param-recipient-display-name"] || "", count: 1, at: now };
  if (id === "submysterygift") return { platform: "twitch", kind: "gift", user, text: "", count: Number(tags["msg-param-mass-gift-count"] || 1), at: now };
  if (id === "raid") return { platform: "twitch", kind: "raid", user: tags["msg-param-displayName"] || user, text: "", count: Number(tags["msg-param-viewerCount"] || 0), at: now };
  return null;
}

export class TwitchChat implements Connector {
  readonly platform = "twitch" as const;
  private ws: WebSocket | null = null;
  private state: "off" | "connecting" | "live" | "error" = "off";
  private detail = "";
  private stopped = true;
  private backoff = new Backoff();
  private submysteryUntil = 0;   // подарочные сабы приходят пачкой: одна общая реплика вместо десяти

  constructor(private channel: string, private emit: Emit, private log: Log) {}

  start() {
    this.stopped = false;
    const ch = this.channel.trim().toLowerCase().replace(/^.*twitch\.tv\//, "").replace(/[^a-z0-9_]/g, "");
    if (!ch) { this.state = "error"; this.detail = "не задано имя канала"; return; }
    this.state = "connecting"; this.detail = `#${ch}`;
    const ws = new WebSocket("wss://irc-ws.chat.twitch.tv:443");
    this.ws = ws;
    ws.onopen = () => {
      ws.send("CAP REQ :twitch.tv/tags twitch.tv/commands");
      ws.send("PASS SCHMOOPIIE");
      ws.send(`NICK justinfan${Math.floor(10000 + Math.random() * 80000)}`);
      ws.send(`JOIN #${ch}`);
    };
    ws.onmessage = (e) => {
      for (const line of String(e.data).split("\r\n")) {
        if (!line) continue;
        if (line.startsWith("PING")) { ws.send("PONG :tmi.twitch.tv"); continue; }
        if (/ JOIN #/.test(line) && !this.isLive()) { this.state = "live"; this.detail = `#${ch}`; this.backoff.reset(); continue; }
        if (/ NOTICE \* :Login unsuccessful| NOTICE #\S+ :.*(banned|suspended)/i.test(line)) { this.state = "error"; this.detail = line.split(" :").pop() || "ошибка Twitch"; }
        const ev = parseLine(line);
        if (!ev) continue;
        if (ev.kind === "gift" && ev.count && ev.count > 1) this.submysteryUntil = Date.now() + 15_000;
        else if (ev.kind === "gift" && Date.now() < this.submysteryUntil) continue;
        this.emit(ev);
      }
    };
    ws.onerror = () => { this.detail = "нет связи с Twitch"; };
    ws.onclose = () => {
      this.ws = null;
      if (this.stopped) { this.state = "off"; return; }
      this.state = "connecting";
      const wait = this.backoff.next(() => { if (!this.stopped) this.start(); });
      this.detail = `переподключение через ${Math.round(wait / 1000)} с`;
    };
  }

  private isLive() { return this.state === "live"; }

  stop() {
    this.stopped = true;
    this.backoff.cancel();
    try { this.ws?.close(); } catch { /* уже закрыт */ }
    this.ws = null;
    this.state = "off"; this.detail = "";
  }

  status() { return { state: this.state, detail: this.detail }; }
}
