// YouTube: чат эфира читается так же, как его читает страница youtube.com — без ключа API.
// Это неофициальный способ: если YouTube изменит страницу, понадобится обновление плагина.
// Принимает ссылку на эфир (watch?v=…, youtu.be/…, /live/…), на канал (@имя, /channel/…) или id видео.
import { Backoff, type Connector, type Emit, type Log, type StreamEvent } from "./events";

const UA_HEADERS = { "accept-language": "ru-RU,ru;q=0.9,en;q=0.8" };

export function liveUrl(input: string): string {
  const s = input.trim();
  if (/^[\w-]{11}$/.test(s)) return `https://www.youtube.com/watch?v=${s}`;
  if (/^@[\w.-]+$/.test(s)) return `https://www.youtube.com/${s}/live`;
  const v = s.match(/(?:v=|youtu\.be\/|\/live\/|\/shorts\/)([\w-]{11})/);
  if (v) return `https://www.youtube.com/watch?v=${v[1]}`;
  const ch = s.match(/youtube\.com\/((?:@[\w.-]+)|(?:channel\/[\w-]+)|(?:c\/[\w.-]+))/);
  if (ch) return `https://www.youtube.com/${ch[1]}/live`;
  return `https://www.youtube.com/@${s.replace(/^@/, "")}/live`;
}

