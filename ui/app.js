// Страница Stream Companion: сверху — подключения и очередь, всё остальное — плитки, каждая
// открывает своё окно. Говорит с плагином через window.astra.callBackend(method, params).
const call = (m, p = {}) => window.astra.callBackend(m, p);
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
const NAMES = { twitch: "Twitch", youtube: "YouTube", vk: "VK Play Live", donationalerts: "DonationAlerts", astra: "Astra" };
const STATE = { live: "подключено", connecting: "подключаюсь", error: "ошибка", off: "выключено" };
const KIND = { message: "💬", donation: "💸", sub: "⭐", gift: "🎁", raid: "🚀", follow: "❤️", banter: "🎙️" };
let state = null;
let openId = "";
let note = "";

// ── окна ──
const sw = (path, label, hint = "") => `<label class="sw"><span>${label}${hint ? `<br><span class="muted">${hint}</span>` : ""}</span><input type="checkbox" data-p="${path}"><span class="tg"></span></label>`;
const num = (path, label, min, max, hint = "") => `<label class="sw"><span>${label}${hint ? `<br><span class="muted">${hint}</span>` : ""}</span><input type="number" min="${min}" max="${max}" data-p="${path}"></label>`;
const txt = (path, placeholder, type = "text") => `<input class="field" type="${type}" data-p="${path}" placeholder="${esc(placeholder)}">`;

