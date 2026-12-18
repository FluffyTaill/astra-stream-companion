// VK Play Live (теперь «VK Видео Live»): чат читается через тот же открытый вход (Centrifugo),
// что и сайт для гостей, — без входа в аккаунт. Неофициально: если VK его поменяет, понадобится
// обновление. Принимает имя канала или ссылку live.vkvideo.ru/имя (и старую vkplay.live/имя).
import { Backoff, type Connector, type Emit, type Log, type StreamEvent } from "./events";

const HOSTS = [
  { api: "https://api.live.vkvideo.ru", ws: "wss://pubsub.live.vkvideo.ru/connection/websocket?cf_protocol_version=v2", origin: "https://live.vkvideo.ru" },
  { api: "https://api.vkplay.live", ws: "wss://pubsub.vkplay.live/connection/websocket?cf_protocol_version=v2", origin: "https://vkplay.live" }
];

export function blogName(input: string) {
  // со схемой или без: https://live.vkvideo.ru/имя, vkplay.live/имя, просто имя
  return input.trim().replace(/^(?:https?:\/\/)?(?:www\.)?(?:live\.vkvideo\.ru|vkplay\.live|vkvideo\.ru)\//i, "").replace(/^@/, "").split(/[/?#]/)[0];
}

// Блоки сообщения → текст. Текст лежит JSON-строкой ["слово", "unstyled", []], упоминания и
// смайлы — отдельными блоками
type Block = { type?: string; content?: string; displayName?: string; name?: string; text?: string };
export function blocksText(blocks: Block[] | undefined): string {
  return (blocks || []).map((b) => {
    if (b.type === "text" || b.type === "link") {
      try { const v = JSON.parse(b.content || ""); return Array.isArray(v) ? String(v[0] ?? "") : String(v); }
      catch { return b.content || b.text || ""; }
    }
    if (b.type === "mention") return b.displayName ? `@${b.displayName}` : "";
    if (b.type === "smile") return b.name ? `:${b.name}:` : "";
    return "";
  }).join("").replace(/\s+/g, " ").trim();
}

// Одно сообщение Centrifugo → событие или null
export function parsePush(msg: unknown, now = Date.now()): StreamEvent | null {
  const m = msg as { result?: { data?: { data?: { type?: string; data?: Record<string, unknown> } } }; push?: { pub?: { data?: { type?: string; data?: Record<string, unknown> } } } };
  const inner = m.result?.data?.data || m.push?.pub?.data;
  if (!inner || !inner.data) return null;
  const d = inner.data as { author?: { displayName?: string; nick?: string }; data?: Block[]; user?: { displayName?: string }; amount?: number; count?: number };
  const user = d.author?.displayName || d.author?.nick || d.user?.displayName || "";
  switch (inner.type) {
    case "message": return { platform: "vk", kind: "message", user, text: blocksText(d.data), at: now };
    case "channel_subscription": case "subscription": return { platform: "vk", kind: "sub", user, text: "", at: now };
    case "follow": case "channel_follow": return { platform: "vk", kind: "follow", user, text: "", at: now };
    case "raid": return { platform: "vk", kind: "raid", user, text: "", count: Number(d.count || 0), at: now };
    default: return null;
  }
}

export class VkChat implements Connector {
  readonly platform = "vk" as const;
  private ws: WebSocket | null = null;
  private state: "off" | "connecting" | "live" | "error" = "off";
  private detail = "";
  private stopped = true;
  private backoff = new Backoff();
  private host = 0;

  constructor(private input: string, private emit: Emit, private log: Log) {}

  start() {
    this.stopped = false;
    const name = blogName(this.input);
    if (!name) { this.state = "error"; this.detail = "не задано имя канала"; return; }
    this.state = "connecting"; this.detail = name;
    void this.connect(name).catch((e) => this.retry((e as Error).message));
  }

  private retry(why: string) {
    if (this.stopped) return;
    this.state = /не найден/.test(why) ? "error" : "connecting";
    const wait = this.backoff.next(() => { if (!this.stopped) this.start(); });
    this.detail = `${why}; повторю через ${Math.round(wait / 1000)} с`;
  }

  private async channelOf(h: (typeof HOSTS)[number], name: string) {
    const get = async (p: string) => {
      const r = await fetch(`${h.api}${p}`, { headers: { origin: h.origin }, signal: AbortSignal.timeout(15_000) });
      if (r.status === 404) throw new Error(`канал «${name}» не найден`);
      if (!r.ok) throw new Error(`VK ответил ${r.status}`);
      return r.json() as Promise<Record<string, unknown>>;
    };
    const stream = await get(`/v1/blog/${encodeURIComponent(name)}/public_video_stream`).catch(() => null);
    const blog = stream ? null : await get(`/v1/blog/${encodeURIComponent(name)}`);
    const src = (stream || blog || {}) as Record<string, unknown>;
    const ch = String(src.wsChatChannel || src.publicWebSocketChannel || "");
    if (ch) return ch;
    const id = (src.blog as { owner?: { id?: number } } | undefined)?.owner?.id ?? (src.owner as { id?: number } | undefined)?.id;
    if (id) return `public-chat:${id}`;
    throw new Error("VK изменил ответ — нужен новый плагин");
  }

  private async connect(name: string) {
    let lastErr: Error | null = null;
    for (let i = 0; i < HOSTS.length; i++) {
      const h = HOSTS[(this.host + i) % HOSTS.length];
      try {
        const channel = await this.channelOf(h, name);
        const tok = await fetch(`${h.api}/v1/ws/connect`, { headers: { origin: h.origin }, signal: AbortSignal.timeout(15_000) }).then((r) => r.json()) as { token?: string };
        if (!tok.token) throw new Error("VK не выдал доступ к чату");
        this.host = (this.host + i) % HOSTS.length;
        this.open(h, channel, tok.token, name);
        return;
      } catch (e) {
        lastErr = e as Error;
        if (/не найден/.test(lastErr.message)) break;
      }
    }
    throw lastErr || new Error("нет связи с VK");
  }

  private open(h: (typeof HOSTS)[number], channel: string, token: string, name: string) {
    // undici-WebSocket в Node принимает заголовки вторым аргументом; сайт VK проверяет Origin
    const ws = new (WebSocket as unknown as new (u: string, o: unknown) => WebSocket)(h.ws, { headers: { origin: h.origin } });
    this.ws = ws;
    let id = 0;
    ws.onopen = () => {
      ws.send(JSON.stringify({ params: { token, name: "js" }, id: ++id }));
      ws.send(JSON.stringify({ method: 1, params: { channel }, id: ++id }));
    };
    ws.onmessage = (e) => {
      for (const part of String(e.data).split("\n")) {
        if (!part.trim()) continue;
        if (part.trim() === "{}") { ws.send("{}"); continue; }   // пинг Centrifugo
        let msg: Record<string, unknown>;
        try { msg = JSON.parse(part); } catch { continue; }
        if ((msg as { id?: number }).id === 2) {
          if ((msg as { error?: unknown }).error) { this.state = "error"; this.detail = "VK не пустил в чат"; continue; }
          this.state = "live"; this.detail = name; this.backoff.reset();
        }
        const ev = parsePush(msg);
        if (ev) this.emit(ev);
      }
    };
    ws.onerror = () => { this.detail = "нет связи с VK"; };
    ws.onclose = () => {
      this.ws = null;
      if (this.stopped) { this.state = "off"; return; }
      this.retry("связь с VK прервалась");
    };
  }

  stop() {
    this.stopped = true;
    this.backoff.cancel();
    try { this.ws?.close(); } catch { /* уже закрыт */ }
    this.ws = null;
    this.state = "off"; this.detail = "";
  }

  status() { return { state: this.state, detail: this.detail }; }
}
