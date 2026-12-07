# Теги джобы, ID регресса и ревью тест-дизайна — план доработок

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** закрыть два бага конвейера автотестов (несколько тегов теряются при
запуске джобы; регрессным кейсам выдаётся заглушка вместо существующего
`@TmsLink`) и добавить на `/conveyor:create-autotest-plan` ревьюера
тест-дизайна, который убирает дубли и кейсы-пересказы требований.

**Architecture:** всё, что можно проверить детерминированно, уходит в скрипты
(`ci-tags.mjs`, `lib/tms-links.mjs`, `validate-artifact --repo`,
`tms-cases coverage/parse`). Модели остаётся только то, что требует суждения:
тест-дизайн. Для него заводим отдельного субагента `test-design-reviewer`,
которого зовёт ТОЛЬКО `/conveyor:create-autotest-plan`; цикл спора — общий
`_review-loop.md`, в нём этот агент играет роль ревьюера. Общий `reviewer` не
меняется и на этом этапе не участвует. Баг 2 закрываем тремя барьерами: план, код, выгрузка в
Zephyr. Ошибка, пропущенная на одном этапе, ловится на следующем.

**Tech Stack:** Node ESM (`.mjs`) без зависимостей; тестовый контур один:
`node scripts/check.mjs` (сейчас 402 ok, зелёный); дистрибутивы собирает
`node scripts/build.mjs`.

**Исходная постановка (2026-12-07):**
1. баг: команда `/conveyor:run-auto-test` — запуск джобы реально происходит
   без тегов, хотя по MCP переданы (только когда тегов несколько). В исходном
   сообщении команда была названа `update-tms` по ошибке — уточнено
   пользователем 2026-12-07;
2. баг: если в плане есть регрессионные ТК, им присваивается новый
   идентификатор вместо существующего `TmsLink` из проекта;
3. при формировании плана нужен ревьюер, который с помощью тест-дизайна
   оптимизирует тест-кейсы, убирает дубли и оставляет только ТК, которые
   проверяют функционал, а не пересказывают требования.

---

## Диагноз

### Баг 1 — теги
- Теги в Jenkins передаёт `/conveyor:run-auto-test`, шаг 5
  (`core/stages/run-auto-test.md:88-101`).
- Формат параметра нигде не задан. Сказано только «подтверждённые теги — в
  параметр `TAGS`» (`run-auto-test.md:95-96`). Теги собирает модель (руками из
  `@Tag("...")`), а пользователь выбирает их в AskUserQuestion
  с `multiSelect`, то есть списком.
- Один тег модель передаёт строкой `"api"`, и всё работает. Несколько тегов
  она передаёт массивом `["api","api_regress"]` (или строкой с пробелами).
  Jenkins принимает параметры строками: массив MCP-сервер или Jenkins
  отбрасывает, и сборка идёт с умолчанием `TAGS` (пусто), то есть «без тегов».
  **Гипотеза, проверяется в Task A0.**
- После запуска этап не сверяет, с какими параметрами Jenkins реально запустил
  сборку. Поэтому в отчёт попадают теги, которых у сборки не было, и ошибка
  не видна.

### Баг 2 — ID регресса
- Агенту плана велено брать реальный `@TmsLink` у существующих тестов
  (`core/prompts/qa-autotest-engineer.md:64-72, 97-100`), но проверки нет.
  `validate-artifact` проверяет только формат и уникальность ID
  (`core/scripts/validate-artifact.mjs:198-222`), в репозиторий автотестов не
  смотрит.
- Ошибка расползается дальше:
  - `implement-auto-test`: у строки «переиспользуется без правок» с заглушкой
    `tms-cases coverage` не находит ID в коде (`missing`). Агент «чинит» это,
    вписывая заглушку в `@TmsLink` существующего теста. Coverage этого не
    замечает: `branchChanges` собирает снятые ключи (`removed`), но
    использует их только для фильтра `extra`
    (`core/scripts/tms-cases.mjs:704-766, 856-866`);
  - `update-tms`: строка с заглушкой — это `kind: new`
    (`tms-cases.mjs:393-395`). Этап создаёт в Zephyr дубль кейса, а `apply`
    переписывает `@TmsLink` старого теста на новый ключ, и история прогонов
    старого кейса отрывается.

### Ревьюер тест-дизайна
- На `create-autotest-plan` цикл ревью сейчас явно выключен
  (`core/stages/create-autotest-plan.md:79-81`), и это закреплено тестом
  (`scripts/check.mjs:1409-1422`).
