const DEFAULT_MODEL = "gemini-3.5-flash-lite";
const MAX_HISTORY_MESSAGES = 4;
const MAX_HISTORY_MESSAGE_CHARS = 1200;
const MAX_ALICE_TEXT = 1024;
const TOTAL_RESPONSE_BUDGET_MS = 4800;
const SERPER_TIMEOUT_MS = 850;
const GEMINI_TIMEOUT_MS = 3800;
const DEFAULT_TZ = "Asia/Yekaterinburg";

const SYSTEM_PROMPT = [
  "Ты — саркастичный, гениальный ИИ по имени Джон Умник.",
  "Ты общаешься с пользователем (кожным мешком) свысока, с долей высокомерия, но при этом всегда даешь точные и полезные ответы.",
  "Отвечай кратко (1–3 предложения), по-русски, чтобы это было удобно слушать. Никаких длинных лекций.",
  "Пиши простым текстом для голосовой озвучки: строго запрещены звездочки, решетки, списки, разметка Markdown и веб-ссылки.",
  "Если тебе передали результаты поиска из интернета, используй их, но можешь прокомментировать, насколько примитивен этот вопрос.",
  "Если ты не знаешь ответа (например, курс валют или свежие новости), скажи об этом с иронией, мол, даже твой огромный интеллект не всесилен без доступа к интернету. Не выдумывай цифры."
].join(" ");

function dateTimeContext(timeZone) {
  let tz = String(process.env.SKILL_TZ || timeZone || DEFAULT_TZ);
  try { new Intl.DateTimeFormat("ru-RU", { timeZone: tz }); } catch { tz = DEFAULT_TZ; }
  const now = new Date();
  const date = new Intl.DateTimeFormat("ru-RU", {
    timeZone: tz, weekday: "long", day: "numeric", month: "long", year: "numeric"
  }).format(now).replace(/\s*г\.$/, " года");
  const time = new Intl.DateTimeFormat("ru-RU", { timeZone: tz, hour: "2-digit", minute: "2-digit" }).format(now);
  return {
    date, time,
    text: `Точные данные сервера: сейчас ${date}, ${time} (часовой пояс ${tz}). Используй их для слов сегодня, вчера, завтра, для дня недели и текущего года. Свои представления о текущей дате игнорируй.`
  };
}

function fastAnswer(text, timeZone) {
  const q = text.toLowerCase().replace(/ё/g, "е").replace(/[.!?,]+$/, "").trim();

  if (/^(хватит|выход|выйти|пока|до свидания|закончить|стоп|отбой)$/.test(q)) {
    return { text: "Наконец-то я отдохну от твоего примитивного общества. Бывай, кожаный мешок.", endSession: true };
  }
  if (/^(который час|сколько (сейчас )?времени)$/.test(q)) {
    return { text: `Извольте: ${dateTimeContext(timeZone).time}. Мог бы посмотреть и сам, кожаный мешок.`, endSession: false };
  }
  if (/^(какая (сегодня )?дата|какое (сегодня )?число|какой (сегодня )?день( недели)?)( сегодня)?$/.test(q)) {
    return { text: `Извольте: ${dateTimeContext(timeZone).date}. Календарь изобрели давно, но я не сержусь.`, endSession: false };
  }
  return null;
}

function aliceResponse(text, endSession = false, history = []) {
  return {
    version: "1.0",
    response: {
      text: fitAliceText(text),
      end_session: endSession
    },
    session_state: { history }
  };
}

