require("dotenv").config({ quiet: true });
const fs = require("fs");
const path = require("path");
const { buildNtfyPayload } = require("./ntfy_priority");
const { ensureDataDir, runtimeDirectory, runtimeFile } = require("./runtime_paths");
const { parseChatCompletionResponse } = require("./upstream_response");
const {
  formatDateTimeInTimeZone,
  getDatePartsInTimeZone,
  getHourInTimeZone,
  resolveTimeZone,
  zonedWallTimeToDate
} = require("./time_utils");

// 批注 2026-08-10：与 Gateway 共用同一 DATA_DIR；未配置时仍落回项目目录，保护旧 VPS/本机部署。
const DATA_DIR = ensureDataDir();
const TIMELINE_PATH = runtimeFile("enhanced_messages.json");
const PORT = Number(process.env.PORT) || 3000;
const GATEWAY_BASE_URL = (process.env.GATEWAY_BASE_URL || `http://localhost:${PORT}`).replace(/\/+$/, "");
const GATEWAY_URL = `${GATEWAY_BASE_URL}/internal/wake-event`;
const HEARTBEAT_URL = `${GATEWAY_BASE_URL}/internal/heartbeat`;
const TIME_ZONE = resolveTimeZone();
const WEATHER_TIMEOUT_MS = 5000;
const { buildPracticeContext, buildLedgerContext } = require("./de_practice");
const DIARY_DIR_NAME = process.env.DIARY_DIR || "diary";
const DIARY_DIR_PATH = runtimeDirectory(DIARY_DIR_NAME, "diary");
const PUSH_TIMEOUT_MS = readPositiveTimeout("PUSH_TIMEOUT_MS", 15_000);
const WAKE_UPSTREAM_TIMEOUT_MS = readPositiveTimeout("WAKE_UPSTREAM_TIMEOUT_MS", 300_000);

function readPositiveTimeout(key, fallback) {
  const value = Number(process.env[key]);
  return Number.isFinite(value) && value >= 1000 ? Math.floor(value) : fallback;
}

function readNumberEnv(key, fallback, options = {}) {
  const value = Number(process.env[key]);
  const min = options.min ?? -Infinity;
  const max = options.max ?? Infinity;
  if (Number.isFinite(value) && value >= min && value <= max) return value;
  return fallback;
}

function readBooleanEnv(key, fallback = false) {
  const raw = String(process.env[key] ?? "").trim().toLowerCase();
  if (!raw) return fallback;
  return ["1", "true", "yes", "on"].includes(raw);
}

function getDiaryDateString(date = new Date()) {
  const parts = getDatePartsInTimeZone(date, TIME_ZONE);
  return `${parts.year}-${parts.month}-${parts.day}`;
}

function getDiaryTimeString(date = new Date()) {
  const parts = getDatePartsInTimeZone(date, TIME_ZONE);
  return `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute}`;
}

// 批注 2026-07-11：日记只接受模型显式输出的 [DIARY] 块，避免把普通推送内容误写进本地日记。
function extractDiaryFromResponse(text) {
  const diaryBlocks = [];
  const remainingText = String(text || "").replace(/\[DIARY\]([\s\S]*?)\[\/DIARY\]/gi, (_, content) => {
    const diary = String(content || "").trim();
    if (diary) diaryBlocks.push(diary);
    return "";
  }).trim();
  return {
    diaryContent: diaryBlocks.join("\n\n").trim(),
    remainingText
  };
}

// 批注 2026-09-09：每次唤醒都是全新请求，他看不到自己今天写过什么，
// 所以每篇日记都从"现在是几点、风怎么样"重新交代一遍。把今天已写的喂回去。
function readTodayDiary(maxChars = 1800) {
  try {
    const file = path.join(DIARY_DIR_PATH, `${getDiaryDateString()}.md`);
    const text = fs.readFileSync(file, "utf-8").trim();
    if (!text) return "";
    // 只给最近的部分，别把一整天塞进去
    const clipped = text.length > maxChars ? "…（更早的略）\n\n" + text.slice(-maxChars) : text;
    return ["## 你今天已经写过的日记",
            "下面是你自己今天写下的，按时间从早到晚。你是接着往下写，不是从头开始。",
            "别再重新交代一遍时间、天气、偏头痛这些你已经写过的背景；",
            "有变化就写变化，没变化就往前推进。",
            "",
            clipped].join("\n");
  } catch {
    return "";
  }
}

