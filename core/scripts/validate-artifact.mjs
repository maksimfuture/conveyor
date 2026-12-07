#!/usr/bin/env node
// validate-artifact.mjs — программная проверка артефактов по шаблонам
// (core/templates/*). Снимает с модели «самопроверку» — особенно важно в
// быстром режиме (CONVEYOR_FAST), но применима всегда.
//
// Usage:
//   node validate-artifact.mjs --file <путь> --type <тип>
//     тип: intent | specification | plan | autotest-plan | report-auto-test
//   node validate-artifact.mjs --file <отчёт> --type report-auto-test --plan <autotest-plan.md>
//     — дополнительно сверяет состав автотестов отчёта с планом
//   node validate-artifact.mjs --file <plan.md> --type plan --workspace <корень> [--taskType FE|BE]
//     — сверяет репозитории плана с settings.json, а с --taskType ещё и с
//       кодовой базой задачи этого типа
//   node validate-artifact.mjs --file <autotest-plan.md> --type autotest-plan --repo <копия автотестов>
//     — сверяет ID автотестов с @TmsLink репозитория: тест «без правок»
//       (регресс) называется ключом существующего теста, а не заглушкой
//
// Output (stdout, JSON):
//   { ok, missingSections: [...], problems: [...], placeholders: [...] }
//   + planMismatch: { missing: [...], extra: [...] } — только при --plan
//   + planRepos: { repos, unknown, foreign, mismatch } — только для типа plan
//   + tmsLinks: { repo, warnings: [...] } — только при --repo
// ok=false, если отсутствуют обязательные разделы или не выполнены
// структурные требования (REQ-ID, ID тестов). Остатки плейсхолдеров шаблона
// (<...>) — предупреждение в placeholders, ok не роняют.

import fs from 'node:fs';
import path from 'node:path';
import { parsePlanRepos } from './lib/plan-repos.mjs';
import { readConfig, unitIds, codebaseUnits } from './lib/config.mjs';
import { TMS_ID, TMS_CELL, REQ_REF, sectionBody, tableHead, tableRows } from './lib/md-table.mjs';
import { PLACEHOLDER, REUSE_ONLY, indexTmsLinks, classPath, findClass, mentions } from './lib/tms-links.mjs';

// Значение флага — только токен, который сам не является флагом. Иначе
// `--workspace --plan x` отдаёт workspace = "--plan": readConfig пойдёт от
// такого «пути» вверх, найдёт ЧУЖОЙ settings.json и сверит план с посторонней
// конфигурацией, ничего не сказав. Флаг без значения остаётся `true` — вызовы
// ниже отличают его от строки и называют ошибкой.
function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) continue;
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) out[a.slice(2)] = true;
    else {
      out[a.slice(2)] = next;
      i++;
    }
  }
  return out;
}

const REQUIRED = {
  intent: [
    '## Процесс AS IS',
    '## Описание процесса TO BE',
    '## Границы',
    '## Критерии приёмки',
    '## Открытые вопросы',
  ],
  specification: [
    '## Цель',
    '## Границы задачи',
    '## Пользовательские сценарии',
    '## Функциональные требования',
    '## Контракты',
    '## Граничные случаи',
    '## Нефункциональные требования',
    '## Критерии приёмки',
    '## Внесённые изменения анализа',
    '## Открытые вопросы',
    // Итог ревью фазы A попадает в спецификацию уже в фазе B, а при
    // продолжении задачи фаза B идёт отдельным прогоном — раздел обязателен,
    // иначе каркас уедет незаполненным и никто этого не заметит.
    '## Ревью',
  ],
  plan: [
    '## Краткое резюме',
    // Где будут правки — часть плана, а не деталь реализации: по этому
    // разделу /implement-plan ставит область записи.
    '## Затронутые репозитории',
    '## Анализ текущего кода',
    '## Шаги реализации',
    '## Изменения контрактов',
    '## Риски',
    '## Стратегия тестирования',
    '## Что вне скоупа',
    '## Отклонения и остатки',
    '## Ревью',
  ],
  'autotest-plan': [
    // Порядок — как в шаблоне: предмет проверки, уровни, две таблицы и только
    // потом «Итого» (сводка по фактам разделов ВЫШЕ — она пишется
    // последней и потому стоит последней).
    '## Объект тестирования',
    '## Уровни тестирования',
    '## Тест-кейсы',
    // Автотесты — отдельная от кейсов таблица: кейс говорит, ЧТО проверяем,
    // автотест — в каком классе это писать. Связывает их ID теста в Jira.
    '## Автотесты',
    '## Итого',
    '## Что не автоматизируем',
  ],
  'report-auto-test': [
    '## Итог прогона',
    '## Реализованные автотесты',
    // Прогон в CI — то, ради чего отчёт пишется: его целиком производит
    // /conveyor:run-auto-test, и без раздела по отчёту не сказать, гонялись
    // ли тесты вообще.
    '## Прогон в CI',
    '## Ревью',
    '## Ветка',
  ],
};

