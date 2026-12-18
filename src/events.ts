// Общий вид события со всех площадок: плагину неважно, откуда пришёл донат или сообщение.
export type Platform = "twitch" | "youtube" | "vk" | "donationalerts";
export type EventKind =
  | "message"     // обычное сообщение чата
  | "donation"    // донат: DonationAlerts, суперчат YouTube, биты Twitch
  | "sub"         // подписка / спонсорство
  | "gift"        // подарочные подписки
  | "raid"        // рейд / хост
  | "follow";     // новый фолловер (где площадка его отдаёт)

export interface StreamEvent {
  platform: Platform;
  kind: EventKind;
  user: string;
  text: string;
  amount?: number;   // сумма доната в currency; для битов — количество битов
  currency?: string;
  count?: number;    // подарочных сабов, зрителей рейда
  at: number;
}

export interface Connector {
  readonly platform: Platform;
  start(): void;
  stop(): void;
  status(): { state: "off" | "connecting" | "live" | "error"; detail: string };
}

export type Emit = (e: StreamEvent) => void;
export type Log = (msg: string) => void;

// Переподключение с растущей паузой: 2, 4, 8 … 60 с; удачное подключение сбрасывает счёт
export class Backoff {
  private n = 0;
  private timer: NodeJS.Timeout | null = null;
  next(fn: () => void) {
    if (this.timer) clearTimeout(this.timer);
    const wait = Math.min(60_000, 2000 * 2 ** this.n++);
    this.timer = setTimeout(fn, wait);
    this.timer.unref?.();
    return wait;
  }
  reset() { this.n = 0; }
  cancel() { if (this.timer) clearTimeout(this.timer); this.timer = null; }
}
