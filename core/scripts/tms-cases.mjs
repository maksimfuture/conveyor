#!/usr/bin/env node
// tms-cases.mjs — мост между планом автотестов и TMS (Zephyr Scale в Jira),
// этап /conveyor:update-tms. В Jira скрипт НЕ ходит: туда ходит MCP-сервер в
// сессии модели. Здесь — всё, что можно сделать детерминированно и что модель
// делать не должна:
//   - разобрать таблицу «Тест-кейсы» в готовые к отправке кейсы (шаги из
//     `1) … 2) …`, ожидаемый результат по шагам, значения кастомных полей).
//     Пересказанный моделью шаг — это уже другой кейс;
//   - запомнить, какой заглушке какой ключ выдал Zephyr (meta.json →
//     tmsCases) — СРАЗУ после создания каждого кейса: этап, упавший на пятом
//     кейсе, при повторе не продублирует первые четыре;
//   - заменить заглушки (PROJ-T999-N) на ключи в плане, отчёте и в @TmsLink
//     кода автотестов. Замена точная, по границе ID: `T999-1` не задевает
//     `T999-10`.
//
// Subcommands (`--repo` везде по умолчанию — repos.autoTest из settings.json):
//   parse      --task <папка задачи> [--repo <копия автотестов>] [--base <основная ветка>]
//              — кейсы с готовыми полями; поля Zephyr — из <repo>/.conveyor/tms.json.
//                Заглушка у теста, который уже есть (строка «без правок» в
//                классе с @TmsLink; с --base — заглушка, вставленная веткой
//                вместо существующего ключа), — problems: дубль в Zephyr не
//                заводится
//   pending    --task <папка задачи> [--repo <копия автотестов>]
//              — заглушки задачи, не заменённые ключами, в плане И в коде;
//                конфиг TMS не нужен (run-auto-test)
//   record     --task <папка задачи> --id <PROJ-T999-N> --key <PROJ-T123> [--adopted]
//              — `--adopted`: кейс не создан этапом, а найден в Zephyr и взят
//   apply      --task <папка задачи> [--repo <копия автотестов>] [--dry-run]
//   check-diff [--repo <копия автотестов>] [--task <папка задачи>]
//              — перед коммитом: в рабочей копии изменены ТОЛЬКО строки @TmsLink
//   coverage   --task <папка задачи> [--repo <копия автотестов>] [--base <основная ветка>]
//              — сверка таблицы «Автотесты» плана с КОДОМ рабочей копии
//                (/conveyor:implement-auto-test): у каждой строки «Статус» [x]
//                и ID теста найден в исходниках; с --base — ещё и что сделала
//                ветка: тесты сверх плана (новые @TmsLink), тесты, которые
//                план велел создать или изменить, а ветка не тронула, и
//                существующие ключи, которые ветка сняла (`relinked`).
//                Ничего не пишет
//
// Output (stdout, JSON): { ok, ... } либо { ok:false, error }. Код выхода
// повторяет ok. Каждая запись проходит checkWrite — ту же проверку рабочей
// области, что и guard-хуки: скрипт пишет файлы сам, мимо PreToolUse, и без
// неё обходил бы защиту. Нет конфигурации — нет и записи (fail-closed).

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { readConfig, readJsonFile, checkWrite } from './lib/config.mjs';
import { TMS_CELL, TMS_ID, REQ_REF, sectionBody, tableHead, tableRows } from './lib/md-table.mjs';
import { readTmsConfig, TMS_CONFIG_PATH, TMS_CONFIG_EXAMPLE } from './lib/tms-config.mjs';
// Разбор @TmsLink, заглушка (PLACEHOLDER) и обход исходников — общие с
// validate-artifact.mjs: lib/tms-links.mjs.
import { SOURCE_EXT, TMS_LINK, PLACEHOLDER, REUSE_ONLY, walkSources, indexTmsLinks, classPath, findClass } from './lib/tms-links.mjs';

// Ключ кейса, выданный Zephyr: без суффикса — по нему заглушку и отличаем.
const TMS_KEY = /^([A-Z][A-Z0-9]{1,14})-T\d+$/;

// Названия полей Zephyr и их значения — конвенция команды, а не плагина: они
// лежат в репозитории автотестов (`.conveyor/tms.json`, см. lib/tms-config.mjs).
// Папку и владельца этап спрашивает в сессии — они меняются от задачи к задаче.

const CASE_COLUMNS = ['ID', 'Вид тестирования', 'Уровень', 'Название', 'Шаги', 'Ожидаемый результат', 'REQ-ID', 'Автотест'];

// Меняется только литерал ID в аннотации @TmsLink (TMS_LINK) — не константы,
// не комментарии и не строки в теле теста.
// Любая заглушка в тексте исходника — не только в @TmsLink. Заменяет скрипт
// только литерал аннотации, а ПОКАЗЫВАТЬ обязан всё: ID в константе
// (`@TmsLink(Ids.CREATE)`) иначе остался бы незамеченным, а результаты
// прогона — не связанными с кейсом.
const PLACEHOLDER_ANY = /\b[A-Z][A-Z0-9]{1,14}-T999-\d+\b/g;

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

function done(obj) {
  process.stdout.write(JSON.stringify(obj, null, 2) + '\n');
  process.exit(obj.ok === false ? 1 : 0);
}

function fail(error, extra) {
  done({ ok: false, error, ...(extra || {}) });
}

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Граница ID: до него не буква/цифра/дефис, после — не буква/цифра. Иначе
// замена `PROJ-T999-1` портит `PROJ-T999-10` и `XPROJ-T999-1`.
const idRe = (id) => new RegExp(`(?<![A-Za-z0-9_-])${escapeRe(id)}(?![A-Za-z0-9_])`, 'g');