// Разбор разделов и таблиц (sectionBody, tableHead, tableRows) и шаблон ID
// теста в Jira (TMS_ID, TMS_CELL) — в lib/md-table.mjs: тем же разбором
// tms-cases.mjs выгружает кейсы плана в Zephyr.

// Список ID тестов в прозе, без повторов. Только там, где ID вкраплён в текст
// (раздел «Что не автоматизируем»); у таблиц ID берётся из ячейки.
function ids(text) {
  return [...new Set(text.match(TMS_ID) || [])];
}

// ID строк таблицы В ПОРЯДКЕ ПОЯВЛЕНИЯ И С ПОВТОРАМИ: дедупликация здесь
// скрыла бы ровно то, что проверяется отдельным правилом, — два теста с
// одним ID.
function rowIds(body) {
  return tableRows(body).map((r) => r[0] || '');
}

// Ссылки вместо текста в колонках `names`: REQ-N и ID кейсов. Шаг кейса в
// Zephyr читают без плана и без спецификации — «сверить с REQ-12» или «как
// в PROJ-T282» там никто не расшифрует. Возвращает ID строк-нарушителей.
// REQ_REF и TMS_ID — с флагом g (для match); для test нужны экземпляры без
// состояния, иначе lastIndex переживает вызов.
const REQ_ONE = new RegExp(REQ_REF.source);
const CASE_ONE = new RegExp(TMS_ID.source);
function rowsWithRefs(body, names) {
  const head = tableHead(body);
  const idx = names.map((n) => head.indexOf(n)).filter((i) => i >= 0);
  return tableRows(body)
    .filter((r) => idx.some((i) => REQ_ONE.test(r[i] || '') || CASE_ONE.test(r[i] || '')))
    .map((r) => r[0] || '?');
}

// Заполнена ли колонка `name` у каждой строки. Колонки нет в шапке — про это
// говорит отдельное правило о составе колонок, здесь молчим.
function filled(body, names) {
  const head = tableHead(body);
  const idx = names.map((n) => head.indexOf(n)).filter((i) => i >= 0);
  return tableRows(body).every((r) => idx.every((i) => (r[i] || '') !== ''));
}

// Пары кейсов, у которых совпадают «Шаги» и «Ожидаемый результат» после
// нормализации: регистр, повторные пробелы, нумерация шагов `1)` и точки в
// конце не различают кейсы. Такая пара — один и тот же кейс, записанный
// дважды: в Zephyr он ляжет двумя кейсами, а прогон будет гонять одну
// проверку два раза. Смысловые дубли (другие слова, тот же класс
// эквивалентности) ловит ревью тест-дизайна, здесь — только точные.
function normCell(s) {
  return (s || '')
    .toLowerCase()
    .replace(/(^|\s)\d+[).]\s*/g, ' ')
    .replace(/[.;,\s]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}
const TEMPLATE_TOKEN = /<[a-zа-яё][^<>]{0,60}>/;
function duplicateCases(body) {
  const head = tableHead(body);
  const si = head.indexOf('Шаги');
  const ei = head.indexOf('Ожидаемый результат');
  if (si < 0 || ei < 0) return [];
  const seen = new Map();
  const out = [];
  for (const r of tableRows(body)) {
    const steps = normCell(r[si]);
    const expected = normCell(r[ei]);
    // Незаполненный каркас шаблона (`<шаг>`) — не дубль: про него говорит
    // список placeholders.
    if (!steps || !expected || TEMPLATE_TOKEN.test(steps) || TEMPLATE_TOKEN.test(expected)) continue;
    const key = JSON.stringify([steps, expected]);
    if (seen.has(key)) out.push([seen.get(key), r[0] || '?']);
    else seen.set(key, r[0] || '?');
  }
  return out;
}