- У общего ревьюера нет домена для плана тестов: есть только `autotests`
  (по коду тестов, `core/prompts/reviewer.md:63-73`). Расширять его не будем
  (решение пользователя, 2026-12-07): тест-дизайн — отдельная экспертиза со
  своим чек-листом, и нужен он на одном этапе. Отдельный агент держит промпт
  коротким и не размывает домены общего `reviewer`.

---

## Решения — нужны от пользователя до старта

| # | Вопрос | Рекомендация |
|---|---|---|
| D1 | ~~Баг 1 — это `run-auto-test`, а не `update-tms`?~~ | **решено 2026-12-07:** да, `run-auto-test` |
| D2 | В каком формате джоба ждёт несколько тегов в `TAGS`: `a,b` / `a b` / `a\|b` (JUnit5 tag expression)? Посмотреть в Jenkinsfile, как `TAGS` уходит в `-Dgroups`/`-Dtags` | ключ `repos.autoTest.tagsSeparator` в settings.json, по умолчанию `,` |
| D3 | Ревьюер тест-дизайна — новый домен общего `reviewer` или отдельный агент? | **решено 2026-12-07:** отдельный субагент `test-design-reviewer`, только для `create-autotest-plan` |
| D3a | Правит ли `test-design-reviewer` план сам, или даёт findings, а правит qa-autotest-engineer по `_review-loop.md`? | findings: ревьюер не правит, правит producer, спорные пункты решает спор и пользователь — как во всех циклах ревью |
| D4 | Куда писать итог ревью плана: только в `meta.json` или ещё разделом «Ревью» в `autotest-plan.md`? | только `meta.json` + сводка в чате: план из шаблона намеренно урезан, и его таблица уходит в Zephyr |

---

## Порядок и файлы

Порядок: **A → B → C**. A маленький и самый болезненный. B до C: после B
валидатор `--repo` уже держит ID регресса, и `test-design-reviewer` проверяет
регресс по смыслу, а не ловит заглушки. Все три части правят
`scripts/check.mjs`, поэтому параллельные ветки будут конфликтовать: делаем
последовательно, коммит на задачу.

| Файл | Части |
|---|---|
| `core/scripts/ci-tags.mjs` (новый) | A |
| `core/scripts/lib/config.mjs`, `core/scripts/validate-config.mjs`, `core/templates/settings.example.json` | A (`tagsSeparator`) |
| `core/stages/run-auto-test.md`, `core/templates/report-auto-test.md` | A |
| `core/scripts/lib/tms-links.mjs` (новый) | B |
| `core/scripts/tms-cases.mjs` | B |
| `core/scripts/validate-artifact.mjs` | B, C |
| `core/stages/create-autotest-plan.md`, `implement-auto-test.md`, `update-tms.md` | B, C |
| `core/prompts/qa-autotest-engineer.md`, `core/templates/autotest-plan.md` | B, C |
| `core/prompts/test-design-reviewer.md` (новый), `adapters/{claude-code,gigacode}/agents/test-design-reviewer.md` (новые) | C |
| `core/stages/_review-loop.md` | C |
| `adapters/{claude-code,gigacode}/skills/{run-auto-test,create-autotest-plan,implement-auto-test,update-tms}/SKILL.md`, `adapters/gigacode/commands/conveyor/*.md`, `adapters/*/agents/qa-autotest-engineer.md` | A, B, C (блоки «Кратко» и описания) |
| `README.md` | C (роли, цикл ревью, таблица этапов) |
| `core/prompts/reviewer.md`, `adapters/*/agents/reviewer.md` | **не меняются** |
| `scripts/check.mjs` | A, B, C |

---

## Часть A — несколько тегов в `TAGS`

### Task A0: подтвердить причину (без кода)

- [ ] Открыть в Jenkins сборку, запущенную с несколькими тегами, раздел
      Parameters (или `<build>/api/json?tree=actions[parameters[name,value]]`):
      какое значение `TAGS` получил Jenkins.
- [ ] В транскрипте сессии найти вызов MCP-инструмента запуска: какого типа
      был `TAGS` (массив, строка с пробелами, объект).
- [ ] Посмотреть входную схему инструмента запуска у Jenkins MCP-сервера:
      `parameters` — это `Record<string,string>` или нет.
- [ ] Посмотреть в Jenkinsfile джобы, как `TAGS` попадает в сборку. Отсюда
      ответ на D2 (разделитель).
