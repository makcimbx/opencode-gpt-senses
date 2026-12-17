# Проверка доставки

`npm test` проверяет загрузку плагина, генерацию образцов и обезличивание отчёта без запросов к модели. Нужны Node, FFmpeg с `flite`, FFprobe и OpenCode V2. Путь к исполняемому файлу OpenCode можно задать переменной `SENSES_CLI`.

`node --test probe/chat-http.test.js` запускает настоящий CLI в отдельном
профиле с локальным сервером Chat. Для встроенных `openai-compatible` и
`openai/chat` проверяются наличие четырёх инструментов, передача вложенного
WAV и возврат JPEG и WAV из `read_video` без дубликатов и служебных маркеров.
Тест проверяет запрос до шлюза. Для проверки распознавания моделью нужна
отдельная сессия с реальным провайдером.

Ручной запуск с действующим входом OpenCode расходует лимит выбранного маршрута.
Укажите `SENSES_CLI` и отдельный каталог данных с тестовым входом:
`SENSES_STABLE_HOME` для стабильной версии, `SENSES_DEV_HOME` для dev.
Каждый путь задаёт `XDG_DATA_HOME` (родитель `opencode`). Не используйте
рабочую базу или один каталог для разных сборок. `OPENCODE_DB` сбрасывается.

```
node probe/run.js direct
node probe/run.js sleev
node probe/run.js cx
node probe/run.js codex
```

`direct` запускает OpenCode с отдельным пустым каталогом конфигурации. Остальные команды по умолчанию используют настроенные плагины и провайдеры. Если GPT Senses уже установлен, задайте `SENSES_PROVIDER_CONFIG` — JSON с `plugins` (абсолютные пути к плагинам провайдеров), `provider` и/или `providers` для отдельной конфигурации без GPT Senses. Для Sleev сохраните локальный адрес и заголовки маршрута. Данные входа оставьте в профиле. Проба создаёт архивированную сессию в профиле OpenCode. В ней остаётся обычная история с тестовыми файлами. Временный каталог удаляется после пробы.

Четыре хода: вложение WAV, два вызова с разными PNG и WAV, затем повтор обоих ответов без инструмента. В JSONL `context` — части до проверки модальностей, `result` — результат инструмента, `transport` — структура запроса на доступном хуке. `sdk` показывает вход в существующий fetch провайдера, не выход из шлюза. Сопоставьте хеши `invoke` и `result`, порядок частей, `expected` и `actual` (только слова из словаря пробы и `missing`). Для прямого доступа требуется наблюдаемая отправка на `chatgpt`, для Sleev дополнительно сверяйте настройки локального прокси. Отсутствие наблюдений не доказывает доставку.

`native group` даёт исходный результат без пакета. В `trial group` явно
выбирается `native` для Responses или `compat` для Chat; `auto group` проверяет
автоматический выбор способа передачи. В режимах `trial` и `auto` проверяются также назначение,
ID и порядок хешей переданных частей. `auto thirty` читает `[0,30)` с речью
в конце, `auto overview` выбирает по текстовому обзору пять секунд,
`auto video` проверяет выбор по голосу. У `thirty` и `video` есть второй
ход без инструментов для проверки повторной отправки истории.