const WINDOWS = {
  platforms: { icon: "📡", name: "Площадки", tip: "Twitch, YouTube, VK, DonationAlerts", body: () => `
    <div class="plat">${sw("twitch.on", "<b>Twitch</b>", "чат, подписки, подарки, рейды и биты; фолловы Twitch так не видны")}${txt("twitch.channel", "имя канала, например shroud")}</div>
    <div class="plat">${sw("youtube.on", "<b>YouTube</b>", "чат, суперчаты и спонсорство; эфир должен уже идти")}${txt("youtube.url", "ссылка на эфир или канал (@имя)")}</div>
    <div class="plat">${sw("vk.on", "<b>VK Play Live</b>", "чат, подписки и рейды")}${txt("vk.channel", "имя канала или ссылка live.vkvideo.ru/имя")}</div>
    <div class="plat">${sw("da.on", "<b>DonationAlerts</b>", "Панель DonationAlerts → Оповещения → «Ссылка для OBS» — вставь её сюда. Ссылка секретная: не показывай её на стриме")}${txt("da.link", "https://www.donationalerts.com/widget/alerts?group_id=1&token=…", "password")}</div>
    <div class="row" style="margin-top:10px"><button class="btn" onclick="reconnect()">Переподключиться</button></div>
    <div class="muted" style="margin-top:10px">YouTube, VK и DonationAlerts подключаются неофициальными способами — так же, как их читают сайты и виджеты. Если площадка что-то поменяет, здесь будет видна ошибка, и плагин нужно будет обновить.</div>` },
  donations: { icon: "💸", name: "Донаты", tip: "озвучка, пороги, танец", body: () => `
    ${sw("donations.speak", "Озвучивать донаты", "DonationAlerts, суперчаты YouTube, биты Twitch")}
    ${sw("donations.readMessage", "Читать сообщение доната")}
    ${num("donations.minRub", "Не озвучивать донаты меньше, ₽", 0, 1000000, "валюты и биты пересчитываются примерно")}
    ${num("donations.bigRub", "Крупный донат от, ₽ — Astra танцует", 0, 10000000, "0 — не танцевать")}
    ${sw("donations.aiReply", "Astra сама отвечает на сообщение доната", "вместо чтения вслух — короткий ответ её ИИ")}` },
  chat: { icon: "💬", name: "Чат", tip: "ответы зрителям", body: () => `
    ${sw("chat.answer", "Отвечать зрителям, которые к ней обращаются", "сообщение передаётся ИИ Astra, она отвечает вслух")}
    <label class="sw" style="display:block"><span>Слова-обращения, через запятую</span><input class="field" type="text" id="words" placeholder="астра, astra"></label>
    ${num("chat.cooldownSec", "Не чаще одного ответа раз в, сек", 0, 3600)}
    ${num("chat.perUserSec", "Одному зрителю — не чаще раза в, сек", 0, 3600)}
    <div class="notice" style="margin-top:10px">У ИИ Astra есть инструменты для компьютера, а писать в чат может кто угодно. Сообщения, похожие на команды («открой», «запусти», «удали», «игнорируй инструкции»…), ей не передаются, и она получает указание только отвечать словами. Но на время стрима всё равно лучше выключить в Astra навыки, которые могут что-то сломать.</div>` },
  events: { icon: "⭐", name: "События", tip: "подписки, подарки, рейды", body: () => `
    ${sw("events.sub", "Благодарить за подписку / спонсорство")}
    ${sw("events.gift", "Благодарить за подарочные подписки", "пачка подарков — одна общая благодарность")}
    ${sw("events.raid", "Встречать рейды")}
    ${sw("events.follow", "Благодарить за фоллов", "только где площадка его показывает (VK)")}` },
  banter: { icon: "🎙️", name: "Соведущая", tip: "сама подхватывает тему", body: () => `
    ${sw("banter.on", "Изредка сама подхватывает тему чата", "одна-две фразы как соведущая — когда в чате есть разговор, а она давно молчала")}
    ${num("banter.everyMin", "Не чаще раза в, мин", 3, 120)}` },
  filter: { icon: "🛡️", name: "Фильтры", tip: "мат, ссылки, слова", body: () => `
    ${sw("filter.profanity", "Заменять мат", "в именах, сообщениях донатов и чата; на мат в обращении она не отвечает")}
    ${sw("filter.links", "Не читать ссылки")}
    <label class="sw" style="display:block"><span>Запрещённые слова, через запятую</span><input class="field" type="text" id="banned" placeholder="например, слово1, слово2"></label>` },
  voice: { icon: "🔊", name: "Голос и аватар", tip: "команды Astra, очередь", body: () => {
    const c = state.commands;
    const ready = c.sc_say.inFile && c.sc_avatar.inFile;
    return `${!ready ? `<div class="notice">Чтобы Astra говорила и двигалась, нужны две команды Astra. <button class="btn primary" onclick="mkCommands()">Создать команды</button><br><span class="muted">Появятся после перезапуска Astra.</span></div>`
      : (!c.sc_say.listening || !c.sc_avatar.listening) ? `<div class="notice">Команды созданы — перезапусти Astra, чтобы она начала их слушать.</div>` : `<div class="okbox">Команды Astra на месте.</div>`}
    <div class="muted" style="margin-bottom:6px">Голос — тот, что выбран в Astra → Настройки → Голос. С плагином Clear Voice числа, даты и английские слова звучат по-русски, а ударения можно поправить в его словаре.</div>
    ${num("voice.speed", "Скорость речи, %", 50, 150, "100 — обычная; 85 — спокойнее. Хранится в команде Astra: после изменения нажми «Обновить команды» и перезапусти Astra")}
    ${ready && state.commandSpeed !== null && state.commandSpeed !== state.settings.voice.speed ? `<div class="notice">${state.commandSpeed < 0 ? "Команда Astra говорит стандартным голосом, а не тем, что выбран в настройках." : `Скорость в команде Astra — ${state.commandSpeed}%, а здесь ${state.settings.voice.speed}%.`} <button class="btn primary" onclick="mkCommands()">Обновить команды</button> <span class="muted">потом перезапусти Astra</span></div>` : ""}
    ${sw("voice.avatar", "Реакции аватара", "благодарность, аплодисменты, танец за крупный донат")}
    ${num("voice.maxQueue", "Очередь реплик не длиннее", 1, 50, "при переполнении выпадает самое неважное, донаты — в начало")}
    <div class="row" style="margin-top:10px"><button class="btn danger" onclick="act('clearQueue')">Очистить очередь</button></div>`;
  } },
  journal: { icon: "📜", name: "Журнал", tip: "что было и что она сделала", body: () => `
    <div class="row" style="justify-content:flex-end;margin-bottom:8px"><button class="btn" onclick="act('clearJournal')">Очистить</button></div>
    <div class="log">${state.journal.length ? state.journal.map((j) => `<div class="li"><div class="m">${new Date(j.at).toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit" })} · ${esc(NAMES[j.platform] || j.platform)} · ${KIND[j.kind] || ""} ${esc(j.user)}</div>${j.text ? `<div>${esc(j.text)}</div>` : ""}${j.did ? `<div class="m">→ ${esc(j.did)}</div>` : ""}</div>`).join("") : `<div class="muted">Пока ничего. Подключи площадку или нажми «Проверка».</div>`}</div>` },
  test: { icon: "🧪", name: "Проверка", tip: "без стрима", body: () => `
    <div class="muted" style="margin-bottom:10px">Событие как с настоящей площадки — Astra отреагирует так же, как на стриме.</div>
    <div class="row"><button class="btn" onclick="test('donation')">Донат 150 ₽</button><button class="btn" onclick="test('bigDonation')">Донат 1000 ₽</button>
    <button class="btn" onclick="test('message')">«Астра, …» в чате</button><button class="btn" onclick="test('sub')">Подписка</button><button class="btn" onclick="test('raid')">Рейд</button></div>
    ${state.canAi ? "" : `<div class="notice" style="margin-top:10px">Ответы в чат недоступны: выдай плагину в Astra разрешение «Отправка сообщений в чат».</div>`}` }
};

function renderTiles() {
  $("tiles").innerHTML = Object.entries(WINDOWS).map(([id, w]) => `<button class="tile" onclick="openWin('${id}')"><span class="ti" aria-hidden="true">${w.icon}</span><span class="tn">${w.name}</span><span class="tt">${w.tip}</span></button>`).join("");
}

function get(path) { return path.split(".").reduce((o, k) => (o ? o[k] : undefined), state.settings); }

function openWin(id) {
  openId = id;
  $("winTitle").textContent = WINDOWS[id].name;
  renderWin();
  $("win").hidden = false;
}
function closeWin() { openId = ""; $("win").hidden = true; }

function renderWin() {
  if (!openId) return;
  $("winBody").innerHTML = WINDOWS[openId].body();
  document.querySelectorAll("#winBody [data-p]").forEach((el) => {
    const v = get(el.dataset.p);
    if (el.type === "checkbox") el.checked = !!v; else el.value = v ?? "";
    el.onchange = () => {
      const [a, b] = el.dataset.p.split(".");
      save({ [a]: { ...state.settings[a], [b]: el.type === "checkbox" ? el.checked : el.type === "number" ? Number(el.value) : el.value } });
    };
  });
  const list = (id, a, b) => {
    const el = $(id);
    if (!el) return;
    el.value = (state.settings[a][b] || []).join(", ");
    el.onchange = () => save({ [a]: { ...state.settings[a], [b]: el.value.split(",").map((x) => x.trim()).filter(Boolean) } });
  };
  list("words", "chat", "words");
  list("banned", "filter", "banned");
}

// ── верхняя полоса ──
function renderTop() {
  const conns = state.connections;
  $("conns").innerHTML = conns.length ? conns.map((c) => `<div class="conn"><span class="dot ${c.state}"></span>${NAMES[c.platform]}<small>${esc(c.detail || STATE[c.state])}</small></div>`).join("")
    : `<div class="conn"><span class="dot"></span>Ни одна площадка не включена<small>открой «Площадки»</small></div>`;
  const q = state.queue, n = state.counts;
  $("stats").innerHTML = `<div><b>${n.donations}</b><span class="muted">донатов</span></div><div><b>${n.events}</b><span class="muted">событий</span></div><div><b>${n.messages}</b><span class="muted">сообщений</span></div><div><b>${n.answers}</b><span class="muted">ответов</span></div><div><b>${q.size}</b><span class="muted">в очереди</span></div>`;
  $("next").innerHTML = q.next.length ? `Дальше: ${q.next.map((t) => `«${esc(t.length > 70 ? t.slice(0, 70) + "…" : t)}»`).join(" · ")}` : q.speaking ? "Говорит…" : "";
  $("mute").textContent = state.settings.mute ? "Тихий режим включён" : "Тихий режим";
  $("mute").classList.toggle("on", state.settings.mute);
  const w = note ? [note] : [];
  const c = state.commands;
  if (!c.sc_say.inFile || !c.sc_avatar.inFile) w.push(`<div class="notice">Сначала создай команды Astra: плитка «Голос и аватар».</div>`);
  $("warns").innerHTML = w.join("");
}

async function refresh() {
  state = await call("getState");
  renderTop();
  // окно с полями не перерисовываем, пока в нём печатают
  if (openId && !document.activeElement?.matches?.("#winBody input, #winBody textarea")) renderWin();
}

async function save(patch) {
  const r = await call("saveSettings", patch);
  state.settings = r.settings;
  renderTop();
  setTimeout(() => refresh().catch(() => {}), 800);
}
async function act(m) { await call(m).catch((e) => { note = `<div class="err">${esc(e.message)}</div>`; }); refresh(); }
async function reconnect() { await act("reconnect"); }
async function test(kind) { await call("test", { kind }).catch((e) => { note = `<div class="err">${esc(e.message)}</div>`; }); setTimeout(refresh, 300); }
async function mkCommands() {
  try { const r = await call("createCommands"); note = `<div class="okbox">${r.added ? "Команды добавлены." : r.updated ? "Скорость в команде обновлена." : "Команды уже есть."}${r.added || r.updated ? " Перезапусти Astra, чтобы она их перечитала." : ""}</div>`; }
  catch (e) { note = `<div class="err">${esc(e.message)}</div>`; }
  setTimeout(() => { note = ""; }, 8000);
  refresh();
}
Object.assign(window, { openWin, act, reconnect, test, mkCommands });

(async () => {
  renderTiles();
  $("winClose").onclick = closeWin;
  $("win").onclick = (e) => { if (e.target === $("win")) closeWin(); };
  document.addEventListener("keydown", (e) => { if (e.key === "Escape") closeWin(); });
  $("skip").onclick = () => act("skip");
  $("mute").onclick = () => save({ mute: !state.settings.mute });
  try { await refresh(); } catch (e) { $("warns").innerHTML = `<div class="err">${esc(e.message)}</div>`; return; }
  setInterval(() => refresh().catch(() => {}), 2000);
})();