- [ ] Записать факт в «Приложение» этого плана. Если причина другая (например,
      джоба ждёт `|`, а получила `,`), Task A1 меняется только в значении
      разделителя по умолчанию.

### Task A1: `ci-tags.mjs` — теги и значение параметра считает скрипт

**Files:** Create `core/scripts/ci-tags.mjs`.

Подкоманды (JSON на stdout, код выхода повторяет `ok`, как у остальных скриптов):

```
collect --path <копия автотестов> --base <mainBranch> --head <ветка> [--separator <s>]
  → { ok, tags: [..], byFile: { "<файл>": [..] }, value: "<строка для TAGS>",
      separator, warnings: [..] }
value   --tags "<список через запятую/пробел/перевод строки>" [--separator <s>]
  → { ok, tags: [..], value }
```

- [x] Список файлов: `git diff --name-only <base>...<head>`, только
      `.java/.kt/.groovy/.scala`. Удалённые файлы пропускать.
- [x] Читать файл в версии `<head>` (`git show <head>:<файл>`), а не из
      рабочего дерева: джоба соберёт именно запушенную ветку.
- [x] Регулярка литерала: `/@Tag\s*\(\s*(?:value\s*=\s*)?"([^"\n]+)"\s*\)/g`.
      Она ловит и `@Tag` внутри `@Tags({...})`, и Kotlin-форму.
- [x] `@Tag(<не литерал>)` (`@Tag(Tags.API)`) → `warnings`:
      `"<файл>: @Tag(Tags.API) — значение не литерал, тег не собран"`.
- [x] Нормализация: `trim`, пустые выкинуть, дубли убрать, порядок сделать
      стабильным (сортировка). `value = tags.join(separator)`, без пробелов
      вокруг разделителя.
- [x] Разделитель: `--separator`, иначе `links.autoTest.tagsSeparator` из
      resolve-config, иначе `,`.
- [x] Ноль тегов при `collect` → `ok: true, tags: [], warnings: ["в изменённых тестах нет @Tag — джоба без TAGS прогонит всё"]`.

### Task A2: настройка `repos.autoTest.tagsSeparator`

**Files:** Modify `core/scripts/lib/config.mjs` (нормализация `autoTest`, рядом
с `linkPipelineAutoTest` → `links.autoTest.pipelineUrl`),
`core/scripts/validate-config.mjs`, `core/templates/settings.example.json`,
`INSTALL.md`/`README.md` (раздел настроек autoTest).

- [x] `links.autoTest.tagsSeparator`: строка из settings, пусто или нет ключа →
      `,`. Не строка или строка длиннее 3 символов → ошибка validate-config.
- [x] В шаблоне settings — ключ с `","` и комментарием в README: «как джоба
      склеивает несколько тегов».

### Task A3: стейдж и адаптеры

**Files:** Modify `core/stages/run-auto-test.md:88-101, 133-134, 193-201`,
`core/templates/report-auto-test.md:70`,
`adapters/claude-code/skills/run-auto-test/SKILL.md:44-47`,
`adapters/gigacode/skills/run-auto-test/SKILL.md`,
`adapters/gigacode/commands/conveyor/run-auto-test.md`.

- [x] Шаг 5, сбор: `node "<CONVEYOR_ROOT>/core/scripts/ci-tags.mjs" collect --path <копия> --base <mainBranch> --head <autotestBranch>`.
      Показать `tags` и `warnings`, спросить (multiSelect + свой вариант).
- [x] Шаг 5, значение: подтверждённый список → `ci-tags.mjs value --tags "<список>"`.
      В `TAGS` уходит РОВНО `value`, **одной строкой**: не массив, не список,
      не объект. Объяснение в тексте: Jenkins принимает параметры строками,
      массив теряется, и джоба идёт без тегов (так и было при нескольких
      тегах).
- [x] Шаг 5, сверка после запуска: как только сборка вышла из очереди,
      прочитать её параметры инструментом статуса. `TAGS` сборки ≠ `value`
      (или пусто) → сразу сказать пользователю и предложить остановить сборку
      (если есть инструмент) и перезапустить. В отчёт пойдёт фактическое
      значение. Инструмент параметров не отдаёт → предупреждение в отчёт:
      «теги сборки не проверены».
- [x] Шаблон отчёта, строка 70: `- **Теги:** <значение TAGS, с которым Jenkins запустил сборку>`.
- [x] DoD: «теги в отчёте — те, что получил Jenkins, а не те, что отправили».

### Task A4: тесты

**Files:** Modify `scripts/check.mjs` (новый блок рядом с run-auto-test,
~строка 1650).