Изолированная проверка `context` 16 декабря без отправки запроса модели:
2.5.1, dev-1441 и dev-1467 дают `id` пользовательского сообщения. В API
[SessionDomain](https://github.com/anomalyco/opencode/blob/dev/packages/plugin/src/promise/session.ts)
нет `asset`, в [Location.Info](https://github.com/anomalyco/opencode/blob/dev/packages/schema/src/location.ts)
нет `environmentID`. Индекс отложен. Тесты проверяют только видимые источники,
отказ по ключу из сводки и повторную проверку разрешений на файлы.

## OpenCode 2.6.0, 17 декабря 2026

С разрешения пользователя пробы выполнены в основном профиле с отдельной
конфигурацией провайдеров и тестовыми файлами. В `auto` использованы исходники
без проверки версии OpenCode. Три этапа `group`: короткий WAV / два
параллельных результата PNG и WAV / повтор без инструментов.

| Маршрут | Без пакета | `auto` | Слова из WAV в `auto` |
|---|---|---|---|
| direct, ChatGPT WS | + / + / + | + / + / + | elephant tiger candle |
| Sleev, локальный WS | − / + / + | + / + / + | apple lemon rocket |
| cx, локальный SDK Chat | − / − / − | + / + / + | apple window river |
| codex, локальный SDK Chat | − / − / − | + / + / + | piano cookie rocket |

Без пакета через Sleev вложение дошло до WS без изменений, но модель
ответила `missing`. С пакетом `read_audio` передал его как результат
инструмента. У `cx` и `codex` без адаптации до SDK дошли только изображения.
В `auto` на всех четырёх маршрутах совпали слова, цвета, порядок, хеши и ID.

До удаления таблицы версий на этой же сборке прошли `direct auto overview`,
`cx auto thirty` и `sleev auto video` с продолжением. Для видео отдельная
загрузка со стороны Core осталась `unconfirmed`. На локальном имитаторе
Responses проверено сжатие: из трёх 30-секундных записей осталась последняя
(1 280 060 байт Base64), оригиналы длинного WAV и анимированного GIF не передавались.

## Сжатие истории, 16 декабря 2026

Временные профили OpenCode, реальный CLI и локальный имитатор Responses.
Вызов `ctx.session.compact({sessionID})` ставили в очередь после получения
третьего результата `read_audio` или при первом запросе с вложением.
На стороне имитатора сверяли Base64 исходного файла и сумму длин Base64 WAV
в каждом запросе. В каждом прогоне после основного запроса наблюдали два
HTTP-запроса с `kind: "compaction"`. Результат в таблице относится к каждому из них.

| Сценарий | До исправления | После |
|---|---|---|
| dev-1467, три результата по 30 с, основной запрос по WS или HTTP | 3 840 180 байт | 1 280 060 байт, только последний WAV |
| dev-1441 и dev-1467, вложение WAV 90 с | Весь исходник | Только описание |
| 2.5.1 и dev-1467, анимированный GIF | Весь исходник | Только описание |

В основных запросах не было исходных вложений, каждый из трёх выбранных
фрагментов дошёл на своём шаге. На dev использовали `openai/gpt-6.3-astra`
и явный `native`, на 2.5.1 — доступный в изолированном каталоге `openai/gpt-5.4`
с явным профилем `responses` и `compat`. Проба проверяет сборку запросов Core,
а не распознавание провайдером или доступность звука по подписке.
`probe/delivery.test.js` дополнительно проверяет видеовложение, сохранение
кадров и ID, неизменность истории и изоляцию от основного запроса и `off`.

## Сравнение 16 декабря 2026

Текущие теги `@opencode/cli`: `2.5.1` и `0.0.0-dev-1467`. Для этого
прогона по согласованию использован основной профиль 2.5.1, отдельная база
для dev и временные рабочие каталоги. В `group` сверены адрес назначения,
число медиаинструментов (0 без пакета, 4 с ним), случайные слова и цвета.
С пакетом дополнительно сверены хеши медиа, порядок частей и ID результатов.
Прогоны с установленной глобально 0.1.0 или с прямым адресом вместо Sleev
исключены и повторены с явной конфигурацией провайдеров.

В ячейках — **WAV пользователя / два параллельных результата / повтор**.
«−» означает потерю звука, хотя цвета кадров распознаны.

| Маршрут | 2.5.1 без пакета | 2.5.1 `auto` | dev-1467 без пакета | dev-1467 `trial` |
|---|---|---|---|---|
| direct, ChatGPT WS | − / − / − | + / + / + | + / + / + | + / + / + |
| Sleev, локальный WS | − / − / − | + / + / + | − / + / + | + / + / + |
| cx, локальный SDK Chat | − / − / − | + / + / + | − / − / − | + / + / + |
| codex, локальный SDK Chat | − / − / − | + / + / + | − / − / − | + / + / + |

На dev-1467 прямой WAV через Sleev дошёл неизменным до WS, но модель
ответила `missing`. С пакетом обе сборки читали это вложение инструментом.
В Chat без пакета до SDK дошли только две картинки, с адаптацией при
повторе — все пять частей (вложение и две пары PNG/WAV). Новые способы
входа на `api.openai.com` в сравнение не входили.

После включения dev-1467 в таблицу `auto` повторили `group` на всех четырёх
маршрутах. На `direct`, `sleev` и `codex` прошли все три этапа. На `cx` в
первой пробе SDK получил один WAV, но в ответе на вложение не хватало первого
слова из трёх; параллельные результаты и повтор прошли. В отдельной пробе
`cx auto group` с новой записью совпали все три ответа, хеши и ID результатов.
Автоматических повторов в плагине нет.

Также прошли `thirty` с продолжением на 2.5.1 (`cx auto`) и dev-1467
(`direct trial`), `direct auto overview` и `direct auto video` с продолжением
на 2.5.1. В последнем случае WS показал 0, 0, 1, 9 медиачастей, затем 10
при повторе. Статус отдельных загрузок Core — `unconfirmed`.

## Локальное видео, 16 декабря 2026

На 2.5.1 и dev-1467 нет подтверждённого клиентского `video_read`.
[OpenCode #70277](https://github.com/anomalyco/opencode/pull/70277) реализует
размещённый вариант Responses с Files и отвергает `execution: "client"`.
`cx` и `codex` используют Chat, а [OmniRoute #22771](https://github.com/cheaper-inference/OmniRoute/pull/22771)
относится к Responses. Плагин не объявляет этот инструмент. `probe/media.test.js`
проверяет локальный `read_video` без `video_id` на MP4 из вложения и по пути.

Трасса `video` проверяет WS, SDK и видимые в `http.request` обращения Core
включая отдельные запросы до первого `context`. `upload: violation` означает
попытку загрузки, передачу исходника, размещённую ссылку, `video_read` или
незапрошенный предпросмотр. Отдельная загрузка проверена отрицательной
фикстурой. Хуки сессии не гарантируют видимость всего сетевого трафика Core,
поэтому при отсутствии нарушений `upload: unconfirmed` остаётся отдельным
результатом независимо от `passed` для фрагментов и ответов.

## Локальные анимации, 16 декабря 2026

FFmpeg и FFprobe `9.1-full_build-www.gyan.dev`, Windows. На файлах с
неравными задержками `gif`, `apng` и `webp_anim` через путь и `media:`
получены два составных кадра за `[0.25,1)` с `fps: 4`: 0,25 и 0,75 с.
Проверены пиксели после обрезки и отсутствие повторов. Длительности одного
прохода: 1 с, 1 с и 1,125 с соответственно (кодировщик WebP задаёт
последнюю задержку 375 мс). У APNG и WebP конец определён по последнему
кадру. Обзор обнаружил смену сцены на 0,25 с, `activeAudio: null`.

## Штатная доставка, 13 декабря 2026

OpenCode 2.5.1, GPT-6.3 Astra. В таблице — ответы из словаря пробы. Все восемь цветов совпали с образцами. На каждом маршруте продолжение повторило оба цвета в исходном порядке и `missing` вместо речи.

| Маршрут | Транспорт | WAV | Первый вызов | Второй вызов |
|---|---|---|---|---|
| direct | WS Responses, chatgpt.com/backend-api/codex | missing | red missing | green missing |
| sleev | WS Responses, локальный Sleev | missing | green missing | yellow missing |
| cx | SDK Chat, локальный Sleev → OmniRoute | missing | red missing | green missing |
| codex | SDK Chat, локальный Sleev → OmniRoute | missing | green missing | blue missing |

Во всех случаях `context` видел вложение и результаты `text,image,text,audio`. На отправке вложение стало текстом. В Responses оставались `input_text,input_image,input_text,input_text` с исходным `call_id`, в том числе в инкрементальных ответах инструмента. В Chat после текстового `tool` с исходным `tool_call_id` шли `text,image_url` пользователя. `input_audio` отсутствовал уже на стороне клиента. Это соответствует фильтру `unsupportedParts` после `context` в `session/model-request.ts` версии 2.5.1.

### Отдельный профиль dev

`0.0.0-dev-1441` содержит сериализацию `input_audio.audio_url` и две новые миграции БД. Результаты теста в независимом профиле со штатно перенесёнными подключениями:

| Маршрут | Транспорт | WAV | Первый вызов | Второй вызов |
|---|---|---|---|---|
| direct | WS Responses, chatgpt.com/backend-api/codex | sunshine window piano | orange banana zebra rabbit | yellow rocket garden candle |
| sleev | WS Responses, локальный Sleev | missing | green basket mountain banana | orange cookie apple rabbit |
| cx | SDK Chat, локальный Sleev → OmniRoute | missing | green missing | blue missing |
| codex | SDK Chat, локальный Sleev → OmniRoute | missing | yellow missing | purple missing |

В обоих WS-запросах у пользователя появился `input_audio.audio_url`, у инструмента — `input_text,input_image,input_text,input_audio.audio_url` с исходным `call_id`. На прямом маршруте совпали все слова. Через Sleev вложение дважды дало `missing` при корректной отправке из OpenCode, но оба раза звук инструментов распознан. Где именно после отправки теряется вложение, не установлено. У обоих псевдонимов OmniRoute картина прежняя: звук есть в `context`, но исчезает до SDK fetch. Во всех четырёх случаях продолжение воспроизвело ответы инструментов в исходном порядке, ассоциации вызовов сохранились.

Для нового входа в отдельном окне PowerShell с установленной тестовой сборкой:

```powershell
$env:SENSES_CLI = "$env:TEMP\opencode\gpt-senses-dev1441\node_modules\@opencode\cli-windows-x64\bin\opencode.exe"
$env:SENSES_DEV_HOME = "$env:LOCALAPPDATA\gpt-senses-dev"
$env:XDG_DATA_HOME = $env:SENSES_DEV_HOME
Remove-Item Env:OPENCODE_DB -ErrorAction SilentlyContinue
& $env:SENSES_CLI auth login openai --standalone
& $env:SENSES_CLI auth login omniroute --standalone
```

Для OpenAI выбрать вход ChatGPT. После подключения повторить четыре команды пробы в том же окне.

## Адаптация, 2.5.1

Добавьте `compat` после имени маршрута, например `node probe/run.js direct compat`.
Для параллельных вызовов: `node probe/run.js cx compat group`. При проверке `cx`
два разных `tool_call_id` сохранились в двух ответах `tool`, затем в одном `user`
шли две группы `text,text,image_url,text,input_audio` с `data` и `format`.
Ответы `blue window ocean cookie` и `red apple elephant garden` совпали и при повторе.
На прямой подписке инкрементальные WS-запросы включали только новый результат
с исходным ID, подписями, `input_image` и `input_audio.audio_url`.

Повторная слепая проба, все ответы инструментов и продолжения совпали:

| Маршрут | WAV | Первый вызов | Второй вызов |
|---|---|---|---|
| direct | garden apple banana | green mountain zebra tiger | purple candle basket window |
| cx | banana lemon candle | blue rabbit basket sunshine | orange elephant zebra cookie |
| codex | lemon window piano | orange tiger garden river | yellow candle zebra elephant |
| sleev | missing | green elephant candle garden | yellow sunshine basket piano |

У `openai` через Sleev передача вложения как пользовательского аудио не подтверждена
ни на одной сборке. Для этого сочетания проверен только звук из результата инструмента.

## Итоговый пакет: выбор по голосу

`node probe/run.js direct auto video` (подставьте нужный маршрут) создаёт
24-секундный MP4. Во всех восьми сессиях сначала передан только текст,
`get_media_info` вернул метаданные, `read_audio` — звук `[0,3)`, затем
`read_video` — восемь пар метка/JPEG и один WAV за выбранные четыре секунды.
Других интервалов не было. ID результатов совпали. В WS передавался новый
результат, в Chat — история с одним экземпляром каждой части на запрос.
В `auto` наблюдение SDK установлено перед пакетом для просмотра тела после
адаптации, до отправки через существующий fetch.

| Сборка | Маршрут | Звук инструмента | Интервал | Ответ Astra |
|---|---|---|---|---|
| 2.5.1 | direct | WS compat | 9–13 | purple yellow rabbit apple lemon |
| 2.5.1 | sleev | WS compat | 19–23 | blue green lemon tiger rocket |
| 2.5.1 | cx | Chat compat | 11–15 | green yellow banana sunshine candle |
| 2.5.1 | codex | Chat compat | 16–20 | blue purple piano zebra ocean |
| dev-1441 | direct | WS native | 10–14 | blue red candle rocket basket |
| dev-1441 | sleev | WS native | 9–13 | purple blue elephant garden banana |
| dev-1441 | cx | Chat compat | 7–11 | blue red banana tiger cookie |
| dev-1441 | codex | Chat compat | 11–15 | blue yellow window piano garden |

`node probe/run.js direct auto large` на 2.5.1: для WAV больше 20 МиБ
первый запрос содержал только текст, после метаданных выбран `[655,660)`.
Ответ `banana cookie piano` совпал. `node probe/run.js direct auto sources`:
вложение MP4, WAV по пути с пробелами и найденный через `glob` FLAC дали
длительности `3 5 7` только через метаданные.

## Короткое вложение, пара вызовов и продолжение

`node probe/run.js direct auto group` (замените `direct` на нужный маршрут).
В `auto` проверяются также транспорт, назначение, ID результатов и количество
медиачастей. Каждый из двух ответов инструмента и повтор обоих ответов совпали
на всех маршрутах. Результаты распознавания WAV в успешных сессиях:

| Сборка | direct | sleev | cx | codex |
|---|---|---|---|---|
| 2.5.1 | piano ocean river | piano elephant mountain | garden tiger ocean | piano candle lemon |
| dev-1441 | garden ocean window | river tiger rocket | mountain rabbit lemon | window tiger basket |

Вместо `missing` на 2.5.1 и в Chat на dev получен звук. У Sleev вложение
прошло через `get_media_info` и `read_audio` на обеих сборках. На прямом
dev два первых прогона дали только два из трёх слов вложения в словаре
пробы, хотя WS передал одну аудиочасть. Для контроля добавлена сверка байтов
`intact`: на свежих примерах с пакетом и без него WAV совпал побайтно и
все три слова распознаны. В полном запросе одна копия вложения и по одному
WAV на результат, в инкрементальном — только два новых результата.

## Переключение и откат

`node probe/run.js sleev auto switch` продолжает одну сессию через Sleev →
OmniRoute `cx` → OmniRoute `codex` с `off` → Sleev. На 2.5.1 и dev-1441
число медиаинструментов в запросе менялось как 3 → 3 → 0 → 3. При `off`
в Chat не добавлялся звук из истории. При возврате оба результата пришли
с исходными ID и были воспроизведены в порядке вызовов:

- 2.5.1: `red window sunshine banana`, `orange tiger river rabbit`;
- dev-1441: `yellow piano ocean lemon`, `purple tiger rocket cookie`.

Для каждой сборки и маршрутов `sleev` и `cx` сравните:

```
node probe/run.js sleev off plain
node probe/run.js sleev native plain
```

Здесь `native` — запуск пробы **без регистрации** пакета GPT Senses, а `off` —
с регистрацией и отключением для выбранной модели. Во всех восьми сессиях
запрос `apple` прошёл без инструментов, а штатный `read` вернул три случайных
слова из `sample.txt` без медиачастей. На dev в режиме Code Mode `read`
выполнялся внутри `execute`, поэтому на транспорт выходил только ID `execute`.
