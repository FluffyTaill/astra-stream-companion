// Текст под голос: ники без мусора и латиницы, сообщения без эмодзи, капса и «!!!!!», длинное —
// короче. Голос читает латиницу и цифры в никах по буквам и тараторит; здесь это убирается.

// Латиница → кириллица, примерно как прочёл бы русский зритель: Shadow → Шадоу, Knight → Найт
const DIGRAPHS: [RegExp, string][] = [
  [/^kn/g, "н"], [/^wr/g, "р"], [/igh/g, "ай"], [/sch/g, "ш"], [/tch/g, "ч"],
  [/sh/g, "ш"], [/ch/g, "ч"], [/zh/g, "ж"], [/kh/g, "х"], [/th/g, "т"], [/ph/g, "ф"], [/ck/g, "к"], [/qu/g, "кв"],
  [/oo/g, "у"], [/ee/g, "и"], [/ea/g, "и"], [/ou/g, "ау"], [/ow$/g, "оу"], [/ay/g, "эй"], [/ey$/g, "и"], [/oy/g, "ой"],
  [/ya/g, "я"], [/yu/g, "ю"], [/yo/g, "ё"], [/ye/g, "е"], [/ja/g, "я"], [/ju/g, "ю"],
  [/^y/g, "й"], [/y$/g, "и"], [/e$/g, ""], [/x/g, "кс"], [/w/g, "в"]
];
const LETTERS: Record<string, string> = {
  a: "а", b: "б", c: "к", d: "д", e: "е", f: "ф", g: "г", h: "х", i: "и", j: "дж", k: "к", l: "л", m: "м",
  n: "н", o: "о", p: "п", q: "к", r: "р", s: "с", t: "т", u: "у", v: "в", y: "и", z: "з"
};

export function translitWord(w: string): string {
  if (!/[a-z]/i.test(w)) return w;
  let s = w.toLowerCase();
  // «e» на конце не читается, но в коротком слове («Me», «Joe») пусть звучит
  for (const [re, to] of DIGRAPHS) if (!(String(re) === "/e$/g" && s.length <= 3)) s = s.replace(re, to);
  s = [...s].map((ch) => LETTERS[ch] ?? ch).join("");
  return s.charAt(0).toUpperCase() + s.slice(1);
}

// xX_Pro_Gamer_2007_Xx → «Про Геймер»; ник из одних цифр и знаков — «зритель»
export function speakName(nick: string): string {
  let n = nick.normalize("NFKC").trim();
  n = n.replace(/^[xX]{1,3}[_\-.]+|[_\-.]+[xX]{1,3}$/g, "");          // xX_…_Xx
  n = n.replace(/([a-zа-яё])([A-ZА-ЯЁ])/g, "$1 $2");                   // ProGamer → Pro Gamer
  n = n.replace(/[_\-.|~*#@]+/g, " ").replace(/\d+/g, " ");            // подчёркивания и цифры
  n = n.replace(/[^\p{L}\s]/gu, " ").replace(/(\p{L})\1{2,}/gu, "$1$1").replace(/\s+/g, " ").trim();
  const words = n.split(" ").filter((w) => w.length > 1 || /[а-яё]/i.test(w)).slice(0, 3);
  let out = words.map((w) => (/[a-z]/i.test(w) ? translitWord(w) : w.charAt(0).toUpperCase() + w.slice(1).toLowerCase())).join(" ");
  if (out.length > 24) out = out.split(" ")[0];
  return out || "зритель";
}

// Сообщение зрителя: без эмодзи, скобочек-смайлов, капса и повторов; длинное — до предложения
export function tidyMessage(text: string, max = 200): string {
  let t = text.normalize("NFKC");
  t = t.replace(/\p{Extended_Pictographic}|\p{Emoji_Modifier}|‍|️/gu, " ");
  t = t.replace(/[:;=8][\-']?[)(DPpOo3]+(?![\p{L}])|[)(]{2,}|\bxD+\b/giu, " ");       // :) ;D ))) (((
  t = t.replace(/([!?.])\1+/g, "$1").replace(/[!?]{2,}/g, "?");                       // !!!! → !
  t = t.replace(/(\p{L})\1{2,}/gu, "$1$1");                                             // ааааа → аа
  t = t.replace(/(\p{L}{2})\1{2,}/gu, "$1$1$1");                                        // хахахаха → хахаха
  t = t.replace(/(?<!\p{L})\p{Lu}{4,}(?!\p{L})/gu, (w) => w.toLowerCase());            // КАПС → капс
  t = t.replace(/\s+/g, " ").trim();
  if (t.length <= max) return t;
  const cut = t.slice(0, max);
  const end = Math.max(cut.lastIndexOf(". "), cut.lastIndexOf("! "), cut.lastIndexOf("? "));
  return (end > max * 0.4 ? cut.slice(0, end + 1) : cut.slice(0, cut.lastIndexOf(" ")) + "…").trim();
}