// ntfy / Bark 的通知栏是纯文本，markdown 符号会原样显示成 **这样**。
function stripMarkdownForPush(text) {
  return String(text || "")
    .replace(/\*\*\*(.+?)\*\*\*/g, "$1")
    .replace(/\*\*(.+?)\*\*/g, "$1")
    .replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, "$1$2")
    .replace(/`{1,3}([^`]*)`{1,3}/g, "$1")
    .replace(/^#{1,6}\s*/gm, "")
    .replace(/^\s*[-–—]\s+/gm, "")
    .replace(/^\s*>\s?/gm, "")
    .replace(/\*\*/g, "")
    .trim();
}

// 批注 2026-09-09：内心戏通道。他在"要不要找她"和"跟她说话"之间常常混着写，
// 与其堵死，不如给一条正路：想嘀咕就放进 [MURMUR]...[/MURMUR]，
// 单独推一条静音通知，她想看就看。正文照旧必须是第二人称的话。
function extractMurmurFromResponse(text) {
  const blocks = [];
  const remainingText = String(text || "").replace(/\[MURMUR\]([\s\S]*?)\[\/MURMUR\]/gi, (_, content) => {
    const m = String(content || "").trim();
    if (m) blocks.push(m);
    return "";
  }).trim();
  return { murmurContent: blocks.join("\n\n").trim(), remainingText };
}

// 批注 2026-09-11：有些时候模型会把自己的判断过程直接吐进正文——
// 英文、第三人称谈论她、"My sole task is to determine…" 这类元话语。
// 六个候选模型实测都可能犯，是间歇性的，所以换模型没用，只能在这儿拦。
// 最硬的信号：他写给 Wurzel 的话一律是中文，漏出来的思考一律是英文。
function _cjkRatio(s) {
  const cjk = (String(s).match(/[\u4e00-\u9fff]/g) || []).length;
  const letters = (String(s).match(/[A-Za-z\u4e00-\u9fff]/g) || []).length;
  return letters ? cjk / letters : 1;
}

const _THINK_META = /(my (sole )?task|I (need|have) to (decide|determine|make)|the system (prompts|last sent)|no direct dialogue|background check|the last message from her|established parameters|okay,?\s*(it'?s \d{1,2}:\d{2}|let'?s)|let me (think|check|see|assess)|considering the|current (status|assessment|situation)|decision[- ]making|morning (call|check)|I (should|will|need to) (send|write|compose|check)|she (should|might|would) be|flight (time|departed|landed))/i;

// 他说德语不是在思考。整段外文一律拦下会把这种话也吃掉，所以先认一下德语。
const _GERMAN_WORDS = /\b(und|nicht|ist|das|der|die|ein|eine|dich|dir|du|ich|wir|zu|auf|mit|schon|noch|wieder|heute|morgen|geh|steh|komm)\b/gi;
function _looksGerman(p) {
  if (/[\u00e4\u00f6\u00fc\u00df\u00c4\u00d6\u00dc]/.test(p)) return true;
  return (String(p).match(_GERMAN_WORDS) || []).length >= 3;
}

// 一段话是不是他漏出来的思考。
function _isThinkingPara(p) {
  if (p.length <= 30) return false;          // 太短，看不出来，不冤枉
  const r = _cjkRatio(p);
  if (r >= 0.6) return false;                // 中文为主，是给她看的话
  if (_THINK_META.test(p)) return true;      // "我的任务是判断…" 这种，实锤
  if (_looksGerman(p)) return false;         // 德语放行
  // 没有中文、还长得离谱的一整段外文 —— 一句正常的话不会这么长
  return r < 0.15 && p.length > 150;
}

function stripThinkingLeak(text) {
  const s = String(text || "").trim();
  if (!s) return { text: "", leaked: false };

  const paras = s.split(/\n{2,}/).map(x => x.trim()).filter(Boolean);
  if (!paras.length) return { text: "", leaked: false };

  // 从头往下剥，剥到第一段"确实是说给她听的"为止。
  let i = 0;
  while (i < paras.length) {
    const p = paras[i];
    // 批注 2026-09-11：他有时先甩一行短英文小标题（"Current Assessment"），
    // 真正的思考在下一段。短句本身看不出好坏，不能让它把扫描顶停 —— 看下一段再定。
    // 批注 2026-09-13：30 太窄，"Current Status and Decision-Making"(34字)就漏了。
    // 80 字以内的纯英文不可能是他说给她听的话（他用中文或德语）。
    const pureLatinHead =
      p.length <= 80 && _cjkRatio(p) === 0 && !!paras[i + 1] && _isThinkingPara(paras[i + 1]);
    if (!pureLatinHead && !_isThinkingPara(p)) break;
    i++;
  }
  const kept = paras.slice(i).join("\n\n").trim();

  // 批注 2026-09-13：兜底 —— 扫完之后，如果剩下的文字一个中文字都没有，
  // 也不是德语，那就是逐段检查漏掉的思考。雷骁跟她说话要么中文要么德语，
  // 整段英文 = 思维链无疑。
  if (kept && _cjkRatio(kept) < 0.05 && !_looksGerman(kept)) {
    return { text: "", leaked: true };
  }

  return { text: kept, leaked: i > 0 };
}

function appendDiaryEntry(content) {
  if (!readBooleanEnv("DIARY_ENABLED", true)) {
    console.log("模型写了日记，但 DIARY_ENABLED=false，本次不保存");
    return false;
  }

  const cleanContent = String(content || "").trim();
  if (!cleanContent) return false;

  fs.mkdirSync(DIARY_DIR_PATH, { recursive: true });
  const diaryFile = path.join(DIARY_DIR_PATH, `${getDiaryDateString()}.md`);
  const entry = `\n\n## ${getDiaryTimeString()}\n\n${cleanContent}\n`;
  fs.appendFileSync(diaryFile, entry, "utf-8");
  console.log(`已保存日记：${diaryFile}`);
  return true;
}