// ID кейсов, названных в «Что не автоматизируем». Считаем ТОЛЬКО то, что
// стоит после «Кейсы:» — как предписывает шаблон: ID, случайно попавший в
// текст причины, покрытием не является.
function skippedIds(body) {
  const out = [];
  for (const line of body.split('\n')) {
    const m = line.match(/Кейсы:\s*(.+)$/);
    if (m) out.push(...(m[1].match(TMS_ID) || []));
  }
  return out;
}

// Структурные требования сверх разделов.
const STRUCTURAL = {
  intent: [
    {
      test: (t) => /- \[[ xX]\]/.test(t),
      problem: 'нет ни одного критерия-чекбокса в «Критериях приёмки»',
    },
  ],
  specification: [
    {
      test: (t) => /REQ-\d+/.test(t),
      problem: 'нет ни одного требования с ID (REQ-N) в «Функциональных требованиях»',
    },
  ],
  plan: [
    {
      test: (t) => /- \[[ xX]\]/.test(t),
      problem: 'нет ни одного шага-чекбокса в «Шагах реализации»',
    },
    {
      test: (t) => /REQ-\d+/.test(t),
      problem: 'шаги не ссылаются на REQ-ID из спецификации',
    },
  ],
  'autotest-plan': [
    // Обе таблицы адресуются ID теста в Jira (@TmsLink) — он же связывает
    // кейс с автотестом и план с отчётом о прогоне. Нет строк — нечего
    // связывать.
    {
      test: (t) => {
        const body = sectionBody(t, '## Тест-кейсы');
        return !body || rowIds(body).length > 0;
      },
      problem: 'в таблице «Тест-кейсы» нет ни одной строки с кейсом',
    },
    // Первая ячейка — только ID и ничего кроме. Ячейка вида `TC-3`, `—` или
    // «ручной» делает строку невидимой для ВСЕХ остальных проверок: покрытия,
    // повторов и сверки отчёта с планом. Молча и целиком.
    {
      test: (t) =>
        ['## Тест-кейсы', '## Автотесты'].every((h) =>
          rowIds(sectionBody(t, h)).every((id) => TMS_CELL.test(id)),
        ),
      problem:
        'в первой ячейке строки таблицы не ID теста: нужен идентификатор из @TmsLink (PROJ-T113) ' +
        'либо плейсхолдер нового теста (PROJ-T999-N), без постороннего текста',
    },
    // Повтор ID — то, ради чего у новых тестов сквозной суффикс. Два теста с
    // одним ID схлопываются в один, и сверка отчёта с планом перестаёт видеть
    // потерянный тест: состав ID сходится, а тест не написан.
    {
      test: (t) =>
        ['## Тест-кейсы', '## Автотесты'].every((h) => {
          const list = rowIds(sectionBody(t, h));
          return new Set(list).size === list.length;
        }),
      problem:
        'ID теста повторяется в таблице: у нового теста должен быть сквозной суффикс ' +
        '(PROJ-T999-1, PROJ-T999-2), иначе потерянный тест не поймать сверкой с отчётом',
    },
    { test: (t) => /REQ-\d+/.test(t), problem: 'кейсы не трассированы на REQ-ID' },
    // Колонки таблицы кейсов держат кейс целиком: отдельных описаний под
    // таблицей больше нет. Потерялись «Шаги» или «Ожидаемый результат» — кейс
    // стал непроходимым, а ревью тест-дизайна смотрит на смысл кейсов, не на
    // форму таблицы: поймать это может только валидатор.
    {
      test: (t) => {
        const head = tableHead(sectionBody(t, '## Тест-кейсы'));
        return (
          !head.length ||
          ['ID', 'Вид тестирования', 'Уровень', 'Название', 'Шаги', 'Ожидаемый результат', 'REQ-ID', 'Автотест'].every((c) =>
            head.includes(c),
          )
        );
      },
      problem:
        'в таблице «Тест-кейсы» не хватает колонок: нужны ID, Вид тестирования, Уровень, Название, ' +
        'Шаги, Ожидаемый результат, REQ-ID, Автотест',
    },
    // Колонка на месте, а ячейка пустая — ровно тот же непроходимый кейс,
    // только заметить его ещё труднее.
    {
      test: (t) =>
        filled(sectionBody(t, '## Тест-кейсы'), [
          'Вид тестирования',
          'Название',
          'Шаги',
          'Ожидаемый результат',
          'REQ-ID',
          'Автотест',
        ]),
      problem:
        'у кейса пустая ячейка: «Вид тестирования», «Название», «Шаги», «Ожидаемый результат», ' +
        '«REQ-ID» и «Автотест» ' +
        'заполнены у каждой строки — описывать кейс больше негде',
    },
    // Шаг и ожидание — текст, который можно выполнить, читая один кейс:
    // /conveyor:update-tms переносит их в Zephyr как есть, а там нет ни
    // спецификации (REQ-12), ни соседних кейсов (PROJ-T282). Требование
    // адресует колонка «REQ-ID», чужой кейс чужой проверкой не заменить.
    {
      test: (t) => !rowsWithRefs(sectionBody(t, '## Тест-кейсы'), ['Шаги', 'Ожидаемый результат']).length,
      problem: (t) =>
        `в «Шагах» или «Ожидаемом результате» кейсов ${rowsWithRefs(sectionBody(t, '## Тест-кейсы'), ['Шаги', 'Ожидаемый результат']).join(', ')} ` +
        'стоят ссылки (REQ-N, ID кейсов) вместо текста: шаг пишется словами — что сделать и что увидеть; ' +
        'требование — в колонке «REQ-ID», чужой кейс его проверкой не заменить (в Zephyr шаг читают без плана)',
    },
    // Точный дубль: те же шаги и то же ожидание у двух кейсов.
    {
      test: (t) => !duplicateCases(sectionBody(t, '## Тест-кейсы')).length,
      problem: (t) =>
        duplicateCases(sectionBody(t, '## Тест-кейсы'))
          .map(([a, b]) => `кейсы ${a} и ${b} совпадают по шагам и ожидаемому результату — объедините`)
          .join('; ') +
        ' (один кейс, записанный дважды, ляжет в Zephyr двумя кейсами и будет прогоняться дважды)',
    },
    // Автотесты — то, что реально будет написано кодом, и именно их состав
    // сверяется с отчётом о прогоне.
    {
      test: (t) => {
        const body = sectionBody(t, '## Автотесты');
        return !body || rowIds(body).length > 0;
      },
      problem: 'в таблице «Автотесты» нет ни одной строки — сверять с планом код и отчёт о прогоне будет нечем',
    },
    // «Класс» и «Реализация» — то, ради чего план читают: объём работ и
    // затронутые файлы. Без них раздел снова «что проверяем» без «что делаем»,
    // а /conveyor:implement-auto-test берёт эту таблицу как список задач.
    {
      test: (t) => {
        const head = tableHead(sectionBody(t, '## Автотесты'));
        return (
          !head.length ||
          ['ID', 'Вид тестирования', 'Уровень', 'Класс', 'Реализация', 'REQ-ID', 'Статус'].every((c) =>
            head.includes(c),
          )
        );
      },
      problem:
        'в таблице «Автотесты» не хватает колонок: нужны ID, Вид тестирования, Уровень, Класс, ' +
        'Реализация, REQ-ID, Статус',
    },
    {
      test: (t) => filled(sectionBody(t, '## Автотесты'), ['Вид тестирования', 'Класс', 'Реализация', 'REQ-ID']),
      problem:
        'у автотеста пустая ячейка: «Вид тестирования», «Класс», «Реализация» и «REQ-ID» заполнены ' +
        'у каждой строки — иначе по плану не сказать, что и где писать',
    },
    // Колонка «Статус» заменила чекбокс-шаги: на этапе плана она `[ ]` у всех,
    // отмечает её /conveyor:implement-auto-test. Пустая клетка означает, что
    // прогресс реализации отмечать негде.
    {
      test: (t) => {
        const body = sectionBody(t, '## Автотесты');
        const i = tableHead(body).indexOf('Статус');
        return i < 0 || tableRows(body).every((r) => /\[[ xX]\]/.test(r[i] || ''));
      },
      problem: 'у автотеста не заполнена колонка «Статус»: на этапе плана нужен `[ ]` у каждой строки',
    },
    // Число ячеек строки обязано совпадать с шапкой. Расходится оно обычно
    // из-за неэкранированного `|` внутри ячейки (`?status=NEW|DONE`): строка
    // разъезжается, ID и колонки уезжают на позицию вправо, и дальше врут все
    // проверки разом — включая ту, что читает «Статус» по номеру колонки.
    {
      test: (t) =>
        ['## Тест-кейсы', '## Автотесты'].every((h) => {
          const body = sectionBody(t, h);
          const width = tableHead(body).length;
          return !width || tableRows(body).every((r) => r.length === width);
        }),
      problem:
        'в строке таблицы число ячеек не совпадает с шапкой: `|` внутри ячейки экранируется как `\\|`, ' +
        'иначе строка разъезжается и колонки читаются со сдвигом',
    },
    // Кейс либо автоматизируется (строка в «Автотестах» с тем же ID), либо
    // осознанно не автоматизируется (назван после «Кейсы:» в «Что не
    // автоматизируем»). Третьего состояния нет: молча пропавший кейс выглядит
    // ровно как решение его не покрывать, а колонки со ссылкой на автотест,
    // которая раньше это показывала, в таблице кейсов больше нет.
    {
      test: (t) => {
        const covered = rowIds(sectionBody(t, '## Автотесты'));
        const skipped = skippedIds(sectionBody(t, '## Что не автоматизируем'));
        return rowIds(sectionBody(t, '## Тест-кейсы')).every((id) => covered.includes(id) || skipped.includes(id));
      },
      problem:
        'кейс не попал ни в «Автотесты», ни в «Что не автоматизируем» (строка «Кейсы: <ID>») — ' +
        'не сказать, автоматизируется он или нет',
    },
    // Колонка «Автотест» показывает покрытие прямо в таблице кейсов, не
    // заставляя сверять её построчно с таблицей автотестов. Ценность она
    // имеет ровно до тех пор, пока сходится с остальным планом: «да» без
    // строки в «Автотестах» — обещание, которого никто не выполнит, «нет» при
    // живой строке — наоборот, тест, который забыли показать в таблице
    // кейсов. И то и другое расходится молча, поэтому сверяем обе стороны.
    {
      test: (t) => {
        const body = sectionBody(t, '## Тест-кейсы');
        const i = tableHead(body).indexOf('Автотест');
        if (i < 0) return true;
        const covered = rowIds(sectionBody(t, '## Автотесты'));
        return tableRows(body).every((r) => {
          const mark = (r[i] || '').toLowerCase();
          if (!/^(да|нет)$/.test(mark)) return false;
          return (mark === 'да') === covered.includes(r[0]);
        });
      },
      problem:
        'колонка «Автотест» расходится с таблицей автотестов: значение — только «да» либо «нет», ' +
        'причём «да» требует строки с тем же ID в «Автотестах», а «нет» — её отсутствия',
    },
    // Регресс берут выборочно, а не «весь набор целиком». От подраздела с
    // обоснованием осталась одна строка под таблицей — без машинной проверки
    // она исчезнет первой.
    {
      test: (t) => {
        const body = sectionBody(t, '## Автотесты');
        const i = tableHead(body).indexOf('Вид тестирования');
        const hasRegress = i >= 0 && tableRows(body).some((r) => /Регресс/i.test(r[i] || ''));
        return !hasRegress || /Регресс:\s*почему выбраны/i.test(body);
      },
      problem:
        'в «Автотестах» есть регресс, но нет строки «Регресс: почему выбраны эти тесты» — ' +
        'обоснование выбора обязательно',
    },
    // Уровни перечисляют ТОЛЬКО те, на которых будут тесты (замечание
    // команды): раздел показывает состав работ, а не защищает выбор. Ищем
    // пункт списка «- **Отклонено...**», а не слово в тексте: «переходы в
    // статусы „Одобрено“ и „Отклонено“» — законное описание уровня.
    {
      test: (t) => !/^\s*[-*]\s*\**Отклонено/im.test(sectionBody(t, '## Уровни тестирования')),
      problem:
        'в «Уровнях тестирования» перечислены отклонённые уровни — оставь только те, ' +
        'на которых будут написаны тесты',
    },
    // Разделы, которые команда убрала («убрали лишнее»), не должны вернуться
    // рядом с таблицами: их содержимое живёт в колонках «Класс»/«Реализация»,
    // а описание кейса — в его строке.
    {
      test: (t) => !/^## (Что переиспользуем|Шаги реализации тестов|Тестовые данные)/m.test(t) && !/^### TC-\d/m.test(t),
      problem:
        'вернулся удалённый формат: «Что переиспользуем», «Шаги реализации тестов», «Тестовые данные и окружение» ' +
        'или блок «### TC-N». Класс и объём работ — колонки «Класс»/«Реализация», описание кейса — его строка',
    },
    // Порядок разделов — тоже замечание команды: «Итого» пишется последним и
    // стоит внизу, предмет проверки — наверху. Сам по себе набор разделов
    // этого не держит: missingSections смотрит только наличие.
    {
      test: (t) => {
        const pos = REQUIRED['autotest-plan'].map((h) => t.indexOf(h)).filter((i) => i >= 0);
        return pos.every((p, i) => i === 0 || p > pos[i - 1]);
      },
      problem:
        'разделы идут не в порядке шаблона: «Объект тестирования» → «Уровни тестирования» → ' +
        '«Тест-кейсы» → «Автотесты» → «Итого» → «Что не автоматизируем»',
    },
  ],
  'report-auto-test': [
    {
      test: (t) => {
        const body = sectionBody(t, '## Реализованные автотесты');
        return !body || rowIds(body).length > 0;
      },
      problem:
        'нет ни одной строки автотеста в «Реализованных автотестах» — ' +
        'ID берутся из плана (@TmsLink), по ним отчёт и сверяется с ним',
    },
    // У раздела про CI два допустимых состояния: сборка (у неё есть номер)
    // либо прямым текстом — почему её не было. Третьего нет: пустой раздел
    // молча читается как «прогнали», а за ним обычно работа, которую никто не
    // делал. Маркер «ожидается прогон в CI» больше не принимается: отчёт пишет
    // /conveyor:run-auto-test, и к этому моменту сборка либо была, либо
    // известно, почему её нет. Отчёты с маркером остались у задач, начатых по
    // прежней схеме; их никто не валидирует (/conveyor:update-tms меняет в них
    // только ID), а /conveyor:run-auto-test переписывает целиком.
    {
      test: (t) => {
        const body = sectionBody(t, '## Прогон в CI');
        return !body || /#\s*\d+/.test(body) || /не запускал/i.test(body);
      },
      problem: 'в «Прогоне в CI» нет ни номера сборки, ни причины «джоба с автотестами не запускалась»',
    },
  ],
};

