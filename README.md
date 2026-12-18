# Повтор+ · Retry Plus

Расширение для SillyTavern: тихо повторяет неудачные ответы модели.

## Что ловит

- **Сеть и сервер** — 429 «слишком много запросов» (если сервер написал, сколько подождать, ждёт ровно столько, но не больше 2 минут), ошибки 5xx, обрыв связи, занятый прокси: «All available accounts exhausted», «Upstream service temporarily unavailable», «overloaded», даже если прокси отдал их с кодом 403 или 400.
- **Цензура** — блок промпта или ответа: `PROHIBITED_CONTENT`, `SAFETY`, `content_filter`, «Prompt was blocked» у Google AI Studio, «blocked by content safety filters… sensitive words» у Vertex, «Content Exists Risk» у DeepSeek, «inappropriate content» у прокси.
- **Пустой ответ** — модель ничего не написала или только «подумала», «Candidate text empty», `empty_content`, `MALFORMED_RESPONSE`.
- **Зависание** — ответ не начался за N секунд или стрим замолчал посреди ответа.
- **Обрыв на середине** — если ответ уже пошёл и оборвался, расширение само делает новый свайп или «Продолжить» (оборванный кусок остаётся в свайпах). Перед этим 3 секунды на «Отмену» (или нажмите «Сейчас», чтобы не ждать); если за это время вы переключили чат, удалили, свайпнули или отправили сообщение, починка отменяется сама. Фоновые запросы других расширений так не чинятся, только повторяются при ошибке.
- **Свои фразы** — можно добавить текст ошибки своего прокси, и на него тоже будет повтор.

Неудачная попытка не попадает в чат: стрим придерживается, пока не начнётся настоящий ответ, поэтому от неё не остаётся пустых сообщений и лишних «мыслей».

**Не повторяет** то, что повтором не исправить, чтобы не тратить попытки и деньги:

- неверный ключ, 400 «плохой запрос», слишком длинный контекст;
- закончился баланс или квота у прокси (`insufficient_user_quota`, «余额不足», «Not enough quota»);
- бан аккаунта (Prohibited Use Policy violations);
- модели нет в пуле: 404, «No available channel for model…», `model_not_found`;
- лимит на сегодня или на много часов, если ключ ваш собственный. Через прокси повторяет: у него могут быть другие ключи.

## Объясняет, что случилось

Если повтор не поможет или попытки закончились, над полем ввода появится объяснение простыми словами: «Ключ не подошёл», «Закончился баланс», «Чат не помещается в модель», «Модели не подошла настройка temperature» — и что с этим делать. Оно остаётся, пока вы его не закроете, не отправите сообщение или не перейдёте в другой чат.

- **«Подробнее»** показывает саму ошибку целиком. Со стримингом это тот же текст, что в окне Таверны или в Termux. Без стриминга Таверна часто передаёт странице только пару слов вроде «Bad Request»: тогда плашка подскажет, что полный текст нужно смотреть в её окне.
- Если причина неясна, так и написано: расширение не угадывает.
- Ошибки фоновых запросов других расширений объясняются только в журнале.
- Сервис иногда вписывает в текст ошибки часть вашего ключа. Проверьте это, прежде чем показывать кому-то скриншот.

Трогает только запросы генерации текста. Картинки, обновление расширений, сохранение настроек и запросы других расширений идут мимо него, без повторов.

## Удобства

- Повторов от 1 до 30, или 0 — без ограничения: пока не нажмёте «Хватит» или «Стоп» (между попытками всё равно не меньше секунды).
- Не ждёт зря: пустой ответ и цензура повторяются сразу (после третьего раза подряд — через секунду), пауза нужна только при сбоях сети и сервера. Если она растёт, то не дольше 15 секунд, а после 429 и занятого прокси — до минуты.
- Настройки применяются сразу, перезагружать Таверну не нужно.
- Индикатор над полем ввода: какая ошибка, какая попытка, сколько ждать, кнопки «Сейчас» (повторить, не дожидаясь паузы) и «Хватит».
- Журнал сессии: что ломалось, почему и чем закончилось.
- Русский и английский интерфейс.
- Кнопка «Стоп» Таверны останавливает и ожидание между попытками.
- «Тестовое сообщение» проверяется одним запросом, без лишних попыток.

## Установка

В Таверне: **Расширения → Установить расширение**, вставьте ссылку

```
https://github.com/alewwi/RetryPlus
```

Настройки — в панели расширений, блок «Повтор+».

Если стоит старое расширение Fetch Retry, выключите его: иначе ошибки будут повторяться дважды. «Повтор+» предупредит об этом в своей панели.

## Проверка

```
node --test tests/fetch.test.mjs
```

---

# Retry Plus

A SillyTavern extension that quietly retries failed replies:

- network and server errors (429, waiting as long as the server asks, up to 2 minutes; 5xx, busy proxy pools such as "All available accounts exhausted", whatever status they come with);
- censorship blocks (`PROHIBITED_CONTENT`, `content_filter`, blocked prompts, Vertex "sensitive words", DeepSeek "Content Exists Risk");
- empty replies, hanging requests and streams that go silent.

When a reply breaks off midway it makes a new swipe or continues by itself, after a 3-second countdown you can skip or cancel (switching chats, deleting, swiping or sending a message cancels it too). Background requests from other extensions are retried on errors but never repaired this way. A failed try never reaches the chat.

It does not retry what a retry cannot fix: a wrong key, a bad request, a too-long prompt, an empty balance, a banned account, a model missing from the proxy's pool, a limit on your own key that will not come back soon. Only text generation requests are touched; images, extension updates and other extensions' requests pass through untouched.

From 1 to 30 retries, or 0 for no limit: it keeps trying until you press Stop (at least a second between tries). Empty and censored replies are retried right away (from the fourth time in a row, after a second); the pause is for network and server errors and grows to 15 seconds at most, or to a minute after 429 and a busy proxy. The Now button skips it. Settings apply at once, without a reload. Russian and English interface.

When a retry will not help, or the tries have run out, a bar above the input says in plain words what happened and what to do: a wrong key, an empty balance, a chat that does not fit, a setting the model does not accept. Details shows the error itself. With streaming it is the same text as in the SillyTavern console; without it SillyTavern often passes on only the status words, and the bar says so. An unclear error is called unclear. Services sometimes quote a part of your key in the error, so check before you share a screenshot.

## Install

In SillyTavern: **Extensions → Install extension**, paste `https://github.com/alewwi/RetryPlus`. Turn off the old Fetch Retry extension if you have it.

## Credits and license

Started from the idea of [Fetch Retry](https://github.com/Hikarushmz/fetch-retry) by Jxxy / Hikarushmz and rewritten from scratch. Licensed under GPL-3.0, like the original (see `LICENSE`).
