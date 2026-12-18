// DonationAlerts: подключение по ссылке виджета оповещений (как у OBS) — регистрировать приложение
// не нужно. Неофициальный вход socket.io, которым пользуется сам виджет. Ссылка: Панель
// DonationAlerts → Оповещения → «Ссылка для OBS» (…/widget/alerts?group_id=1&token=…).
import { Backoff, type Connector, type Emit, type Log, type StreamEvent } from "./events";

export function widgetToken(input: string): string {
  const s = input.trim();
  const m = s.match(/[?&]token=([\w-]+)/);
  if (m) return m[1];
  return /^[\w-]{10,}$/.test(s) ? s : "";
}

// Событие socket.io v2 «42["donation", "<json>"]» → донат
export function parseFrame(frame: string, now = Date.now()): StreamEvent | null {
  if (!frame.startsWith("42")) return null;
  let arr: unknown[];
  try { arr = JSON.parse(frame.slice(2)); } catch { return null; }
  if (arr[0] !== "donation") return null;
  let d: Record<string, unknown>;
  try { d = typeof arr[1] === "string" ? JSON.parse(arr[1]) : (arr[1] as Record<string, unknown>); } catch { return null; }
  // alert_type: 1 — донат; остальное (подписки Twitch через DA и т.п.) плагин получает с самой площадки
  if (d.alert_type !== undefined && String(d.alert_type) !== "1") return null;
  return {
    platform: "donationalerts", kind: "donation",
    user: String(d.username || d.name || "Аноним"),
    text: String(d.message || ""),
    amount: Number(d.amount) || 0, currency: String(d.currency || "RUB"),
    at: now
  };
}

export class DonationAlerts implements Connector {
  readonly platform = "donationalerts" as const;
  private ws: WebSocket | null = null;
  private state: "off" | "connecting" | "live" | "error" = "off";
  private detail = "";
  private stopped = true;
  private backoff = new Backoff();
  private ping: NodeJS.Timeout | null = null;

  constructor(private input: string, private emit: Emit, private log: Log) {}

  start() {
    this.stopped = false;
    const token = widgetToken(this.input);
    if (!token) { this.state = "error"; this.detail = "вставь ссылку виджета оповещений DonationAlerts"; return; }
    this.state = "connecting"; this.detail = "подключаюсь…";
    const ws = new WebSocket("wss://socket.donationalerts.ru/socket.io/?EIO=3&transport=websocket");
    this.ws = ws;
    ws.onmessage = (e) => {
      const f = String(e.data);
      if (f.startsWith("0")) {
        // открыто: интервал пинга из ответа сервера
        let interval = 25_000;
        try { interval = JSON.parse(f.slice(1)).pingInterval || interval; } catch { /* по умолчанию */ }
        if (this.ping) clearInterval(this.ping);
        this.ping = setInterval(() => { try { ws.send("2"); } catch { /* закрыт */ } }, interval);
        this.ping.unref?.();
        return;
      }
      if (f === "40") {
        ws.send(`42${JSON.stringify(["add-user", { token, type: "alert_widget" }])}`);
        this.state = "live"; this.detail = "жду донаты"; this.backoff.reset();
        return;
      }
      const ev = parseFrame(f);
      if (ev) this.emit(ev);
    };
    ws.onerror = () => { this.detail = "нет связи с DonationAlerts"; };
    ws.onclose = () => {
      this.ws = null;
      if (this.ping) clearInterval(this.ping);
      if (this.stopped) { this.state = "off"; return; }
      this.state = "connecting";
      const wait = this.backoff.next(() => { if (!this.stopped) this.start(); });
      this.detail = `переподключение через ${Math.round(wait / 1000)} с`;
    };
  }

  stop() {
    this.stopped = true;
    this.backoff.cancel();
    if (this.ping) clearInterval(this.ping);
    try { this.ws?.close(); } catch { /* уже закрыт */ }
    this.ws = null;
    this.state = "off"; this.detail = "";
  }

  status() { return { state: this.state, detail: this.detail }; }
}