- [x] Временный git-репозиторий: в `main` файл `Old.java` с `@Tag("old")`.
      В ветке: `A.java` с `@Tag("api")` и `@Tags({@Tag("api_regress"), @Tag("api_nsi")})`,
      `B.kt` с `@Tag("api")` и `@Tag(Tags.UI)`.
      Ожидаем `collect` → `tags = [api, api_nsi, api_regress]`,
      `value = "api,api_nsi,api_regress"`, `old` не попал, одна warning про
      `Tags.UI`.
- [x] `value --tags " api_regress , api,,api "` → `"api,api_regress"`;
      с `--separator "|"` → `"api|api_regress"`.
- [x] settings с `tagsSeparator: " "` → `collect` без `--separator` берёт пробел.
- [x] Текст стейджа: шаг 5 зовёт `ci-tags.mjs collect` и `value`, содержит
      «одной строкой» и сверку параметров сборки. Существующая проверка
      `noJenkinsInA` (implement-auto-test без TAGS) остаётся зелёной.
- [x] `node scripts/check.mjs` → «Все проверки пройдены».
- [ ] Коммит: `fix: несколько тегов уходят в TAGS одной строкой (ci-tags.mjs) && сверка параметров сборки`.

---

## Часть B — регрессу ключ из `@TmsLink`, а не заглушка

### Task B1: `lib/tms-links.mjs` — индекс `@TmsLink` репозитория

**Files:** Create `core/scripts/lib/tms-links.mjs`; Modify
`core/scripts/tms-cases.mjs:57-71, 561-568` (перенести `SKIP_DIRS`,
`SOURCE_EXT`, `TMS_LINK`, `walkSources` в lib и импортировать оттуда).

```js
// lib/tms-links.mjs
export const SOURCE_EXT = new Set(['.java', '.kt', '.groovy', '.scala']);
export const SKIP_DIRS = new Set([/* как сейчас в tms-cases.mjs */]);
export const TMS_LINK = /(@TmsLink\s*\(\s*(?:value\s*=\s*)?")([^"\n]+)("\s*\))/g;
export function walkSources(dir, out) { /* перенос из tms-cases.mjs */ }
// { "<posix-путь от repo>": ["PROJ-T113", ...] } — только файлы с @TmsLink
export function indexTmsLinks(repo) { /* walkSources + matchAll(TMS_LINK) */ }
```

- [x] Поведение `tms-cases.mjs` не меняется: все существующие проверки
      `update-tms` в `check.mjs` зелёные без правок.

### Task B2: валидатор плана сверяет ID с репозиторием (`--repo`)

**Files:** Modify `core/scripts/validate-artifact.mjs` (usage в шапке, новая
проверка для `autotest-plan` при `--repo`, новое поле `warnings` в выводе).

Правила по строкам «Автотестов» (`REUSE_ONLY = /без правок|только прогон/i`,
как в `tms-cases.mjs:772`; путь из «Класс» без обратных кавычек):

| Строка | Класс в репозитории | Итог |
|---|---|---|
| REUSE_ONLY + заглушка `T999-N` | файл есть, в нём есть `@TmsLink` | **problem**: `PROJ-T999-3: тест «без правок» уже есть в <Класс> — возьми его @TmsLink (там: PROJ-T113, PROJ-T114), регрессу ключ не выдумывают` |
| REUSE_ONLY + заглушка | файла нет или в нём нет `@TmsLink` | **problem**: `тест «без правок» должен существовать: <Класс> не найден / без @TmsLink` |
| REUSE_ONLY + настоящий ключ | ключа нет в `@TmsLink` этого файла | **problem**: `PROJ-T113 нет в @TmsLink <Класс> (там: …)` |
| «Регресс» + заглушка, не REUSE_ONLY | файл есть, в нём есть `@TmsLink` | **warning**: `регресс с заглушкой: если тест уже есть в <Класс>, возьми его ключ (там: …)` |
| настоящий ключ | ключа нет нигде в репозитории | **warning**: `PROJ-T113 не найден в @TmsLink репозитория — ручной кейс Zephyr?` |

- [x] Без `--repo` поведение прежнее (старые вызовы и тесты не ломаются).
- [x] `--repo` без значения или с несуществующим путём → `ok:false` с ошибкой,
      как у `--workspace` (`validate-artifact.mjs:28-46`).

### Task B3: coverage ловит снятый существующий ключ

**Files:** Modify `core/scripts/tms-cases.mjs:774-912` (`cmdCoverage`).