function done(obj) {
  process.stdout.write(JSON.stringify(obj, null, 2) + '\n');
  process.exit(obj.ok === false ? 1 : 0);
}

const args = parseArgs(process.argv.slice(2));
if (typeof args.file !== 'string' || typeof args.type !== 'string') {
  done({ ok: false, problems: ['требуются --file <путь> и --type <тип>'] });
}
if (!REQUIRED[args.type]) {
  done({ ok: false, problems: [`неизвестный тип «${args.type}». Допустимые: ${Object.keys(REQUIRED).join(', ')}`] });
}
// Необязательные флаги, потерявшие значение, — не «как будто их нет»: этап
// думает, что сверка выполнена, а её не было. Называем это ошибкой.
for (const [flag, hint] of [
  ['workspace', 'путь к корню рабочего репозитория'],
  ['plan', 'путь к autotest-plan.md'],
  ['taskType', 'FE или BE'],
  ['repo', 'путь к рабочей копии автотестов'],
]) {
  if (args[flag] === true) done({ ok: false, problems: [`--${flag} требует значение (${hint})`] });
}
if (!fs.existsSync(args.file)) {
  done({ ok: false, problems: [`файл не найден: ${args.file}`] });
}

// Переводы строк — к LF: на Windows git отдаёт рабочую копию с CRLF, а
// построчные правила ждут LF — `.` в JS не захватывает `\r`, и строка
// «Кейсы: ID\r» не разбиралась вовсе.
const readText = (file) => fs.readFileSync(file, 'utf8').replace(/\r\n?/g, '\n');