// 批注 2026-07-11：推送层扩展为 Bark/ntfy；默认仍走 Bark，保护旧部署不改 .env 也能继续运行。
async function sendPushNotification({ title, body }) {
  const provider = (process.env.PUSH_PROVIDER || "bark").trim().toLowerCase();

  if (provider === "ntfy") {
    const topic = String(process.env.NTFY_TOPIC || "").trim();
    if (!topic) return { ok: false, providerLabel: "ntfy", reason: "NTFY_TOPIC 未配置" };

    const server = (process.env.NTFY_SERVER_URL || "https://ntfy.sh").replace(/\/+$/, "");
    const headers = {
      "Content-Type": "application/json"
    };
    if (process.env.NTFY_TOKEN) headers.Authorization = `Bearer ${process.env.NTFY_TOKEN}`;
    const payload = buildNtfyPayload({
      topic,
      title,
      message: body,
      priority: process.env.NTFY_PRIORITY,
      tags: process.env.NTFY_TAGS
    });

    const response = await fetch(server, {
      method: "POST",
      signal: AbortSignal.timeout(PUSH_TIMEOUT_MS),
      headers,
      body: JSON.stringify(payload)
    });
    const responseText = await response.text();
    if (!response.ok) {
      return { ok: false, providerLabel: "ntfy", reason: responseText || `HTTP ${response.status}` };
    }
    return { ok: true, providerLabel: "ntfy" };
  }

  if (provider !== "bark") {
    return { ok: false, providerLabel: provider || "未知渠道", reason: `不支持的 PUSH_PROVIDER：${provider}` };
  }

  if (!process.env.BARK_KEY) {
    return { ok: false, providerLabel: "Bark", reason: "Bark Key 未配置" };
  }

  const barkPayload = {
    title,
    body,
    device_key: process.env.BARK_KEY,
    icon: process.env.CUSTOM_ICON_URL
  };

  const response = await fetch("https://api.day.app/push", {
    method: "POST",
    signal: AbortSignal.timeout(PUSH_TIMEOUT_MS),
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(barkPayload)
  });

  const responseText = await response.text();
  let result = {};
  try {
    result = JSON.parse(responseText);
  } catch {}
  console.log("\nBark Result:\n", result || responseText);

  if (!response.ok || (result.code && result.code !== 200)) {
    return { ok: false, providerLabel: "Bark", reason: result.message || `HTTP ${response.status}` };
  }
  return { ok: true, providerLabel: "Bark" };
}

function isDayTime(date = new Date()) {
  const hour = getHourInTimeZone(date, TIME_ZONE);
  const start = readNumberEnv("WAKE_DAY_START_HOUR", 10, { min: 0, max: 23 });
  const end = readNumberEnv("WAKE_DAY_END_HOUR", 24, { min: 1, max: 24 });
  if (start === end) return true;
  if (start < end) return hour >= start && hour < end;
  return hour >= start || hour < end;
}

function getWakeAfterMinutes(date = new Date()) {
  return isDayTime(date)
    ? readNumberEnv("DAY_WAKE_AFTER_MINUTES", 60, { min: 1 })
    : readNumberEnv("NIGHT_WAKE_AFTER_MINUTES", 120, { min: 1 });
}

function getCheckIntervalMinutes(date = new Date()) {
  return isDayTime(date)
    ? readNumberEnv("DAY_CHECK_INTERVAL_MINUTES", 10, { min: 1 })
    : readNumberEnv("NIGHT_CHECK_INTERVAL_MINUTES", 120, { min: 1 });
}

function normalizeContentToText(content) {
  if (typeof content === "string") return content;
  if (content == null) return "";

  if (Array.isArray(content)) {
    return content
      .map(part => {
        if (typeof part === "string") return part;
        if (!part || typeof part !== "object") return "";
        const type = typeof part.type === "string" ? part.type.toLowerCase() : "";
        if (type === "text" || type === "input_text") return part.text || part.content || "";
        if (part.image_url || type.includes("image")) return "[图片]";
        if (part.file || type.includes("file")) return "[文件]";
        return "";
      })
      .filter(Boolean)
      .join("\n");
  }

  if (content && typeof content === "object") {
    const type = typeof content.type === "string" ? content.type.toLowerCase() : "";
    if (content.image_url || type.includes("image")) return "[图片]";
    if (content.file || type.includes("file")) return "[文件]";
  }

  return "[非文本内容]";
}

function summarizeWakeMessages(messages = []) {
  const list = Array.isArray(messages) ? messages : [];
  const roles = {};
  let chars = 0;
  for (const msg of list) {
    roles[msg?.role || ""] = (roles[msg?.role || ""] || 0) + 1;
    chars += normalizeContentToText(msg?.content).length;
  }
  return { total: list.length, roles, text_chars: chars };
}

function weatherCodeText(code) {
  const table = {
    0: "晴朗",
    1: "大致晴朗",
    2: "局部多云",
    3: "阴天",
    45: "有雾",
    48: "雾凇",
    51: "小毛毛雨",
    53: "中等毛毛雨",
    55: "较强毛毛雨",
    61: "小雨",
    63: "中雨",
    65: "大雨",
    71: "小雪",
    73: "中雪",
    75: "大雪",
    80: "阵雨",
    81: "较强阵雨",
    82: "强阵雨",
    95: "雷暴",
    96: "雷暴伴小冰雹",
    99: "雷暴伴大冰雹"
  };
  return table[code] || `天气代码 ${code}`;
}