// Со страницы эфира: id видео, ключ innertube, версия клиента и продолжение чата
export function parseWatchPage(html: string) {
  const videoId = (html.match(/"videoId":"([\w-]{11})"/) || [])[1] || "";
  const apiKey = (html.match(/"INNERTUBE_API_KEY":"([^"]+)"/) || [])[1] || "";
  const clientVersion = (html.match(/"INNERTUBE_CONTEXT_CLIENT_VERSION":"([^"]+)"/) || [])[1] || "2.20240101.00.00";
  // чат «Все сообщения» (второе продолжение), иначе первое — «Самые интересные»
  const conts = [...html.matchAll(/"reloadContinuationData":\{"continuation":"([^"]+)"/g)].map((m) => m[1]);
  const continuation = conts[1] || conts[0] || "";
  const isLive = /"isLiveNow":true|"isLive":true/.test(html);
  return { videoId, apiKey, clientVersion, continuation, isLive };
}

type Runs = { runs?: { text?: string; emoji?: { shortcuts?: string[] } }[]; simpleText?: string };
const runsText = (r?: Runs) => (r?.simpleText ?? (r?.runs || []).map((x) => x.text ?? x.emoji?.shortcuts?.[0] ?? "").join("")).trim();

// «1 500,00 ₽», «$5.00», «€2» → число и валюта
export function parseAmount(s: string): { amount: number; currency: string } {
  const num = s.replace(/[^\d.,]/g, "").replace(/\s/g, "");
  const normalized = /,\d{2}$/.test(num) ? num.replace(/\./g, "").replace(",", ".") : num.replace(/,/g, "");
  const currency = s.replace(/[\d.,\s ]/g, "") || "";
  return { amount: Number(normalized) || 0, currency };
}

// Ответ get_live_chat → события и следующее продолжение
export function parseChatResponse(json: unknown, now = Date.now()) {
  const lc = (json as { continuationContents?: { liveChatContinuation?: Record<string, unknown> } })?.continuationContents?.liveChatContinuation;
  if (!lc) return { events: [] as StreamEvent[], continuation: "", timeoutMs: 5000, ended: true };
  const conts = (lc.continuations as Record<string, { continuation?: string; timeoutMs?: number }>[] | undefined) || [];
  const c = conts.map((x) => x.invalidationContinuationData || x.timedContinuationData || x.reloadContinuationData).find(Boolean) || {};
  const events: StreamEvent[] = [];
  for (const a of (lc.actions as Record<string, unknown>[] | undefined) || []) {
    const item = (a.addChatItemAction as { item?: Record<string, Record<string, unknown>> } | undefined)?.item;
    if (!item) continue;
    const [type, r] = Object.entries(item)[0] || [];
    if (!r) continue;
    const user = runsText(r.authorName as Runs).replace(/^@/, "");
    const text = runsText(r.message as Runs);
    if (type === "liveChatTextMessageRenderer") events.push({ platform: "youtube", kind: "message", user, text, at: now });
    else if (type === "liveChatPaidMessageRenderer" || type === "liveChatPaidStickerRenderer") {
      const { amount, currency } = parseAmount(runsText(r.purchaseAmountText as Runs));
      events.push({ platform: "youtube", kind: "donation", user, text, amount, currency, at: now });
    } else if (type === "liveChatMembershipItemRenderer") events.push({ platform: "youtube", kind: "sub", user, text, at: now });
    else if (type === "liveChatSponsorshipsGiftPurchaseAnnouncementRenderer") {
      const header = (r.header as { liveChatSponsorshipsHeaderRenderer?: { authorName?: Runs; primaryText?: Runs } })?.liveChatSponsorshipsHeaderRenderer;
      const count = Number((runsText(header?.primaryText).match(/\d+/) || ["1"])[0]);
      events.push({ platform: "youtube", kind: "gift", user: runsText(header?.authorName).replace(/^@/, "") || user, text: "", count, at: now });
    }
  }
  return { events, continuation: c.continuation || "", timeoutMs: Math.max(1000, Math.min(10_000, c.timeoutMs || 3000)), ended: !c.continuation };
}

export class YouTubeChat implements Connector {
  readonly platform = "youtube" as const;
  private state: "off" | "connecting" | "live" | "error" = "off";
  private detail = "";
  private stopped = true;
  private timer: NodeJS.Timeout | null = null;
  private backoff = new Backoff();
  private seenFirst = false;   // первый ответ — история чата до подключения, её не озвучиваем

  constructor(private input: string, private emit: Emit, private log: Log) {}

  start() {
    this.stopped = false;
    if (!this.input.trim()) { this.state = "error"; this.detail = "не задана ссылка на эфир или канал"; return; }
    this.state = "connecting"; this.detail = "ищу эфир…";
    void this.connect().catch((e) => this.retry((e as Error).message));
  }

  private retry(why: string) {
    if (this.stopped) return;
    this.state = /не идёт|не найден/.test(why) ? "error" : "connecting";
    const wait = this.backoff.next(() => { if (!this.stopped) this.start(); });
    this.detail = `${why}; повторю через ${Math.round(wait / 1000)} с`;
  }

  private async connect() {
    const res = await fetch(liveUrl(this.input), { headers: UA_HEADERS, signal: AbortSignal.timeout(20_000) });
    if (!res.ok) throw new Error(`YouTube ответил ${res.status}`);
    const page = parseWatchPage(await res.text());
    if (!page.videoId || !page.continuation) throw new Error(page.videoId ? "эфир сейчас не идёт (у видео нет чата)" : "эфир не найден");
    if (!page.apiKey) throw new Error("YouTube изменил страницу — нужен новый плагин");
    this.state = "live"; this.detail = `эфир ${page.videoId}`;
    this.backoff.reset();
    this.seenFirst = false;
    let cont = page.continuation;
    const poll = async () => {
      if (this.stopped) return;
      try {
        const r = await fetch(`https://www.youtube.com/youtubei/v1/live_chat/get_live_chat?key=${page.apiKey}&prettyPrint=false`, {
          method: "POST",
          headers: { ...UA_HEADERS, "content-type": "application/json" },
          body: JSON.stringify({ context: { client: { clientName: "WEB", clientVersion: page.clientVersion, hl: "ru" } }, continuation: cont }),
          signal: AbortSignal.timeout(20_000)
        });
        if (!r.ok) throw new Error(`чат YouTube ответил ${r.status}`);
        const out = parseChatResponse(await r.json());
        if (this.seenFirst) out.events.forEach((e) => this.emit(e));
        this.seenFirst = true;
        if (out.ended) { this.retry("эфир закончился"); return; }
        cont = out.continuation;
        this.timer = setTimeout(() => void poll(), out.timeoutMs);
        this.timer.unref?.();
      } catch (e) {
        this.log(`YouTube: ${(e as Error).message}`);
        this.retry((e as Error).message);
      }
    };
    await poll();
  }

  stop() {
    this.stopped = true;
    this.backoff.cancel();
    if (this.timer) clearTimeout(this.timer);
    this.state = "off"; this.detail = "";
  }

  status() { return { state: this.state, detail: this.detail }; }
}
