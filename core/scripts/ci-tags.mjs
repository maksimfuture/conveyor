#!/usr/bin/env node
// ci-tags.mjs — теги для запуска джобы автотестов (/conveyor:run-auto-test).
// Собирает значения @Tag из тестов, которые изменила ветка, и склеивает
// подтверждённый пользователем список в ОДНУ строку для параметра `TAGS`.
//
// Зачем скрипт, а не модель: список тегов модель передавала в MCP-инструмент
// Jenkins то строкой (один тег), то массивом (несколько). Jenkins принимает
// параметры сборки строками — массив терялся, и сборка шла с пустым `TAGS`,
// то есть «без тегов». Строку здесь собирает код, по одному правилу.
//
// Subcommands:
//   collect --path <копия автотестов> --base <основная ветка> --head <ветка> [--separator <s>]
//           — теги из @Tag("...") изменённых веткой исходников (версия <head>)
//   value   --tags "<список>" [--separator <s>]
//           — список в любом виде (через запятую, пробел, перевод строки, `|`)
//             → строка для TAGS
// Разделитель: --separator, иначе settings.json → repos.autoTest.tagsSeparator,
// иначе `,`.
//
// Output (stdout, JSON): { ok, tags, value, separator, ... } либо { ok:false, error }.
// Ничего не пишет.

import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { readConfig, DEFAULT_TAGS_SEPARATOR } from './lib/config.mjs';

// DEFAULT_TAGS_SEPARATOR — из lib/config.mjs: там же его берёт resolve-config.
const SOURCE_EXT = new Set(['.java', '.kt', '.groovy', '.scala']);
// Литерал тега: @Tag("api"), @Tag(value = "api"), он же внутри
// @Tags({@Tag("a"), @Tag("b")}) и Kotlin-форма @Tags(Tag("a"), Tag("b")) —
// там вложенная аннотация пишется без `@`.
const TAG_LITERAL = /(?:@|(?<=[({,]\s*))Tag\s*\(\s*(?:value\s*=\s*)?"([^"\n]*)"\s*\)/g;
// @Tag с не-литералом (константа `Tags.API`): значение скрипт не вычислит,
// но обязан показать — иначе тег молча выпадет из запуска.
const TAG_OTHER = /@Tag\s*\(\s*(?!(?:value\s*=\s*)?")([^)\n]*)\)/g;
// Разделители, которыми человек мог записать список. В самих тегах JUnit 5
// их не бывает: пробелы, `,`, `|` и `&` в имени тега запрещены.
const LIST_SPLIT = /[\s,;|&]+/;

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

function fail(error) {
  done({ ok: false, error });
}

function git(repo, args) {
  return execFileSync('git', ['-c', 'core.quotepath=false', ...args], {
    cwd: repo,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 64 * 1024 * 1024,
  });
}

// Разделитель: явный флаг важнее настройки. Флаг без значения — ошибка, а не
// молчаливое «по умолчанию»: человек хотел другой разделитель.
function resolveSeparator(a) {
  if (a.separator === true) fail('--separator без значения');
  if (typeof a.separator === 'string' && a.separator !== '') return a.separator;
  const cfg = readConfig(process.cwd());
  const auto = cfg.found && !cfg.error && cfg.links ? cfg.links.autoTest : null;
  return (auto && auto.tagsSeparator) || DEFAULT_TAGS_SEPARATOR;
}

// Без повторов, пустых и пробелов по краям; порядок — стабильный
// (сортировка), чтобы одна и та же ветка давала одну и ту же строку.
function normalizeTags(list) {
  return [...new Set(list.map((t) => String(t).trim()).filter(Boolean))].sort();
}

// Комментарии вырезаем: закомментированный `// @Tag("old")` — не тег теста.
function stripComments(text) {
  return text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
}

function tagsInSource(text) {
  const src = stripComments(text);
  const tags = [...src.matchAll(TAG_LITERAL)].map((m) => m[1]);
  const other = [...src.matchAll(TAG_OTHER)].map((m) => m[1].trim());
  return { tags, other };
}

function cmdCollect(a) {
  for (const k of ['path', 'base', 'head']) if (typeof a[k] !== 'string') fail(`collect: нужен --${k}`);
  const repo = path.resolve(a.path);
  const separator = resolveSeparator(a);

  // Общая точка с основной веткой: локальная основная ветка бывает не
  // создана или отстала — тогда берём origin/<base>.
  let mergeBase = null;
  for (const ref of [a.base, `origin/${a.base}`]) {
    try {
      mergeBase = git(repo, ['merge-base', ref, a.head]).trim();
      if (mergeBase) break;
    } catch {
      // пробуем следующую ссылку
    }
  }
  if (!mergeBase) fail(`не найдена общая точка ветки ${a.head} с ${a.base} (ни локальной, ни origin/${a.base})`);

  // Удалённые файлы (`d`) не берём: их тестов в сборке уже нет.
  const files = git(repo, ['diff', '--name-only', '--diff-filter=d', mergeBase, a.head])
    .split('\n')
    .map((f) => f.trim())
    .filter((f) => f && SOURCE_EXT.has(path.extname(f).toLowerCase()));

  const byFile = {};
  const warnings = [];
  const all = [];
  for (const file of files) {
    // Версия ветки, а не рабочего дерева: джоба соберёт запушенную ветку.
    const text = git(repo, ['show', `${a.head}:${file}`]);
    const { tags, other } = tagsInSource(text);
    const own = normalizeTags(tags);
    if (own.length) byFile[file] = own;
    all.push(...own);
    for (const o of other) warnings.push(`${file}: @Tag(${o}) — значение не литерал, тег не собран: добавьте его в список руками`);
  }
  const tags = normalizeTags(all);
  if (!tags.length) warnings.push('в изменённых веткой тестах нет @Tag — джоба без TAGS прогонит весь набор');
  done({ ok: true, base: a.base, head: a.head, mergeBase, files, byFile, tags, value: tags.join(separator), separator, warnings });
}

function cmdValue(a) {
  if (typeof a.tags !== 'string') fail('value: нужен --tags "<список>"');
  const separator = resolveSeparator(a);
  const tags = normalizeTags(a.tags.split(LIST_SPLIT));
  if (!tags.length) fail('value: список тегов пуст — запуск без тегов прогонит весь набор, это решается явно, а не пустой строкой');
  done({ ok: true, tags, value: tags.join(separator), separator });
}

const [, , sub, ...rest] = process.argv;
const args = parseArgs(rest);
try {
  switch (sub) {
    case 'collect':
      cmdCollect(args);
      break;
    case 'value':
      cmdValue(args);
      break;
    default:
      fail(`неизвестная подкоманда: ${sub || '(нет)'}. См. шапку ci-tags.mjs.`);
  }
} catch (e) {
  fail(String(e && e.message ? e.message : e).trim());
}