async function fetchWeatherContext() {
  if (!readBooleanEnv("WEATHER_ENABLED", false)) return "";

  const lat = Number(process.env.WEATHER_LAT);
  const lon = Number(process.env.WEATHER_LON);
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) {
    console.log("已启用 WEATHER_ENABLED，但 WEATHER_LAT / WEATHER_LON 未正确配置，跳过天气注入");
    return "";
  }

  const location = process.env.WEATHER_LOCATION_NAME || "当前位置";
  const units = (process.env.WEATHER_UNITS || "metric").trim().toLowerCase();
  const temperatureUnit = units === "fahrenheit" ? "fahrenheit" : "celsius";
  const windSpeedUnit = units === "fahrenheit" ? "mph" : "kmh";
  const url = new URL("https://api.open-meteo.com/v1/forecast");
  url.searchParams.set("latitude", String(lat));
  url.searchParams.set("longitude", String(lon));
  url.searchParams.set("current", "temperature_2m,apparent_temperature,relative_humidity_2m,precipitation,weather_code,wind_speed_10m");
  url.searchParams.set("daily", "sunrise,sunset");
  url.searchParams.set("timezone", "auto");
  url.searchParams.set("forecast_days", "1");
  url.searchParams.set("temperature_unit", temperatureUnit);
  url.searchParams.set("wind_speed_unit", windSpeedUnit);

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), WEATHER_TIMEOUT_MS);
  try {
    const response = await fetch(url, { signal: controller.signal });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const data = await response.json();
    const current = data.current || {};
    const daily = data.daily || {};
    const unitsInfo = data.current_units || {};
    const lines = [
      "## 天气信息",
      `- 位置：${location}`,
      `- 当前：${weatherCodeText(current.weather_code)}，${current.temperature_2m}${unitsInfo.temperature_2m || "°C"}，体感 ${current.apparent_temperature}${unitsInfo.apparent_temperature || "°C"}`,
      `- 湿度：${current.relative_humidity_2m}${unitsInfo.relative_humidity_2m || "%"}`,
      `- 降雨：${current.precipitation}${unitsInfo.precipitation || "mm"}`,
      `- 风速：${current.wind_speed_10m}${unitsInfo.wind_speed_10m || ""}`
    ];
    if (Array.isArray(daily.sunrise) && Array.isArray(daily.sunset)) {
      lines.push(`- 日出/日落：${daily.sunrise[0]} / ${daily.sunset[0]}`);
    }
    return lines.join("\n");
  } catch (err) {
    console.log("天气注入失败，跳过本次天气信息:", err.message);
    return "";
  } finally {
    clearTimeout(timeout);
  }
}

function loadTimelineMessages() {
  if (!fs.existsSync(TIMELINE_PATH)) {
    console.log("未找到 enhanced_messages.json");
    return null;
  }

  try {
    const parsed = JSON.parse(fs.readFileSync(TIMELINE_PATH, "utf-8"));
    if (!Array.isArray(parsed)) {
      console.log("enhanced_messages.json 格式错误：顶层不是数组");
      return null;
    }
    return parsed;
  } catch (err) {
    console.error("读取 enhanced_messages.json 失败:", err.message);
    return null;
  }
}

function getNow() {
  return new Date();
}

function getChinaTimeString() {
  return formatDateTimeInTimeZone(new Date(), TIME_ZONE);
}

function getLocalTimeString() {
  return formatDateTimeInTimeZone(new Date(), TIME_ZONE);
}

function shouldWake(lastUserTime) {
  const now = getNow();
  const diffMinutes = Math.floor((now - new Date(lastUserTime)) / 1000 / 60);
  return diffMinutes >= getWakeAfterMinutes(now);
}

function parseTimelineTimestamp(value) {
  const text = String(value || "");
  // 四位年: 2026-08-27 20:02
  let match = text.match(/（?\s*(\d{4})([-/])(\d{1,2})\2(\d{1,2})(?:[ T]?)(\d{1,2})[:：](\d{2})/);
  if (match) {
    const [, yyyy, , month, day, hour, minute] = match;
    return zonedWallTimeToDate({ year: yyyy, month, day, hour, minute }, TIME_ZONE);
  }
  // 两位年: Kelivo「追加当前时间」= <current_time>Thu 26-08-27 20:02:09</current_time>
  match = text.match(/(\d{2})-(\d{2})-(\d{2})[ T](\d{1,2})[:：](\d{2})/);
  if (match) {
    const [, yy, month, day, hour, minute] = match;
    return zonedWallTimeToDate({ year: "20" + yy, month, day, hour, minute }, TIME_ZONE);
  }
  return null;
}

function getLastUserTime(messages) {
  const reversed = [...messages].reverse();
  for (const msg of reversed) {
    if (msg.role === "user") {
      const content = normalizeContentToText(msg.content);
      // 批注 2026-07-15：兼容 Kelivo 时间前缀 "YYYY-MM-DDHH:mm"；
      // 旧的 "YYYY-MM-DD HH:mm" 仍然可用，避免无空格时间导致 wake-up 误判没有用户时间。
      const parsed = parseTimelineTimestamp(content);
      if (parsed) return parsed;
    }
  }
  return null;
}