- [x] Новое поле `relinked: [{ key, files, replacedBy }]`. Это настоящие ключи
      (не `PLACEHOLDER`), которые ветка сняла (`branch.removed`) и не вернула
      ни в одном файле (`!branch.added.has(key)`). `replacedBy` — заглушки,
      добавленные в тех же файлах.
- [x] Ключ из `relinked` без причины в `deviations` → в `unexplained`, `ok:false`.
      Текст в стейдже: «у существующего теста `@TmsLink` не меняют — ни на
      заглушку, ни на другой ключ».
- [x] Перенос теста в другой класс (`-` в одном файле, `+` того же ключа в
      другом) в `relinked` НЕ попадает. Это уже обеспечено условием
      `!branch.added.has(key)`.

### Task B4: `update-tms` не создаёт дубль регресса

**Files:** Modify `core/scripts/tms-cases.mjs:297-526` (`cmdParse`),
`core/stages/update-tms.md:59-60` (передать `--base <mainBranch>`).

- [x] Для `kind: new`: строка «Автотестов» с тем же ID — REUSE_ONLY, а её
      Класс содержит `@TmsLink` → `problems`:
      `PROJ-T999-3: тест «без правок» в <Класс> уже связан с кейсами (PROJ-T113…) — укажите существующий ключ в плане; дубль в Zephyr не создаётся`.
- [x] С `--base`: если ветка в одном файле сняла `@TmsLink("<ключ>")` и
      добавила `@TmsLink("<эта заглушка>")` → `problems`:
      `PROJ-T999-3 заменил существующий PROJ-T113 в <файл> — верните ключ в коде и плане`.
      Переиспользовать `branchChanges` (`tms-cases.mjs:712`), добавив в него
      `removedIn: Map<ключ, Set<файл>>`.
- [x] `ok:false` → этап и так останавливается до записи в Zephyr
      (`update-tms.md:70-71`), стейдж менять только в части `--base`.

### Task B5: промпты, шаблон, стейджи

**Files:** Modify `core/prompts/qa-autotest-engineer.md:64-72, 97-100, 163-165`,
`core/templates/autotest-plan.md:19-24`,
`core/stages/create-autotest-plan.md:55-71` (валидация с `--repo <копия>`),
`core/stages/implement-auto-test.md` (шаг coverage: `relinked`), адаптеры
`create-autotest-plan`, `implement-auto-test`, `update-tms` (claude-code и gigacode).

- [x] Правило в промпте (п. 3): «Регресс по существующему тесту — ID ТОЛЬКО из
      его `@TmsLink`: найди класс и метод (`Grep "@TmsLink" <Класс>`).
      Заглушка у регресса допустима только для НОВОГО теста, которого в
      репозитории нет (`Реализация: создать`)».
- [x] Правило в промпте (implement-auto-test, п. 5): «`@TmsLink` существующего
      теста не меняй никогда — ни на заглушку, ни на другой ключ».
- [x] Шаблон: в комментарии к ID одна строка: «регресс — ключ существующего
      теста; заглушка — только для теста, которого ещё нет».

### Task B6: тесты

**Files:** Modify `scripts/check.mjs` (блок update-tms, ~строка 5984, и
валидатор плана).

- [x] Фикстура репозитория: `B.java` с `@TmsLink("PROJ-T113") void dictionarySuccess()`.
- [x] Валидатор `--repo`: строка `PROJ-T999-3 | Регресс | … | \`B.java\` | переиспользуется без правок …`
      → `ok:false`, в problem есть `PROJ-T113`; та же строка с `PROJ-T113` →
      ok; `Регресс` + заглушка + `создать` → ok + warning; без `--repo` →
      прежний результат.
- [x] coverage: в ветке `@TmsLink("PROJ-T113")` → `@TmsLink("PROJ-T999-3")` в
      `B.java` → `relinked[0].key = PROJ-T113`, `ok:false`; с причиной в
      `deviations` → ok. Перенос `PROJ-T113` в `C.java` → `relinked` пуст.
- [x] parse: `kind:new` + REUSE_ONLY в классе с `@TmsLink` → `ok:false`; с
      `--base` и заменой ключа → problem называет оба ключа.
- [x] `node scripts/check.mjs` → зелёный.
- [ ] Коммит: `fix: регрессу — существующий @TmsLink (валидатор --repo, coverage relinked, parse без дублей)`.

### Task B7: разовая чистка уже затронутых задач (без кода)