const text = readText(args.file);

const missingSections = REQUIRED[args.type].filter((h) => !text.includes(h));

const problems = [];
for (const rule of STRUCTURAL[args.type] || []) {
  // problem — строка либо функция от текста: правилу, нашедшему конкретные
  // строки, незачем пересказывать их общими словами.
  if (!rule.test(text)) problems.push(typeof rule.problem === 'function' ? rule.problem(text) : rule.problem);
}

// План: раскладка по репозиториям. Разбор — общий с /implement-plan
// (lib/plan-repos.mjs), иначе валидатор признавал бы план годным, а этап
// получал бы другой список репозиториев. Идентификаторы сверяются с
// settings.json только при переданном --workspace: без него проверка
// остаётся чистым разбором текста.
let planRepos;
if (args.type === 'plan') {
  const parsed = parsePlanRepos(text);
  // Отсутствие самого раздела уже названо в missingSections — второй раз о
  // том же в problems только шумит.
  const sectionMissing = missingSections.includes('## Затронутые репозитории');
  problems.push(...parsed.problems.filter((p) => !(sectionMissing && p.startsWith('нет раздела'))));
  let unknown = [];
  let foreign = [];
  if (typeof args.workspace === 'string') {
    const cfg = readConfig(args.workspace);
    if (cfg.found && !cfg.error) {
      const known = unitIds(cfg);
      unknown = parsed.repos.filter((r) => !known.includes(r));
      if (unknown.length) {
        problems.push(
          `в плане названы репозитории, которых нет в settings.json: ${unknown.join(', ')}. ` +
            `Допустимые: ${known.join(', ')}`,
        );
      }
      // Репозиторий ЧУЖОЙ кодовой базы — отдельная и более опасная ошибка:
      // такой id существует, значит ни «неизвестный репозиторий», ни guard о
      // нём не скажут, а область записи /implement-plan ставится ПО ПЛАНУ —
      // FE-задача с забытой строкой-образцом открыла бы себе запись в бэкенд.
      if (typeof args.taskType === 'string') {
        const mine = codebaseUnits(cfg, args.taskType.trim().toUpperCase());
        foreign = parsed.repos.filter((r) => known.includes(r) && !mine.includes(r));
        if (foreign.length) {
          problems.push(
            `план ${args.taskType}-задачи называет репозитории чужой кодовой базы: ${foreign.join(', ')}. ` +
              `Кодовая база этой задачи: ${mine.join(', ')}`,
          );
        }
      }
    }
  }
  planRepos = { repos: parsed.repos, unknown, foreign, mismatch: parsed.mismatch };
}