// Текст ячейки → текст для Zephyr. Экранированная черта — обычный символ;
// обратные кавычки markdown Zephyr не рендерит, и в кейсе они остались бы
// мусором.
function cleanCell(s) {
  return String(s || '')
    .replace(/\\\|/g, '|')
    .replace(/`/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

// `1) a 2) b 3) c` → [{n:1,text:'a'}, …]. Номером пункта считается только
// `N)` после пробела или в начале и только по порядку 1, 2, 3…: «ответ (200)»
// и «2) … 5)» пунктами не станут. Нет `1)` — весь текст одним пунктом без
// номера. Текст до `1)` приклеивается к первому пункту.
function splitNumbered(text) {
  const src = cleanCell(text);
  const re = /(^|\s)(\d{1,2})\)\s+/g;
  const marks = [];
  let want = 1;
  let m;
  while ((m = re.exec(src))) {
    if (Number(m[2]) !== want) continue;
    marks.push({ n: want, at: m.index + m[1].length, body: m.index + m[0].length });
    want++;
  }
  if (!marks.length) return src ? [{ n: null, text: src }] : [];
  const out = marks.map((mk, i) => ({
    n: mk.n,
    text: src.slice(mk.body, i + 1 < marks.length ? marks[i + 1].at : src.length).trim(),
  }));
  const preamble = src.slice(0, marks[0].at).trim();
  if (preamble) out[0].text = `${preamble} ${out[0].text}`.trim();
  return out;
}

// Ссылки в тексте шага — REQ-N и ID кейсов. В Zephyr шаг читают без плана
// и без спецификации, а подставить формулировку вместо ID скрипт не вправе:
// шаг, изменённый не как в плане, — уже другой кейс. Это problems: план
// чинит автор, а не выгрузка.
function stepRefs(text) {
  return {
    reqs: [...new Set(text.match(REQ_REF) || [])],
    cases: [...new Set(text.match(TMS_ID) || [])],
  };
}

// Шаги кейса: действие из «Шагов», ожидание того же номера — из «Ожидаемого
// результата». Ожидание без номера (одной фразой) — к последнему шагу: это
// итог сценария. Лишние пункты ожидания (номеров больше, чем шагов) тоже
// уходят в последний шаг — теряться им нельзя.
function buildSteps(stepsCell, expectedCell) {
  const steps = splitNumbered(stepsCell);
  const expected = splitNumbered(expectedCell);
  if (!steps.length) return [];
  const out = steps.map((s) => ({ description: s.text, testData: '', expectedResult: '' }));
  const last = out[out.length - 1];
  const numbered = steps[0].n !== null && expected.length && expected[0].n !== null;
  if (!numbered) {
    last.expectedResult = expected.map((e) => e.text).join(' ');
    return out;
  }
  for (const e of expected) {
    const target = e.n <= out.length ? out[e.n - 1] : last;
    target.expectedResult = target.expectedResult ? `${target.expectedResult} ${e.text}` : e.text;
  }
  return out;
}

// Требования задачи: REQ-ID → формулировка из таблицы «Функциональные
// требования» specification.md. В Zephyr REQ-ID — ссылка в никуда: документа,
// где он определён, там нет, поэтому в кейс уходит сам текст требования.
function requirements(specText) {
  const body = sectionBody(specText, '## Функциональные требования');
  const head = tableHead(body);
  const idIdx = head.indexOf('REQ-ID');
  const textIdx = head.indexOf('Формулировка');
  if (idIdx < 0 || textIdx < 0) return null;
  const out = {};
  for (const r of tableRows(body)) {
    const id = cleanCell(r[idIdx]);
    if (id) out[id] = cleanCell(r[textIdx]);
  }
  return out;
}

// Ячейка REQ-ID плана → { ids, text }. ID — функциональные требования
// (несколько через запятую, REQ_REF из md-table). Остальное — text: у
// нефункциональных требований и критериев приёмки в спецификации ID нет, и
// в ячейке пишут суть («НФТ: ответ ≤ 2 с») — она уходит в цель как есть.
// Одинокий прочерк — не текст.
function reqRefs(cell) {
  const src = cleanCell(cell);
  const ids = [...new Set(src.match(REQ_REF) || [])];
  const text = src
    .replace(REQ_REF, '')
    .replace(/^[\s,;—–-]+|[\s,;—–-]+$/g, '')
    .replace(/\s*[,;]\s*[,;]\s*/g, ', ');
  return { ids, text };
}

// Цель кейса в Zephyr — rich text (HTML): перевод строки там схлопывается в
// пробел, поэтому строки разделяет `<br>`, а текст из плана экранируется.
const html = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

function readTask(taskArg) {
  if (!taskArg || taskArg === true) fail('нужен аргумент --task <абсолютный путь к папке задачи>');
  const taskDir = path.resolve(String(taskArg));
  const metaPath = path.join(taskDir, 'meta.json');
  if (!fs.existsSync(metaPath)) fail(`в папке задачи нет meta.json: ${taskDir}`);
  let meta;
  try {
    meta = readJsonFile(metaPath);
  } catch (e) {
    fail(`meta.json не читается: ${e.message}`);
  }
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) fail('meta.json — не объект');
  const map = meta.tmsCases === undefined ? {} : meta.tmsCases;
  if (!map || typeof map !== 'object' || Array.isArray(map)) fail('meta.json → tmsCases должен быть объектом «заглушка → ключ»');
  // Кейсы, которые этап НЕ создавал, а нашёл в Zephyr и взял (дубль по
  // названию). Ключ у них в tmsCases, как у созданных, — заглушку в коде
  // меняют одинаково. Но писали их тестировщики, и по плану целиком их не
  // переписывают.
  const adopted = meta.tmsAdopted === undefined ? [] : meta.tmsAdopted;
  if (!Array.isArray(adopted) || !adopted.every((k) => typeof k === 'string'))
    fail('meta.json → tmsAdopted должен быть списком ключей кейсов');
  const type = meta.type || path.basename(path.dirname(taskDir));
  const taskId = meta.taskId || path.basename(taskDir);
  const cfg = readConfig(taskDir);
  return { taskDir, metaPath, meta, map, adopted: new Set(adopted), type, taskId, cfg };
}

// Без конфигурации проверять запись не по чему — значит, не пишем вовсе
// (fail-closed, как и guard-хуки). Битый settings.json или --task за
// пределами рабочего репозитория не должны превращаться в «пиши куда угодно».
function writeChecked(file, text, cfg, denied) {
  if (!cfg || !cfg.found || cfg.error) {
    denied.push({
      file,
      reason: cfg && cfg.error ? `settings.json не читается (${cfg.error})` : 'рабочий репозиторий conveyor не найден',
    });
    return false;
  }
  const verdict = checkWrite(file, cfg);
  if (!verdict.allowed) {
    denied.push({ file, reason: verdict.reason });
    return false;
  }
  fs.writeFileSync(file, text, 'utf8');
  return true;
}

// Рабочая копия автотестов: явный --repo либо repos.autoTest из настроек.
// null — не найдена (нет ссылки, ссылка наружу, нет .git).
function resolveRepo(a, cfg) {
  const auto = cfg && cfg.found && !cfg.error && cfg.links ? cfg.links.autoTest : null;
  const repo = a.repo && a.repo !== true ? path.resolve(String(a.repo)) : (auto && auto.inside && auto.path) || null;
  if (!repo || !fs.existsSync(path.join(repo, '.git'))) return { repo: null, tried: repo };
  return { repo, tried: repo };
}

// Заглушки в исходниках рабочей копии: { файл: [ID] }.
function scanRepoPlaceholders(repo) {
  const out = {};
  for (const file of walkSources(repo, [])) {
    const found = fs.readFileSync(file, 'utf8').match(PLACEHOLDER_ANY);
    if (found) out[path.relative(repo, file).split(path.sep).join('/')] = [...new Set(found)];
  }
  return out;
}

// Заглушки ЭТОЙ задачи — из плана и из tmsCases (после замены в плане их
// уже нет, а в коде могли остаться). Заглушка в коде, которой нет ни там, ни
// там, пришла из основной ветки от чужой задачи: её показываем, но этап ею
// не блокируем — иначе он не завершился бы никогда.
function splitRepoPlaceholders(byFile, ownIds) {
  const own = [];
  const foreign = [];
  for (const [file, ids] of Object.entries(byFile)) {
    const mine = ids.filter((id) => ownIds.has(id));
    const other = ids.filter((id) => !ownIds.has(id));
    if (mine.length) own.push(`${file}: ${mine.join(', ')}`);
    if (other.length) foreign.push(`${file}: ${other.join(', ')}`);
  }
  return { own, foreign, ownIds: [...new Set(Object.values(byFile).flat().filter((id) => ownIds.has(id)))] };
}

function planPlaceholders(plan) {
  return tableRows(sectionBody(plan, '## Тест-кейсы'))
    .map((r) => r[0] || '')
    .filter((id) => PLACEHOLDER.test(id));
}

// ---- parse ------------------------------------------------------------------

function cmdParse(a, pendingOnly) {
  const { taskDir, map, adopted, type, taskId, cfg } = readTask(a.task);
  const planPath = path.join(taskDir, 'autotest-plan.md');
  if (!fs.existsSync(planPath)) fail(`нет autotest-plan.md в папке задачи: ${taskDir}`);
  const plan = fs.readFileSync(planPath, 'utf8').replace(/\r\n/g, '\n');

  const warnings = [];
  const problems = [];
  const auto = cfg.found && !cfg.error && cfg.links ? cfg.links.autoTest : null;

  // Заглушки задачи, не заменённые ключами. Мешают те, что в КОДЕ (по
  // @TmsLink прогон связывается с кейсом), а в плане их после замены уже не
  // видно — поэтому смотрим и план, и рабочую копию. Конфиг команды для
  // этого не нужен: /conveyor:run-auto-test предупреждает и там, где TMS не
  // настроена вовсе.
  const { repo, tried } = resolveRepo(a, cfg);
  const inPlan = planPlaceholders(plan);
  const ownIds = new Set([...inPlan, ...Object.keys(map)]);
  const inRepo = repo ? splitRepoPlaceholders(scanRepoPlaceholders(repo), ownIds) : null;
  const pending = [...new Set([...inPlan, ...(inRepo ? inRepo.ownIds : [])])];
  const pendingInfo = {
    pending,
    pendingIn: { plan: inPlan, repo: inRepo ? inRepo.own : null },
    // Заглушки чужих задач в коде (пришли из основной ветки) — не блокер.
    foreignPlaceholders: inRepo ? inRepo.foreign : [],
  };
  if (pendingOnly) {
    return done({
      ok: true,
      taskId,
      ...pendingInfo,
      ...(repo ? {} : { warnings: [`рабочая копия автотестов не найдена (${tried || 'нет ссылки'}) — код не проверен`] }),
    });
  }

  // Конвенции полей Zephyr — из репозитория автотестов. Без них кейс собрать
  // нечем: этап останавливается и показывает образец.
  if (!repo) fail(`не найдена рабочая копия автотестов (${tried || 'settings.json → repos.autoTest.link'}) — передайте --repo`);
  const tmsConfig = readTmsConfig(repo);
  if (!tmsConfig.found)
    fail(`в репозитории автотестов нет ${TMS_CONFIG_PATH} — конвенций полей Zephyr команды; образец: ${TMS_CONFIG_EXAMPLE}`, {
      tmsConfig: { path: tmsConfig.path, found: false },
    });
  if (!tmsConfig.config)
    fail(`${TMS_CONFIG_PATH} в репозитории автотестов заполнен с ошибками`, {
      tmsConfig: { path: tmsConfig.path, found: true, errors: tmsConfig.errors },
    });
  const conf = tmsConfig.config;
  const { kind: fKind, automated: fAuto, level: fLevel } = conf.fields;
  const tmsUrl = (auto && auto.tms && auto.tms.linkTMS) || null;
  const tmsMcp = (auto && auto.tms && auto.tms.mcpTMS) || null;
  if (!tmsUrl) warnings.push('не задана ссылка на тест-кейсы проекта (settings.json → repos.autoTest.tms.linkTMS)');
  if (!tmsMcp) warnings.push('не задано имя MCP-сервера Jira/Zephyr (settings.json → repos.autoTest.tms.mcpTMS)');
  // projectId из ссылки вида …/Tests.jspa#/v2/testCases?projectId=329301 —
  // часть MCP-серверов Zephyr адресует проект им, а не ключом.
  const projectId = ((tmsUrl || '').match(/[?&]projectId=(\d+)/) || [])[1] || null;

  const casesBody = sectionBody(plan, '## Тест-кейсы');
  const head = tableHead(casesBody);
  const missing = CASE_COLUMNS.filter((c) => !head.includes(c));
  if (!head.length) fail('в autotest-plan.md нет таблицы «Тест-кейсы»');
  if (missing.length) fail(`в таблице «Тест-кейсы» нет колонок: ${missing.join(', ')}`);
  const col = Object.fromEntries(CASE_COLUMNS.map((c) => [c, head.indexOf(c)]));

  // Без спецификации цель кейса собрать не из чего: выгружать кейс с голыми
  // REQ-ID нельзя — в Zephyr их никто не расшифрует.
  const specPath = path.join(taskDir, 'specification.md');
  if (!fs.existsSync(specPath)) fail(`нет specification.md в папке задачи: ${taskDir} — тексты требований брать неоткуда`);
  const reqs = requirements(fs.readFileSync(specPath, 'utf8').replace(/\r\n/g, '\n'));
  if (!reqs) fail('в specification.md нет таблицы «Функциональные требования» с колонками REQ-ID и Формулировка');

  // Статус автотеста по ID: «Автоматизирован: Да» ставим только тесту,
  // который реально написан ([x]). Строка «да» с `[ ]` — тест обещан, но не
  // сделан: в Zephyr это «На автоматизации».
  const autoBody = sectionBody(plan, '## Автотесты');
  const autoHead = tableHead(autoBody);
  const statusIdx = autoHead.indexOf('Статус');
  const autoStatus = {};
  const autoRows = {};
  for (const r of tableRows(autoBody)) {
    autoStatus[r[0]] = statusIdx >= 0 ? r[statusIdx] || '' : '';
    autoRows[r[0]] = r;
  }
  const autoCell = (id, name) => (autoRows[id] && autoHead.indexOf(name) >= 0 ? autoRows[id][autoHead.indexOf(name)] || '' : '');

  // Заглушка у теста, который уже есть, — дубль кейса в Zephyr: этап заведёт
  // новый кейс, а apply перепишет на него @TmsLink старого теста, и история
  // прогонов старого кейса оторвётся. Последний барьер перед записью в TMS
  // (первые — validate-artifact --repo на плане и coverage на реализации).
  //   reuse    — строка «без правок» в классе, где уже есть @TmsLink;
  //   replaced — (с --base) ветка сняла существующий ключ и вставила эту
  //              заглушку в том же файле.
  const index = indexTmsLinks(repo);
  let replaced = {};
  if (typeof a.base === 'string') {
    const branch = branchChanges(repo, a.base);
    if (branch.error) warnings.push(`ветка не сверена с основной (${branch.error}) — замена существующих @TmsLink заглушками не проверена`);
    else
      for (const r of relinkedKeys(branch))
        for (const id of r.replacedBy) replaced[id] = [...(replaced[id] || []), `${r.key} (${r.files.join(', ')})`];
  } else warnings.push('не передан --base <основная ветка>: замена существующих @TmsLink заглушками не проверена');
  const existingTestProblem = (id, mappedKey) => {
    const tail = mappedKey ? ` Кейс ${mappedKey} уже заведён этим этапом — это дубль: закройте его в Zephyr руками.` : ' Дубль в Zephyr не создаётся.';
    if (replaced[id])
      return `${id}: ветка вставила эту заглушку вместо существующего ключа ${replaced[id].join('; ')} — верните ключ в @TmsLink и в план.${tail}`;
    if (!REUSE_ONLY.test(autoCell(id, 'Реализация'))) return null;
    const { file } = findClass(index, classPath(autoCell(id, 'Класс')));
    const keys = file ? index.links[file] || [] : [];
    if (!keys.length) return null;
    return `${id}: тест «без правок» в ${file} уже связан с кейсами (${keys.join(', ')}) — укажите в плане его существующий ключ.${tail}`;
  };

  const rows = tableRows(casesBody);
  const usedKeys = new Set(Object.values(map));
  const prefixes = new Set();
  const cases = [];

  for (const r of rows) {
    if (r.length !== head.length) {
      problems.push(`строка «${r[0] || '?'}»: число ячеек не совпадает с шапкой (неэкранированный «|»?)`);
      continue;
    }
    const id = r[col.ID];
    if (!TMS_CELL.test(id)) {
      problems.push(`строка «${id}»: в первой ячейке не ID теста`);
      continue;
    }
    prefixes.add(id.split('-')[0]);
    const placeholder = PLACEHOLDER.test(id);
    const mappedKey = placeholder ? map[id] || null : null;
    const kind = placeholder ? (mappedKey ? 'mapped' : 'new') : 'existing';
    if (placeholder) {
      const dup = existingTestProblem(id, mappedKey);
      if (dup) problems.push(dup);
    }

    const rawKind = cleanCell(r[col['Вид тестирования']]);
    const kindValue = fKind.values[rawKind] || null;
    if (!kindValue) warnings.push(`${id}: «Вид тестирования» = «${rawKind}» — ожидается НФ или Регресс, «${fKind.name}» не заполняется`);

    const rawLevel = cleanCell(r[col['Уровень']]);
    const levelValue = fLevel.values[rawLevel.toUpperCase()] || null;
    if (!levelValue)
      warnings.push(
        `${id}: уровня «${rawLevel}» нет в ${TMS_CONFIG_PATH} (${Object.keys(fLevel.values).join('/')}) — «${fLevel.name}» не заполняется`,
      );

    // Состояние автотеста: написан ([x] в «Автотестах»), обещан ([ ]) или его нет.
    const autotest = cleanCell(r[col['Автотест']]).toLowerCase();
    let autoState = 'no';
    if (autotest === 'да') {
      autoState = /\[[xX]\]/.test(autoStatus[id] || '') ? 'done' : 'planned';
      if (autoState === 'planned')
        warnings.push(`${id}: автотест в плане есть, но «Статус» не [x] — «${fAuto.name}: ${fAuto.values.planned}»`);
    }

    const title = cleanCell(r[col['Название']]);
    const req = cleanCell(r[col['REQ-ID']]);
    // REQ-ID, которого нет в спецификации, — битая ссылка: план расходится со
    // спецификацией, выгружать нельзя. Ячейка без ID (нефункциональное
    // требование, критерий приёмки) — норма, её текст уходит в цель как есть.
    const ref = reqRefs(r[col['REQ-ID']]);
    // `in`, а не истинность: требование с пустой формулировкой — есть в
    // спецификации, это претензия к ней, а не «битая ссылка» плана.
    const unknown = ref.ids.filter((x) => !(x in reqs));
    if (unknown.length) problems.push(`${id}: требований ${unknown.join(', ')} нет в specification.md`);
    if (!ref.ids.length && !ref.text) warnings.push(`${id}: в «REQ-ID» нет требований — цель кейса без них`);
    const reqTexts = [...ref.ids.filter((x) => x in reqs).map((x) => reqs[x]), ...(ref.text ? [ref.text] : [])];
    const steps = buildSteps(r[col['Шаги']], r[col['Ожидаемый результат']]);
    if (!steps.length) problems.push(`${id}: пустые «Шаги»`);
    // Шаги и ожидания — только текстом (см. stepRefs): та же политика, что
    // у validate-artifact для плана.
    {
      const reqRefsInSteps = new Set();
      const caseRefs = new Set();
      for (const s of steps) {
        for (const field of ['description', 'expectedResult']) {
          const ref = stepRefs(s[field]);
          ref.reqs.forEach((x) => reqRefsInSteps.add(x));
          ref.cases.forEach((x) => caseRefs.add(x));
        }
      }
      if (reqRefsInSteps.size)
        problems.push(`${id}: в «Шагах»/«Ожидаемом результате» ${[...reqRefsInSteps].join(', ')} — шаг пишется текстом, требование адресует колонка «REQ-ID»`);
      if (caseRefs.size)
        problems.push(`${id}: в «Шагах»/«Ожидаемом результате» ссылки на кейсы ${[...caseRefs].join(', ')} — в Zephyr их никто не раскроет, опишите проверку текстом`);
    }

    const customFields = {
      [fKind.name]: kindValue,
      [fAuto.name]: fAuto.values[autoState],
      [fLevel.name]: levelValue,
      ...conf.constantFields,
      ...(conf.fieldsByTaskType[type] || {}),
    };

    const tmsKey = placeholder ? mappedKey : id;
    cases.push({
      id,
      kind,
      tmsKey,
      // Кейс создан этим этапом раньше: план для него — источник правды
      // целиком. Чужой кейс (написан тестировщиками) правится бережно — см.
      // шаг «Сверка существующих кейсов» в core/stages/update-tms.md. Взятый
      // по поиску (tmsAdopted) — тоже чужой: этап его только нашёл.
      createdByConveyor: !!tmsKey && (placeholder ? !!mappedKey : usedKeys.has(id)) && !adopted.has(tmsKey),
      adopted: !!tmsKey && adopted.has(tmsKey),
      plan: { kind: rawKind, level: rawLevel, req, autotest, autoState, status: autoStatus[id] || null },
      // У существующего кейса поле автоматизации только ПОВЫШАЕТСЯ: план
      // знает, автоматизирует ли кейс ЭТА задача, но не знает, что регресс
      // уже автоматизирован другой. «Да» из Zephyr на «Нет» не меняем.
      ...(kind === 'new' ? {} : { raiseOnly: { field: fAuto.name, value: fAuto.values[autoState] } }),
      testCase: {
        // Название без префикса — для поиска дубля: префикс (namePrefix
        // конфига) бывает меткой статуса, которую команда меняет руками, и
        // по полному названию дубль тогда не найдётся.
        title,
        name: `${conf.namePrefix}${title}`,
        objective: [
          `${html(title)}. Задача разработки: ${html(taskId)}.`,
          ...(reqTexts.length ? ['Требования:', ...reqTexts.map((x) => `- ${html(x)}`)] : []),
        ].join('<br>'),
        issueLinks: [taskId],
        steps,
        customFields,
      },
    });
  }

  // Ключ проекта — из ID тестов плана: они и есть ключи кейсов Zephyr.
  let projectKey = null;
  if (prefixes.size === 1) projectKey = [...prefixes][0];
  else if (prefixes.size > 1) problems.push(`в плане ID из нескольких проектов (${[...prefixes].join(', ')}) — план должен адресовать один проект`);
  const created = cases.filter((c) => c.kind === 'new');

  done({
    ok: problems.length === 0,
    taskId,
    type,
    projectKey,
    tmsUrl,
    // Имя MCP-сервера, у которого этап берёт инструменты (settings.json →
    // repos.autoTest.tms.mcpTMS); другие серверы сессии он не перебирает.
    tmsMcp,
    projectId,
    tmsConfig: { path: tmsConfig.path },
    // Приоритет и статус — только для НОВЫХ кейсов; не заданы в конфиге —
    // null, и сервер возьмёт свои умолчания.
    defaults: { priority: conf.priority, status: conf.status },
    // Порядок значений поля автоматизации — для правила «только повышать»:
    // значение кейса правее (или не из этого списка) — поле не трогаем.
    automatedRank: { field: fAuto.name, order: [fAuto.values.no, fAuto.values.planned, fAuto.values.done] },
    counts: {
      total: cases.length,
      new: created.length,
      mapped: cases.filter((c) => c.kind === 'mapped').length,
      existing: cases.filter((c) => c.kind === 'existing').length,
    },
    // Заглушки задачи, ещё не заменённые ключами, — в плане и в коде.
    // Пустой список — условие done этапа.
    ...pendingInfo,
    cases,
    warnings,
    problems,
  });
}

// ---- record -------------------------------------------------------------------

function cmdRecord(a) {
  const { metaPath, meta, map, adopted, cfg } = readTask(a.task);
  const adopt = a.adopted === true;
  const id = typeof a.id === 'string' ? a.id.trim() : '';
  const key = typeof a.key === 'string' ? a.key.trim() : '';
  const pm = id.match(PLACEHOLDER);
  if (!pm) fail(`--id «${id}» — не заглушка нового теста (PROJ-T999-N)`);
  const km = key.match(TMS_KEY);
  if (!km) fail(`--key «${key}» — не ключ кейса Zephyr (PROJ-T123)`);
  if (pm[1] !== km[1]) fail(`ключ ${key} из другого проекта, чем заглушка ${id}`);
  if (map[id] === key) {
    // Повтор той же записи — норма (перезапуск). Но «создан» и «взят» — два
    // разных факта о кейсе, и молча переписать один другим нельзя.
    if (adopted.has(key) !== adopt)
      fail(`кейс ${key} уже записан как ${adopted.has(key) ? 'взятый (--adopted)' : 'созданный этапом'} — признак не меняется`);
    return done({ ok: true, id, key, adopted: adopt, changed: false });
  }
  if (map[id]) fail(`заглушке ${id} уже сопоставлен ${map[id]} — второй кейс для одного теста не заводится`);
  const owner = Object.keys(map).find((k) => map[k] === key);
  if (owner) fail(`ключ ${key} уже сопоставлен заглушке ${owner}`);

  const next = { ...meta, tmsCases: { ...map, [id]: key } };
  if (adopt) next.tmsAdopted = [...adopted, key];
  const denied = [];
  if (!writeChecked(metaPath, JSON.stringify(next, null, 2) + '\n', cfg, denied))
    fail(`запись meta.json заблокирована: ${denied[0].reason}`);
  done({ ok: true, id, key, adopted: adopt, changed: true });
}

// ---- apply --------------------------------------------------------------------

function cmdApply(a) {
  const { taskDir, map, cfg } = readTask(a.task);
  const dry = a['dry-run'] === true;
  const ids = Object.keys(map).filter((k) => PLACEHOLDER.test(k) && TMS_KEY.test(map[k]));

  // Всё, что может остановить замену, — ДО первой записи. Иначе план и отчёт
  // уже с ключами, а код ещё с заглушками: хуже состояния нет — по плану
  // больше не видно, что что-то не доделано.
  if (!cfg.found || cfg.error)
    fail(cfg.error ? `settings.json не читается: ${cfg.error}` : 'рабочий репозиторий conveyor не найден — запись не проверить');
  const { repo, tried } = resolveRepo(a, cfg);
  if (!repo) fail(`рабочая копия автотестов не найдена (${tried || 'settings.json → repos.autoTest.link'}): без неё заглушки в @TmsLink остались бы на месте`);

  const denied = [];
  const changed = [];
  const leftovers = {};

  // Артефакты задачи: план и отчёт. Отчёта обычно ещё нет — его пишет
  // /conveyor:run-auto-test, этап после этого; он есть, только если выгрузку
  // в TMS повторяют после прогона.
  let planAfter = '';
  for (const name of ['autotest-plan.md', 'report-auto-test.md']) {
    const file = path.join(taskDir, name);
    if (!fs.existsSync(file)) continue;
    const before = fs.readFileSync(file, 'utf8');
    let after = before;
    let count = 0;
    for (const id of ids) {
      after = after.replace(idRe(id), () => {
        count++;
        return map[id];
      });
    }
    if (name === 'autotest-plan.md') planAfter = after;
    const left = [...new Set(after.match(PLACEHOLDER_ANY) || [])];
    if (left.length) leftovers[name] = left;
    if (!count) continue;
    if (!dry && !writeChecked(file, after, cfg, denied)) continue;
    changed.push({ file: name, count });
  }

  // Код автотестов: заменяется только литерал ID внутри @TmsLink.
  const repoFiles = [];
  for (const file of walkSources(repo, [])) {
    const before = fs.readFileSync(file, 'utf8');
    let count = 0;
    const after = before.replace(TMS_LINK, (whole, open, value, close) => {
      const v = value.trim();
      if (map[v] && TMS_KEY.test(map[v])) {
        count++;
        return `${open}${map[v]}${close}`;
      }
      return whole;
    });
    if (!count) continue;
    const rel = path.relative(repo, file).split(path.sep).join('/');
    if (!dry && !writeChecked(file, after, cfg, denied)) continue;
    repoFiles.push(rel);
    changed.push({ file: rel, count });
  }

  // Что осталось в коде после замены — ЛЮБЫЕ вхождения заглушек, не только
  // в @TmsLink: ID в константе или комментарии скрипт не меняет, но обязан
  // показать. Свои (план, tmsCases) — блокируют done этапа, чужие — нет.
  const ownIds = new Set([...planPlaceholders(planAfter), ...Object.keys(map)]);
  const inRepo = dry ? null : splitRepoPlaceholders(scanRepoPlaceholders(repo), ownIds);
  if (inRepo && inRepo.own.length) leftovers.repo = inRepo.own;
  if (inRepo && inRepo.foreign.length) leftovers.foreign = inRepo.foreign;

  done({
    ok: denied.length === 0,
    dryRun: dry,
    mapping: Object.fromEntries(ids.map((id) => [id, map[id]])),
    changed,
    // Файлы рабочей копии автотестов, изменённые заменой, — ровно их этап
    // добавляет в коммит (не `git add -A`); check-diff сверяет с ними.
    repoFiles,
    leftovers,
    ...(denied.length ? { denied } : {}),
  });
}

// ---- check-diff ---------------------------------------------------------------

// Guard видит путь файла, а не содержимое: запись в автотесты на этапе
// открыта целиком. Что изменено на деле только @TmsLink, проверяется здесь,
// ПЕРЕД коммитом: рабочая копия была чистой (шаг 2 этапа), значит, любая
// правка в ней — правка этого этапа. Новый файл или изменённая строка без
// @TmsLink — остановка, коммита нет.
function git(repo, args) {
  return execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024 });
}

function cmdCheckDiff(a) {
  const cfg = a.task && a.task !== true ? readTask(a.task).cfg : readConfig(process.cwd());
  const { repo, tried } = resolveRepo(a, cfg);
  if (!repo) fail(`рабочая копия автотестов не найдена (${tried || 'передайте --repo'})`);
  const violations = [];
  const files = new Set();
  // core.quotepath=false: кириллица в путях без восьмеричных escape.
  const status = git(repo, ['-c', 'core.quotepath=false', 'status', '--porcelain', '--untracked-files=all']);
  for (const line of status.split('\n').filter(Boolean)) {
    const code = line.slice(0, 2);
    const file = line.slice(3).trim();
    files.add(file);
    if (code === '??') violations.push(`${file}: новый файл — этап только меняет ID в существующих тестах`);
    else if (/D/.test(code)) violations.push(`${file}: файл удалён`);
    else if (/R/.test(code)) violations.push(`${file}: файл переименован`);
  }
  const diff = git(repo, ['-c', 'core.quotepath=false', 'diff', 'HEAD', '-U0', '--no-color', '--no-ext-diff']);
  let current = '';
  for (const line of diff.split('\n')) {
    if (line.startsWith('+++ ')) {
      current = line.replace(/^\+\+\+ (b\/)?/, '');
      continue;
    }
    if (line.startsWith('--- ') || !/^[+-]/.test(line)) continue;
    if (!/@TmsLink/.test(line)) violations.push(`${current}: изменена строка не с @TmsLink — «${line.slice(1).trim().slice(0, 120)}»`);
  }
  done({ ok: violations.length === 0, repo, files: [...files], violations });
}
// ---- coverage -----------------------------------------------------------------

// Сверка плана с КОДОМ, а не с отчётом: отчёт о прогоне пишет
// /conveyor:run-auto-test, а потерянный автотест нужно поймать раньше — до
// коммита и до сборки (джоба собирает теги из тестов ветки, и ненаписанный
// тест — это ещё и недостающий тег). Проверяется то, что лежит в рабочей
// копии, а не то, что агент об этом рассказал.
//
// Расхождение бывает законным (тест не написан по названной причине, тест
// сверх плана) — тогда оно записано в
// meta.json → stages['implement-auto-test'].deviations как «ID → причина».
// ok:false — только пока расхождение НЕ объяснено (`unexplained`).

/// Что ветка сделала с тестами: дифф рабочего дерева против merge-base с
// основной веткой плюс новые (ещё не добавленные в git) файлы.
//   added   — Map<ID, Set<файл>>: `@TmsLink` в строках `+`;
//   removed — Set<ID>: `@TmsLink` в строках `-`. Перенос теста в другой класс
//             и переформатирование аннотации дают и `-`, и `+` — такой тест
//             существовал до ветки, «сверх плана» он не считается;
//   removedIn — Map<ID, Set<файл>>: где именно снят `@TmsLink` — по нему
//             видно, что существующему тесту сменили ключ на заглушку;
//   changed — Set<файл>: исходники, которых ветка коснулась.
// Нет общей точки с основной веткой — { error }.
function branchChanges(repo, base) {
  let mergeBase = null;
  for (const ref of [base, `origin/${base}`]) {
    try {
      mergeBase = git(repo, ['merge-base', ref, 'HEAD']).trim();
      if (mergeBase) break;
    } catch {
      // пробуем следующую ссылку
    }
  }
  if (!mergeBase) return { error: `не найдена общая точка с веткой ${base} (ни локальной, ни origin/${base})` };
  const added = new Map();
  const removed = new Set();
  const removedIn = new Map();
  const changed = new Set();
  const add = (id, file) => {
    if (!added.has(id)) added.set(id, new Set());
    added.get(id).add(file);
  };
  const drop = (id, file) => {
    removed.add(id);
    if (!removedIn.has(id)) removedIn.set(id, new Set());
    removedIn.get(id).add(file);
  };
  const isSource = (file) => SOURCE_EXT.has(path.extname(file).toLowerCase());
  const diff = git(repo, ['-c', 'core.quotepath=false', 'diff', mergeBase, '-U0', '--no-color', '--no-ext-diff']);
  // Заголовок файла (`---`/`+++`) читаем только между `diff --git` и первым
  // `@@`: удалённая строка, начинающаяся с `-- `, выглядит в диффе так же.
  let inHeader = false;
  let current = '';
  for (const line of diff.split('\n')) {
    if (line.startsWith('diff --git ')) {
      inHeader = true;
      current = '';
      continue;
    }
    if (line.startsWith('@@')) {
      inHeader = false;
      continue;
    }
    if (inHeader) {
      const m = line.match(/^(?:---|\+\+\+) (?:[ab]\/)?(.+)$/);
      if (m && m[1].trim() !== '/dev/null') {
        current = m[1].trim().replace(/^"|"$/g, '');
        if (isSource(current)) changed.add(current);
      }
      continue;
    }
    if (!isSource(current)) continue;
    if (line.startsWith('+')) for (const m of line.matchAll(TMS_LINK)) add(m[2].trim(), current);
    else if (line.startsWith('-')) for (const m of line.matchAll(TMS_LINK)) drop(m[2].trim(), current);
  }
  const status = git(repo, ['-c', 'core.quotepath=false', 'status', '--porcelain', '--untracked-files=all']);
  for (const line of status.split('\n').filter((l) => l.startsWith('?? '))) {
    const file = line.slice(3).trim().replace(/^"|"$/g, '');
    const abs = path.join(repo, file);
    if (!isSource(file) || !fs.existsSync(abs)) continue;
    changed.add(file);
    for (const m of fs.readFileSync(abs, 'utf8').matchAll(TMS_LINK)) add(m[2].trim(), file);
  }
  return { added, removed, removedIn, changed };
}

// Существующие ключи, которые ветка СНЯЛА и нигде не вернула: тесту сменили
// @TmsLink (обычно — на заглушку из плана, где регрессу выдали новый ID) или
// удалили тест. Перенос в другой класс сюда не попадает: ключ добавлен в
// другом файле. `replacedBy` — заглушки, добавленные в тех же файлах.
function relinkedKeys(branch) {
  return [...branch.removedIn.entries()]
    .filter(([key]) => !PLACEHOLDER.test(key) && !branch.added.has(key))
    .map(([key, files]) => ({
      key,
      files: [...files],
      replacedBy: [...branch.added.entries()]
        .filter(([id, where]) => PLACEHOLDER.test(id) && [...where].some((f) => files.has(f)))
        .map(([id]) => id),
    }));
}

// REUSE_ONLY (lib/tms-links.mjs): «Реализация» строки плана говорит, что код
// менять не нужно. Только у такой строки нетронутый веткой тест — норма.

function cmdCoverage(a) {
  const { taskDir, meta, map, taskId, cfg } = readTask(a.task);
  const planPath = path.join(taskDir, 'autotest-plan.md');
  if (!fs.existsSync(planPath)) fail(`нет autotest-plan.md в папке задачи: ${taskDir}`);
  const plan = fs.readFileSync(planPath, 'utf8').replace(/\r\n/g, '\n');
  const body = sectionBody(plan, '## Автотесты');
  const head = tableHead(body);
  if (!head.length) fail('в autotest-plan.md нет таблицы «Автотесты»');
  const col = (name) => head.indexOf(name);
  if (col('Статус') < 0) fail('в таблице «Автотесты» нет колонки «Статус» — отмечать реализацию негде');

  const { repo, tried } = resolveRepo(a, cfg);
  if (!repo) fail(`не найдена рабочая копия автотестов (${tried || 'settings.json → repos.autoTest.link'}) — передайте --repo`);

  // Причины расхождений. ID в них мог остаться заглушкой, а в плане её уже
  // заменил ключ (/conveyor:update-tms), и наоборот — ищем по обоим.
  const stage = (meta.stages && meta.stages['implement-auto-test']) || {};
  const deviations = stage.deviations === undefined ? {} : stage.deviations;
  if (!deviations || typeof deviations !== 'object' || Array.isArray(deviations))
    fail("meta.json → stages['implement-auto-test'].deviations должен быть объектом «ID теста → причина»");
  const aliases = (id) => [id, map[id], ...Object.keys(map).filter((k) => map[k] === id)].filter(Boolean);
  const reasonFor = (id) => {
    for (const k of aliases(id)) if (typeof deviations[k] === 'string' && deviations[k].trim()) return deviations[k].trim();
    return null;
  };

  const problems = [];
  const warnings = [];

  // Что сделала ветка. Без этого сверка видит только «ID где-то в коде есть»,
  // а регрессный тест и тест, который план велел ИЗМЕНИТЬ, были в коде и до
  // ветки: для них наличие ID ничего не доказывает. Поэтому --base, который
  // передан, но не разрешился, — ошибка, а не предупреждение: иначе этап
  // получил бы `ok: true` при непроверенной половине сверки.
  let branch = null;
  if (typeof a.base === 'string') {
    branch = branchChanges(repo, a.base);
    if (branch.error) {
      problems.push(`ветка не сверена с основной: ${branch.error} — тесты сверх плана и нетронутые тесты не проверены`);
      branch = null;
    }
  } else warnings.push('не передан --base <основная ветка>: тесты сверх плана и нетронутые веткой тесты не проверены');

  const sources = walkSources(repo, []).map((file) => ({
    rel: path.relative(repo, file).split(path.sep).join('/'),
    text: fs.readFileSync(file, 'utf8'),
  }));
  const cell = (r, name) => (col(name) >= 0 ? cleanCell(r[col(name)]) : '');
  const tests = [];
  for (const r of tableRows(body)) {
    const id = r[0] || '';
    if (!TMS_CELL.test(id)) {
      problems.push(`строка «${id}»: в первой ячейке не ID теста`);
      continue;
    }
    // ID ищем в исходниках целиком, а не только в литерале @TmsLink: ID в
    // константе (`@TmsLink(Ids.CREATE)`) — тоже написанный тест.
    const re = idRe(id);
    const files = sources.filter((s) => ((re.lastIndex = 0), re.test(s.text))).map((s) => s.rel);
    // Что с этим тестом сделала ветка: `added` — @TmsLink с этим ID добавлен;
    // `changed` — ID был и раньше, но файл с ним ветка правила; `untouched` —
    // файл с тестом не тронут вовсе. null — не проверялось (нет --base).
    let inBranch = null;
    if (branch && files.length) {
      if (aliases(id).some((k) => branch.added.has(k))) inBranch = 'added';
      else if (files.some((f) => branch.changed.has(f))) inBranch = 'changed';
      else inBranch = 'untouched';
    }
    tests.push({
      id,
      kind: cell(r, 'Вид тестирования'),
      level: cell(r, 'Уровень'),
      class: cell(r, 'Класс'),
      reuseOnly: REUSE_ONLY.test(cell(r, 'Реализация')),
      ticked: /\[[xX]\]/.test(r[col('Статус')] || ''),
      files,
      inBranch,
      deviation: reasonFor(id),
    });
  }
  if (!tests.length) problems.push('в таблице «Автотесты» нет ни одной строки — сверять код не с чем');

  // Тест сверх плана — @TmsLink, которого до ветки не было: добавлен (`+`) и
  // не убран в другом месте (`-`). `placeholder` — у него заглушка T999-N, а
  // кейс в Zephyr /conveyor:update-tms заводит только по таблице плана: такому
  // тесту кейс не достанется, пока его не внесут в план.
  let extra = null;
  if (branch) {
    const planned = new Set(tests.flatMap((t) => aliases(t.id)));
    extra = [...branch.added.entries()]
      .filter(([id]) => !planned.has(id) && !branch.removed.has(id))
      .map(([id, files]) => ({ id, files: [...files], placeholder: PLACEHOLDER.test(id), deviation: reasonFor(id) }));
  }

  // Существующему тесту сменили или сняли @TmsLink. У существующего теста
  // ключ не меняют: заглушка вместо него — это новый кейс в Zephyr на месте
  // старого и оторванная история прогонов. Законный случай (тест удалён по
  // спецификации) объясняется в deviations, как и прочие расхождения.
  const relinked = branch ? relinkedKeys(branch).map((r) => ({ ...r, deviation: reasonFor(r.key) })) : null;

  const missing = tests.filter((t) => !t.files.length).map((t) => t.id);
  const unticked = tests.filter((t) => !t.ticked).map((t) => t.id);
  // План велел создать или изменить тест, а ветка не тронула ни одного файла
  // с ним: работа по строке не сделана, какой бы ни была отметка.
  const untouched = branch ? tests.filter((t) => t.inBranch === 'untouched' && !t.reuseOnly).map((t) => t.id) : null;
  const flagged = new Set([...missing, ...unticked, ...(untouched || [])]);
  const unexplained = [
    ...new Set([
      ...tests.filter((t) => flagged.has(t.id) && !t.deviation).map((t) => t.id),
      ...(extra || []).filter((e) => !e.deviation).map((e) => e.id),
      ...(relinked || []).filter((r) => !r.deviation).map((r) => r.key),
    ]),
  ];
  // Причины, за которыми расхождения уже нет (тест дописали, строку отметили):
  // из них /conveyor:run-auto-test собрал бы ложное «Расхождение с планом».
  // Без --base неизвестно, какие тесты сверх плана, — тогда не судим.
  let staleDeviations = null;
  if (branch) {
    const live = new Set([
      ...[...flagged].flatMap((id) => aliases(id)),
      ...extra.flatMap((e) => aliases(e.id)),
      ...relinked.flatMap((r) => aliases(r.key)),
    ]);
    staleDeviations = Object.keys(deviations).filter((k) => !live.has(k));
  }

  done({
    ok: problems.length === 0 && unexplained.length === 0,
    taskId,
    repo,
    planned: tests.length,
    implemented: tests.filter((t) => t.files.length && t.ticked && !(untouched || []).includes(t.id)).length,
    // ID из плана, которого нет в коде: тест не написан.
    missing,
    // Строка плана без [x]: работа не отмечена (или не сделана).
    unticked,
    // Тест есть в коде, но ветка его не трогала, а план велел создать или
    // изменить; null — не проверялось (нет --base).
    untouched,
    // @TmsLink, добавленные веткой, которых нет в плане; null — не проверялось.
    extra,
    // Существующие ключи, снятые веткой и нигде не возвращённые (сменили на
    // заглушку — `replacedBy` — или удалили тест); null — не проверялось.
    relinked,
    // Расхождения без причины в deviations — то, что блокирует этап.
    unexplained,
    // Ключи deviations, за которыми расхождения больше нет; null — не проверялось.
    staleDeviations,
    tests,
    problems,
    warnings,
  });
}

// ---- dispatch -----------------------------------------------------------------

const [, , sub, ...rest] = process.argv;
const args = parseArgs(rest);
try {
  switch (sub) {
    case 'parse':
      cmdParse(args, false);
      break;
    case 'pending':
      cmdParse(args, true);
      break;
    case 'record':
      cmdRecord(args);
      break;
    case 'apply':
      cmdApply(args);
      break;
    case 'check-diff':
      cmdCheckDiff(args);
      break;
    case 'coverage':
      cmdCoverage(args);
      break;
    default:
      fail(`неизвестная подкоманда: ${sub || '(нет)'}. См. шапку tms-cases.mjs.`);
  }
} catch (e) {
  fail(String(e && e.message ? e.message : e));
}