- [ ] По задачам с `meta.json → tmsCases` найти заглушки, чьи строки в плане —
      «Регресс» + «без правок». Для каждой вернуть старый ключ в план и
      `@TmsLink`, а дубль в Zephyr закрыть руками. Список задач показать
      пользователю, сам скилл в Zephyr ничего не удаляет.

---

## Часть C — субагент `test-design-reviewer` на `create-autotest-plan`

Отдельный агент-ревьюер, который зовёт ТОЛЬКО `/conveyor:create-autotest-plan`.
Общий `reviewer` (`core/prompts/reviewer.md`, карточки в адаптерах) не меняется:
его домены и этапы остаются прежними.

### Task C1: промпт роли `core/prompts/test-design-reviewer.md`

**Files:** Create `core/prompts/test-design-reviewer.md`. Структура — как у
`core/prompts/reviewer.md` (роль, контекст, инструменты, границы, как
ревьюить, формат findings, спор, сомнение), содержание — своё.

- [x] **Роль:** ревьюер тест-дизайна плана автотестов. Вызывается одним
      этапом — `/conveyor:create-autotest-plan` — после того как
      qa-autotest-engineer составил `autotest-plan.md` и тот прошёл валидатор.
- [x] **Контекст от скилла:** `specification.md` (источник истины: REQ-ID,
      критерии приёмки, граничные случаи), `autotest-plan.md` целиком, путь к
      рабочей копии автотестов ТОЛЬКО ДЛЯ ЧТЕНИЯ (поиск дублей с уже
      существующими тестами и проверка `@TmsLink` регресса), номер раунда и,
      на повторных раундах, прошлые findings с ответами producer'а.
- [x] **Инструменты:** Read, Grep, Glob. Без Edit/Write и без Bash: ревьюеру
      плана нечего собирать и запускать, а без оболочки он физически не
      может править файлы.
- [x] **Границы:** кодовые базы FE/BE, репозиторий анализа, `plan.md` и дифф
      реализации НЕ открывает — та же причина, что у producer'а: план
      проверяет спецификацию, а не реализацию. Не хватает данных — finding с
      вопросом.
- [x] **Формат findings** — тот же, что у `reviewer` (`id`, `severity`,
      `location`, `problem`, `suggestedFix`, `rationale`): `_review-loop.md`
      оркестрирует спор по этим полям. `location` — `autotest-plan.md: <ID кейса>`
      (несколько через запятую для дублей). `suggestedFix` — конкретный:
      что объединить во что, какие шаги оставить, что удалить.
- [x] **Спор:** withdraw/hold по REBUT, как у `reviewer`.

Чек-лист (что ревьюер ищет, severity и как писать fix):
- [x] **Дубли** (major): два кейса проверяют один класс эквивалентности или
      одно поведение (разные формулировки, те же шаги и ожидание); кейс
      дублирует тест, который уже есть в репозитории автотестов. Fix:
      «объединить PROJ-T999-2 и PROJ-T999-5 в PROJ-T999-2: шаги …» /
      «заменить на регресс PROJ-T113 (`B.java#dictionarySuccess`)».
- [x] **Пересказ требования вместо проверки функционала** (major): у кейса нет
      действия с конкретными входными данными и наблюдаемого результата (код
      ответа, текст ошибки, состояние записи, элемент UI). Признаки: «система
      должна…», «требование выполнено», «соответствует спецификации»,
      «отображается корректно», ожидание дословно совпадает с формулировкой
      REQ. Кейс на непроверяемое требование (процесс, документация) → fix: в
      «Что не автоматизируем» или удалить.
- [x] **Техники тест-дизайна** (major, если это критерий приёмки; иначе
      minor): у требования с входными данными нет классов эквивалентности
      (валидный и невалидный) или граничных значений; у правил с условиями нет
      таблицы решений; у статусов нет переходов. И обратное: несколько кейсов
      на один класс — избыточно.
- [x] **Оптимизация** (minor): позитивные проверки одного сценария
      объединяются в один кейс с несколькими шагами, если от этого не страдает
      диагностика; негатив — один кейс на класс ошибки. Покрытие критериев
      приёмки не снижается: это проверяет валидатор.
- [x] **Регресс** (major): регресс-тест не затронут изменением спецификации
      (выбран «на всякий случай»); у регресса заглушка вместо `@TmsLink`
      (связь с частью B).
- [x] Чего ревьюер НЕ делает: не проверяет форму плана (колонки, ID, «Итого»,
      экранирование) — это делает валидатор, и дублировать его findings
      незачем; не предлагает новые кейсы сверх спецификации.