// Сверка отчёта с планом: количество автотестов в report-auto-test.md обязано
// совпадать с планом. Считаем не числа из «Итого» (их правят руками и они
// расходятся с таблицей молча), а состав ID теста: таблица «Автотесты» плана
// против таблицы отчёта.
//   missing — автотест из плана не дошёл до отчёта: работа потеряна, ok:false;
//   extra   — тест сверх плана: не ошибка сама по себе, но обязан быть
//             объяснён строкой «Расхождение с планом», поэтому только warning.
let planMismatch;
if (args.type === 'report-auto-test' && args.plan) {
  if (!fs.existsSync(args.plan)) {
    problems.push(`план автотестов не найден: ${args.plan}`);
  } else {
    const planText = readText(args.plan);
    const planIds = rowIds(sectionBody(planText, '## Автотесты'));
    const reportIds = rowIds(sectionBody(text, '## Реализованные автотесты'));
    planMismatch = {
      missing: planIds.filter((id) => !reportIds.includes(id)),
      extra: reportIds.filter((id) => !planIds.includes(id)),
    };
    if (!planIds.length) problems.push(`в плане ${args.plan} нет ни одного ID теста — сверять отчёт не с чем`);
    // Состав ID сошёлся, а строк разное число — значит в одной из таблиц ID
    // повторяется, и за одним ID прячутся два теста. Сравнение множеств такое
    // расхождение не видит: именно так теряется ненаписанный тест.
    else if (
      planIds.length !== reportIds.length &&
      !planMismatch.missing.length &&
      !planMismatch.extra.length
    )
      problems.push(
        `в плане ${planIds.length} автотестов, в отчёте ${reportIds.length}, а состав ID совпадает — ` +
          'значит ID повторяется в одной из таблиц',
      );
    if (planMismatch.missing.length)
      problems.push(
        `в отчёте нет автотестов из плана: ${planMismatch.missing.join(', ')} ` +
          `(в плане ${planIds.length}, в отчёте ${reportIds.length})`,
      );
  }
}

