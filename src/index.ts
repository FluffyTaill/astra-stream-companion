/**
 * Stream Companion — Astra на стриме: читает чаты Twitch, YouTube и VK Play Live и донаты
 * DonationAlerts; благодарит за донаты и подписки голосом и анимацией, отвечает зрителям,
 * которые к ней обращаются, и изредка сама поддерживает разговор в чате.
 *
 * Плагин — значение, экспортируемое из модуля; запускается, только когда файл — точка входа.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { plugin, s, tool, type PluginContext } from "astra-plugin-sdk";
import { banterPrompt, censor, cleanSettings, decide, newMemory, speechMs, SpeechQueue, type Action, type Settings } from "./brain";
import { DonationAlerts } from "./donationalerts";
import { speakable } from "./numbers";
import type { Connector, StreamEvent } from "./events";
import { TwitchChat } from "./twitch";
import { VkChat } from "./vk";
import { YouTubeChat } from "./youtube";

const ASTRA = path.join(process.env.APPDATA || "", "astra");
const DATA = process.env.SC_DATA || path.join(ASTRA, "stream-companion");
const SETTINGS = path.join(DATA, "settings.json");
const COMMANDS = path.join(ASTRA, "astra", "config", "commands.json");
const TRIGGER_PREFIX = "plugin__stream_companion__";

let settings = loadSettings();
function loadSettings(): Settings {
  try { return cleanSettings(JSON.parse(fs.readFileSync(SETTINGS, "utf8"))); } catch { return cleanSettings({}); }
}
function saveSettings() {
  fs.mkdirSync(DATA, { recursive: true });
  fs.writeFileSync(SETTINGS, JSON.stringify(settings, null, 2));
}

let ctxRef: PluginContext | null = null;
const warn = (m: string) => void ctxRef?.warn(`Stream Companion: ${m}`).catch(() => {});

// ── журнал (для страницы) ──
export interface LogEntry { at: number; platform: string; kind: string; user: string; text: string; did: string }
let journal: LogEntry[] = [];
function note(e: Pick<LogEntry, "platform" | "kind" | "user" | "text" | "did">) {
  journal = [...journal, { at: Date.now(), ...e }].slice(-150);
}
const counts = { messages: 0, donations: 0, events: 0, answers: 0 };

// ── очередь: Astra говорит по одной реплике ──
let chatDenied = false;

async function speakAction(a: Action): Promise<number> {
  const ctx = ctxRef;
  if (!ctx || settings.mute) return 0;
  if (a.state && settings.voice.avatar) await ctx.fireTrigger("sc_avatar", { state: a.state }).catch(() => {});
  if (a.kind === "say") {
    // цифры и суммы — словами: голос читает «150 ₽» криво. Перевод строки — отдельная фраза с паузой
    const parts = a.text.split("\n").map((x) => speakable(x)).filter(Boolean);
    for (let i = 0; i < parts.length; i++) {
      await ctx.fireTrigger("sc_say", { text: parts[i] }).catch((e) => warn(`голос: ${(e as Error).message}`));
      if (i < parts.length - 1) await new Promise((r) => setTimeout(r, speechMs(parts[i], settings.voice.speed) + 400));
    }
    return speechMs(parts[parts.length - 1] || "", settings.voice.speed);
  }
  // ответ ИИ Astra: она сама произносит ответ (voiceEnabled), мы ждём текст, чтобы знать, сколько ждать
  if (chatDenied || typeof ctx.sendChatMessage !== "function") return 0;
  let reply = "";
  try {
    // пустой conversationId — собственная ветка плагина в Astra, а не твой открытый чат
    for await (const c of ctx.sendChatMessage(a.prompt, { conversationId: "", voiceEnabled: true })) {
      if (c.error) throw new Error(String(c.error));
      if (c.text) reply += c.text;
      if (c.done) break;
    }
    counts.answers++;
  } catch (e) {
    const err = e as Error & { code?: number };
    if (err.code === 7) { chatDenied = true; warn("Astra не разрешила плагину писать в чат — выдай ему разрешение «Отправка сообщений в чат»"); }
    else warn(`ответ ИИ: ${err.message}`);
    return 0;
  }
  return speechMs(reply || "Ответ средней длины, примерно в две фразы.", settings.voice.speed);
}

const queue = new SpeechQueue(speakAction, () => settings.voice.maxQueue);
const memory = newMemory();

export function handle(e: StreamEvent) {
  if (e.kind === "message") counts.messages++; else if (e.kind === "donation") counts.donations++; else counts.events++;
  const { action, note: why } = decide(e, settings, memory);
  const did = settings.mute && action ? "тихий режим — промолчала"
    : action?.kind === "ai" ? "отвечает ИИ" : action?.kind === "say" ? `говорит: ${action.text}` : why;
  if (e.kind !== "message" || action || why) note({ platform: e.platform, kind: e.kind, user: censor(e.user, settings), text: censor(e.text, settings).slice(0, 200), did });
  if (action && !settings.mute) queue.push(action);
}

// ── соведущая: изредка сама подхватывает тему чата ──
let lastBanter = Date.now();
function banterTick() {
  if (!settings.banter.on || settings.mute || queue.size || queue.speaking) return;
  if (Date.now() - lastBanter < settings.banter.everyMin * 60_000) return;
  const fresh = memory.recent.filter((m) => Date.now() - m.at < settings.banter.everyMin * 60_000);
  if (fresh.length < 3) return;   // в чате тихо — не о чем говорить
  lastBanter = Date.now();
  queue.push({ kind: "ai", priority: 0, summary: "сама подхватывает тему чата", prompt: banterPrompt(fresh) });
  note({ platform: "astra", kind: "banter", user: "Astra", text: "", did: "сама подхватывает тему чата" });
}

// ── подключения ──
let connectors: Connector[] = [];
function restartConnectors() {
  connectors.forEach((c) => c.stop());
  connectors = [];
  const emit = (e: StreamEvent) => { try { handle(e); } catch (err) { warn((err as Error).message); } };
  if (settings.twitch.on) connectors.push(new TwitchChat(settings.twitch.channel, emit, warn));
  if (settings.youtube.on) connectors.push(new YouTubeChat(settings.youtube.url, emit, warn));
  if (settings.vk.on) connectors.push(new VkChat(settings.vk.channel, emit, warn));
  if (settings.da.on) connectors.push(new DonationAlerts(settings.da.link, emit, warn));
  connectors.forEach((c) => c.start());
}

// ── команды Astra, которые слушают триггеры плагина ──
const SPECS = [
  { trigger: "sc_say", name: "Стрим: сказать вслух",
    action: { text: "{text}", tts_pitch: 1, tts_speed: 0.85, type: "speak", use_settings_voice: true, voices: {} } },
  { trigger: "sc_avatar", name: "Стрим: реакция аватара",
    action: { mode: "state", state: "{state}", trigger: "", type: "companion_animation" } }
];

function readCommands(): unknown[] | null {
  try { const l = JSON.parse(fs.readFileSync(COMMANDS, "utf8").replace(/^﻿/, "")); return Array.isArray(l) ? l : null; } catch { return null; }
}

function commandsStatus(ctx?: PluginContext | null) {
  const list = (readCommands() || []) as { triggers?: { handler_id?: string }[] }[];
  const active = [...(ctx?.activeTriggers || [])];
  return Object.fromEntries(SPECS.map(({ trigger }) => [trigger, {
    inFile: list.some((c) => (c.triggers || []).some((t) => t.handler_id === TRIGGER_PREFIX + trigger)),
    listening: active.some((a) => a === trigger || a === TRIGGER_PREFIX + trigger)
  }]));
}

// Скорость речи хранится в самой команде Astra («Стрим: сказать вслух»), поэтому при её смене
// команда обновляется; Astra перечитывает команды при перезапуске
function speedOfSay(list: unknown[]) {
  for (const c of list as { triggers?: { handler_id?: string }[]; actions?: Record<string, unknown>[] }[]) {
    if ((c.triggers || []).some((t) => t.handler_id === TRIGGER_PREFIX + "sc_say")) {
      const a0 = (c.actions?.[0] || {}) as { tts_speed?: number; use_settings_voice?: boolean };
      // голос не из настроек Astra — считаем, что команду надо обновить (−1 никогда не совпадёт со скоростью)
      return a0.use_settings_voice === true ? Math.round((a0.tts_speed ?? 1) * 100) : -1;
    }
  }
  return null;
}

// скорость из настроек плагина; голос — тот, что выбран в Astra → Настройки → Голос
function setSayAction(action: Record<string, unknown>, speed: number) {
  action.tts_speed = Math.round(speed) / 100;
  action.use_settings_voice = true;
}

function createCommands(ctx: PluginContext) {
  const list = readCommands();
  if (!list) throw new Error(`не читается ${COMMANDS}`);
  const have = commandsStatus(ctx);
  const stamp = new Date().toISOString();
  let added = 0, updated = 0;
  // уже созданная команда «сказать»: только новая скорость
  for (const c of list as { triggers?: { handler_id?: string }[]; actions?: Record<string, unknown>[]; workflow?: { nodes?: Record<string, { data?: { action?: Record<string, unknown>; config?: Record<string, unknown> } }> }; updated_at?: string }[]) {
    if (!(c.triggers || []).some((t) => t.handler_id === TRIGGER_PREFIX + "sc_say")) continue;
    const a0 = c.actions?.[0] || {};
    if (Math.round(Number(a0.tts_speed ?? 1) * 100) === settings.voice.speed && a0.use_settings_voice === true) continue;
    for (const a of c.actions || []) setSayAction(a, settings.voice.speed);
    for (const n of Object.values(c.workflow?.nodes || {})) {
      if (n.data?.action) setSayAction(n.data.action, settings.voice.speed);
      if (n.data?.config && "tts_speed" in n.data.config) setSayAction(n.data.config, settings.voice.speed);
    }
    c.updated_at = stamp;
    updated++;
  }
  SPECS.forEach((spec, i) => {
    if (have[spec.trigger].inFile) return;
    if (spec.trigger === "sc_say") setSayAction(spec.action, settings.voice.speed);
    const handler = TRIGGER_PREFIX + spec.trigger;
    const t = Date.now() + i;
    const tn = `node_1_${t}`, an = `node_2_${t}`, edge = `xy-edge__${tn}-${an}`;
    list.push({
      actions: [spec.action], created_at: stamp, description: "Создано плагином Stream Companion", editor_mode: "graph",
      enabled: true, execution: {}, id: globalThis.crypto.randomUUID(), name: spec.name, priority: 4,
      slash_description: "", slash_enabled: false, tags: [],
      triggers: [{ config: {}, handler_id: handler, type: "dynamic" }], updated_at: stamp,
      workflow: {
        edge_order: [edge],
        edges: { [edge]: { id: edge, source_node: tn, source_port: "default", target_node: an, target_port: "default" } },
        nodes: {
          [tn]: { data: { config: {}, trigger_type: handler }, id: tn, label: "", node_type: "trigger", position_x: 0, position_y: 0 },
          [an]: { data: { action: spec.action, action_type: spec.action.type, config: spec.action, wait_for_completion: "false" },
            id: an, label: "", node_type: "action", position_x: 360, position_y: 0 }
        }
      }
    });
    added++;
  });
  if (added || updated) {
    if (!fs.existsSync(COMMANDS + ".before-stream-companion")) fs.copyFileSync(COMMANDS, COMMANDS + ".before-stream-companion");
    fs.writeFileSync(COMMANDS, JSON.stringify(list, null, 2));
  }
  return { added, updated };
}

// ── проверка без стрима: событие как с площадки ──
const TESTS: Record<string, StreamEvent> = {
  donation: { platform: "donationalerts", kind: "donation", user: "Тестовый зритель", text: "Привет, Астра! Как настроение?", amount: 150, currency: "RUB", at: 0 },
  bigDonation: { platform: "donationalerts", kind: "donation", user: "Щедрый зритель", text: "Танцуй!", amount: 1000, currency: "RUB", at: 0 },
  message: { platform: "twitch", kind: "message", user: "Тестовый зритель", text: "Астра, какая у тебя любимая игра?", at: 0 },
  sub: { platform: "twitch", kind: "sub", user: "Тестовый зритель", text: "", count: 1, at: 0 },
  raid: { platform: "twitch", kind: "raid", user: "Соседний стример", text: "", count: 42, at: 0 }
};

// ── плагин ──
const param = (p: unknown, k: string) => (p && typeof p === "object" ? (p as Record<string, unknown>)[k] : undefined);
const status = () => connectors.map((c) => ({ platform: c.platform, ...c.status() }));

export const app = plugin({
  id: "stream-companion",
  tools: {
    stream_status: tool({
      description: "Стрим: к каким площадкам подключена (Twitch, YouTube, VK Play Live, DonationAlerts), сколько сообщений и донатов было, что в очереди реплик. Stream connections and stats.",
      input: s.object({}),
      run: async () => JSON.stringify({ connections: status(), counts, queue: queue.size, mute: settings.mute })
    }),
    stream_chat_recent: tool({
      description: "Стрим: последние сообщения чата зрителей (без мата и ссылок). Используй, когда спрашивают «что пишут в чате», «о чём говорит чат». Recent stream chat messages.",
      input: s.object({ count: s.integer({ minimum: 1, maximum: 40 }).optional().describe("Сколько последних сообщений, по умолчанию 15") }),
      run: async ({ count }) => {
        const list = memory.recent.slice(-(count || 15)).map((m) => `[${m.platform}] ${m.user}: ${censor(m.text, settings)}`);
        return list.length ? list.join("\n") : "В чате пока тихо (или чаты не подключены).";
      }
    }),
    stream_mute: tool({
      description: "Стрим: тихий режим — Astra перестаёт озвучивать донаты, события и отвечать чату (on: true), или снова говорит (on: false). Mute or unmute stream reactions.",
      input: s.object({ on: s.boolean().describe("true — замолчать, false — снова говорить") }),
      run: async ({ on }) => {
        settings = cleanSettings({ ...settings, mute: on });
        saveSettings();
        if (on) queue.clear();
        return on ? "Тихий режим включён: на стриме молчу." : "Тихий режим выключен: снова реагирую на стрим.";
      }
    })
  },
  triggers: {
    sc_say: { label: "Стрим: Astra говорит ({text})", fields: [] },
    sc_avatar: { label: "Стрим: реакция аватара ({state})", fields: [] }
  },
  onStart: async (ctx) => {
    ctxRef = ctx;
    if (process.env.SC_NO_NET === "1") return;   // тесты в процессе: без сети
    restartConnectors();
    setInterval(banterTick, 30_000).unref?.();
  },
  onShutdown: () => { connectors.forEach((c) => c.stop()); queue.clear(); },
  ui: {
    contributions: [{
      id: "stream-companion", slot: "page.custom", label: "Стрим",
      iconSvg: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="6" width="13" height="12" rx="2"/><path d="M16 10l5-3v10l-5-3"/><circle cx="9.5" cy="12" r="2"/></svg>',
      url: "index.html", width: 0, height: 0, transparent: true
    }],
    onCall: {
      getState: async (_p: unknown, ctx: PluginContext) => ({
        settings, connections: status(), counts, queue: { size: queue.size, speaking: queue.speaking, dropped: queue.dropped, next: queue.peek().slice(0, 5).map((a) => (a.kind === "say" ? a.text : a.summary)) },
        journal: journal.slice(-60).reverse(), commands: commandsStatus(ctx), commandSpeed: speedOfSay(readCommands() || []), canAi: typeof ctx.sendChatMessage === "function" && !chatDenied
      }),
      saveSettings: async (p: unknown) => {
        const before = JSON.stringify([settings.twitch, settings.youtube, settings.vk, settings.da]);
        settings = cleanSettings({ ...settings, ...(p && typeof p === "object" ? p : {}) });
        saveSettings();
        if (settings.mute) queue.clear();
        if (before !== JSON.stringify([settings.twitch, settings.youtube, settings.vk, settings.da]) && process.env.SC_NO_NET !== "1") restartConnectors();
        return { settings };
      },
      reconnect: async () => { restartConnectors(); return { ok: true }; },
      skip: async () => { queue.skip(); return { ok: true }; },
      clearQueue: async () => { queue.clear(); return { ok: true }; },
      clearJournal: async () => { journal = []; return { ok: true }; },
      test: async (p: unknown) => {
        const t = TESTS[String(param(p, "kind") || "")];
        if (!t) throw new Error("нет такой проверки");
        // проверка не ждёт пауз между ответами чату
        if (t.kind === "message") { memory.lastAnswer = 0; memory.byUser.clear(); }
        handle({ ...t, at: Date.now() });
        return { ok: true };
      },
      createCommands: async (_p: unknown, ctx: PluginContext) => createCommands(ctx)
    }
  },
  healthCheck: () => ({ healthy: true, status: "ok" })
});

export { queue, memory, journal as _journal };
if (require.main === module) app.run();