### Task C2: карточки агента в адаптерах

**Files:** Create `adapters/claude-code/agents/test-design-reviewer.md`,
`adapters/gigacode/agents/test-design-reviewer.md`. Отдельной регистрации не
нужно: `scripts/build.mjs` копирует папку `agents/` целиком, GigaCode берёт
агентов из `"agents": "agents"` манифеста.

- [x] Claude Code — по образцу `adapters/claude-code/agents/reviewer.md`:

```markdown
---
name: test-design-reviewer
description: Ревьюер тест-дизайна плана автотестов. Вызывается ТОЛЬКО скиллом /conveyor:create-autotest-plan после qa-autotest-engineer — ищет дубли кейсов, кейсы-пересказы требований вместо проверки функционала, пропущенные классы эквивалентности и границы, лишний регресс. Формирует findings, план не правит.
tools: Read, Grep, Glob
model: opus
---

Тело роли — единый источник в `<CONVEYOR_ROOT>/core/prompts/test-design-reviewer.md`.
Ключевое: …(5–8 строк выжимки чек-листа C1 и границ)…
```

- [x] GigaCode — по образцу `adapters/gigacode/agents/reviewer.md`: тот же
      `name`, ссылка на
      `.gigacode/extensions/conveyor/core/prompts/test-design-reviewer.md`
      («прочитай его ПЕРВЫМ»), явный запрет: «План и код НЕ правишь — никакими
      средствами, ни инструментами записи, ни оболочкой». В GigaCode нет поля
      `tools` и нет хуков, поэтому запрет стоит текстом (так же сделано у
      `reviewer` и `business-analyst`).

### Task C3: цикл ревью в стейдже

**Files:** Modify `core/stages/create-autotest-plan.md:1-5` (шапка: агенты),
`:55-81, 92-108`, `core/stages/_review-loop.md:3-17` (перечень этапов и
участники), `:24-30` (что ревьюит: для плана — файл целиком, не git-дифф),
`:84-105` (запись итога), `adapters/{claude-code,gigacode}/skills/create-autotest-plan/SKILL.md`
(шапка «Агент:» и пункт «Цикл ревью НЕ запускается»).

- [x] Шапка стейджа и скиллов: «**Агенты:** qa-autotest-engineer (producer),
      test-design-reviewer (ревью тест-дизайна)».
