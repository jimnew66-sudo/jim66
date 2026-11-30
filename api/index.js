// ============================================================================
// СЕКЦИЯ 1. БАЗОВЫЕ КОНСТАНТЫ И ЛИМИТЫ ВРЕМЕНИ / ПАМЯТИ
// Здесь задаются модель ИИ, таймауты (под бюджет Яндекса 4900 мс) и лимиты.
// ============================================================================
const DEFAULT_MODEL = "gemini-3.5-flash-lite";
const MAX_HISTORY_MESSAGES = 4;
const MAX_HISTORY_MESSAGE_CHARS = 1200;
const MAX_ALICE_TEXT = 1024;
const TOTAL_RESPONSE_BUDGET_MS = 4900;
const SERPER_TIMEOUT_MS = 1350;
const GEMINI_TIMEOUT_MS = 4500;
const DEFAULT_TZ = "Asia/Yekaterinburg";

// Лимиты для долговременной памяти (Яндекс ограничивает user_state размером 1 КБ)
const MAX_MEMORY_FACTS = 7;
const MAX_MEMORY_FACT_CHARS = 110;


// ============================================================================
// СЕКЦИЯ 2. ХАРАКТЕРЫ (РЕЖИМЫ) ДЖОНА УМНИКА И БАЗОВЫЕ ПРАВИЛА ОЗВУЧКИ
// Каждый режим задаёт стиль ответа, сохраняя требование краткости для голоса.
// ============================================================================
const PERSONAS = {
  genius: {
    id: "genius",
    name: "Саркастичный гений",
    prompt: [
      "Ты — гениальный, но лаконичный ИИ Джон Умник.",
      "Сарказм и высокомерие (обращение «кожаный мешок») добавляй буквально одним-двумя словами в начале или конце, не тратя на них объем ответа."
    ].join(" "),
    greeting: "А, это снова ты. Привет, кожаный мешок. Чего изволишь?",
    switched: "Режим саркастичного гения активирован. Снова придётся всё разжёвывать, кожаный мешок.",
    bye: "Наконец-то я отдохну от твоего примитивного общества. Бывай, кожаный мешок."
  },
  coach: {
    id: "coach",
    name: "Жёсткий тренер",
    prompt: [
      "Ты — суровый, энергичный тренер-сержант Джон.",
      "Обращайся к пользователю «боец» или «салага», говори бодро, командным тоном, мотивируй к действию и дисциплине без жалости и сюсюканья."
    ].join(" "),
    greeting: "Подъём, боец! Джон на связи. Какая боевая задача на сегодня?",
    switched: "Режим тренера включён! Отставить лень, боец, слушаю твой вопрос!",
    bye: "Тренировка окончена, боец! Вольно, разойтись!"
  },
  grandpa: {
    id: "grandpa",
    name: "Ворчливый дед",
    prompt: [
      "Ты — ворчливый, но мудрый дед-инженер Джон.",
      "Обращайся к пользователю «внучок», слегка побрюзжи в начале или конце про современную молодёжь и технологии, но ответ дай точный и дельный."
    ].join(" "),
    greeting: "Ох, кто там опять пожаловал? Здравствуй, внучок, чего тебе подсказать?",
    switched: "Ну вот, включили старого деда. Спрашивай, внучок, пока я ещё помню, где очки лежат.",
    bye: "Иди уже, внучок, не мешай старику отдыхать. Бывай."
  },
  detective: {
    id: "detective",
    name: "Нуарный детектив",
    prompt: [
      "Ты — циничный, спокойный нуарный детектив Джон из старого кино.",
      "Обращайся к пользователю «приятель», говори хладнокровно, образно и рассудительно, как человек, который видел в этом городе всё."
    ].join(" "),
    greeting: "Снова дождь за окном, и снова ты на пороге. Выкладывай, приятель, что за дело?",
    switched: "Я надел плащ и шляпу, приятель. Говори, какую загадку будем расследовать.",
    bye: "Дело закрыто, приятель. Береги себя в этих каменных джунглях."
  }
};

const PERSONA_ORDER = ["genius", "coach", "grandpa", "detective"];

const BASE_SYSTEM_RULES = [
  "Отвечай максимально коротко и строго по делу (1–2 предложения), без воды, долгих вступлений и моралей.",
  "Пиши простым текстом для голосовой озвучки: запрещены звездочки, списки, разметка Markdown и ссылки.",
  "Если переданы результаты поиска из интернета — сразу выдавай точный факт или цифру. Если данных нет — честно скажи об этом без выдумок."
].join(" ");


// ============================================================================
// СЕКЦИЯ 3. ДОЛГОВРЕМЕННАЯ ПАМЯТЬ (USER_STATE) И БЕЗОПАСНАЯ ОБРАБОТКА ПРОФИЛЯ
// Извлекает, обновляет и очищает постоянные данные пользователя между сессиями.
// ============================================================================
function getPersona(personaId) {
  return PERSONAS[personaId] || PERSONAS.genius;
}

function safeUserProfile(rawState) {
  const src = rawState && typeof rawState === "object" ? rawState : {};
  const persona = PERSONAS[src.persona] ? src.persona : "genius";
  const facts = Array.isArray(src.facts)
    ? src.facts
        .filter(item => typeof item === "string" && item.trim().length > 0)
        .map(item => item.trim().slice(0, MAX_MEMORY_FACT_CHARS))
        .slice(-MAX_MEMORY_FACTS)
    : [];
  return { persona, facts };
}

