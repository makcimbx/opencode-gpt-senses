# Проверка доставки

`npm test` проверяет загрузку плагина, генерацию образцов и обезличивание отчёта без запросов к модели. Нужны Node, FFmpeg с `flite`, FFprobe и OpenCode V2. Путь к исполняемому файлу OpenCode можно задать переменной `SENSES_CLI`.

Ручной запуск с действующим входом OpenCode расходует лимит выбранного маршрута:

```
node probe/run.js direct
node probe/run.js sleev
node probe/run.js cx
node probe/run.js codex
```

`direct` запускает OpenCode с отдельным пустым каталогом конфигурации. Остальные команды используют настроенные плагины и провайдеры. Проба создаёт архивированную сессию в профиле OpenCode. В ней остаётся обычная история с тестовыми файлами. Временный каталог удаляется после пробы.

Четыре хода: вложение WAV, два вызова с разными PNG и WAV, затем повтор обоих ответов без инструмента. В JSONL `context` — части до проверки модальностей, `result` — результат инструмента, `transport` — структура запроса на доступном хуке. `sdk` показывает вход в существующий fetch провайдера, не выход из шлюза. Сопоставьте хеши `invoke` и `result`, порядок частей, `expected` и `actual` (только слова из словаря пробы и `missing`). `passed` сравнивает слова, а не маршрут. Для прямого доступа требуется наблюдаемая отправка на `chatgpt`, для Sleev дополнительно сверяйте настройки локального прокси. Отсутствие наблюдений не доказывает доставку.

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
