// Retry Plus: interface strings. Russian when SillyTavern runs in Russian, English otherwise.

const STRINGS = {
    en: {
        title: 'Retry Plus',
        tagline: 'Quietly retries failed replies. Changes apply at once, no reload.',
        enable: 'Enabled',
        conflict: 'The old Fetch Retry extension is also active. Turn it off, or every error will be retried twice.',

        journal: 'This session',
        journalEmpty: 'No failures yet. When a reply breaks, its attempts will show up here.',
        statSaved: 'saved',
        statLost: 'lost',
        statCut: 'cut',
        clear: 'Clear',

        attempts: 'Attempts',
        attemptsHint: 'extra tries after the first',
        attemptsHintZero: 'no limit: until you press Stop',
        pause: 'Pause',
        pauseHint: 'for network and server errors',
        sec: 's',
        backoff: 'Wait a little longer each time',
        backoffHint: 'Up to 15 s; after 429 and a busy proxy, up to a minute. Empty and censored replies are retried right away.',

        catchTitle: 'What to catch',
        kNetwork: 'Network and server',
        kNetworkHint: '429 too many requests, 5xx, lost connection, busy proxy ("all accounts exhausted"). Empty balance, bans and a model missing from the pool are not retried',
        kCensor: 'Censorship',
        kCensorHint: 'blocked prompt or reply, PROHIBITED_CONTENT, content_filter, "sensitive words"',
        kEmpty: 'Empty reply',
        kEmptyHint: 'the model wrote nothing, or only thoughts',
        kStall: 'Hanging',
        kStallHint: 'no answer for {0} s, or the stream went silent for {1} s',

        cutTitle: 'If a reply breaks off midway',
        cutSwipe: 'New swipe',
        cutContinue: 'Continue',
        cutNotify: 'Just tell me',
        cutHintSwipe: 'A new swipe is made by itself. The broken part stays in the swipes, nothing is lost.',
        cutHintContinue: 'The model picks up the broken reply where it stopped.',
        cutHintNotify: 'The reply stays as it is. Retry Plus only tells you it broke off and offers a swipe or Continue.',

        more: 'Fine tuning',
        startTimeout: 'Wait for the reply to start',
        stallTimeout: 'Silence in the stream',
        rateDelay: 'Pause after 429 and a busy proxy',
        zeroOff: '0 = off',
        holdReasoning: 'Hide thoughts until the answer starts',
        holdReasoningHint: 'So a failed try leaves no stray thoughts behind.',
        checkShort: 'Treat very short replies as failed',
        checkShortHint: 'Only for chat replies. Tests, summaries and other quiet requests are never checked.',
        minChars: 'Shorter than',
        chars: 'characters',
        phrases: 'My error phrases',
        phrasesHint: 'One per line. If an error or reply contains it, try again. /regex/i works too.',
        showIndicator: 'Show the indicator above the input',
        debug: 'Detailed log in the console (F12)',

        // indicator
        iRetry: '{0} · attempt {1} of {2}',
        iRetryNoLimit: '{0} · attempt {1}',
        iIn: 'in {0} s',
        iNow: 'trying…',
        iGoNow: 'Now',
        iStop: 'Stop',
        iRecovered: 'Done on attempt {0}',
        iGaveUp: 'Gave up after {0} attempts: {1}',
        iCut: 'The reply broke off: {0}',
        iCutSwipe: 'New swipe in {0} s',
        iCutContinue: 'Continuing in {0} s',
        iCancel: 'Cancel',
        stepLess: 'Less',
        stepMore: 'More',
        iDoSwipe: 'New swipe',
        iDoContinue: 'Continue',
        iCutLimit: 'Too many breaks in a row, auto-repair paused.',

        // kinds
        network: 'network',
        server: 'server error',
        rate: 'too many requests',
        censor: 'censorship',
        empty: 'empty reply',
        timeout: 'no answer',
        stall: 'stream went silent',
        short: 'too short',
        custom: 'your phrase',
        fatal: 'error',
        cut: 'no ending',
        cancelled: 'stopped',

        // journal rows
        rSaved: 'saved on attempt {0}',
        rLost: 'did not help',
        rCut: 'broke off',
        rPass: 'not retried',
        rStopped: 'you stopped it',
        typeQuiet: 'background',
        typeChat: 'chat',
    },
    ru: {
        title: 'Повтор+',
        tagline: 'Тихо повторяет неудачные ответы. Настройки работают сразу, без перезагрузки.',
        enable: 'Включено',
        conflict: 'Старое расширение Fetch Retry тоже включено. Выключите его, иначе каждая ошибка будет повторяться дважды.',

        journal: 'За эту сессию',
        journalEmpty: 'Сбоев пока не было. Когда ответ сломается, здесь появятся его попытки.',
        statSaved: 'спасено',
        statLost: 'не вышло',
        statCut: 'оборвалось',
        clear: 'Очистить',

        attempts: 'Попытки',
        attemptsHint: 'сколько раз повторить после первой',
        attemptsHintZero: 'без ограничения: пока не нажмёте «Хватит» или «Стоп»',
        pause: 'Пауза',
        pauseHint: 'при сбоях сети и сервера',
        sec: 'с',
        backoff: 'С каждым разом ждать чуть дольше',
        backoffHint: 'До 15 с, а после 429 и занятого прокси до минуты. Пустой ответ и цензура повторяются сразу.',

        catchTitle: 'Что ловить',
        kNetwork: 'Сеть и сервер',
        kNetworkHint: '429 «слишком много запросов», ошибки 5xx, обрыв связи, занятый прокси («all accounts exhausted»). Пустой баланс, бан и модель, которой нет в пуле, не повторяет',
        kCensor: 'Цензура',
        kCensorHint: 'блок промпта или ответа, PROHIBITED_CONTENT, content_filter, «sensitive words»',
        kEmpty: 'Пустой ответ',
        kEmptyHint: 'модель ничего не написала или только подумала',
        kStall: 'Зависание',
        kStallHint: 'ответ не начался за {0} с или стрим замолчал на {1} с',

        cutTitle: 'Если ответ оборвался на середине',
        cutSwipe: 'Новый свайп',
        cutContinue: 'Продолжить',
        cutNotify: 'Только сказать',
        cutHintSwipe: 'Новый свайп появится сам. Оборванный кусок остаётся в свайпах, ничего не теряется.',
        cutHintContinue: 'Модель допишет оборванный ответ с того места, где он прервался.',
        cutHintNotify: 'Ответ останется как есть. «Повтор+» только скажет, что он оборвался, и предложит свайп или «Продолжить».',

        more: 'Тонкая настройка',
        startTimeout: 'Ждать начала ответа',
        stallTimeout: 'Тишина в стриме',
        rateDelay: 'Пауза после 429 и занятого прокси',
        zeroOff: '0 = выкл.',
        holdReasoning: 'Прятать размышления до начала ответа',
        holdReasoningHint: 'Чтобы от неудачной попытки не оставались лишние мысли.',
        checkShort: 'Слишком короткий ответ считать ошибкой',
        checkShortHint: 'Только для ответов в чате. Тест, пересказы и другие фоновые запросы не проверяются.',
        minChars: 'Короче',
        chars: 'символов',
        phrases: 'Мои фразы ошибок',
        phrasesHint: 'По одной на строку. Если ошибка или ответ содержит фразу, попробовать снова. Можно /регулярку/i.',
        showIndicator: 'Показывать индикатор над полем ввода',
        debug: 'Подробный журнал в консоли (F12)',

        iRetry: '{0} · попытка {1} из {2}',
        iRetryNoLimit: '{0} · попытка {1}',
        iIn: 'через {0} с',
        iNow: 'пробую…',
        iGoNow: 'Сейчас',
        iStop: 'Хватит',
        iRecovered: 'Получилось с {0}-й попытки',
        iGaveUp: 'Не вышло и с {0}-й попытки: {1}',
        iCut: 'Ответ оборвался: {0}',
        iCutSwipe: 'Новый свайп через {0} с',
        iCutContinue: 'Продолжу через {0} с',
        iCancel: 'Отмена',
        stepLess: 'Меньше',
        stepMore: 'Больше',
        iDoSwipe: 'Новый свайп',
        iDoContinue: 'Продолжить',
        iCutLimit: 'Слишком много обрывов подряд, автопочинка на паузе.',

        network: 'сеть',
        server: 'ошибка сервера',
        rate: 'слишком много запросов',
        censor: 'цензура',
        empty: 'пустой ответ',
        timeout: 'нет ответа',
        stall: 'стрим замолчал',
        short: 'слишком коротко',
        custom: 'ваша фраза',
        fatal: 'ошибка',
        cut: 'без концовки',
        cancelled: 'остановлено',

        rSaved: 'спасён с {0}-й попытки',
        rLost: 'не помогло',
        rCut: 'оборвался',
        rPass: 'не повторяли',
        rStopped: 'вы остановили',
        typeQuiet: 'фоновый',
        typeChat: 'чат',
    },
};

let lang = 'en';

export function setLanguage(locale) {
    lang = String(locale || '').toLowerCase().startsWith('ru') ? 'ru' : 'en';
}

export function getLanguage() {
    return lang;
}

/** tr('iRetry', a, b, c) fills {0}, {1}, {2} */
export function tr(key, ...args) {
    const str = STRINGS[lang]?.[key] ?? STRINGS.en[key] ?? key;
    return str.replace(/\{(\d+)\}/g, (_, i) => String(args[Number(i)] ?? ''));
}

export const _strings = STRINGS;