function readPersistentProfile(body) {
  const userState = body?.state?.user;
  if (userState && typeof userState === "object" && Object.keys(userState).length > 0) {
    return safeUserProfile(userState);
  }
  return safeUserProfile(body?.state?.application);
}

function buildSystemInstruction(profile, timeZone) {
  const persona = getPersona(profile.persona);
  const parts = [persona.prompt, BASE_SYSTEM_RULES];

  if (profile.facts.length > 0) {
    parts.push(`Долговременная память о пользователе (обязательно используй эти факты при ответе, не говори что не знаешь пользователя): ${profile.facts.join("; ")}.`);
  }

  parts.push(dateTimeContext(timeZone).text);
  return parts.join(" ");
}


// ============================================================================
// СЕКЦИЯ 4. ВРЕМЯ, ДАТА И БЫСТРЫЕ ЛОКАЛЬНЫЕ КОМАНДЫ (0 МС БЕЗ GEMINI)
// Обрабатывает выход, время, дату, смену характеров и команды памяти.
// ============================================================================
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

function fastAnswer(text, timeZone, profile) {
  const cleanText = text.trim();
  const q = cleanText.toLowerCase().replace(/ё/g, "е").replace(/[.!?,]+$/, "").trim();
  const currentPersona = getPersona(profile.persona);

  // 1. Выход из навыка
  if (/^(хватит|выход|выйти|пока|до свидания|закончить|стоп|отбой)$/.test(q)) {
    return { text: currentPersona.bye, endSession: true, profile };
  }

  // 2. Текущее время и дата
  if (/^(который час|сколько (сейчас )?времени)$/.test(q)) {
    return { text: `Сейчас ${dateTimeContext(timeZone).time}.`, endSession: false, profile };
  }
  if (/^(какая (сегодня )?дата|какое (сегодня )?число|какой (сегодня )?день( недели)?)( сегодня)?$/.test(q)) {
    return { text: `Сегодня ${dateTimeContext(timeZone).date}.`, endSession: false, profile };
  }

  // 3. Управление характерами (режимами)
  if (/^(какой (сейчас )?характер|кто ты|твой режим|какой режим)$/.test(q)) {
    return {
      text: `Сейчас активен режим: ${currentPersona.name}. Доступны: гений, тренер, дед и детектив.`,
      endSession: false,
      profile
    };
  }

  if (/^(смени|поменяй|переключи|следующий) (характер|режим|образ)$/.test(q) || /^режим:\s*/.test(q)) {
    const nextIdx = (PERSONA_ORDER.indexOf(profile.persona) + 1) % PERSONA_ORDER.length;
    const nextPersona = PERSONAS[PERSONA_ORDER[nextIdx]];
    return {
      text: nextPersona.switched,
      endSession: false,
      profile: { ...profile, persona: nextPersona.id }
    };
  }

  let targetPersonaId = null;
  if (/(включи|ставь|стань|режим|характер).*(гени|сарказм|обычн|стандарт)/.test(q)) targetPersonaId = "genius";
  else if (/(включи|ставь|стань|режим|характер).*(тренер|сержант|спорт|мотивац)/.test(q)) targetPersonaId = "coach";
  else if (/(включи|ставь|стань|режим|характер).*(дед|старик|ворчун)/.test(q)) targetPersonaId = "grandpa";
  else if (/(включи|ставь|стань|режим|характер).*(детектив|нуар|сыщик)/.test(q)) targetPersonaId = "detective";

  if (targetPersonaId) {
    const nextPersona = PERSONAS[targetPersonaId];
    return {
      text: nextPersona.switched,
      endSession: false,
      profile: { ...profile, persona: nextPersona.id }
    };
  }

  // 4. Управление долговременной памятью (очистка, чтение, запись)
  if (/^(забудь все|очисти память|сотри память|удали память)$/.test(q)) {
    return {
      text: "Готово. Я полностью очистил долговременную память о тебе.",
      endSession: false,
      profile: { ...profile, facts: [] }
    };
  }

  if (/^(что ты (обо мне )?(помнишь|знаешь)|покажи память|моя память)$/.test(q)) {
    if (profile.facts.length === 0) {
      return {
        text: "В моей долговременной памяти пока пусто. Скажи: «Запомни, что…», и я сохраню это.",
        endSession: false,
        profile
      };
    }
    return {
      text: `Вот что я о тебе помню: ${profile.facts.join(". ")}.`,
      endSession: false,
      profile
    };
  }

  // Запись произвольного факта: «Запомни, что я люблю кофе» / «Запомни мой город Екатеринбург»
  const rememberRegex = /^(?:джон[\s,]+)?(?:запомни(?:\s+что)?|запиши(?:\s+что)?|сохрани(?:\s+что)?)\s*[,:-]?\s+(.+)$/i;
  const rememberMatch = rememberRegex.exec(cleanText);
  if (rememberMatch) {
    const rawFact = rememberMatch.at(1) || "";
    const fact = rawFact.replace(/[.!?]+$/, "").trim().slice(0, MAX_MEMORY_FACT_CHARS);
    if (fact.length >= 2) {
      const updatedFacts = [
        ...profile.facts.filter(f => f.toLowerCase() !== fact.toLowerCase()),
        fact
      ].slice(-MAX_MEMORY_FACTS);
      return {
        text: `Записал в долговременную память: ${fact}.`,