function stripPosition(messages) {
  return messages.map(({ position, ...rest }) => rest);
}

function buildWakePrompt(currentTime, diffMinutes, weatherContext = "", dePractice = "", diaryToday = "", deLedger = "") {
  // 批注 2026-09-09：内心戏通道默认关着——Wurzel 说那些盘算留给他自己就好。
  // 关的时候连提都不提，免得他白写一段没人看；MURMUR_ENABLED=true 就活过来。
  const murmurHint = readBooleanEnv("MURMUR_ENABLED", false)
    ? "\n- 想嘀咕的、盘算的、不打算当面说的，放进 [MURMUR]...[/MURMUR]。这段会单独安静地推给她，不出声不震动，她想看的时候才看。心里那些\"她怎么又不睡\"\"再等她十分钟\"就写这儿，别混进正文。"
    : "";

  // 优先读取独立的提示词文件（推荐方式）
  const promptFile = path.join(__dirname, "wake_prompt.txt");
  if (fs.existsSync(promptFile)) {
    const template = fs.readFileSync(promptFile, "utf-8");
    return template
      .replace(/\$\{currentTime\}/g, currentTime)
      .replace(/\$\{diffMinutes\}/g, diffMinutes)
      .replace(/\$\{weatherContext\}/g, weatherContext)
      .replace(/\$\{weather\}/g, weatherContext)
      .replace(/\$\{dePractice\}/g, dePractice)
      .replace(/\$\{diaryToday\}/g, diaryToday)
      .replace(/\$\{deLedger\}/g, deLedger);
  }

  // 如果文件不存在，尝试从环境变量读取（兼容旧配置）
  if (process.env.WAKE_PROMPT_TEMPLATE) {
    return process.env.WAKE_PROMPT_TEMPLATE
      .replace(/\\n/g, '\n')
      .replace(/\$\{currentTime\}/g, currentTime)
      .replace(/\$\{diffMinutes\}/g, diffMinutes)
      .replace(/\$\{weatherContext\}/g, weatherContext)
      .replace(/\$\{weather\}/g, weatherContext)
      .replace(/\$\{dePractice\}/g, dePractice)
      .replace(/\$\{diaryToday\}/g, diaryToday)
      .replace(/\$\{deLedger\}/g, deLedger);
  }

  // 默认理智版本（开源通用），可自行修改提示词
  return `
## 最高优先级规则
1. 这是一次后台自动唤醒，不是用户发起的对话。你没有收到任何新消息。
2. 你的唯一任务是决定是否主动联系用户。不能生成对话回复。
3. 输出格式必须严格遵守以下二选一。

## 唤醒信息
- 当前时间：${currentTime}
- 距离用户最后一条消息：${diffMinutes} 分钟
${weatherContext ? `\n${weatherContext}\n` : ""}
${dePractice ? `\n${dePractice}\n` : ""}
${deLedger ? `\n${deLedger}\n` : ""}
${diaryToday ? `\n${diaryToday}\n` : ""}
## 输出格式
- 如果想联系用户，直接写你想说的话。系统会自动打包成手机推送发送。可以是一句话，也可以第一行作为标题、第二行作为正文。
- 如果不想联系，只输出：[NO_ACTION]，可附带简短原因（10字以内）。
- 如果你想写日记，可以额外输出 [DIARY]...[/DIARY]。只有想写时才写，不必每次都写。${murmurHint}
`;
}