// План автотестов против КОДА репозитория автотестов (--repo): ID регресса —
// ключ существующего теста. Заглушка у теста, который уже есть, расползается
// по конвейеру: /conveyor:implement-auto-test вписывает её в @TmsLink старого
// теста, а /conveyor:update-tms заводит в Zephyr дубль кейса и отрывает от
// старого кейса историю прогонов. Ловим это на плане — там дешевле всего.
//   problems — тест «без правок» (REUSE_ONLY) с заглушкой либо с ключом,
//              которого нет в его классе: такой тест обязан уже существовать;
//   warnings — регресс с заглушкой в классе, где уже есть @TmsLink (новый
//              тест для старого поведения бывает, но чаще это потерянный
//              ключ), и настоящий ключ, которого нет в репозитории вовсе.
let tmsLinks;
if (args.type === 'autotest-plan' && typeof args.repo === 'string') {
  const repo = path.resolve(args.repo);
  if (!fs.existsSync(repo) || !fs.statSync(repo).isDirectory()) {
    problems.push(`рабочая копия автотестов не найдена: ${args.repo} — ID регресса не сверены`);
  } else {
    const index = indexTmsLinks(repo);
    const warnings = [];
    const body = sectionBody(text, '## Автотесты');
    const head = tableHead(body);
    const cell = (r, name) => (head.indexOf(name) >= 0 ? r[head.indexOf(name)] || '' : '');
    for (const r of tableRows(body)) {
      // Строка со сдвигом колонок и ID не по шаблону — уже названы правилами
      // выше; читать её колонки по номеру здесь значило бы врать дальше.
      const id = r[0] || '';
      if (r.length !== head.length || !TMS_CELL.test(id)) continue;
      const placeholder = PLACEHOLDER.test(id);
      const reuse = REUSE_ONLY.test(cell(r, 'Реализация'));
      const rel = classPath(cell(r, 'Класс'));
      const { file, ambiguous } = findClass(index, rel);
      const keys = file ? index.links[file] || [] : [];
      const seen = keys.length ? ` (там: ${keys.join(', ')})` : '';
      if (reuse && placeholder) {
        if (keys.length)
          problems.push(
            `${id}: тест «без правок» уже есть в ${file} — возьми его @TmsLink${seen}: ` +
              'регрессу ключ не выдумывают, заглушка заведёт в Zephyr дубль кейса',
          );
        else if (ambiguous.length)
          problems.push(`${id}: «Класс» ${rel} подходит к нескольким файлам (${ambiguous.join(', ')}) — укажи путь от корня репозитория`);
        else
          problems.push(
            `${id}: тест «без правок» должен уже существовать, а ${
              !rel ? 'в «Класс» нет пути к исходнику' : file ? `в ${file} нет ни одного @TmsLink` : `${rel} нет в репозитории`
            } — у существующего теста заглушки не бывает: возьми его ключ или опиши, что тест создаётся`,
          );
      } else if (reuse && file && !mentions(index, file, id)) {
        problems.push(`${id}: нет в ${file}${seen} — у теста «без правок» ID берётся из его @TmsLink`);
      } else if (placeholder && /Регресс/i.test(cell(r, 'Вид тестирования')) && keys.length) {
        warnings.push(`${id}: регресс с заглушкой — если тест уже есть в ${file}, возьми его @TmsLink${seen}`);
      }
      if (!placeholder && ![...index.texts.keys()].some((f) => mentions(index, f, id)))
        warnings.push(`${id}: ключа нет в исходниках репозитория — ручной кейс Zephyr, который задача впервые автоматизирует?`);
    }
    tmsLinks = { repo, warnings };
  }
}