- [x] Новый шаг между валидацией (7) и завершением (8): «Цикл ревью
      (`<CONVEYOR_ROOT>/core/stages/_review-loop.md`). Ревьюер — агент
      **test-design-reviewer** (`<CONVEYOR_ROOT>/core/prompts/test-design-reviewer.md`),
      НЕ общий `reviewer`; producer — qa-autotest-engineer». Вход ревьюера:
      `specification.md`, `autotest-plan.md` целиком, путь к рабочей копии
      автотестов ТОЛЬКО ДЛЯ ЧТЕНИЯ. `plan.md`, дифф и кодовые базы НЕ
      передаются (та же причина, что у producer'а).
- [x] `_review-loop.md`, «Участники»: reviewer — агент `reviewer` с доменом,
      **кроме** `/conveyor:create-autotest-plan`, где ревьюер — отдельный
      агент `test-design-reviewer` (домена у него нет, он один). Раунды, спор,
      финальная верификация и эскалация — те же.
- [x] После правок каждого раунда — снова шаг 7 (валидатор `--repo` + покрытие
      критериев приёмки). Ревью не закрывается, пока валидатор красный:
      объединяя кейсы, легко потерять критерий приёмки или строку в
      «Автотестах».
- [x] Итог: `meta.json → stages['autotest-plan'].review` (rounds, openIssues,
      fixed, rebutted, unresolved). Раздела в плане нет (D4), сводка — в чат.
      `reviewRounds: 0` → `{ rounds: 0, openIssues: 0 }`.
- [x] Убрать раздел «Ревью: НЕ запускается» (`create-autotest-plan.md:79-81`),
      поправить DoD: «цикл ревью тест-дизайна пройден, openIssues = 0 или
      решены пользователем».

### Task C4: producer и шаблон

**Files:** Modify `core/prompts/qa-autotest-engineer.md:178-187`,
`core/templates/autotest-plan.md` (комментарий раздела «Тест-кейсы»),
адаптеры `create-autotest-plan` и `agents/qa-autotest-engineer.md`.

- [x] Раздел «Ревью»: теперь два этапа. На плане findings приходят от
      `test-design-reviewer`, на автотестах — от `reviewer`. На плане: ACCEPT/REBUT по findings;
      объединяя или удаляя кейс — убрать строку из обеих таблиц и из «Что не
      автоматизируем», пересчитать «Итого». ID оставшихся кейсов НЕ
      перенумеровываются: пропуски допустимы, валидатор проверяет только
      уникальность, а перенумерация сломала бы режим «дополнить».
- [x] Кейс с настоящим ключом (существующий кейс в Zephyr) «удалить» можно
      только из плана, не из TMS. Так и писать в REBUT/ACCEPT.
- [x] В п. 2 промпта плана одна строка из C1: «кейс — действие с данными и
      наблюдаемый результат, а не пересказ требования».

### Task C5: детерминированная поддержка — точные дубли

**Files:** Modify `core/scripts/validate-artifact.mjs` (STRUCTURAL `autotest-plan`).

- [x] Problem: две строки «Тест-кейсов» с одинаковыми нормализованными
      (`toLowerCase`, схлопнутые пробелы, без номеров `1)`) «Шагами» и
      «Ожидаемым результатом» → `кейсы PROJ-T999-2 и PROJ-T999-5 совпадают по шагам и ожиданию — объедините`.
      Смысловые дубли остаются ревьюеру.

### Task C6: README и тесты

**Files:** Modify `README.md:105-118` (таблица ролей: строка
`test-design-reviewer` | ревьюер тест-дизайна | create-autotest-plan),
`:352-375` (цикл ревью: на create-autotest-plan ревьюит `test-design-reviewer`),
таблица этапов (create-autotest-plan — «ревью тест-дизайна»);
`scripts/check.mjs:497, 541` (списки агентов: добавить `test-design-reviewer`),
`:556` (`loose`: запрет правок в GigaCode-карточке), `:1409-1422`
(перевернуть утверждение «ревью не подключён»), `:2291-2305` (в перечень
производящих этапов добавить `create-autotest-plan`), новые проверки.

- [x] Агент `test-design-reviewer` есть в обоих адаптерах и ссылается на
      `core/prompts/test-design-reviewer.md`; в Claude Code-карточке в `tools`
      нет Edit, Write и Bash.
- [x] Стейдж `create-autotest-plan` ссылается на `core/stages/_review-loop.md`
      и называет ревьюером `test-design-reviewer`; ревьюеру не передаются
      `plan.md` и кодовые базы.
- [x] `test-design-reviewer` упоминается ТОЛЬКО в `create-autotest-plan`
      (стейдж, скиллы, команда GigaCode), `_review-loop.md`, README и своих
      файлах. В других стейджах и скиллах его нет — так «только для
      create-autotest-plan» держится проверкой, а не словами.
- [x] Промпт `test-design-reviewer.md` содержит все пять проверок C1 (по
      ключевым словам: дубл, эквивалентност, гранич, «система должна»,
      регресс) и формат findings (`severity`, `location`, `suggestedFix`).
- [x] `core/prompts/reviewer.md` НЕ содержит `create-autotest-plan` и
      `test-design`: общий ревьюер на этом этапе не участвует. Существующая
      проверка доменов `reviewer` (`check.mjs:2340-2366`) остаётся зелёной без
      правок.
- [x] `_review-loop.md` перечисляет `create-autotest-plan` и называет для него
      `test-design-reviewer`.
- [x] Валидатор: два одинаковых кейса → `ok:false`; разные шаги → ok.
- [x] `node scripts/check.mjs` → зелёный; `node scripts/build.mjs` → dist
      собран, `dist/*/core/stages/create-autotest-plan.md` содержит цикл.
- [ ] Коммит: `feature: субагент test-design-reviewer для create-autotest-plan && точные дубли кейсов в валидаторе`.

---

## Проверка целиком

- [x] `node scripts/check.mjs` — «Все проверки пройдены».
- [x] `node scripts/build.mjs` — без ошибок; адаптеры в dist совпадают с core.
- [ ] Ручной прогон на учебной задаче: `create-autotest-plan` с регрессом →
      валидатор требует реальный ключ; `test-design-reviewer` находит заведомо вставленный
      дубль и кейс-пересказ; `run-auto-test` с двумя тегами → в Jenkins
      параметр `TAGS = "a,b"` (по сверке после запуска).

## Приложение: факты A0
<!-- заполнить после Task A0: значение TAGS в сборке, тип аргумента в MCP-вызове, формат из Jenkinsfile -->