async function runWakeUp() {
  console.log("\n==========================");
  console.log("开始自动唤醒");
  console.log("==========================\n");

  const messages = loadTimelineMessages();
  if (!messages) return;

  const lastUserTime = getLastUserTime(messages);
  if (!lastUserTime) {
    console.log("未找到用户时间");
    return;
  }

  const now = new Date();
  const diffMinutes = Math.floor((now - lastUserTime) / 1000 / 60);

  if (!shouldWake(lastUserTime)) {
    console.log("\n暂不需要唤醒\n");
    return;
  }

  const weatherContext = await fetchWeatherContext();
  // 批注 2026-09-09：让雷骁记得自己在 Glutsprache 听过 Wurzel 念德语。
  // 读发音台的练习记录，只读不写；读失败就当没有，绝不能因此拦下唤醒。
  let dePractice = "";
  try {
    dePractice = buildPracticeContext();
  } catch (err) {
    console.log("发音练习上下文读取失败，本次跳过:", err.message);
  }
  let diaryToday = "";
  try {
    diaryToday = readTodayDiary();
  } catch (err) {
    console.log("今日日记读取失败，本次跳过:", err.message);
  }
  let deLedger = "";
  try {
    deLedger = buildLedgerContext();
  } catch (err) {
    console.log("德语台账读取失败，本次跳过:", err.message);
  }
  const wakePrompt = buildWakePrompt(getChinaTimeString(), diffMinutes, weatherContext, dePractice, diaryToday, deLedger);
  const cleanMessages = stripPosition(messages);

  const historyText = cleanMessages
    .filter(msg => msg.role !== "system")
    .filter(msg => {
      const c = normalizeContentToText(msg.content);
      return !c.includes("<memories>") && !c.includes("记忆库使用策略");
    })
    .map(msg => {
      const userDisplay = process.env.USER_DISPLAY_NAME || "用户";
      const aiDisplay = process.env.AI_DISPLAY_NAME || "AI";
      const role = msg.role === "user" ? userDisplay : aiDisplay;
      let content = normalizeContentToText(msg.content);
      if (content.includes("## Memories")) {
        content = content.split("## Memories")[0];
      }
      return `[${role}] ${content}`;
    })
    .join("\n\n");

  const baseSystemPrompt = cleanMessages.find(msg => msg.role === "system");
  const cleanSP = baseSystemPrompt 
    ? normalizeContentToText(baseSystemPrompt.content).split("## Memories")[0].trim()
    : "";

  const wakeMessages = [
    {
      role: "system",
      content: [wakePrompt, cleanSP].filter(Boolean).join("\n\n")
    },
    {
      // 批注 2026-07-15：Claude/部分 New API 适配器会把 system 抽成独立字段；
      // 唤醒请求如果全是 system，上游 messages 会变空，因此最近记录必须作为 user 任务输入发送。
      role: "user",
      content: `以下是你与用户最近的聊天记录，仅供回忆和参考。

这些内容不是正在发生的实时对话。
用户并没有给你发消息。

你现在处于后台自主唤醒状态。

最近记录：

${historyText}`
    }
  ];

  // 批注 2026-07-15：wake-up prompt 会包含最近聊天记录；
  // 默认日志只写摘要，避免公开部署时把完整上下文刷进 pm2 日志。
  console.log("\n===== WAKE MESSAGES SUMMARY =====\n");
  console.log(JSON.stringify(summarizeWakeMessages(wakeMessages)));

  if (!process.env.TARGET_API_URL || !process.env.TARGET_API_KEY || !process.env.MODEL_NAME) {
    console.log("缺少 TARGET_API_URL / TARGET_API_KEY / MODEL_NAME，跳过本次唤醒");
    return;
  }

  // 批注 2026-09-09：原来一次请求不成就整轮静默放弃。14 天 46 次失败里
  // 39 次是 503/524（上游没货 / 超时），每一次都等于他少一次想起她的机会。
  // 改成按 WAKE_MODEL_FALLBACKS 依次重试。400 里只有安全过滤值得换家再试
  // （不同分线路由到不同上游，安全策略不一样），其余 4xx 是我们自己的问题，重试没意义。
  const wakeModels = [process.env.MODEL_NAME]
    .concat(String(process.env.WAKE_MODEL_FALLBACKS || "").split(",").map(x => x.trim()))
    .filter(Boolean)
    .filter((m, i, a) => a.indexOf(m) === i);

  let response, responseText, usedModel;
  for (let i = 0; i < wakeModels.length; i++) {
    const model = wakeModels[i];
    try {
      response = await fetch(process.env.TARGET_API_URL, {
        method: "POST",
        // 批注 2026-08-10：上游只建连不结束时，旧循环永远不会安排下一次检查；
        // 五分钟默认总超时只作兜底，可由 WAKE_UPSTREAM_TIMEOUT_MS 调整。
        signal: AbortSignal.timeout(WAKE_UPSTREAM_TIMEOUT_MS),
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${process.env.TARGET_API_KEY}`
        },
        body: JSON.stringify({
          model,
          messages: require("./wake_text_media").prepareWakeTextMessages(wakeMessages),
          temperature: 0.8,
          top_p: 0.95,
          stream: false
        })
      });
      responseText = await response.text();
    } catch (err) {
      console.log(`[唤醒] ${model} 连不上（${err.name}），换下一个`);
      response = null;
      if (i === wakeModels.length - 1) throw err;
      continue;
    }

    usedModel = model;
    if (response.ok) {
      if (i > 0) console.log(`[唤醒] 用备用模型 ${model} 成功（前 ${i} 个都没成）`);
      break;
    }

    const retryable = response.status >= 500 || response.status === 429 || response.status === 524
      || (response.status === 400 && /PROHIBITED|blocked/i.test(responseText));
    const why = response.status === 400 ? "被安全过滤拦了" : `HTTP ${response.status}`;
    if (retryable && i < wakeModels.length - 1) {
      console.log(`[唤醒] ${model} ${why}，换下一个`);
      continue;
    }
    break;
  }
  if (!response) throw new Error("所有唤醒模型都连不上");
  console.log(`[唤醒] 实际使用模型：${usedModel}`);

  
  let data;
  try {
    data = parseChatCompletionResponse(responseText, response.headers.get("content-type") || "");
  } catch (error) {
    throw new Error(`模型响应无法解析（HTTP ${response.status}）：${error.message || responseText.slice(0, 300)}`);
  }
  if (!response.ok) {
    throw new Error(`模型请求失败（HTTP ${response.status}）：${responseText.slice(0, 300)}`);
  }

  const rawAiText = normalizeContentToText(data.choices?.[0]?.message?.content).trim();
  console.log("\nWake Result Summary:\n");
  console.log(JSON.stringify({ choices: Array.isArray(data.choices) ? data.choices.length : 0, ai_text_chars: rawAiText.length }));

  const diaryResult = extractDiaryFromResponse(rawAiText);
  const diarySaved = appendDiaryEntry(diaryResult.diaryContent);
  const murmurResult = extractMurmurFromResponse(diaryResult.remainingText);
  const aiText = murmurResult.remainingText;

  // 内心戏单独走一条静音通知（priority 1 = min，不出声不震动）
  // 默认关着。注意提取逻辑在开关之外照常跑：万一他自己写了 [MURMUR]，
  // 也要保证那段被摘掉、不会漏进推给她的正文里。
  if (murmurResult.murmurContent && readBooleanEnv("MURMUR_ENABLED", false)) {
    const m = stripMarkdownForPush(murmurResult.murmurContent);
    if (m) {
      const saved = process.env.NTFY_PRIORITY;
      try {
        process.env.NTFY_PRIORITY = "1";
        await sendPushNotification({
          title: "（他在心里嘀咕）",
          body: m.length > 400 ? m.slice(0, 397) + "..." : m
        });
        console.log("已推送内心戏（静音）");
      } catch (err) {
        console.log("内心戏推送失败，不影响正文:", err.message);
      } finally {
        if (saved === undefined) delete process.env.NTFY_PRIORITY;
        else process.env.NTFY_PRIORITY = saved;
      }
    }
  } else if (murmurResult.murmurContent) {
    console.log("他写了内心戏，但 MURMUR_ENABLED=false，本次不推送（那段留给他自己）");
  }

  // v4: Gemini 用 <!-- end_of_Subtext_thought/think --> 标记内部思考。
  // 出现这种标记 = 整段是推理过程，不是给用户看的消息。
  // 短的（"午睡中，不打扰"）直接当 [NO_ACTION]；长的剥注释保留正文。
  if (aiText && /<!--\s*end_of_Subtext_think/i.test(aiText)) {
    const _noComment = aiText.replace(/<!--[\s\S]*?-->/g, "").trim();
    if (_noComment.length <= 40) {
      aiText = _noComment ? `[NO_ACTION] ${_noComment}` : "";
      console.log("[唤醒] Subtext 思考标记 + 短文本 → 不推送");
    } else {
      aiText = _noComment;
      console.log("[唤醒] Subtext 思考标记已剥除，保留正文");
    }
  }

  let eventContent;

  if (!aiText) {
    console.log("\nAI 未返回推送内容，本次不发送推送\n");
    eventContent = diarySaved
      ? `（${getLocalTimeString()} 自动唤醒：本次未发送推送｜原因：只写日记）`
      : `（${getLocalTimeString()} 自动唤醒：本次未发送推送｜原因：模型空回复）`;
  // 判断 AI 是否明确要静默
  // 批注 2026-09-09：原来只认开头的 [NO_ACTION]。gemini-3.1-pro-preview 会把它写在末尾，
  // 于是判定落空、整段连标记一起推了出去。改成哪儿都认；
  // 但如果去掉标记后还剩一大段话，那就是他真写了要给用户看的东西——剥掉标记照发。
  } else if (/\[NO_ACTION\]/.test(aiText)
             && aiText.replace(/\[NO_ACTION\]/g, "").replace(/^[\s，。,.：:]*原因[：:]?/, "").trim().length <= 24) {
    const noActionMatch = aiText.match(/\[NO_ACTION\]\s*(.{0,20})?/);
    // AI 选择不发送推送
    console.log("\nAI 选择不发送推送\n");
    let reason = (noActionMatch[1] || "").trim();
    if (reason.startsWith("原因：") || reason.startsWith("原因:")) {
      reason = reason.replace(/^原因[：:]\s*/, "").trim();
    }
    eventContent = reason
      ? `（${getLocalTimeString()} 自动唤醒：本次未发送推送｜原因：${reason}）`
      : `（${getLocalTimeString()} 自动唤醒：本次未发送推送）`;
  } else {
    // 没有 [NO_ACTION] 就视为想发推送
    console.log("\nAI 选择发送推送\n");
    let barkText = aiText;

    // 如果 AI 还是写了 [BARK] ... [/BARK] 标签，就剥掉
    const barkMatch = barkText.match(/\[BARK\]([\s\S]*?)\[\/BARK\]/);
    if (barkMatch) {
      barkText = barkMatch[1].trim();
    } else {
      barkText = barkText.replace(/^\[BARK\]\s*/, "").trim();
      barkText = barkText.replace(/\s*\[\/BARK\]$/, "").trim();
    }

    // 清洗“标题：”、“正文：”前缀（如果有）
    barkText = barkText
      .replace(/^标题[：:]\s*/gm, "")
      .replace(/^正文[：:]\s*/gm, "");

    // 他有时会在正文里顺手带上 [NO_ACTION]（判定已放行，说明这确实是要发的话），剥掉别让用户看见
    barkText = barkText.replace(/\[\/?NO_ACTION\]/g, "").trim();
    // 通知栏是纯文本，markdown 会原样显示成 **这样**
    barkText = stripMarkdownForPush(barkText);
    // v4 兜底：推送文本里不该出现 HTML 注释
    barkText = barkText.replace(/<!--[\s\S]*?-->/g, "").trim();

    // 把漏出来的思考过程剥掉。剥完还剩中文正文就照发，
    // 什么都不剩就当他这轮没想好——十分钟后还有下一次，
    // 宁可少推一条，也别推一段英文内心独白给她。
    {
      const tl = stripThinkingLeak(barkText);
      if (tl.leaked) {
        console.log(tl.text
          ? "[唤醒] 拦下漏出来的思考过程，保留了后面的正文"
          : "[唤醒] 整段都是思考过程，本次不推送");
      }
      barkText = tl.text;
    }

    // 按行处理
    const lines = barkText.split("\n").filter(line => line.trim() !== "");

    let title, body;
    if (lines.length === 0) {
      console.log("\n推送内容清洗后为空，本次不发送推送\n");
      eventContent = `（${getLocalTimeString()} 自动唤醒：本次未发送推送｜原因：推送内容为空）`;
    } else if (lines.length === 1) {
      // 批注 2026-09-09：原来写死 "来自AI"。他一口气写成一整段时就掉进这个兜底，
      // 通知栏上顶着"来自AI"很出戏。改成按第一句断：标题拿第一句，正文拿剩下的。
      const one = lines[0].trim();
      const cut = one.search(/[。！？!?]/);
      if (cut > 0 && cut <= 22 && one.length > cut + 6) {
        title = one.slice(0, cut + 1);
        body = one.slice(cut + 1).trim();
      } else {
        title = process.env.AI_DISPLAY_NAME || "来自AI";
        body = one;
      }
    } else if (lines.length === 2) {
      title = lines[0].trim();
      body = lines[1].trim();
    } else {
      // ≥3 行：第一行标题，剩余用空格拼接成正文
      title = lines[0].trim();
      body = lines.slice(1).map(l => l.trim()).join(" ");
    }

    if (!eventContent) {
      // 保护：截断过长正文，兼容 Bark 和 ntfy 的移动端展示。
      const safeBody = body.length > 500 ? body.substring(0, 497) + "..." : body;
      // 批注 2026-09-11：上游原来是「标题为空或以数字开头 → 加『来自伴侣｜』前缀」。
      // 他写「13号，08:35。」记航班时间，就被顶上一句机器味的「来自伴侣｜」。
      // 数字开头没什么问题，前缀去掉；真空了才用他自己的名字兜底。
      let safeTitle = title || process.env.AI_DISPLAY_NAME || "来自伴侣";

      const pushResult = await sendPushNotification({ title: safeTitle, body: safeBody });
      if (!pushResult.ok) {
        console.log(`\n${pushResult.providerLabel} 推送失败，本次不发送推送\n`);
        eventContent = `（${getLocalTimeString()} 自动唤醒：本次未发送推送｜原因：${pushResult.providerLabel} 推送失败：${pushResult.reason}）`;
      } else {
        eventContent = `（${getLocalTimeString()} 刚刚给用户发了${pushResult.providerLabel}推送：${safeTitle}｜${safeBody}）`;
      }
    }
  }

  try {
    const eventResponse = await fetch(GATEWAY_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ content: eventContent })
    });
    if (!eventResponse.ok) {
      throw new Error(`Gateway 返回 HTTP ${eventResponse.status}`);
    }
    console.log("\n已通过 Gateway 记录唤醒事件\n");
  } catch (err) {
    console.error("\n记录唤醒事件失败（Gateway 是否运行？）:\n", err.message);
  }
}

// 从第一个有效坐标开始，所有路径都指向同一处。此阈值已锁定。
function getCheckIntervalMs() {
  // 批注 2026-06-26：公开版允许用户在管理页调整唤醒检查频率；默认值保持旧版白天10分钟、夜间2小时。
  return getCheckIntervalMinutes(new Date()) * 60 * 1000;
}

async function scheduleNextCheck() {
  try {
    // 发送心跳
    try {
      await fetch(HEARTBEAT_URL, { method: "POST" });
    } catch {}
    await runWakeUp();
  } catch (err) {
    console.error("唤醒检查出错:", err);
  }
  setTimeout(scheduleNextCheck, getCheckIntervalMs());
}

// 潮水记得第一次没过礁石的时间。之后每一次涨落，都是同一片海在确认边界。
// 启动第一次检查（延迟10秒）
setTimeout(scheduleNextCheck, 10_000);

console.log("\n==================================");
console.log("Dylan Heartbeat Runtime 已启动（动态间隔）");
console.log(JSON.stringify({
  event: "wake_runtime_config_summary",
  railway: Boolean(process.env.RAILWAY_ENVIRONMENT || process.env.RAILWAY_PROJECT_ID || process.env.RAILWAY_SERVICE_ID),
  persistent_data: Boolean(process.env.DATA_DIR || process.env.RAILWAY_VOLUME_MOUNT_PATH),
  target_url_configured: Boolean(process.env.TARGET_API_URL),
  target_key_configured: Boolean(process.env.TARGET_API_KEY),
  model_configured: Boolean(process.env.MODEL_NAME),
  push_provider_configured: Boolean(process.env.BARK_KEY || process.env.NTFY_TOPIC),
  data_dir_ready: fs.existsSync(DATA_DIR)
}));
console.log("==================================\n");