// Остатки плейсхолдеров шаблона: <название>, <TASK-ID>, <N> и т.п.
// Лимит держит вывод ограниченным, но обязан вмещать самый крупный шаблон
// целиком: иначе хвост нетронутого каркаса молча выпадает из предупреждения.
//
// html-комментарии шаблона — инструкция АГЕНТУ, а не место для заполнения,
// и удалять их из готового артефакта нигде не предписано. Токен в угловых
// скобках внутри комментария заглушкой не считается: иначе даже полностью
// заполненный артефакт вечно возвращался бы агенту «на доработку».
const PLACEHOLDER_LIMIT = 40;
const placeholders = [];
const scanned = text.replace(/<!--[\s\S]*?-->/g, '');
const phRe = /<[A-Za-zА-Яа-яЁё][^<>\n]{0,60}>/g;
let m;
while ((m = phRe.exec(scanned))) {
  if (!placeholders.includes(m[0])) placeholders.push(m[0]);
  if (placeholders.length >= PLACEHOLDER_LIMIT) break;
}

done({
  ok: missingSections.length === 0 && problems.length === 0,
  missingSections,
  problems,
  placeholders,
  ...(planMismatch ? { planMismatch } : {}),
  ...(planRepos ? { planRepos } : {}),
  ...(tmsLinks ? { tmsLinks } : {}),
});