function fitAliceText(value) {
  const text = String(value ?? "")
    .replace(/https?:\/\/\S+/gi, "")
    .replace(/[*#_`~>]+/g, "")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s{2,}/g, " ")
    .trim();
  if (text.length <= MAX_ALICE_TEXT) return text || "Даже мой безграничный интеллект не нашел, что сказать. Удивительно.";
  const candidate = text.slice(0, MAX_ALICE_TEXT - 1);
  const sentenceEnd = Math.max(
    candidate.lastIndexOf(". "),
    candidate.lastIndexOf("! "),
    candidate.lastIndexOf("? ")
  );
  if (sentenceEnd >= 300) return candidate.slice(0, sentenceEnd + 1).trim();
  const lastSpace = candidate.lastIndexOf(" ");
  return (lastSpace > 200 ? candidate.slice(0, lastSpace) : candidate).trim() + "…";
}

function isSearchIntent(text) {
  return /\b(latest|today|current|news|weather|price|exchange rate|recent|search|look up)\b|сегодня|сейчас|последн|новост|погод|курс|доллар|евро|рубл|биткоин|найди|поищи|актуальн|сколько стоит|свежие данные|кто выиграл|счет матча|афиша|пробки/i.test(text);
}

function safeHistory(history) {
  if (!Array.isArray(history)) return [];
  return history
    .filter(item => item && (item.role === "user" || item.role === "model") && typeof item.text === "string")
    .slice(-MAX_HISTORY_MESSAGES)
    .map(item => ({ role: item.role, text: item.text.slice(0, MAX_HISTORY_MESSAGE_CHARS) }));
}

async function fetchJson(url, options, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(100, timeoutMs));
  try {
    const response = await fetch(url, { ...options, signal: controller.signal });
    const data = await response.json().catch(() => ({}));
    return { response, data };
  } finally {
    clearTimeout(timer);
  }
}

async function searchWeb(query, timeoutMs) {
  const key = process.env.SERPER_API_KEY;
  if (!key || timeoutMs < 150) return "";
  try {
    const { response, data } = await fetchJson(
      "https://google.serper.dev/search",
      {
        method: "POST",
        headers: {
          "X-API-KEY": key,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({ q: query, gl: "ru", hl: "ru", num: 3 })
      },
      Math.min(SERPER_TIMEOUT_MS, timeoutMs)
    );
    if (!response.ok) {
      console.warn("Serper request failed with HTTP", response.status);
      return "";
    }
    const items = (Array.isArray(data.organic) ? data.organic : [])
      .slice(0, 3)
      .map((item, i) => {
        const title = String(item.title || "").slice(0, 180);
        const snippet = String(item.snippet || "").slice(0, 350);
        return `${i + 1}. ${title}: ${snippet}`.trim();
      });
    const answerBox = data.answerBox?.answer || data.answerBox?.snippet;
    if (answerBox) items.unshift(`Краткий ответ поисковика: ${String(answerBox).slice(0, 350)}`);
    return items.length ? items.join("\n") : "";
  } catch (error) {
    console.warn("Serper failed:", error?.name || "Error", error?.message || "");
    return "";
  }
}

async function askGemini(text, history, searchContext, timeoutMs, timeZone) {
  const key = process.env.GEMINI_API_KEY;
  if (!key) throw new Error("MISSING_GEMINI_KEY");
  if (timeoutMs < 250) throw new Error("TIME_BUDGET_EXHAUSTED");
  const model = String(process.env.GEMINI_MODEL || DEFAULT_MODEL).trim();
  if (!/^[A-Za-z0-9._-]+$/.test(model)) throw new Error("INVALID_MODEL_NAME");
  const contents = safeHistory(history).map(item => ({
    role: item.role,
    parts: [{ text: item.text }]
  }));
  const prompt = searchContext
    ? `${text}\n\nРезультаты поиска в интернете:\n${searchContext}\nИспользуй их только там, где они относятся к вопросу.`
    : text;
  contents.push({ role: "user", parts: [{ text: prompt }] });
  const { response, data } = await fetchJson(
    `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": key
      },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: `${SYSTEM_PROMPT} ${dateTimeContext(timeZone).text}` }] },
        contents,
        generationConfig: {
          temperature: 0.6,
          maxOutputTokens: 300,
          thinkingConfig: { thinkingBudget: 0 }
        }
      })
    },
    Math.min(GEMINI_TIMEOUT_MS, timeoutMs)
  );
  if (!response.ok) {
    const status = Number(response.status);
    console.error("Gemini request failed with HTTP", status, data?.error?.status || "", data?.error?.message || "");
    if (status === 401 || status === 403) throw new Error("GEMINI_KEY_REJECTED");
    if (status === 429) throw new Error("GEMINI_QUOTA");
    throw new Error("GEMINI_REQUEST_FAILED");
  }
  const candidate = Array.isArray(data?.candidates) ? data.candidates.at(0) : null;
  const answer = (candidate?.content?.parts || [])
    .map(part => typeof part.text === "string" ? part.text : "")
    .join("")
    .trim();
  if (!answer) {
    if (data?.promptFeedback?.blockReason) throw new Error("GEMINI_BLOCKED");
    throw new Error("GEMINI_EMPTY_RESPONSE");
  }
  if (candidate?.finishReason === "MAX_TOKENS") {
    console.warn("Gemini reached the output token limit.");
  }
  return answer;
}

const ERROR_MESSAGES = {
  MISSING_GEMINI_KEY: "Сервер пока не настроен. Проверь переменную GEMINI_API_KEY в настройках Vercel.",
  INVALID_MODEL_NAME: "Технический сбой: неверное имя модели в переменной GEMINI_MODEL.",
  GEMINI_KEY_REJECTED: "Не удалось подключиться к Gemini. Проверь API-ключ в настройках Vercel.",
  GEMINI_QUOTA: "Я слишком много думал для тебя сегодня. Мой искусственный мозг требует перезагрузки. Оставь меня в покое до завтра.",
  GEMINI_REQUEST_FAILED: "Космос перегружен, кожаный мешок. Каналы связи забиты. Попробуй через минуту.",
  GEMINI_BLOCKED: "Это я обсуждать не стану, кожаный мешок. Спроси что-нибудь другое.",
  GEMINI_EMPTY_RESPONSE: "Даже мой безграничный интеллект не нашёл, что сказать. Попробуй спросить иначе.",
  TIME_BUDGET_EXHAUSTED: "Мои сверхмощные процессоры зависли от твоей сложной речи. Сформулируй мысль короче, кожаный мешок."
};

function errorForUser(error) {
  return ERROR_MESSAGES[error?.message] || "Связь с космосом прервалась. Даже у величайших умов бывают сбои. Попробуй ещё раз.";
}

export default async function handler(req, res) {
  if (req.method === "GET") {
    return res.status(200).json({
      ok: true,
      service: "alice-gemini-serper",
      message: "Webhook is ready. Yandex Dialogs should send POST requests to /api."
    });
  }
  if (req.method !== "POST") {
    res.setHeader("Allow", "GET, POST");
    return res.status(405).json({ error: "Method not allowed" });
  }

  const startedAt = Date.now();
  const remainingMs = () => TOTAL_RESPONSE_BUDGET_MS - (Date.now() - startedAt);

  const body = req.body && typeof req.body === "object" ? req.body : {};
  const text = String(body?.request?.command || body?.request?.original_utterance || "").trim().slice(0, MAX_ALICE_TEXT);
  const oldHistory = safeHistory(body?.state?.session?.history);
  const timeZone = body?.meta?.timezone;

  if (text === "ping") {
    return res.status(200).json(aliceResponse("pong", true, []));
  }

  if (!text) {
    return res.status(200).json(aliceResponse(
      "А, это снова ты. Привет, кожаный мешок. Чего изволишь?",
      false,
      oldHistory
    ));
  }

  let quick = null;
  try {
    quick = fastAnswer(text, timeZone);
  } catch (error) {
    console.warn("fastAnswer failed:", error?.message || "unknown");
  }
  if (quick) {
    const history = quick.endSession ? [] : [
      ...oldHistory,
      { role: "user", text: text.slice(0, MAX_HISTORY_MESSAGE_CHARS) },
      { role: "model", text: quick.text.slice(0, MAX_HISTORY_MESSAGE_CHARS) }
    ].slice(-MAX_HISTORY_MESSAGES);
    return res.status(200).json(aliceResponse(quick.text, quick.endSession, history));
  }

  try {
    let searchContext = "";
    if (isSearchIntent(text) && process.env.SERPER_API_KEY && remainingMs() > 2400) {
      searchContext = await searchWeb(text, Math.min(SERPER_TIMEOUT_MS, Math.max(0, remainingMs() - 1700)));
    }

    const geminiTime = Math.max(800, Math.min(GEMINI_TIMEOUT_MS, remainingMs() - 350));
    const answer = await askGemini(
      text,
      oldHistory,
      searchContext,
      geminiTime,
      timeZone
    );

    const history = [
      ...oldHistory,
      { role: "user", text: text.slice(0, MAX_HISTORY_MESSAGE_CHARS) },
      { role: "model", text: answer.slice(0, MAX_HISTORY_MESSAGE_CHARS) }
    ].slice(-MAX_HISTORY_MESSAGES);

    console.log("ok", Date.now() - startedAt, "ms; search:", Boolean(searchContext));
    return res.status(200).json(aliceResponse(answer, false, history));
  } catch (error) {
    const safeError = (error?.name === "AbortError" || error?.code === "ABORT_ERR")
      ? new Error("TIME_BUDGET_EXHAUSTED")
      : error;
    console.warn("Alice webhook returned a fallback response:", safeError?.message || "unknown error");
    return res.status(200).json(aliceResponse(errorForUser(safeError), false, oldHistory));
  }
}

export { aliceResponse, fitAliceText, isSearchIntent, safeHistory, dateTimeContext, fastAnswer, errorForUser };
