#!/usr/bin/env node
// check.mjs — self-test for the conveyor plugin. Validates JSON manifests,
// that every skill/agent/stage/prompt exists, and runs the config + guard
// scripts against a throwaway workspace to prove they behave per spec.
//
// Usage: node scripts/check.mjs   (exit 0 = all green)

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { validateTmsConfig, TMS_CONFIG_PATH } from '../core/scripts/lib/tms-config.mjs';
import {
  scopeFilePath,
  ARTIFACT_DIRS,
  TASKS_DIR,
  STAGE_ARTIFACTS,
  REPO_KEYS,
  REPO_DIRS,
  GROUP_KEYS,
  DEFAULT_GROUP_PARTS,
  STAGE_NAMES,
  STAGES_WITHOUT_TASK_TYPE,
  requiredRepoKeys,
  stageWriteRepoKeys,
  readUnits,
  reposEntryKind,
  defaultDirFor,
  expandKeys,
  codebaseUnits,
  unitIds,
} from '../core/scripts/lib/config.mjs';

// Юниты (рабочие копии) шаблона настроек: по ним строятся фикстуры «свежего
// рабочего репозитория». Считаем из САМОГО шаблона, а не списком по памяти —
// иначе добавленная в группу часть тихо выпадет из проверок.
const templateUnits = () =>
  readUnits(JSON.parse(fs.readFileSync(path.join(root, 'core/templates/settings.example.json'), 'utf8')).repos).units;

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let failures = 0;
const ok = (m) => console.log(`  ok  ${m}`);
const bad = (m) => {
  console.error(`  FAIL ${m}`);
  failures++;
};

function exists(rel) {
  return fs.existsSync(path.join(root, rel));
}

// Ненулевой код возврата — штатный ответ скрипта (ok:false), а не сбой прогона:
// отдаём stdout, чтобы проверка отчиталась FAIL-строкой, а набор шёл дальше.
function runScript(rel, args, input, cwd) {
  try {
    return execFileSync('node', [path.join(root, rel), ...args], {
      input: input || '',
      encoding: 'utf8',
      cwd: cwd || undefined,
    });
  } catch (e) {
    return String(e.stdout || '');
  }
}

// То же, но с кодом возврата и stderr: ненулевой код — часть контракта скрипта,
// и регрессия «печатает ok:false, но выходит с кодом 0» по одному stdout не
// видна. Как и runScript, не бросает — прогон идёт дальше.
function runScriptFull(rel, args, input, cwd) {
  const r = spawnSync('node', [path.join(root, rel), ...args], {
    input: input || '',
    encoding: 'utf8',
    cwd: cwd || undefined,
  });
  return { stdout: r.stdout || '', stderr: r.stderr || '', status: r.status };
}

// 0) Каждый скрипт ядра обязан ЗАГРУЖАТЬСЯ. Висячий импорт (экспорт удалили,
// а `import { x }` остался) в ESM — отказ линковки модуля, а не ленивая
// ошибка: скрипт падает до первой строки main, и по stdout это не видно.
// Запускаем каждый без аргументов во временном каталоге (штатный ответ вроде
// «неизвестная подкоманда» нас не интересует) и смотрим stderr.
console.log('Загрузка скриптов ядра:');
{
  const loadTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'conveyor-load-'));
  try {
    for (const f of fs.readdirSync(path.join(root, 'core/scripts')).filter((n) => n.endsWith('.mjs'))) {
      const r = runScriptFull(`core/scripts/${f}`, [], '', loadTmp);
      const re = /^.*(SyntaxError|ERR_MODULE_NOT_FOUND|Cannot find (module|package)|does not provide an export).*$/m;
      const broken = re.exec(r.stderr);
      if (!broken) ok(`core/scripts/${f} загружается`);
      else bad(`core/scripts/${f}: модуль не загружается — ${broken[0].trim()}`);
    }
  } finally {
    fs.rmSync(loadTmp, { recursive: true, force: true });
  }
}

// 1) JSON manifests parse
console.log('JSON манифесты:');
for (const rel of [
  'adapters/claude-code/.claude-plugin/plugin.json',
  'adapters/claude-code/hooks/hooks.json',
  'adapters/gigacode/gigacode-extension.json',
  'core/templates/settings.example.json',
  'core/templates/tms.example.json',
  'package.json',
]) {
  try {
    JSON.parse(fs.readFileSync(path.join(root, rel), 'utf8'));
    ok(rel);
  } catch (e) {
    bad(`${rel}: ${e.message}`);
  }
}

// 1a) hooks.json — то, чем защита ВКЛЮЧАЕТСЯ. Две вещи, каждая из которых
// молча выключает её целиком:
//   - незакавыченный путь: на Windows-каталоге с пробелом (`C:\Users\John Doe`)
//     команда хука падает, а упавший PreToolUse у Claude Code — fail-open;
//   - неполный матчер: инструмент правки, которого в нём нет, проходит мимо
//     guard-writes. Лишний альтернант ничего не стоит, пропущенный — стоит всего.
console.log('hooks.json — включение защиты:');
{
  const hooksRaw = fs.readFileSync(path.join(root, 'adapters/claude-code/hooks/hooks.json'), 'utf8');
  const hooks = JSON.parse(hooksRaw);
  const cmds = [];
  for (const group of Object.values(hooks.hooks || {}))
    for (const entry of group) for (const h of entry.hooks || []) cmds.push(h.command || '');
  const unquoted = cmds.filter((c) => /\$\{CLAUDE_PLUGIN_ROOT\}/.test(c) && !/"[^"]*\$\{CLAUDE_PLUGIN_ROOT\}[^"]*"/.test(c));
  if (cmds.length && !unquoted.length) ok(`hooks.json: путь плагина закавычен во всех ${cmds.length} командах`);
  else bad('hooks.json: путь без кавычек — ' + JSON.stringify(unquoted));

  const writeMatcher = (hooks.hooks.PreToolUse || []).map((e) => e.matcher || '').find((m) => /Write/.test(m)) || '';
  const needTools = ['Write', 'Edit', 'MultiEdit', 'NotebookEdit'];
  const missTools = needTools.filter((t) => !new RegExp(`(^|\\|)${t}(\\||$)`).test(writeMatcher));
  if (!missTools.length) ok('hooks.json: матчер записи покрывает ' + needTools.join(', '));
  else bad('hooks.json: в матчере записи нет инструментов: ' + missTools.join(', '));
}

// 1b) settings-шаблон содержит ожидаемые ключи и НЕ содержит удалённых
{
  const st = JSON.parse(fs.readFileSync(path.join(root, 'core/templates/settings.example.json'), 'utf8'));
  const need = ['taskPrefix', 'repos', 'reviewRounds', 'fast', 'language'];
  const miss = need.filter((k) => !(k in st));
  if (!miss.length) ok('settings.example.json: все ключи на месте (' + need.join(', ') + ')');
  else bad('settings.example.json: нет ключей: ' + miss.join(', '));
  if (!('repoCache' in st)) ok('settings.example.json: repoCache удалён');
  else bad('settings.example.json: repoCache ещё есть');
  // `repos` разбираем только убедившись, что это объект: голый
  // Object.values(undefined) бросает TypeError на верхнем уровне модуля и
  // уносит ВЕСЬ прогон — вместо списка проблем человек видит стек, а двести
  // оставшихся проверок не выполняются.
  if (!st.repos || typeof st.repos !== 'object' || Array.isArray(st.repos)) {
    bad('settings.example.json: repos не объект: ' + JSON.stringify(st.repos));
  } else {
    // Критерий один: ссылка обязана быть РОВНО дефолтом (defaultDirFor) — и
    // проверяется он по ЮНИТАМ, а не по ключам верхнего уровня: у группы
    // backend ссылки лежат в частях, и опечатка в одной из них (repos/backend/apiz)
    // по ключу не видна вовсе. Префикс «repos/» тоже мало: такой шаблон даёт
    // свежему рабочему репозиторию каталог, куда никто ничего не склонирует.
    const { units: exUnits, errors: exErrors } = readUnits(st.repos);
    const linkDiff = exUnits.filter((u) => u.link !== defaultDirFor(u.id));
    const extraKeys = Object.keys(st.repos).filter((k) => !REPO_KEYS.includes(k));
    if (!linkDiff.length && !extraKeys.length && !exErrors.length)
      ok('settings.example.json: ссылки — дефолты по всем рабочим копиям (' + exUnits.map((u) => u.id).join(', ') + ')');
    else
      bad(
        'settings.example.json: ссылки разошлись с дефолтами: ' +
          [
            linkDiff.map((u) => `${u.id}→${JSON.stringify(u.link)} (ждали ${defaultDirFor(u.id)})`).join(', ') || null,
            extraKeys.length ? `лишние ключи: ${extraKeys.join(', ')}` : null,
            exErrors.length ? `ошибки формы: ${exErrors.join('; ')}` : null,
          ]
            .filter(Boolean)
            .join('; '),
      );

    // Бэкенд в шаблоне — ГРУППА, и её состав обязан совпасть с дефолтным:
    // шаблон едет в свежий рабочий репозиторий как есть, и потерянная часть
    // означает репозиторий, о котором никто не узнает.
    const backendParts = exUnits.filter((u) => u.key === 'backend').map((u) => u.part);
    if (reposEntryKind(st.repos.backend) === 'group' && backendParts.join(',') === DEFAULT_GROUP_PARTS.backend.join(','))
      ok('settings.example.json: backend — группа из частей ' + DEFAULT_GROUP_PARTS.backend.join(', '));
    else
      bad(
        'settings.example.json: состав группы backend разошёлся с DEFAULT_GROUP_PARTS: ' +
          `${backendParts.join(', ') || '(не группа)'} против ${DEFAULT_GROUP_PARTS.backend.join(', ')}`,
      );

    // description — то, по чему агент на /create-plan раскладывает шаги по
    // репозиториям. Пустое поле у части группы возвращает его к вычитыванию
    // всех репозиториев целиком.
    const noDesc = exUnits.filter((u) => u.key === 'backend' && !u.description).map((u) => u.id);
    if (!noDesc.length) ok('settings.example.json: у каждой части бэкенда заполнено description');
    else bad('settings.example.json: нет description у частей бэкенда: ' + noDesc.join(', '));
  }
}

// 1c) Константы ядра: каталоги репозиториев и имена этапов
{
  const wantDirs = {
    businessAnalysis: 'repos/business-analysis',
    systemsAnalysis: 'repos/system-analysis',
    frontend: 'repos/frontend',
    backend: 'repos/backend',
    'backend.core': 'repos/backend/core',
    'backend.api': 'repos/backend/api',
    'backend.common': 'repos/backend/common',
    'backend.config': 'repos/backend/config',
    autoTest: 'repos/autotests',
  };
  // Сверяем целиком, а не по ожидаемым ключам: лишний или переименованный
  // ключ иначе пройдёт молча. Ключи — id ЮНИТОВ: у группы дефолт есть и у
  // неё самой (бэкенд в одном репозитории — законная конфигурация), и у
  // каждой известной части.
  const dirsCoverKeys = REPO_KEYS.every((k) => REPO_DIRS[k]);
  const dirsCoverParts = GROUP_KEYS.every((g) => (DEFAULT_GROUP_PARTS[g] || []).every((p) => REPO_DIRS[`${g}.${p}`]));
  if (JSON.stringify(REPO_DIRS) === JSON.stringify(wantDirs) && dirsCoverKeys && dirsCoverParts)
    ok('config: REPO_DIRS — каталоги repos/*, дефолт есть у каждого ключа и у каждой части группы');
  else
    bad(
      'config: REPO_DIRS не совпадает с ожидаемым: ' +
        JSON.stringify(REPO_DIRS) +
        ' при REPO_KEYS: ' +
        REPO_KEYS.join(', '),
    );

  // Каталог части, которой нет в REPO_DIRS (команда завела свою), выводится
  // из id: подсказка «склонируйте сюда» без пути бесполезна.
  if (defaultDirFor('backend.gateway') === 'repos/backend/gateway' && defaultDirFor('frontend') === 'repos/frontend')
    ok('config: defaultDirFor — путь для неизвестной части выводится из её id');
  else bad('config: defaultDirFor: ' + defaultDirFor('backend.gateway') + ' / ' + defaultDirFor('frontend'));

  const wantStages = [
    'setup',
    'intent',
    'create-specification',
    'create-plan',
    'implement-plan',
    'create-autotest-plan',
    'implement-auto-test',
    'update-tms',
    'run-auto-test',
    'task-status',
  ];
  // Порядок смысловой — это порядок конвейера, и в таком виде список этапов
  // печатается моделью в ошибке scope.mjs. Поэтому сверка целиком, а не по
  // составу.
  if (STAGE_NAMES.join(',') === wantStages.join(','))
    ok('config: STAGE_NAMES — состав и порядок конвейера');
  else bad('config: STAGE_NAMES: ' + STAGE_NAMES.join(', '));

  // requiredRepoKeys проверяем на КАЖДОМ этапе из STAGE_NAMES: `default: []`
  // молча проглатывает опечатку в имени этапа, и потребители (validate-config)
  // теряют этап без единого сбоя.
  const wantRepos = {
    setup: '',
    intent: 'businessAnalysis',
    'create-specification': 'systemsAnalysis',
    'create-plan': 'backend',
    'implement-plan': 'backend',
    'create-autotest-plan': 'autoTest',
    'implement-auto-test': 'autoTest',
    'update-tms': 'autoTest',
    'run-auto-test': 'autoTest',
    'task-status': '',
  };
  const reposDiff = STAGE_NAMES.filter((s) => requiredRepoKeys(s, 'BE').join(',') !== wantRepos[s]);
  if (!reposDiff.length) ok('config: requiredRepoKeys — репозиторий для каждого этапа');
  else
    bad(
      'config: requiredRepoKeys расходится на этапах: ' +
        reposDiff.map((s) => `${s}→[${requiredRepoKeys(s, 'BE').join(',')}]`).join(', '),
    );
  if (requiredRepoKeys('create-plan', 'FE').join(',') === 'frontend') ok('config: requiredRepoKeys — FE-задача берёт frontend');
  else bad('config: requiredRepoKeys(create-plan, FE): ' + requiredRepoKeys('create-plan', 'FE').join(','));

  // stageWriteRepoKeys решает, КУДА МОЖНО ПИСАТЬ, поэтому её `default: []`
  // опаснее: потерянная ветка не открывает лишнего, а молча отбирает у этапа
  // право писать в свой репозиторий — и набор при этом зелёный. Таблица
  // исчерпывающая и по этапам, и по типам задачи (тип решает на implement-plan).
  const wantWrite = {
    setup: { FE: '', BE: '' },
    intent: { FE: 'businessAnalysis', BE: 'businessAnalysis' },
    'create-specification': { FE: 'systemsAnalysis', BE: 'systemsAnalysis' },
    'create-plan': { FE: '', BE: '' },
    'implement-plan': { FE: 'frontend', BE: 'backend' },
    'create-autotest-plan': { FE: '', BE: '' },
    'implement-auto-test': { FE: 'autoTest', BE: 'autoTest' },
    'update-tms': { FE: 'autoTest', BE: 'autoTest' },
    'run-auto-test': { FE: '', BE: '' },
    'task-status': { FE: '', BE: '' },
  };
  const writeDiff = [];
  for (const s of STAGE_NAMES) {
    for (const t of ['FE', 'BE']) {
      const got = stageWriteRepoKeys(s, t).join(',');
      if (got !== (wantWrite[s] || {})[t]) writeDiff.push(`${s}/${t}→[${got}]`);
    }
  }
  if (!writeDiff.length) ok('config: stageWriteRepoKeys — права записи каждого этапа для FE и BE');
  else bad('config: stageWriteRepoKeys расходится на этапах: ' + writeDiff.join(', '));

  // ---- группа репозиториев (backend разложен на несколько рабочих копий) ---
  //
  // Разбор формы — единственное место, где решается, СКОЛЬКО у команды рабочих
  // копий. Ошибись он в любую сторону — и защита разъезжается молча: лишний
  // юнит открывает запись туда, куда никто не собирался, потерянный отбирает
  // её у этапа.
  const groupRepos = {
    businessAnalysis: { link: 'repos/business-analysis', mainBranch: 'main' },
    systemsAnalysis: { link: 'repos/system-analysis', mainBranch: 'main' },
    frontend: { link: 'repos/frontend', mainBranch: 'main' },
    backend: {
      core: { link: 'repos/backend/core', mainBranch: 'develop', description: 'основной код' },
      api: { link: 'repos/backend/api', mainBranch: 'develop' },
    },
    autoTest: { link: 'repos/autotests', mainBranch: 'main' },
  };
  const soloRepos = {
    businessAnalysis: { link: 'repos/business-analysis', mainBranch: 'main' },
    systemsAnalysis: { link: 'repos/system-analysis', mainBranch: 'main' },
    frontend: { link: 'repos/frontend', mainBranch: 'main' },
    backend: { link: 'repos/backend', mainBranch: 'main' },
    autoTest: { link: 'repos/autotests', mainBranch: 'main' },
  };
  const gu = readUnits(groupRepos);
  const su = readUnits(soloRepos);
  const gIds = gu.units.map((u) => u.id).join(',');
  const sIds = su.units.map((u) => u.id).join(',');
  if (
    gIds === 'businessAnalysis,systemsAnalysis,frontend,backend.core,backend.api,autoTest' &&
    !gu.errors.length &&
    sIds === 'businessAnalysis,systemsAnalysis,frontend,backend,autoTest' &&
    !su.errors.length
  )
    ok('config: readUnits — группа раскрывается в части, одиночный репозиторий остаётся собой');
  else
    bad(
      'config: readUnits — ' +
        [`группа: [${gIds}] ${JSON.stringify(gu.errors)}`, `одиночный: [${sIds}] ${JSON.stringify(su.errors)}`].join('; '),
    );

  // Поля части читаются из НЕЁ, а не из группы: своя ветка у каждой копии —
  // ровно то, ради чего бэкенд разложен на репозитории.
  const gApi = gu.units.find((u) => u.id === 'backend.api');
  const gCore = gu.units.find((u) => u.id === 'backend.core');
  if (gApi && gApi.mainBranch === 'develop' && gApi.key === 'backend' && gApi.part === 'api' && gCore.description === 'основной код')
    ok('config: readUnits — link/mainBranch/description части берутся из самой части');
  else bad('config: readUnits — поля части: ' + JSON.stringify([gApi, gCore && gCore.description]));

  // Группа под чужим ключом, недоделанная группа и лишний ключ — ошибки ФОРМЫ.
  // Молчать о них нельзя: в таблице /setup их не видно (запись, которую плагин
  // не разобрал, просто не даёт строки), и человек правит настройки вслепую.
  const badForm = readUnits({
    frontend: { web: { link: 'repos/frontend/web' } },
    backend: { core: { mainBranch: 'develop' } },
    api: { link: 'repos/backend' },
  });
  const errText = badForm.errors.join(' | ');
  if (
    /repos\.frontend содержит вложенные записи/.test(errText) &&
    /в группе repos\.backend нет ни одной записи с link/.test(errText) &&
    /repos\.api — неизвестный ключ/.test(errText)
  )
    ok('config: readUnits — группа не под backend, пустая группа и лишний ключ названы ошибками формы');
  else bad('config: readUnits — ошибки формы не названы: ' + JSON.stringify(badForm.errors));

  // Вложенность глубже двух уровней: группа состоит из репозиториев, а не из
  // групп. Без явной ошибки такая запись просто теряет копию.
  const deep = readUnits({ backend: { core: { sub: { link: 'repos/backend/core/sub' } } } });
  if (deep.errors.some((e) => /глубже двух уровней/.test(e)))
    ok('config: readUnits — вложенность глубже двух уровней отвергается');
  else bad('config: readUnits — глубокая вложенность прошла: ' + JSON.stringify(deep));

  // expandKeys/codebaseUnits — ЕДИНСТВЕННОЕ место, где «этап работает с
  // backend» превращается в конкретные рабочие копии. Обе формы конфигурации
  // обязаны давать осмысленный ответ.
  const cfgGroup = { units: gu.units };
  const cfgSolo = { units: su.units };
  if (
    codebaseUnits(cfgGroup, 'BE').join(',') === 'backend.core,backend.api' &&
    codebaseUnits(cfgGroup, 'FE').join(',') === 'frontend' &&
    codebaseUnits(cfgSolo, 'BE').join(',') === 'backend' &&
    expandKeys(cfgGroup, ['autoTest']).join(',') === 'autoTest' &&
    unitIds(cfgGroup).length === 6
  )
    ok('config: codebaseUnits/expandKeys — кодовая база BE раскрывается в части, FE остаётся одной копией');
  else
    bad(
      'config: codebaseUnits/expandKeys — ' +
        JSON.stringify([codebaseUnits(cfgGroup, 'BE'), codebaseUnits(cfgSolo, 'BE'), expandKeys(cfgGroup, ['autoTest'])]),
    );

  // requiredRepoKeys отдаёт ключ верхнего уровня — и это правильно ровно до
  // тех пор, пока потребители доводят его до копий через expandKeys. Пара
  // проверяется вместе: разъедься она, validate-config перестанет замечать
  // непригодную часть бэкенда, а scope выдаст этапу пустые права.
  if (
    requiredRepoKeys('implement-plan', 'BE').join(',') === 'backend' &&
    expandKeys(cfgGroup, requiredRepoKeys('implement-plan', 'BE')).join(',') === 'backend.core,backend.api' &&
    expandKeys(cfgGroup, stageWriteRepoKeys('implement-plan', 'BE')).join(',') === 'backend.core,backend.api'
  )
    ok('config: ключ этапа доводится до рабочих копий через expandKeys (BE → все части бэкенда)');
  else
    bad(
      'config: expandKeys над requiredRepoKeys/stageWriteRepoKeys: ' +
        JSON.stringify([
          expandKeys(cfgGroup, requiredRepoKeys('implement-plan', 'BE')),
          expandKeys(cfgGroup, stageWriteRepoKeys('implement-plan', 'BE')),
        ]),
    );
}

// 1d) Версия и описание манифестов. Версия — единственный признак, по которому
// человек понимает, что у него на машине: разъехавшиеся манифесты (плагин
// 2.0.0, расширение 1.0.0) означают, что половина команды поставила старый
// конвейер и не узнает об этом. Описание — то, что видно в каталоге плагинов и
// в `gigacode extensions list`: список этапов там обязан быть нынешним, иначе
// человек ищет несуществующие «фичу» и «требования к автотестам».
{
  const manifests = [
    'package.json',
    'adapters/claude-code/.claude-plugin/plugin.json',
    'adapters/gigacode/gigacode-extension.json',
  ].map((rel) => [rel, JSON.parse(fs.readFileSync(path.join(root, rel), 'utf8'))]);

  const versions = manifests.map(([rel, m]) => `${rel}=${m.version}`);
  const uniq = new Set(manifests.map(([, m]) => m.version));
  if (uniq.size === 1) ok('манифесты: версия одна во всех трёх (' + [...uniq][0] + ')');
  else bad('манифесты: версии разошлись — ' + versions.join(', '));
  // Мажорную требуем ровно 3. Конвейер 2.x+ несовместим с рабочими
  // репозиториями 1.x (schemaVersion, состав этапов, settings.json), и версия
  // — то, по чему человек решает, нужна ли ему migrate-workspace. 3.x
  // работает с теми же рабочими репозиториями, что 2.x; мажорная поднята из-за
  // смены установки GigaCode (расширение — в рабочем репозитории, скиллы и
  // агенты): глобально поставленная 2.x под политикой GigaCode не работает.
  const wrongMajor = manifests.filter(([, m]) => !/^3\.\d+\.\d+$/.test(String(m.version)));
  if (!wrongMajor.length) ok('манифесты: версия мажорная 3 (конвейер 3.x)');
  else bad('манифесты: не 3.x — ' + wrongMajor.map(([rel, m]) => `${rel}=${m.version}`).join(', '));

  // Описание проверяем у двух манифестов, которые платформа показывает
  // человеку. package.json — служебный (private), его описание никуда не идёт.
  for (const rel of ['adapters/claude-code/.claude-plugin/plugin.json', 'adapters/gigacode/gigacode-extension.json']) {
    const desc = String((manifests.find(([r]) => r === rel) || [, {}])[1].description || '');
    // Ключевые слова, а не точный текст: проверка обязана ловить старый список
    // этапов, а не запрещать переписать формулировку.
    const needWords = ['намерени', 'спецификац', 'план', 'реализац', 'автотест'];
    const missWords = needWords.filter((w) => !desc.toLowerCase().includes(w));
    const legacyWords = [/фич/i, /требовани\w* к автотест/i, /анализ\s*→/i].filter((re) => re.test(desc));
    if (!missWords.length && !legacyWords.length) ok(`${rel}: описание — этапы конвейера 2.0`);
    else
      bad(
        `${rel}: описание не описывает нынешний конвейер: ` +
          [
            missWords.length ? 'нет слов: ' + missWords.join(', ') : null,
            legacyWords.length ? 'остались удалённые этапы: ' + legacyWords.map((re) => String(re)).join(', ') : null,
          ]
            .filter(Boolean)
            .join('; '),
      );
  }

  // Версию человек сверяет глазами: инструкции по установке обещают, что
  // `gigacode extensions list` покажет `conveyor (<версия>)`. Забытая там
  // прошлая версия — повод решить, что установилось не то (или что установка
  // не прошла), и переставлять расширение по кругу.
  const version = String(manifests[0][1].version);
  const docFiles = [path.join(root, 'README.md'), path.join(root, 'INSTALL.md')];
  (function walkMd(dir) {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const abs = path.join(dir, e.name);
      if (e.isDirectory()) walkMd(abs);
      else if (e.name.endsWith('.md')) docFiles.push(abs);
    }
  })(path.join(root, 'adapters'));
  const wrongDocs = [];
  for (const abs of docFiles) {
    for (const m of fs.readFileSync(abs, 'utf8').match(/conveyor \(\d+\.\d+\.\d+\)/g) || []) {
      if (m !== `conveyor (${version})`) wrongDocs.push(`${path.relative(root, abs).split(path.sep).join('/')}: ${m}`);
    }
  }
  if (!wrongDocs.length) ok(`документация: версия в примерах вывода — ${version}`);
  else bad(`документация: версия в примерах вывода не ${version} — ` + wrongDocs.join(', '));
}

// 2) Every skill has a matching stage; every agent has a matching prompt
console.log('Соответствие скиллов/агентов ядру:');
const skills = fs.readdirSync(path.join(root, 'adapters/claude-code/skills'));
for (const s of skills) {
  if (!exists(`adapters/claude-code/skills/${s}/SKILL.md`)) bad(`skill ${s}: нет SKILL.md`);
  else if (!exists(`core/stages/${s}.md`)) bad(`skill ${s}: нет core/stages/${s}.md`);
  else ok(`skill ${s} → core/stages/${s}.md`);
}
for (const a of ['business-analyst', 'system-analyst', 'frontend-developer', 'backend-developer', 'qa-autotest-engineer', 'reviewer', 'test-design-reviewer']) {
  if (!exists(`adapters/claude-code/agents/${a}.md`)) bad(`agent ${a}: нет файла`);
  else if (!exists(`core/prompts/${a}.md`)) bad(`agent ${a}: нет core/prompts/${a}.md`);
  else ok(`agent ${a} → core/prompts/${a}.md`);
}

// 2a) GigaCode adapter: этап — скилл conveyor-<этап>, команда /conveyor:<этап>
// — тонкая обёртка над ним, роли — агенты расширения. Манифест обязан
// объявить файл контекста, агентов и скиллы: без contextFileName GigaCode
// не грузит протокол вовсе, и этап идёт без правил защиты.
console.log('GigaCode-адаптер:');
if (!exists('adapters/gigacode/GIGACODE.md')) bad('нет adapters/gigacode/GIGACODE.md');
else ok('adapters/gigacode/GIGACODE.md');
if (exists('adapters/gigacode/QWEN.md')) bad('остался adapters/gigacode/QWEN.md — файл контекста теперь GIGACODE.md');
{
  const ext = JSON.parse(fs.readFileSync(path.join(root, 'adapters/gigacode/gigacode-extension.json'), 'utf8'));
  const wrong = [
    ['contextFileName', 'GIGACODE.md'],
    ['agents', 'agents'],
    ['skills', 'skills'],
  ].filter(([k, v]) => ext[k] !== v);
  if (!wrong.length) ok('gigacode-extension.json: contextFileName, agents, skills объявлены');
  else bad('gigacode-extension.json: не объявлено — ' + wrong.map(([k, v]) => `${k}=${v}`).join(', '));
}
for (const s of skills) {
  const skillRel = `adapters/gigacode/skills/${s}/SKILL.md`;
  const cmdRel = `adapters/gigacode/commands/conveyor/${s}.md`;
  if (!exists(skillRel)) bad(`gigacode: нет скилла ${s}`);
  else {
    const txt = fs.readFileSync(path.join(root, skillRel), 'utf8');
    if (new RegExp(`^---\\r?\\nname: conveyor-${s}\\r?\\n`).test(txt) && /description:/.test(txt) && txt.includes(`core/stages/${s}.md`))
      ok(`gigacode скилл conveyor-${s} → core/stages/${s}.md`);
    else bad(`gigacode скилл ${s}: нет frontmatter name/description или ссылки на стейдж`);
  }
  if (!exists(cmdRel)) bad(`gigacode: нет команды ${s}`);
  else {
    const txt = fs.readFileSync(path.join(root, cmdRel), 'utf8');
    // Обёртка, а не копия тела: два текста этапа разъедутся при первой правке.
    const body = txt.replace(/^---[\s\S]*?\n---\r?\n/, '');
    if (txt.startsWith('---') && /description:/.test(txt) && body.includes(`conveyor-${s}`) && body.includes(`skills/${s}/SKILL.md`) && !body.includes('core/stages/'))
      ok(`gigacode команда ${s} → скилл conveyor-${s}`);
    else bad(`gigacode команда ${s}: не обёртка над скиллом conveyor-${s}`);
  }
}
for (const a of ['business-analyst', 'system-analyst', 'frontend-developer', 'backend-developer', 'qa-autotest-engineer', 'reviewer', 'test-design-reviewer']) {
  const rel = `adapters/gigacode/agents/${a}.md`;
  if (!exists(rel)) bad(`gigacode: нет агента ${a}`);
  else {
    const txt = fs.readFileSync(path.join(root, rel), 'utf8');
    if (new RegExp(`^---\\r?\\nname: ${a}\\r?\\n`).test(txt) && txt.includes(`core/prompts/${a}.md`))
      ok(`gigacode агент ${a} → core/prompts/${a}.md`);
    else bad(`gigacode агент ${a}: нет frontmatter name или ссылки на core/prompts/${a}.md`);
  }
}
// В Claude Code у reviewer и business-analyst нет Edit в `tools`. В GigaCode
// поля `tools` нет: имена инструментов там другие, и с неверным списком агент
// остался бы без инструментов вовсе. Хуков тоже нет, поэтому запрет правок
// обязан стоять в карточке текстом, включая правку оболочкой.
{
  const loose = ['reviewer', 'business-analyst', 'test-design-reviewer'].filter((a) => {
    const txt = fs.readFileSync(path.join(root, `adapters/gigacode/agents/${a}.md`), 'utf8').replace(/\s+/g, ' ');
    return !/НЕ правишь/.test(txt) || !/оболочкой/.test(txt);
  });
  if (!loose.length) ok('gigacode: reviewer, business-analyst и test-design-reviewer — запрет правок (и оболочкой) записан в карточке');
  else bad('gigacode: в карточке нет запрета правок: ' + loose.join(', '));
}

// 2a-bis) Корень плагина: одна нотация и явный источник пути.
// `${CONVEYOR_ROOT}` выглядит как переменная оболочки, но её не задаёт ни одна
// из сред: bash раскрывает её в ПУСТУЮ строку, `node "/core/scripts/x.mjs"`
// уходит искать файл в корне диска (в Git Bash — в каталоге самого Git), и
// ошибка не называет причину — этап встаёт «без объяснений». Нотация одна:
// `<CONVEYOR_ROOT>`. Незамещённый плейсхолдер попадает в путь как есть и
// виден в тексте ошибки, а `<` внутри кавычек оболочка не трогает.
console.log('Корень плагина — нотация и источник пути:');
{
  const mdFiles = [];
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith('.md')) mdFiles.push(p);
    }
  };
  walk(path.join(root, 'core'));
  walk(path.join(root, 'adapters'));

  const dollar = [];
  const unquoted = [];
  for (const file of mdFiles) {
    const rel = path.relative(root, file).split(path.sep).join('/');
    const txt = fs.readFileSync(file, 'utf8');
    if (/\$\{CONVEYOR_ROOT\}/.test(txt)) dollar.push(rel);
    // Плейсхолдер в ЗАПУСКАЕМОЙ команде обязан стоять внутри двойных кавычек:
    // голый `<` оболочка примет за редирект и создаст файл вместо запуска.
    for (const m of txt.matchAll(/`([^`]+)`/g)) {
      const span = m[1];
      if (!/^(node|cat|bash|sh)\s/.test(span) || !span.includes('<CONVEYOR_ROOT>')) continue;
      if (!/"[^"]*<CONVEYOR_ROOT>/.test(span)) unquoted.push(`${rel}: ${span.slice(0, 60)}`);
    }
  }
  if (!dollar.length) ok(`нотация едина, записи со знаком доллара нет (${mdFiles.length} файлов)`);
  else bad('корень записан как переменная оболочки (раскроется в пустоту): ' + dollar.join(', '));
  if (!unquoted.length) ok('плейсхолдер корня в командах всегда внутри двойных кавычек');
  else bad('плейсхолдер корня без кавычек, `<` уйдёт в редирект: ' + unquoted.join('; '));

  // Откуда берётся НАСТОЯЩИЙ путь. Claude Code подставляет его только в тело
  // SKILL.md (`${CLAUDE_PLUGIN_ROOT}`); в файлах core/ подстановки нет — их
  // модель читает с диска как обычные файлы. В GigaCode подстановки нет вовсе,
  // но расширение ставится В рабочий репозиторий, поэтому корень — постоянный
  // относительный путь: адаптер пишет его буквально, а в общие тексты ядра его
  // подставляет сборка (build.mjs). Плейсхолдера в адаптере GigaCode быть не
  // должно — модели там нечего подставлять. Путь называет каждый скилл этапа
  // (GIGACODE.md грузится не всегда — например, у скилла, прочитанного
  // обёрткой с диска).
  const noSource = [];
  for (const s of skills) {
    const sk = fs.readFileSync(path.join(root, `adapters/claude-code/skills/${s}/SKILL.md`), 'utf8');
    if (!/\$\{CLAUDE_PLUGIN_ROOT\}/.test(sk)) noSource.push(`skills/${s}`);
    const gsk = fs.readFileSync(path.join(root, `adapters/gigacode/skills/${s}/SKILL.md`), 'utf8');
    if (!/\*\*Корень расширения\*\* — `\.gigacode\/extensions\/conveyor`/.test(gsk.replace(/\s+/g, ' '))) noSource.push(`gigacode/${s}`);
  }
  const placeholderInGiga = mdFiles
    .filter((f) => path.relative(root, f).split(path.sep).join('/').startsWith('adapters/gigacode/'))
    .filter((f) => fs.readFileSync(f, 'utf8').includes('CONVEYOR_ROOT'))
    .map((f) => path.relative(root, f).split(path.sep).join('/'));
  if (!placeholderInGiga.length) ok('адаптер GigaCode пишет корень буквально — плейсхолдера CONVEYOR_ROOT в нём нет');
  else bad('в адаптере GigaCode остался плейсхолдер CONVEYOR_ROOT: ' + placeholderInGiga.join(', '));
  if (!noSource.length) ok(`путь корня назван в каждом скилле обоих адаптеров (${skills.length} x 2)`);
  else bad('скилл не называет путь корня: ' + noSource.join(', '));

  // Путь корня в GigaCode утверждается, а не вычисляется: GigaCode, запущенный
  // из подкаталога, его не найдёт, и первый `node` упадёт с MODULE_NOT_FOUND
  // без объяснения причины. Поэтому каждый скилл ПРОВЕРЯЕТ наличие ядра по
  // этому пути и при отсутствии останавливает этап с вопросом.
  const noStop = skills.filter((s) => {
    const gsk = fs.readFileSync(path.join(root, `adapters/gigacode/skills/${s}/SKILL.md`), 'utf8').replace(/\s+/g, ' ');
    return !/\.gigacode\/extensions\/conveyor\/core\/stages\/_common\.md`\. Файла нет — останови этап/.test(gsk);
  });
  if (!noStop.length) ok('ветка «ядро не найдено по пути корня» — остановка с вопросом — есть в каждом скилле GigaCode');
  else bad('скилл GigaCode не проверяет наличие ядра по пути корня: ' + noStop.join(', '));

  // Политика GigaCode запрещает inline-интерпретацию (`node -e`) и команды со
  // ссылкой на ~/.gigacode: этап, предписывающий их, встаёт на первом шаге.
  // Ядро общее с Claude Code, поэтому запрет — на весь текст, что читает модель:
  // строки code fence-блоков и inline-спаны. Fence-блоки вырезаем ДО поиска
  // спанов: тройные backtick сбивают парность одинарных, и всё после первого
  // блока проверялось бы со сдвигом. Упоминание пути в тексте («глобальная
  // установка в `~/.gigacode` не работает») — не предписание: ловим команды.
  const SHELL_VERB = /^(node|cat|cp|ls|cd|bash|sh|rm|mkdir|gigacode)\s/;
  const forbidden = (cmd) =>
    /^node\s+-e\s+["']/.test(cmd) || /homedir\(\)/.test(cmd) || (SHELL_VERB.test(cmd) && /~\/\.gigacode/.test(cmd));
  const commandsIn = (txt) => {
    const fenceRe = /^\s*```[^\n]*\n([\s\S]*?)^\s*```/gm;
    const out = [];
    for (const m of txt.matchAll(fenceRe)) out.push(...m[1].split('\n').map((l) => l.trim()));
    for (const m of txt.replace(fenceRe, '').matchAll(/`([^`\n]+)`/g)) out.push(m[1].trim());
    return out;
  };
  const inline = [];
  for (const file of mdFiles) {
    const rel = path.relative(root, file).split(path.sep).join('/');
    for (const c of commandsIn(fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n')))
      if (forbidden(c)) inline.push(`${rel}: ${c.slice(0, 50)}`);
  }
  // Тексты отказов guard-скриптов модель исполняет так же буквально, как стейдж.
  (function walkMjs(dir) {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const abs = path.join(dir, e.name);
      if (e.isDirectory()) walkMjs(abs);
      else if (e.name.endsWith('.mjs') && /node -e\s+\\?["']/.test(fs.readFileSync(abs, 'utf8')))
        inline.push(`${path.relative(root, abs).split(path.sep).join('/')}: node -e в тексте скрипта`);
    }
  })(path.join(root, 'core'));
  if (!inline.length) ok('ни один этап и скрипт не предписывает `node -e` и команды с ~/.gigacode (запрещены политикой GigaCode)');
  else bad('предписан `node -e` или команда с ~/.gigacode: ' + inline.join('; '));

  // Детектор выше сам по себе ломался на fence-блоках — держим его на образцах.
  {
    const probe = (txt) => commandsIn(txt).some(forbidden);
    const afterFence = '```\nnode scripts/build.mjs\n```\nДалее `node -e "x()"` и всё.';
    const inFence = 'Текст\n```\ncp -r dist ~/.gigacode/extensions/conveyor\n```\n';
    const mention = 'Глобальная установка (`~/.gigacode/extensions`) не работает; `node -e` не используй.';
    if (probe(afterFence) && probe(inFence) && !probe(mention))
      ok('детектор `node -e`/~/.gigacode: ловит команду после fence и внутри fence, не ловит упоминание');
    else bad('детектор `node -e`/~/.gigacode: ' + JSON.stringify({ afterFence: probe(afterFence), inFence: probe(inFence), mention: probe(mention) }));
  }
}

// 2b) Review loop wired into the three producing stages
console.log('Цикл ревью:');
if (!exists('core/stages/_review-loop.md')) bad('нет core/stages/_review-loop.md');
else ok('core/stages/_review-loop.md');
for (const st of ['create-specification', 'implement-plan', 'implement-auto-test']) {
  const txt = fs.readFileSync(path.join(root, `core/stages/${st}.md`), 'utf8');
  if (txt.includes('_review-loop.md')) ok(`stage ${st} ссылается на цикл ревью`);
  else bad(`stage ${st}: нет ссылки на _review-loop.md`);
}

// 2c) Вызовы git-ops в текстах этапов и скиллов — по фактическому dispatch.
// Стейдж — предписание модели, а не код: удалённая подкоманда (analysis-head)
// или исчезнувший флаг (--kind) здесь ничего не ломают, они всплывают посреди
// этапа ответом «неизвестная подкоманда» — и этап встаёт у пользователя.
console.log('Вызовы git-ops в стейджах и скиллах:');
{
  const gitOpsSrc = fs.readFileSync(path.join(root, 'core/scripts/git-ops.mjs'), 'utf8');
  const subs = [...gitOpsSrc.matchAll(/case '([a-z][a-z-]*)':/g)].map((m) => m[1]);
  const mdFiles = [];
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith('.md')) mdFiles.push(p);
    }
  };
  walk(path.join(root, 'core'));
  walk(path.join(root, 'adapters'));
  const stale = [];
  for (const file of mdFiles) {
    const rel = path.relative(root, file).split(path.sep).join('/');
    for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
      // Упоминанием считаем только «git-ops[.mjs] <подкоманда>»: «git — через
      // git-ops.mjs» и «git-ops) и передаёт текстом» подкоманду не называют.
      for (const m of line.matchAll(/git-ops(?:\.mjs)?\s+([a-z][a-z-]*)/g)) {
        if (!subs.includes(m[1])) stale.push(`${rel}: git-ops ${m[1]}`);
        if (line.includes('--kind')) stale.push(`${rel}: --kind`);
      }
    }
  }
  if (subs.length && !stale.length) ok('git-ops: подкоманды и флаги в текстах совпадают с dispatch (' + subs.join(', ') + ')');
  else bad('git-ops: устаревшие вызовы в текстах: ' + (stale.join('; ') || 'не разобран dispatch git-ops.mjs'));
}

// 2d) Каталог интента создаётся ЗАПИСЬЮ intent.md: mkdir по тому же пути
// guard проекта отклоняет (в папке артефактов разрешены только *.md и
// meta.json — проверка запрета ниже, на временном workspace). Отдельный шаг
// «создай папку» в стейдже упирается в собственный запрет проекта, и узнаёт
// об этом пользователь посреди этапа. Поэтому шага быть не должно, а пометка
// про mkdir — должна: без неё модель придумает команду сама.
console.log('Стейдж intent — каталог интента:');
{
  const intentMd = fs.readFileSync(path.join(root, 'core/stages/intent.md'), 'utf8');
  const orders = intentMd.split('\n').filter((l) => /^\s*\d+\.\s*Созда/i.test(l) && /папк/i.test(l));
  if (!orders.length && intentMd.includes('mkdir'))
    ok('stage intent: каталог создаётся записью intent.md, отдельного шага с mkdir нет');
  else
    bad(
      'stage intent: ' +
        (orders.length ? `предписан шаг создания каталога: ${orders.join(' | ')}` : 'нет пометки, что mkdir каталога запрещён'),
    );
}

// 2e) Скилл велит выполнить _common.md и intent.md ЦЕЛИКОМ, но два раздела
// общих правил для intent'а невыполнимы и противоречат стейджу: «Определение
// задачи» уводит к TASK-ID из папки задач и полям из meta.json (у intent'а свой
// INTENT-N и никакого meta.json), «Завершение этапа» требует
// validate-task-folder по папке задачи и отметки stages.<этап>.done в
// meta.json (папки задачи нет вовсе). Список исключений сами эти разделы не
// перечисляют, поэтому оговорка обязана стоять в стейдже — иначе слабая
// модель пойдёт по общему правилу.
console.log('Стейдж intent — неприменимые разделы _common.md:');
{
  const intentFlat = fs.readFileSync(path.join(root, 'core/stages/intent.md'), 'utf8').replace(/\s+/g, ' ');
  const commonMd = fs.readFileSync(path.join(root, 'core/stages/_common.md'), 'utf8');
  const sections = ['Определение задачи', 'Завершение этапа'];
  const renamed = sections.filter((s) => !commonMd.includes(`## ${s}`));
  // Имя раздела и «не применяются» — в одном предложении: упоминание раздела
  // само по себе оговоркой не является.
  const unmarked = sections.filter((s) => !new RegExp(`${s}[^.]{0,200}не примен`).test(intentFlat));
  if (!renamed.length && !unmarked.length)
    ok('stage intent: разделы _common.md «' + sections.join('», «') + '» помечены как неприменимые');
  else
    bad(
      'stage intent: ' +
        (renamed.length ? `в _common.md нет разделов: ${renamed.join(', ')}` : `оговорка не найдена: ${unmarked.join(', ')}`),
    );
}

// «Определение задачи» в _common.md ложно для create-specification: аргументом
// может быть INTENT-ID, при пустом аргументе предлагаются intent'ы, а тип и
// номер спрашиваются у аналитика — задача там ЗАВОДИТСЯ, а не читается.
// intent.md защищён собственным блоком исключений, у create-specification.md
// такого блока нет, а _common.md модель читает РАНЬШЕ стейджа — поэтому
// оговорка обязана стоять в самом разделе.
console.log('Раздел «Определение задачи» — область применения:');
{
  const commonMd = fs.readFileSync(path.join(root, 'core/stages/_common.md'), 'utf8');
  const section = (commonMd.split(/^## /m).find((s) => s.startsWith('Определение задачи')) || '').replace(/\s+/g, ' ');
  const namesExceptions = /create-specification/.test(section) && /intent/.test(section);
  const marksThem = /(исключени|не примен|задачи ещё нет|задачу ЗАВОДИТ)/i.test(section);
  if (section && namesExceptions && marksThem)
    ok('_common.md: «Определение задачи» называет intent и create-specification исключениями');
  else
    bad(
      '_common.md: «Определение задачи» — ' +
        (!section
          ? 'раздел не найден'
          : !namesExceptions
            ? 'в разделе не названы этапы-исключения (intent, create-specification)'
            : 'этапы названы, но не помечены как исключения'),
    );
}

// 2f) Валидатор возвращает не только ok: непустой `placeholders` — это
// оставшийся в артефакте каркас шаблона, причём ok при этом true. intent —
// единственный производящий этап без цикла ревью, и шаг валидации,
// реагирующий только на ok:false, принимает нетронутый шаблон за готовый
// артефакт. Поэтому шаг обязан назвать поле и предписать реакцию.
console.log('Стейдж intent — остатки каркаса шаблона:');
{
  const intentMd = fs.readFileSync(path.join(root, 'core/stages/intent.md'), 'utf8');
  // Шаг валидации целиком: от его номера до следующего пункта алгоритма.
  const step = (intentMd.split(/\n(?=\d+\. )/).find((s) => s.includes('validate-artifact.mjs')) || '').replace(/\s+/g, ' ');
  const named = /placeholders/.test(step);
  const reaction = /placeholders[^.]{0,200}(верн|возврат|покаж)/i.test(step);
  if (named && reaction) ok('stage intent: шаг валидации реагирует на непустой placeholders');
  else
    bad(
      'stage intent: ' +
        (named ? 'placeholders назван, но реакция на него не предписана' : 'шаг валидации не упоминает placeholders'),
    );
}

console.log('Шаблон intent — остатки старых разделов и метка «не найдено»:');
{
  const files = [];
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (/\.(md|mjs|json)$/.test(e.name)) files.push(p);
    }
  };
  walk(path.join(root, 'core'));
  walk(path.join(root, 'adapters'));
  const gone = ['Источники в анализе', 'Проблема и контекст', 'Бизнес-ценность'];
  const stale = [];
  for (const file of files) {
    const txt = fs.readFileSync(file, 'utf8').replace(/\s+/g, ' ');
    for (const g of gone) if (txt.includes(g)) stale.push(`${path.relative(root, file).split(path.sep).join('/')}: «${g}»`);
  }
  if (!stale.length) ok(`intent: старые разделы (${gone.join(', ')}) нигде не упоминаются`);
  else bad('intent: упоминания удалённых разделов — ' + stale.join('; '));

  const MARK = 'В анализе не найдено:';
  const sides = [
    'core/prompts/business-analyst.md',
    'adapters/claude-code/agents/business-analyst.md',
    'core/prompts/system-analyst.md',
    'adapters/claude-code/agents/system-analyst.md',
  ];
  const noMark = sides.filter((rel) => !fs.readFileSync(path.join(root, rel), 'utf8').replace(/\s+/g, ' ').includes(MARK));
  if (!noMark.length) ok(`intent: метку «${MARK}» знают и бизнес-, и системный аналитик`);
  else bad(`intent: метки «${MARK}» нет в: ` + noMark.join(', '));
}

// 2g) Стейдж create-specification — единственный этап, который ПИШЕТ в чужой
// репозиторий, и самый дорогой в конвейере. Проверяем не «текст красивый», а
// пять свойств, потерю которых пользователь замечает уже после испорченной
// ветки анализа или сожжённого прогона.
console.log('Стейдж create-specification — две фазы:');
{
  const csMd = fs.readFileSync(path.join(root, 'core/stages/create-specification.md'), 'utf8');
  const flat = (s) => s.replace(/\s+/g, ' ');
  const section = (name) => csMd.split(/^## /m).find((s) => s.startsWith(name)) || '';
  const phaseA = section('Фаза A');
  const phaseB = section('Фаза B');

  // Право записи в анализ отбирается на границе фаз: scope.mjs поддерживает
  // `--write none` именно ради фазы B. Забытый флаг оставляет агенту сборки
  // спецификации запись в чужой репозиторий — правки пойдут мимо ревью и
  // мимо коммита, а спецификация будет собрана по диффу, который им уже не
  // соответствует.
  const setsScope = (s) => /scope\.mjs\S*\s+set\b/.test(flat(s));
  if (setsScope(phaseA) && !phaseA.includes('--write none') && setsScope(phaseB) && phaseB.includes('--write none'))
    ok('stage create-specification: фаза A ставит область записи, фаза B — --write none');
  else
    bad(
      'stage create-specification: смена области между фазами — ' +
        (!phaseA || !phaseB
          ? 'нет разделов «Фаза A»/«Фаза B»'
          : `фаза A: set=${setsScope(phaseA)}, --write none=${phaseA.includes('--write none')}; ` +
            `фаза B: set=${setsScope(phaseB)}, --write none=${phaseB.includes('--write none')}`),
    );

  // Подэтапы analysisDone/specDone — ради них делалась миграция задач 1.x.
  // Без предписания «при analysisDone:true работа фазы A не переигрывается»
  // обрыв на фазе B приводит к повторному прогону правок ЧУЖОГО репозитория
  // поверх уже закоммиченных. (Что при этом всё же выполняется — проверяет
  // отдельная проверка ниже: «пропусти фазу A целиком» уносило с собой
  // обязательные resolve-config и locate.)
  const idem = flat(section('Идемпотентность'));
  const flags = /analysisDone/.test(idem) && /specDone/.test(idem);
  // \w в JS — только латиница: для «фазы B» нужен \S.
  const skipsA = /пропуск|пропусти/i.test(idem) && /не переигрыва/i.test(idem) && /фаз\S* B/i.test(idem);
  if (flags && skipsA) ok('stage create-specification: повторный запуск при analysisDone:true начинается с фазы B');
  else
    bad(
      'stage create-specification: идемпотентность — ' +
        (flags
          ? 'подэтапы названы, но пропуск работы фазы A при analysisDone:true не предписан'
          : 'раздел не называет analysisDone/specDone'),
    );

  // Ревью идёт ДО коммита (_review-loop.md, «Что ревьюит reviewer»): reviewer
  // смотрит НЕзакоммиченные правки. Коммит, предписанный раньше цикла, молча
  // отдаёт в ветку анализа неотревьюенное.
  const reviewAt = phaseA.indexOf('_review-loop.md');
  const commitAt = phaseA.search(/^\s*\d+\.\s*Закоммить/m);
  if (reviewAt > -1 && /systems-analysis/.test(phaseA) && commitAt > reviewAt)
    ok('stage create-specification: цикл ревью (домен systems-analysis) в фазе A, коммит — после него');
  else
    bad(
      'stage create-specification: ревью в фазе A — ' +
        (reviewAt < 0
          ? 'нет ссылки на _review-loop.md'
          : !/systems-analysis/.test(phaseA)
            ? 'не назван домен systems-analysis'
            : 'шаг коммита не найден или стоит до ревью'),
    );

  // Валидатор при остатках каркаса шаблона отдаёт ok:true и непустой
  // placeholders. На этом этапе цикл ревью смотрит правки анализа, а не текст
  // спецификации, поэтому placeholders — единственный сигнал «секцию не
  // заполнили» (та же логика, что в 2f для intent).
  const step = (csMd.split(/\n(?=\d+\. )/).find((s) => s.includes('validate-artifact.mjs')) || '').replace(/\s+/g, ' ');
  const named = /placeholders/.test(step);
  const reaction = /placeholders[^.]{0,200}(верн|возврат|покаж)/i.test(step);
  if (named && reaction) ok('stage create-specification: шаг валидации реагирует на непустой placeholders');
  else
    bad(
      'stage create-specification: ' +
        (named ? 'placeholders назван, но реакция на него не предписана' : 'шаг валидации не упоминает placeholders'),
    );

  // Свойство «не переигрывать правки чужого репозитория» держится не на
  // флагах, а на том, что повторный запуск ВООБЩЕ распознан: единственный
  // признак — обратный индекс `<папка задач>/*/*/meta.json → intentId`, и пройти
  // его надо ДО вопроса про тип/номер и ДО заведения задачи (иначе на повторе
  // появится ВТОРАЯ задача на тот же intent). Ветка «сразу фаза B» обязана
  // перечислить, что всё равно выполняется: resolve-config (workspaceRoot,
  // links, mainBranch) и `git-ops locate` — без него у шага диффа фазы B
  // неоткуда взять `--path <repo>`.
  const args = section('Разбор аргументов');
  const detectAt = phaseA.search(new RegExp(TASKS_DIR + '/\\*/\\*/meta\\.json'));
  const createAt = phaseA.search(/со скелетом/);
  const detectsFirst = detectAt > -1 && createAt > -1 && detectAt < createAt;
  const argsDefer = /повторн/i.test(args);
  const keepsMandatory = /resolve-config/.test(idem) && /locate/.test(idem);
  if (detectsFirst && argsDefer && keepsMandatory)
    ok('stage create-specification: повторный запуск распознаётся по intentId до вопросов и до заведения задачи');
  else
    bad(
      'stage create-specification: распознавание повторного запуска — ' +
        [
          detectsFirst ? null : `обратный индекс ${TASKS_DIR}/*/*/meta.json не пройден до шага со скелетом meta.json`,
          argsDefer ? null : '«Разбор аргументов» не отсылает к повторному запуску перед вопросом о типе/номере',
          keepsMandatory ? null : 'ветка «сразу фаза B» не называет resolve-config и locate как обязательные',
        ]
          .filter(Boolean)
          .join('; '),
    );

  // Обратного индекса по intentId мало: migrate-workspace.mjs проставляет
  // задачам 1.x `intentId: null` и папки `intents/` для них не существует —
  // такую задачу индекс не находит НИКОГДА, а запуск с чужим INTENT-ID завёл
  // бы ВТОРУЮ задачу и переиграл правки чужого репозитория. Ровно этим
  // задачам task-status.md обещает продолжение с фазы B, поэтому этап обязан
  // принимать аргументом и TASK-ID, а ветка по TASK-ID — вести сразу в фазу B.
  const argLine = (csMd.match(/^\*\*Аргументы:\*\*.*$/m) || [''])[0];
  const bothIds = /INTENT-ID\s*\|\s*TASK-ID/.test(argLine);
  const tellsApart = /intents\//.test(args) && args.includes(TASKS_DIR + '/') && /TASK-ID/.test(args);
  const taskIdBranch = section('Идемпотентность')
    .split(/\n(?=- )/)
    .map(flat)
    .filter((b) => b.startsWith('- '))
    .find((b) => /TASK-ID/.test(b));
  const branchToB = !!taskIdBranch && /(фаз\S* B|шаг 13)/i.test(taskIdBranch);
  const branchMigrated = !!taskIdBranch && /(null|мигрир)/i.test(taskIdBranch);
  if (bothIds && tellsApart && branchToB && branchMigrated)
    ok('stage create-specification: задача с пустым intentId продолжается запуском по TASK-ID');
  else
    bad(
      'stage create-specification: запуск по TASK-ID — ' +
        [
          bothIds ? null : 'строка «Аргументы» не принимает TASK-ID наравне с INTENT-ID',
          tellsApart ? null : `«Разбор аргументов» не говорит, как отличить TASK-ID от INTENT-ID (intents/ vs ${TASKS_DIR}/)`,
          taskIdBranch ? null : 'в «Идемпотентности» нет ветки по TASK-ID',
          !taskIdBranch || branchToB ? null : 'ветка по TASK-ID не ведёт в фазу B',
          !taskIdBranch || branchMigrated ? null : 'ветка по TASK-ID не названа путём для задач с intentId: null',
        ]
          .filter(Boolean)
          .join('; '),
    );

  // Папка задачи (на паре FE-BE их две) появляется ЗАПИСЬЮ meta.json: сам
  // каталог — не *.md и не meta.json, поэтому mkdir по нему guard отклоняет
  // (проверка запрета — ниже, на временном workspace), а подсказка отказа
  // здесь ещё и уводит в сторону («исходники пиши в рабочую копию»). Значит
  // шага «создай папку» быть не должно, а пометка про mkdir — должна.
  const orders = phaseA.split('\n').filter((l) => /^\s*\d+\.\s*Созда/i.test(l) && /папк/i.test(l));
  const mkdirNote = /mkdir[^.]{0,200}(guard|запрещ)/i.test(flat(phaseA));
  if (!orders.length && mkdirNote)
    ok('stage create-specification: папки задач появляются записью meta.json, отдельного шага с mkdir нет');
  else
    bad(
      'stage create-specification: ' +
        (orders.length
          ? `предписан шаг создания папки: ${orders.join(' | ')}`
          : 'нет пометки, что mkdir папки задачи guard запрещает'),
    );

  // Документы анализа — .adoc/.yml/.xml. Переформатирование раздувает дифф на
  // весь файл, а по этому диффу работают и ревью фазы A, и сборка
  // спецификации в фазе B: запрет обязан быть в тексте этапа, как и проверка
  // синтаксиса машиночитаемых файлов после правок.
  const machine = /\.adoc/.test(csMd) && /\.ya?ml/.test(csMd) && /\.xml/.test(csMd);
  const noReformat = /переформатиров\S*[^.]{0,120}(ЗАПРЕЩ|запрещ|нельз)/i.test(flat(csMd));
  if (machine && noReformat) ok('stage create-specification: форматы анализа проверяются, переформатирование запрещено');
  else
    bad(
      'stage create-specification: правки документов — ' +
        (machine ? 'нет запрета на переформатирование' : 'не названы форматы .adoc/.yml/.xml'),
    );

  // На паре FE-BE этап производит ДВЕ задачи и ДВЕ спецификации, и оговорка
  // про пару обязана стоять в КАЖДОМ шаге, который называет одну задачу.
  // В фазе A она есть (шаги 3 и 12), в фазе B её недоставало: шаг области
  // (`--type FE-BE`, `--task` FE-задачи) и шаг завершения
  // (validate-task-folder, specDone/done, baseSha/headSha — в ОБЕ задачи).
  // Без неё слабая модель закрывает только FE-задачу, а /task-status потом
  // вечно предлагает повторить этап для BE.
  const stepWith = (section, marker) =>
    flat(section.split(/\n(?=\d+\. )/).find((s) => s.includes(marker)) || '');
  const scopeStepB = stepWith(phaseB, 'scope.mjs');
  const finishStepB = stepWith(phaseB, 'validate-task-folder');
  const pairNoted = (s) => /(для пары|пары FE-BE|обеих|обе задачи)/i.test(s);
  if (scopeStepB && finishStepB && pairNoted(scopeStepB) && pairNoted(finishStepB))
    ok('stage create-specification: в фазе B пара FE-BE оговорена и в шаге области, и в шаге завершения');
  else
    bad(
      'stage create-specification: пара FE-BE в фазе B — ' +
        [
          scopeStepB ? null : 'не найден шаг со scope.mjs',
          finishStepB ? null : 'не найден шаг с validate-task-folder',
          !scopeStepB || pairNoted(scopeStepB) ? null : 'шаг области не говорит, что для пары передаётся FE-BE и TASK-ID FE-задачи',
          !finishStepB || pairNoted(finishStepB) ? null : 'шаг завершения не говорит, что закрываются ОБЕ задачи пары',
        ]
          .filter(Boolean)
          .join('; '),
    );

  // Самое вероятное состояние после обрыва посреди фазы A — НЕЗАКОММИЧЕННЫЕ
  // правки анализа в рабочей копии: повторный запуск приходит на шаг с
  // `git-ops update --mode write`, а тот на грязной копии этап останавливает.
  // Ответ «остановка с показом git status» тут неполон: правки могут быть
  // СВОИМИ, от прерванного прогона (признак — ветка анализа по этому
  // INTENT-ID уже создана), и пользователь остаётся без выхода. Текст обязан
  // описывать развилку — доревьюить и закоммитить либо откатить — и то, что
  // выбирает пользователь: молча коммитить или откатывать чужую работу
  // нельзя.
  const dirtyBullet = flat(section('Ошибки').split(/\n(?=- )/).find((b) => /грязн/i.test(b)) || '');
  const ownEdits = /ветк/i.test(dirtyBullet) && /(сво|прерван|прошл)/i.test(dirtyBullet);
  const bothWays = /коммит/i.test(dirtyBullet) && /откат/i.test(dirtyBullet);
  const userDecides = /(спрос|выбор|решает пользовател|предлож)/i.test(dirtyBullet) && /нельзя/i.test(dirtyBullet);
  if (dirtyBullet && ownEdits && bothWays && userDecides)
    ok('stage create-specification: грязная копия после обрыва — развилка «закоммитить / откатить» по решению пользователя');
  else
    bad(
      'stage create-specification: грязная рабочая копия — ' +
        [
          dirtyBullet ? null : 'в «Ошибках» нет пункта про грязную копию',
          !dirtyBullet || ownEdits ? null : 'не сказано, что правки могут быть своими от прерванного прогона (признак — ветка анализа)',
          !dirtyBullet || bothWays ? null : 'не предложены оба выхода: доревьюить и закоммитить либо откатить',
          !dirtyBullet || userDecides ? null : 'не сказано, что выбирает пользователь и что молча трогать чужую работу нельзя',
        ]
          .filter(Boolean)
          .join('; '),
    );
}

// 2g-bis) create-specification без intent'а: задача по ключу Jira, постановка
// текстом в чате. Ломается тихо в трёх местах. Постановка, не сохранённая в
// meta.json, теряется на фазе B после обрыва: та идёт в другой сессии, где
// чата нет. Без подтверждения опечатка в ключе заведённой задачи заводит
// вторую задачу и переигрывает правки анализа. Ветка по INTENT-ID у задачи без
// intent'а называлась бы «null-analysis». Скиллы читаются ДО стейджа, поэтому
// режим обязан быть назван и в них.
console.log('create-specification — запуск без intent:');
{
  const flat = (rel) => fs.readFileSync(path.join(root, rel), 'utf8').replace(/\s+/g, ' ');
  const stage = flat('core/stages/create-specification.md');
  const problems = [];
  if (!/meta\.json → request/.test(stage)) problems.push('постановка не сохраняется в meta.json → request');
  if (!/ключ[^.]{0,40}Jira/.test(stage)) problems.push('не сказано, что TASK-ID новой задачи без intent — ключ Jira');
  if (!/подтверждение[^.]{0,80}без intent/.test(stage)) problems.push('нет подтверждения перед заведением задачи без intent');
  if (!/<ID>-analysis/.test(stage) || /--branch <INTENT-ID>-analysis/.test(stage)) problems.push('ветка анализа не обобщена до <ID>-analysis');
  if (!/request\.text\S* \(читай его из meta\.json/.test(stage)) problems.push('фаза B не читает постановку из meta.json');
  // Число в начале постановки («3 экрана…») читалось бы как [номер].
  if (!/позиции `\[номер\]` НЕТ/.test(stage) || !/постановка ЦЕЛИКОМ/.test(stage))
    problems.push('не сказано, что у задачи без intent нет позиции [номер] и всё после типа — постановка');
  // Опечатку в ключе заведённой задачи подтверждают не глядя, если не видно,
  // какие задачи уже есть.
  if (!/СПИСОК уже заведённых задач с тем же префиксом/.test(stage)) problems.push('в подтверждении нет списка заведённых задач проекта');
  for (const rel of [
    'adapters/claude-code/skills/create-specification/SKILL.md',
    'adapters/gigacode/skills/create-specification/SKILL.md',
  ]) {
    const sk = flat(rel);
    if (!/без intent/.test(sk) || !/meta\.json → request/.test(sk)) problems.push(`${rel}: режим без intent не назван`);
  }
  if (!problems.length) ok('create-specification: новая задача без intent — ключ Jira, подтверждение, постановка в meta.json, ветка <ID>-analysis');
  else bad('create-specification без intent — ' + problems.join('; '));
}

// 2h) Скилл и команда — то, что модель читает ПЕРЕД стейджем. Пересказ старого
// контракта (feature.md как предусловие, `--since`, analysisShaAtFeature)
// уводит её на удалённый маршрут ещё до чтения самого стейджа.
console.log('Скилл и команда create-specification — без старого контракта:');
{
  const stale = [];
  for (const rel of [
    'adapters/claude-code/skills/create-specification/SKILL.md',
    'adapters/gigacode/skills/create-specification/SKILL.md',
  ]) {
    const txt = fs.readFileSync(path.join(root, rel), 'utf8');
    for (const token of ['feature.md', 'create-feature', '--since', 'analysisShaAtFeature'])
      if (txt.includes(token)) stale.push(`${rel}: ${token}`);
  }
  if (!stale.length) ok('create-specification: скилл и команда описывают двухфазный этап');
  else bad('create-specification: остатки старого этапа — ' + stale.join('; '));

  // Продолжение по TASK-ID — единственный вход для задач с пустым intentId, и
  // модель читает про аргументы скилл/команду, а не стейдж: нотация «принимаем
  // и то, и другое» обязана быть во всех трёх файлах. Туда же /task-status:
  // он советует «повторить create-specification», и совет без TASK-ID для
  // мигрированной задачи невыполним — вызывать её нечем.
  const noTaskId = [
    'core/stages/create-specification.md',
    'adapters/claude-code/skills/create-specification/SKILL.md',
    'adapters/gigacode/skills/create-specification/SKILL.md',
  ].filter((rel) => !/INTENT-ID\s*\|\s*TASK-ID/.test(fs.readFileSync(path.join(root, rel), 'utf8')));
  const tsAdvice = (
    fs
      .readFileSync(path.join(root, 'core/stages/task-status.md'), 'utf8')
      .split(/\n\n/)
      .find((p) => /specDone/.test(p)) || ''
  ).replace(/\s+/g, ' ');
  const tsNamesTaskId = /create-specification\s*<?TASK-ID/.test(tsAdvice);
  if (!noTaskId.length && tsNamesTaskId)
    ok('create-specification: приём TASK-ID заявлен в стейдже, скилле и команде; /task-status зовёт этап с TASK-ID');
  else
    bad(
      'create-specification: продолжение по TASK-ID — ' +
        [
          noTaskId.length ? `нет нотации «INTENT-ID | TASK-ID» в: ${noTaskId.join(', ')}` : null,
          tsNamesTaskId ? null : 'task-status.md советует повторить этап, но не называет TASK-ID в вызове',
        ]
          .filter(Boolean)
          .join('; '),
    );
}

// 2i) Команды из скилла модель набирает БУКВАЛЬНО и раньше всего: скилл она
// читает до стейджа. Сокращённая форма вызова — не «покороче», а невыполнимый
// вызов: на `git-ops diff --base … --head …` без `--path` скрипт отвечает
// «diff: --path --base --head required», и этап встаёт на ровном месте —
// причём этот этап единственный пишет в чужой репозиторий. Обязательные флаги
// git-ops берём из самого git-ops.mjs (строки `fail('<sub>: … required')`),
// чтобы проверка не разошлась со скриптом.
console.log('Скилл create-specification — вызовы скриптов в выполнимой форме:');
{
  const skillRel = 'adapters/claude-code/skills/create-specification/SKILL.md';
  // Код-спан в markdown переносится по строкам, поэтому пробелы схлопываем
  // ДО нарезки на спаны — иначе половина команды теряется вместе с переносом.
  const flat = fs.readFileSync(path.join(root, skillRel), 'utf8').replace(/\s+/g, ' ');
  const spans = (flat.match(/`[^`]+`/g) || []).map((s) => s.slice(1, -1).trim());

  const need = new Map();
  const addNeed = (name, re, flags) => {
    const prev = need.get(name);
    need.set(name, { re, flags: [...new Set([...(prev ? prev.flags : []), ...flags])] });
  };
  const gitOpsSrc = fs.readFileSync(path.join(root, 'core/scripts/git-ops.mjs'), 'utf8');
  for (const m of gitOpsSrc.matchAll(/fail\('([a-z][a-z-]*): ([^']*required)'/g))
    addNeed(
      `git-ops ${m[1]}`,
      new RegExp(`git-ops(?:\\.mjs)?"?\\s+${m[1]}\\b`),
      [...m[2].matchAll(/--[a-z-]+/g)].map((f) => f[0]),
    );
  // Остальные скрипты этапа проверяют аргументы по одному (ответом приходит
  // первый недостающий), поэтому их обязательный набор перечислен здесь — см.
  // шапки scope.mjs, validate-artifact.mjs, validate-task-folder.mjs.
  addNeed('scope.mjs set', /scope\.mjs"?\s+set\b/, ['--stage', '--type', '--task']);
  addNeed('validate-artifact', /validate-artifact(?:\.mjs)?\b/, ['--file', '--type']);
  addNeed('validate-task-folder', /validate-task-folder(?:\.mjs)?\b/, ['--task']);

  const short = [];
  for (const span of spans)
    for (const [name, { re, flags }] of need) {
      if (!re.test(span)) continue;
      const miss = flags.filter((f) => !new RegExp(`${f}\\b`).test(span));
      if (miss.length) short.push(`${name}: нет ${miss.join(' ')} → «${span}»`);
    }
  if (need.size && !short.length)
    ok('скилл create-specification: у каждого вызова скрипта все обязательные флаги');
  else
    bad(
      'скилл create-specification: невыполнимые вызовы — ' +
        (short.join('; ') || 'требования git-ops.mjs не разобраны'),
    );
}

// 2j) Домен systems-analysis ревьюит правки анализа в фазе A
// /create-specification, и требования, по которым эти правки внесены, лежат в
// intent.md: feature.md на этом маршруте больше не производится. reviewer —
// субагент, он видит ТОЛЬКО то, что дал скилл, и подменить источник истины
// сам не может: названный не тот файл он либо пойдёт искать, либо будет
// ревьюить правки, не сверяя их с требованиями вообще.
console.log('Промпт reviewer — источник истины домена systems-analysis:');
{
  const rv = fs.readFileSync(path.join(root, 'core/prompts/reviewer.md'), 'utf8');
  const sot = (rv.split(/\n(?=- )/).find((b) => /source-of-truth/.test(b)) || '').replace(/\s+/g, ' ');
  const analysisPart = (sot.match(/для анализа[^;)]*/) || [''])[0];
  if (analysisPart.includes('intent.md') && !analysisPart.includes('feature.md'))
    ok('reviewer.md: для анализа источник истины — intent.md');
  else
    bad(
      'reviewer.md: source-of-truth для анализа — ' +
        (sot ? `«${analysisPart || sot}»` : 'пункт про source-of-truth не найден'),
    );
}

// 2k) Промпт system-analyst и карточка субагента — всё, что агент этапа
// видит о своём маршруте: стейдж он не читает никогда. Пока они пересказывают
// удалённый /create-feature, агент идёт по несуществующему этапу и собирает
// артефакт по шаблону, которого в плагине нет. Проверяем не стиль, а
// совпадение с фактическим create-specification.md там, где расхождение стоит
// дорого: фазы и права записи, источник итога ревью, правила форматов
// анализа и развилки, где требований может не быть вовсе.
console.log('Промпт system-analyst — две фазы этапа create-specification:');
{
  const flatten = (s) => s.replace(/\s+/g, ' ');
  const saPrompt = fs.readFileSync(path.join(root, 'core/prompts/system-analyst.md'), 'utf8');
  const saAgent = fs.readFileSync(path.join(root, 'adapters/claude-code/agents/system-analyst.md'), 'utf8');
  const pf = flatten(saPrompt);
  const af = flatten(saAgent);
  const sect = (name) => flatten(saPrompt.split(/^## /m).find((s) => s.startsWith(name)) || '');

  // Этапа create-feature нет вовсе. Единственное законное упоминание
  // feature.md — легаси-артефакт задачи, продолженной по TASK-ID из 1.x;
  // любое другое зовёт агента производить удалённый артефакт.
  const stale = [];
  for (const [rel, txt] of [
    ['core/prompts/system-analyst.md', pf],
    ['adapters/claude-code/agents/system-analyst.md', af],
  ]) {
    if (txt.includes('create-feature')) stale.push(`${rel}: create-feature`);
    if (
      txt
        .split('feature.md')
        .slice(0, -1)
        .some((p) => !/легаси-$/.test(p))
    )
      stale.push(`${rel}: feature.md без пометки «легаси»`);
  }
  if (!stale.length) ok('system-analyst: промпт и карточка агента без удалённого этапа create-feature');
  else bad('system-analyst: остатки старого маршрута — ' + stale.join('; '));

  // Право записи в чужой репозиторий есть только в фазе A: в фазе B стейдж
  // ставит `--write none`, и агент, считающий, что ему всё ещё можно править
  // анализ, будет упираться в guard вместо сборки спецификации.
  const heads = /^## Фаза A/m.test(saPrompt) && /^## Фаза B/m.test(saPrompt);
  const tools = sect('Инструменты');
  const rights = /фаз\S* A/.test(tools) && /фаз\S* B/.test(tools) && /read-only/i.test(tools);
  const agentPhases = /фаз\S* A/i.test(af) && /фаз\S* B/i.test(af);
  if (heads && rights && agentPhases) ok('system-analyst: обе фазы названы, запись в анализ — только в фазе A');
  else
    bad(
      'system-analyst: фазы — ' +
        [
          heads ? null : 'в промпте нет разделов «Фаза A»/«Фаза B»',
          rights ? null : 'раздел «Инструменты» не разводит права записи по фазам (фаза A / фаза B read-only)',
          agentPhases ? null : 'карточка агента не называет обе фазы',
        ]
          .filter(Boolean)
          .join('; '),
    );

  // Раздел «Ревью» спецификации заполняется в фазе B, а сам цикл идёт в фазе
  // A — возможно, в другой сессии. Единственный носитель итога — meta.json;
  // агент, которому не сказано, откуда его брать и что делать при его
  // отсутствии, выдумает замечания задним числом (_review-loop.md, «Запись
  // итога»).
  const rev = sect('Ревью');
  const fromMeta = /stages\.specification\.review/.test(rev);
  const noInvent = /(не выдумыв|не придумыв)/i.test(rev);
  if (fromMeta && noInvent) ok('system-analyst: итог ревью фазы A берётся из meta.json, при его отсутствии не выдумывается');
  else
    bad(
      'system-analyst: раздел «Ревью» — ' +
        (rev
          ? [
              fromMeta ? null : 'не назван источник stages.specification.review',
              noInvent ? null : 'не запрещено выдумывать замечания, когда итога нет',
            ]
              .filter(Boolean)
              .join('; ')
          : 'раздела нет'),
    );

  // Форматы анализа. Каждый пункт — следствие устройства конвейера: .adoc
  // собран из include-кусков (один файл ≠ документ), якоря и xref держат
  // ссылки из других мест, а разобранный и заново сериализованный yml/xml
  // даёт дифф на весь файл — по нему не работают ни ревью фазы A, ни сборка
  // спецификации в фазе B.
  const fmt = sect('Форматы');
  const missing = [
    /include::/.test(fmt) ? null : 'include:: — .adoc собирается из кусков',
    /(якор|anchor|xref)/i.test(fmt) ? null : 'якоря/xref не переименовывать',
    /(не разбирай|не парси|не разбор)/i.test(fmt) && /сериализ/i.test(fmt)
      ? null
      : 'yml/xml — точечно, без разбора и обратной сериализации',
    /(переносы строк|CRLF)/i.test(fmt) ? null : 'сохранение переносов строк',
  ].filter(Boolean);
  if (fmt && !missing.length) ok('system-analyst: правила работы с .adoc/.yml/.xml на месте');
  else bad('system-analyst: форматы анализа — ' + (fmt ? `нет правил: ${missing.join(', ')}` : 'нет раздела про форматы'));

  // Два входа, на которых требований может не быть: задача, продолженная по
  // TASK-ID из 1.x (intent'а не существует), и пустой дифф фазы B. Агент, не
  // предупреждённый об этом, либо встанет, либо сочинит требования сам.
  const phaseB = sect('Фаза B');
  const legacy = /легаси-feature\.md/.test(pf) && /только из диффа/i.test(pf);
  const emptyDiff = /дифф[^.]{0,120}пуст|пуст\S*[^.]{0,60}дифф/i.test(phaseB) && /текущ\S* состояни/i.test(phaseB);
  if (legacy && emptyDiff) ok("system-analyst: развилки без intent'а и с пустым диффом описаны");
  else
    bad(
      'system-analyst: развилки — ' +
        [
          legacy ? null : "не сказано, что вместо intent'а приходит легаси-feature.md, а без него требования только из диффа",
          emptyDiff ? null : 'в фазе B не сказано, что делать при пустом диффе (текущее состояние документов)',
        ]
          .filter(Boolean)
          .join('; '),
    );
}

// 2l) Этап create-autotest-plan стоит на трёх решениях, и каждое держится
// только текстом. Первое: план строится по СПЕЦИФИКАЦИИ — вернувшийся
// `git-ops diff` молча подменяет предмет проверки, и тесты начинают закреплять
// то, что получилось в коде, вместо того чтобы ловить расхождение с
// требованиями. Второе: покрытие критериев приёмки — обязательная проверка
// артефакта валидатором. Третье: смысл кейсов (дубли, пересказы требований,
// классы эквивалентности) проверяет цикл ревью тест-дизайна — со СВОИМ
// агентом test-design-reviewer, а не с общим reviewer: тот смотрит дифф кода,
// а у плана диффа нет. Скилл и команду модель читает ДО стейджа, поэтому
// смотрим все три файла этапа.
console.log('Этап create-autotest-plan — план по спецификации, без диффа, ревью тест-дизайна:');
{
  const rels = [
    'core/stages/create-autotest-plan.md',
    'adapters/claude-code/skills/create-autotest-plan/SKILL.md',
    'adapters/gigacode/skills/create-autotest-plan/SKILL.md',
  ];
  const absent = rels.filter((rel) => !exists(rel));
  if (absent.length) bad('create-autotest-plan: нет файлов этапа: ' + absent.join(', '));
  else {
    const files = rels.map((rel) => [rel, fs.readFileSync(path.join(root, rel), 'utf8').replace(/\s+/g, ' ')]);
    const stageFlat = files[0][1];

    const withDiff = files.filter(([, t]) => /git-ops(?:\.mjs)?"?\s+diff/.test(t)).map(([rel]) => rel);
    const closed = /кодов\S*[^.]{0,140}не открыва/i.test(stageFlat);
    if (!withDiff.length && closed) ok('create-autotest-plan: дифф реализации не готовится, кодовая база не открывается');
    else
      bad(
        'create-autotest-plan: предмет проверки — ' +
          [
            withDiff.length ? `дифф реализации вернулся в ${withDiff.join(', ')}` : null,
            closed ? null : 'в стейдже не сказано, что кодовая база не открывается',
          ]
            .filter(Boolean)
            .join('; '),
      );

    // Из артефактов задачи агент получает ТОЛЬКО спецификацию. plan.md с его
    // «Отклонениями и остатками» — рассказ о том, что получилось в реализации;
    // план автотестов, написанный с оглядкой на него, закрепит расхождение
    // вместо того, чтобы его поймать. Это то же решение, что «без диффа», и
    // держится оно так же — одним текстом стейджа.
    const onlySpec =
      /единственный артефакт задачи/i.test(stageFlat) &&
      /`plan\.md` агенту НЕ передавать/.test(stageFlat);
    if (onlySpec) ok('create-autotest-plan: из артефактов задачи агенту идёт только specification.md');
    else
      bad(
        'create-autotest-plan: вход агента — в стейдже не сказано, что specification.md ' +
          'ЕДИНСТВЕННЫЙ артефакт задачи и что plan.md агенту НЕ передавать',
      );

    const validates = /validate-artifact[^`]{0,200}--type autotest-plan/.test(stageFlat);
    const coverage = /критери\S* приёмки/i.test(stageFlat) && /не автоматизируется/i.test(stageFlat);
    if (validates && coverage) ok('create-autotest-plan: валидация шаблона плюс покрытие критериев приёмки');
    else
      bad(
        'create-autotest-plan: валидация артефакта — ' +
          [
            validates ? null : 'нет вызова validate-artifact --type autotest-plan',
            coverage ? null : 'не предписана проверка покрытия критериев приёмки («не автоматизируется» с причиной)',
          ]
            .filter(Boolean)
            .join('; '),
      );

    // Подключением считаем ССЫЛКУ НА ФАЙЛ цикла (`core/stages/_review-loop.md`)
    // — так его зовут производящие этапы. Ревьюер — test-design-reviewer во
    // всех трёх файлах; общий reviewer здесь не участвует (стейдж говорит это
    // прямо — иначе модель по привычке позовёт его с доменом autotests).
    const noLoop = files.filter(([, t]) => !t.includes('_review-loop.md')).map(([rel]) => rel);
    const noTdr = files.filter(([, t]) => !t.includes('test-design-reviewer')).map(([rel]) => rel);
    const notGeneral = /общий `reviewer`[^.]{0,60}не (участвует|запускается)/.test(stageFlat);
    const revalidates = /После правок КАЖДОГО раунда[^.]{0,40}снова шаг 7/.test(stageFlat);
    const reviewInMeta = stageFlat.includes("stages['autotest-plan'].review");
    if (!noLoop.length && !noTdr.length && notGeneral && revalidates && reviewInMeta)
      ok('create-autotest-plan: цикл ревью тест-дизайна (test-design-reviewer), повторная валидация после раунда, итог в meta.json');
    else
      bad(
        'create-autotest-plan: цикл ревью — ' +
          [
            noLoop.length ? `не подключён _review-loop.md в ${noLoop.join(', ')}` : null,
            noTdr.length ? `не назван test-design-reviewer в ${noTdr.join(', ')}` : null,
            notGeneral ? null : 'в стейдже не сказано, что общий reviewer здесь не участвует',
            revalidates ? null : 'не предписана повторная валидация после правок каждого раунда',
            reviewInMeta ? null : "итог ревью не назван в meta.json → stages['autotest-plan'].review",
          ]
            .filter(Boolean)
            .join('; '),
      );
  }
}

// 2m) qa-autotest-engineer работает на двух этапах подряд, и промпт роли —
// всё, что он о них знает: стейджи субагент не читает никогда. Первый этап
// сменил и имя, и предмет — план строится по СПЕЦИФИКАЦИИ, репозиторий
// автотестов на нём только читается, диффа нет. Промпт, зовущий удалённый
// /create-requirements-auto-test и требующий дифф реализации, отправляет
// агента либо за диффом в закрытую для него кодовую базу, либо писать код
// тестов этапом раньше — в репозиторий, куда на этом этапе запрещена запись.
// Стейдж implement-auto-test — второй конец той же пары: он обязан звать
// артефакт текущим именем, иначе и агент, и ревьюер получат ссылку на файл,
// которого в папке задачи нет.
console.log('qa-autotest-engineer и implement-auto-test — артефакт autotest-plan.md:');
{
  const flatten = (s) => s.replace(/\s+/g, ' ');
  const promptRaw = fs.readFileSync(path.join(root, 'core/prompts/qa-autotest-engineer.md'), 'utf8');
  const stageRaw = fs.readFileSync(path.join(root, 'core/stages/implement-auto-test.md'), 'utf8');
  const runRaw = fs.readFileSync(path.join(root, 'core/stages/run-auto-test.md'), 'utf8');
  const prompt = flatten(promptRaw);
  const stage = flatten(stageRaw);
  const sect = (raw, name) => flatten(raw.split(/^## /m).find((s) => s.startsWith(name)) || '');

  const stale = [
    ['core/prompts/qa-autotest-engineer.md', prompt],
    ['core/stages/implement-auto-test.md', stage],
  ]
    .filter(([, t]) => t.includes('requirements-auto-test'))
    .map(([rel]) => rel);
  const named = prompt.includes('/conveyor:create-autotest-plan') && prompt.includes('/conveyor:implement-auto-test');
  if (!stale.length && named) ok('qa-autotest-engineer: этапы названы актуально, удалённого артефакта нет');
  else
    bad(
      'qa-autotest-engineer: маршрут роли — ' +
        [
          stale.length ? `старое имя requirements-auto-test в ${stale.join(', ')}` : null,
          named ? null : 'промпт не называет оба этапа (/conveyor:create-autotest-plan, /conveyor:implement-auto-test)',
        ]
          .filter(Boolean)
          .join('; '),
    );

  const planSect = sect(promptRaw, 'На этапе /conveyor:create-autotest-plan');
  // Из артефактов задачи на этот этап идёт ТОЛЬКО спецификация. Требуем
  // слово «единственный», а не отсутствие строки «plan.md»: промпт как раз
  // ДОЛЖЕН назвать план разработки, чтобы запретить его, — как он называет
  // дифф и кодовую базу. Проверка на отсутствие упоминания запрещала бы
  // объяснение вместо самого входа.
  const input =
    /specification\.md/.test(planSect) &&
    /единственный артефакт задачи/i.test(planSect) &&
    /ТОЛЬКО ДЛЯ ЧТЕНИЯ/i.test(planSect);
  const noDiff = !/дифф/i.test(planSect) && /кодов\S*[^.]{0,140}не открыва/i.test(planSect);
  const noWrite = /(писать|запис\S*)[^.]{0,60}репозитори\S* автотестов[^.]{0,60}(НЕЛЬЗЯ|запрещ)/i.test(planSect);
  if (planSect && input && noDiff && noWrite)
    ok('qa-autotest-engineer: вход этапа плана — ТОЛЬКО спецификация, автотесты read-only, записи нет');
  else
    bad(
      'qa-autotest-engineer: этап плана — ' +
        (planSect
          ? [
              input
                ? null
                : 'вход не назван точно: specification.md как ЕДИНСТВЕННЫЙ артефакт задачи плюс путь к автотестам ТОЛЬКО ДЛЯ ЧТЕНИЯ',
              noDiff ? null : 'дифф реализации не исключён либо не сказано, что кодовая база не открывается',
              noWrite ? null : 'не запрещена запись в репозиторий автотестов на этом этапе',
            ]
              .filter(Boolean)
              .join('; ')
          : 'нет раздела «На этапе /conveyor:create-autotest-plan»'),
    );

  const byCriteria = /критери\S* приёмки/i.test(planSect) && /не автоматизируется/i.test(planSect);
  // ID кейса и автотеста — идентификатор теста в Jira (@TmsLink), у нового
  // теста плейсхолдер T999-N. Промпт обязан назвать и источник ID, и правило
  // для новых: без второго агент выдаст всем новым тестам ОДИН ID, состав ID
  // схлопнется, и сверка отчёта с планом перестанет ловить потерянный тест.
  const traced =
    /TmsLink/.test(planSect) &&
    /сквозн\S* нумерац/i.test(planSect) &&
    /одинаковым ID[^.]{0,40}ошибка/i.test(planSect) &&
    /REQ-/.test(planSect);
  const reuse = /(переиспольз|фикстур)/i.test(planSect) && /дубл/i.test(planSect);
  if (byCriteria && traced && reuse)
    ok('qa-autotest-engineer: кейсы по критериям приёмки, ID теста (@TmsLink) → REQ-N, без дублей');
  else
    bad(
      'qa-autotest-engineer: правила кейсов — ' +
        [
          byCriteria ? null : 'кейсы не привязаны к критериям приёмки («не автоматизируется» с причиной)',
          traced ? null : 'нет ID теста из @TmsLink (с плейсхолдером T999-N у новых) и трассировки на REQ-N',
          reuse ? null : 'не предписано переиспользовать существующие фикстуры и не дублировать покрытые сценарии',
        ]
          .filter(Boolean)
          .join('; '),
    );

  const pre = /Предусловие:\*\* [^.]{0,40}autotest-plan\.md/.test(stage);
  const agentIn = /qa-autotest-engineer:? вход[^.]{0,80}autotest-plan\.md/i.test(stage);
  const revIn = /reviewer:[^.]{0,120}autotest-plan\.md/i.test(stage);
  const dod = /autotest-plan\.md/.test(sect(stageRaw, 'DoD'));
  if (pre && agentIn && revIn && dod) ok('implement-auto-test: autotest-plan.md в предусловии, входе агента, входе ревьюера и DoD');
  else
    bad(
      'implement-auto-test: имя артефакта — ' +
        [
          pre ? null : 'предусловие не ссылается на autotest-plan.md',
          agentIn ? null : 'во входе qa-autotest-engineer нет autotest-plan.md',
          revIn ? null : 'во входе reviewer нет autotest-plan.md',
          dod ? null : 'DoD не ссылается на autotest-plan.md',
        ]
          .filter(Boolean)
          .join('; '),
    );

  {
    const precond = (raw) => flatten((raw.replace(/\r\n/g, '\n').match(/\*\*Предусловие:\*\*[\s\S]*?(?=\n\n)/) || [''])[0]);
    const gateRe = /stages\['implement-plan'\]\.done/;
    const planRaw = fs.readFileSync(path.join(root, 'core/stages/create-autotest-plan.md'), 'utf8');
    const planSkill = flatten(fs.readFileSync(path.join(root, 'adapters/claude-code/skills/create-autotest-plan/SKILL.md'), 'utf8'));
    const implSkill = flatten(fs.readFileSync(path.join(root, 'adapters/claude-code/skills/implement-auto-test/SKILL.md'), 'utf8'));
    const planPre = precond(planRaw);
    const planNoGate = /specification/.test(planPre) && !/implement-plan/.test(planPre);
    const planSkillNoGate = !/Предусловие — этап implement-plan завершён/.test(planSkill);
    const waitsDev = /implement-auto-test[^.]{0,120}(заверш\w*|после)[^.]{0,20}implement-plan/;
    const planBodyNoWait = !waitsDev.test(flatten(planRaw)) && !waitsDev.test(planSkill);
    const implNoGate = !gateRe.test(precond(stageRaw)) && !gateRe.test(implSkill) && /autotest-plan/.test(precond(stageRaw));
    const runGate = gateRe.test(precond(runRaw)) && /stages\['implement-auto-test'\]\.done/.test(precond(runRaw));
    if (planNoGate && planSkillNoGate && planBodyNoWait && implNoGate && runGate)
      ok('гейт implement-plan — только на run-auto-test; план автотестов и автотесты идут параллельно с разработкой');
    else
      bad(
        'гейт implement-plan — ' +
          [
            planNoGate ? null : 'предусловие create-autotest-plan не «спецификация готова» либо всё ещё требует implement-plan',
            planSkillNoGate ? null : 'SKILL.md create-autotest-plan всё ещё требует implement-plan',
            planBodyNoWait ? null : 'create-autotest-plan (стейдж или SKILL.md) отправляет на implement-auto-test только после implement-plan',
            implNoGate ? null : 'implement-auto-test всё ещё требует implement-plan (или не требует план автотестов)',
            runGate ? null : 'предусловие run-auto-test не требует завершённых implement-plan и implement-auto-test',
          ]
            .filter(Boolean)
            .join('; '),
      );
  }

  // Колонка «Статус» таблицы автотестов — единственная правка плана после его
  // создания, и договорённость о ней держится только текстом. Раздела с
  // чекбокс-шагами больше нет: команда убрала его, а объём работ и прогресс
  // переехали в таблицу. Этап плана обязан оставить колонку пустой (иначе план
  // врёт про прогресс с первого дня), этап реализации — отмечать (иначе список
  // работ мёртвый, и следующий читатель не отличит сделанное от
  // запланированного). Разъехавшийся конец не виден ни валидатору, ни сборке:
  // отметку никто не считает.
  const implSect = sect(promptRaw, 'На этапе /conveyor:implement-auto-test');
  const planLeaves = /Статус/.test(planSect) && /не расставляй/i.test(planSect);
  const promptTicks = /Статус/.test(implSect) && /\[x\]/i.test(implSect) && /autotest-plan\.md/.test(implSect);
  const stageTicks = /Статус/.test(stage) && /\[x\]/i.test(stage) && /autotest-plan\.md/.test(stage);
  if (planLeaves && promptTicks && stageTicks)
    ok('autotest-plan: колонка «Статус» — этап плана оставляет пустой, implement-auto-test отмечает');
  else
    bad(
      'autotest-plan: колонка «Статус» — ' +
        [
          planLeaves ? null : 'в промпте этапа плана не сказано оставить «Статус» нерасставленным',
          promptTicks ? null : 'промпт этапа реализации не предписывает отмечать «Статус» в autotest-plan.md',
          stageTicks ? null : 'стейдж implement-auto-test не предписывает отмечать «Статус» в autotest-plan.md',
        ]
          .filter(Boolean)
          .join('; '),
    );

  // В Jenkins агенту ходить нечем (MCP-инструменты ему не переданы), а curl
  // из Bash обошёл бы и разрешение пользователя, и выбранные им теги. Отчёт о
  // прогоне агент не пишет вовсе: его составляет скилл /run-auto-test по
  // фактам сборки. Тесты агент тоже не запускает — только собирает: этап идёт
  // параллельно с разработкой, и тест, «починенный» под то, что есть на
  // стенде, закрепил бы старое поведение.
  const promptFlat = promptRaw.replace(/\s+/g, ' ');
  const agentNoCi = /(не ход\w+|не запускай\w*)[^.]{0,80}(CI|Jenkins)/i.test(promptFlat);
  const factsFromSkill = /(факт\w*|данны\w*)[^.]{0,160}сборк\w*/i.test(promptFlat) && /скилл/i.test(implSect);
  const agentNoReport = /`report-auto-test\.md` ты НЕ пишешь/.test(implSect);
  const agentNoRun = /БЕЗ ЗАПУСКА ТЕСТОВ/.test(implSect) && /тесты НЕ запускай/.test(implSect) && /НЕ подгоняй/.test(implSect);
  const agentReturns = /расхождени\S* с планом/i.test(implSect) && /(ok|`ok`)[^.]{0,40}failed[^.]{0,40}blocked/.test(implSect);
  if (agentNoCi && factsFromSkill && agentNoReport && agentNoRun && agentReturns)
    ok('qa-autotest-engineer: тесты собирает, но не запускает; отчёт не пишет; в CI не ходит; возвращает сборку и расхождения с планом');
  else
    bad(
      'qa-autotest-engineer: границы этапа реализации — ' +
        [
          agentNoCi ? null : 'не запрещён поход в Jenkins/CI',
          factsFromSkill ? null : 'не сказано, кто получает факты о сборке в CI',
          agentNoReport ? null : 'не сказано, что report-auto-test.md агент НЕ пишет',
          agentNoRun ? null : 'не предписана сборка БЕЗ ЗАПУСКА ТЕСТОВ (и запрет подгонять тест под старое поведение)',
          agentReturns ? null : 'агент не возвращает итог сборки (ok/failed/blocked) и расхождения с планом',
        ]
          .filter(Boolean)
          .join('; '),
    );

  // Порядок сверяем по НОМЕРАМ шагов алгоритма, а не по позиции слова в
  // тексте: «джоба» упоминается и там, где её только называют следующим этапом.
  // На этапе нет ни запуска тестов, ни отчёта: написанное проверяют сборка,
  // ревью и сверка плана с КОДОМ — она стоит после ревью (правки ревью могут
  // и добавить, и убрать тест) и до push (джоба собирает теги из тестов
  // ветки, потерянный тест — это ещё и недостающий тег).
  const stepsOf = (raw) => (raw.split(/^## /m).find((s) => s.startsWith('Алгоритм')) || '').split(/\n(?=\d+\. )/);
  const algoSteps = stepsOf(stageRaw);
  const stepIdx = (re, steps = algoSteps) => steps.findIndex((s) => re.test(s));
  const iBuild = stepIdx(/собирает тестовый код без запуска тестов/i);
  const iReview = stepIdx(/Цикл ревью/i);
  const iCoverage = stepIdx(/Сверка плана с кодом/i);
  // Шаг push узнаём по вопросу пользователю: само слово «push» есть и в шаге
  // сверки («до коммита и push»).
  const iPush = stepIdx(/запушить сейчас/i);
  const foundA = [iBuild, iReview, iCoverage, iPush].every((i) => i !== -1);
  const buildBeforeReview = foundA && iBuild < iReview;
  const coverageAfterReview = foundA && iReview < iCoverage;
  const pushAfterCoverage = foundA && iCoverage < iPush;
  const coverageStep = foundA ? algoSteps[iCoverage] : '';
  const coverageByScript =
    /tms-cases\.mjs" coverage/.test(coverageStep) && /--base/.test(coverageStep) && /unexplained/.test(coverageStep);
  const metaFacts = /`build`/.test(stage) && /`deviations`/.test(stage);
  const algoA = algoSteps.join('\n');
  // Ни отчёта, ни запуска тестов, ни остатков прежней схемы (маркер ожидания).
  const noReportInA =
    !/validate-artifact[^\n]*report-auto-test/.test(algoA) &&
    !/ожидается прогон в CI|ciPending/.test(stageRaw) &&
    /`report-auto-test\.md` на этом этапе НЕ создаётся/.test(flatten(sect(stageRaw, 'DoD')));
  const noRunInA = /НЕ запускаются/.test(stage) && !/Прогон тестов локально|локальн\S* прогон/i.test(stageRaw);
  const noJenkinsInA = !/Запусти сборку|TAGS|autoTestJob|3 минут/.test(algoA);
  const handsOver = /run-auto-test/.test(sect(stageRaw, 'DoD'));
  if (
    foundA &&
    buildBeforeReview &&
    coverageAfterReview &&
    pushAfterCoverage &&
    coverageByScript &&
    metaFacts &&
    noReportInA &&
    noRunInA &&
    noJenkinsInA &&
    handsOver
  )
    ok(
      'implement-auto-test: код и сборка без запуска тестов → ревью → сверка плана с кодом (tms-cases coverage) → push; ' +
        'отчёт не пишет и джобу не запускает, передаёт run-auto-test',
    );
  else
    bad(
      'implement-auto-test: порядок и границы этапа — ' +
        [
          foundA ? null : 'шаги алгоритма не опознаны (сборка без запуска / ревью / сверка плана с кодом / push)',
          buildBeforeReview ? null : 'сборка тестового кода описана после цикла ревью',
          coverageAfterReview ? null : 'сверка плана с кодом идёт раньше цикла ревью',
          pushAfterCoverage ? null : 'push описан раньше сверки плана с кодом',
          coverageByScript ? null : 'сверка не через tms-cases.mjs coverage (--base, разбор unexplained)',
          metaFacts ? null : 'не сказано писать в meta.json `build` и `deviations`',
          noReportInA ? null : 'на этапе остался отчёт (validate-artifact report-auto-test / маркер ожидания) либо DoD не говорит, что отчёт НЕ создаётся',
          noRunInA ? null : 'на этапе остался локальный прогон тестов',
          noJenkinsInA ? null : 'в алгоритме остались запуск джобы / TAGS / autoTestJob / опрос',
          handsOver ? null : 'DoD не называет следующим шагом run-auto-test',
        ]
          .filter(Boolean)
          .join('; '),
    );

  const run = flatten(runRaw);
  const runSteps = stepsOf(runRaw);
  const jStand = stepIdx(/на стенде\?/i, runSteps);
  const jChecks = stepIdx(/Можно ли запускать джобу/i, runSteps);
  const jRun = stepIdx(/Запусти сборку/i, runSteps);
  const jFinal = stepIdx(/Отчёт о прогоне/i, runSteps);
  const foundB = [jStand, jChecks, jRun, jFinal].every((i) => i !== -1);
  const standFirst = foundB && jStand < jChecks && jStand < jRun;
  const pushedChecked =
    foundB && /git-ops\.mjs" pushed/.test(runSteps[jChecks]) && /checkFailed/.test(runSteps[jChecks]) && jChecks < jRun;
  const finalAfterRun = foundB && jRun < jFinal;
  // Отчёт пишет ЭТОТ этап — целиком, скиллом, по шаблону и фактам: строки из
  // плана, расхождения и ревью из meta.json, статусы из сборки. И сверяет его
  // с планом. Маркера ожидания («отчёт написан, сборки не было») больше нет.
  const finalStep = foundB ? runSteps[jFinal] : '';
  const reportWhole =
    /templates\/report-auto-test\.md/.test(finalStep) &&
    /СКИЛЛ, не агент/.test(finalStep) &&
    /deviations/.test(finalStep) &&
    /stages\['implement-auto-test'\]\.review/.test(finalStep) &&
    /нет данных/.test(finalStep);
  const reportChecked =
    /validate-artifact\.mjs"[^\n]*--type report-auto-test --plan/.test(finalStep) && /planMismatch\.missing/.test(finalStep);
  const noPendingMarker = !/ciPending|ожидается прогон в CI/.test(runRaw);
  const runPre = flatten((runRaw.replace(/\r\n/g, '\n').match(/\*\*Предусловие:\*\*[\s\S]*?(?=\n\n)/) || [''])[0]);
  const reportNotRequired = !/report-auto-test\.md/.test(runPre) && /autotest-plan\.md/.test(runPre);
  const askRun = /(разрешени|спроси)\w*[^.]{0,120}(запуск|джоб)/i.test(run);
  const askTags = /тег\w*[^.]{0,160}(друг|отредактир|измен)/i.test(run);
  const poll = /(3 минут|три минут)/i.test(run);
  const refusedStillReports = /(отказ|не запускал)\w*[^.]{0,200}отчёт/i.test(run);
  // Имён MCP-инструментов плагин не хранит: у каждой команды свой сервер
  // Jenkins, и захардкоженное имя означало бы «работает только у автора».
  // Этап подбирает их в сессии — и обязан пережить случай, когда подбирать
  // нечего: без инструмента запуска сборки нет, но этап не падает.
  const picksTools =
    /(подбер|подбир|определ|выбер)\w*[^.]{0,80}инструмент/i.test(run) ||
    /инструмент\w*[^.]{0,120}(подбер|подбир|определ|выбер)/i.test(run);
  const noToolsFallback = /инструмент\w*[^.]{0,80}нет[^.]{0,80}не запуска/i.test(run);
  const rerun = /ПОВТОРНОМ запуске[^.]{0,250}переписывается целиком/i.test(run);
  const noPush = /не пушит/i.test(run);
  if (
    foundB &&
    standFirst &&
    pushedChecked &&
    finalAfterRun &&
    reportWhole &&
    reportChecked &&
    noPendingMarker &&
    reportNotRequired &&
    askRun &&
    askTags &&
    poll &&
    refusedStillReports &&
    picksTools &&
    noToolsFallback &&
    rerun &&
    noPush
  )
    ok(
      'run-auto-test: «функционал на стенде?» → проверка push (git-ops pushed) → разрешение → теги → ' +
        'сборка (опрос раз в 3 минуты) → отчёт о прогоне написан скиллом и сверен с планом (повтор переписывает); ' +
        'отказ не отменяет отчёт',
    );
  else
    bad(
      'run-auto-test: прогон в CI — ' +
        [
          foundB ? null : 'шаги алгоритма не опознаны (стенд / проверки / запуск сборки / отчёт о прогоне)',
          standFirst ? null : 'вопрос «функционал на стенде?» не стоит перед запуском',
          pushedChecked ? null : 'push не проверяется через git-ops pushed (с разбором checkFailed) до запуска',
          finalAfterRun ? null : 'отчёт о прогоне пишется раньше сборки',
          reportWhole
            ? null
            : 'шаг отчёта не называет шаблон, автора (скилл), источники (deviations, review из meta.json) и статус «нет данных»',
          reportChecked ? null : 'отчёт не сверяется с планом (validate-artifact --plan, planMismatch.missing)',
          noPendingMarker ? null : 'в стейдже остался маркер ожидания (ciPending / «ожидается прогон в CI»)',
          reportNotRequired ? null : 'предусловие всё ещё требует report-auto-test.md (или не требует autotest-plan.md)',
          askRun ? null : 'не спрашивается разрешение на запуск джобы',
          askTags ? null : 'пользователю не предлагается изменить теги',
          poll ? null : 'не указан опрос статуса раз в 3 минуты',
          refusedStillReports ? null : 'не сказано, что при отказе причина всё равно идёт в отчёт',
          picksTools ? null : 'этап не подбирает MCP-инструменты сам',
          noToolsFallback ? null : 'не описан случай «подходящих инструментов нет»',
          rerun ? null : 'не описан повторный запуск (отчёт переписывается целиком)',
          noPush ? null : 'не сказано, что этап сам не пушит',
        ]
          .filter(Boolean)
          .join('; '),
    );

  // Теги джобы: список, переданный в Jenkins массивом, терялся, и сборка с
  // несколькими тегами шла БЕЗ тегов. Строку TAGS собирает ci-tags.mjs, этап
  // отдаёт её одной строкой и сверяет с тем, что получил Jenkins.
  const tagsStep = jRun !== -1 ? flatten(runSteps[jRun]) : '';
  const tagsByScript = /ci-tags\.mjs" collect/.test(tagsStep) && /ci-tags\.mjs" value/.test(tagsStep);
  const oneString = /одной строкой/i.test(tagsStep) && /не массив/i.test(tagsStep);
  const paramsVerified = /Сверка параметров/.test(tagsStep) && /получил Jenkins/.test(tagsStep);
  const skill = flatten(fs.readFileSync(path.join(root, 'adapters/claude-code/skills/run-auto-test/SKILL.md'), 'utf8'));
  const skillSays = /ci-tags\.mjs collect/.test(skill) && /ci-tags\.mjs value/.test(skill) && /ОДНОЙ СТРОКОЙ/.test(skill);
  if (tagsByScript && oneString && paramsVerified && skillSays)
    ok('run-auto-test: теги собирает и склеивает ci-tags.mjs, TAGS — одной строкой, параметры сборки сверяются после запуска');
  else
    bad(
      'run-auto-test: теги — ' +
        [
          tagsByScript ? null : 'шаг запуска не зовёт ci-tags.mjs collect и value',
          oneString ? null : 'не сказано, что TAGS уходит одной строкой, не массивом',
          paramsVerified ? null : 'нет сверки TAGS сборки с отправленным значением',
          skillSays ? null : 'скилл Claude Code не повторяет ci-tags collect/value и «ОДНОЙ СТРОКОЙ»',
        ]
          .filter(Boolean)
          .join('; '),
    );
}

// ci-tags.mjs — теги изменённых веткой тестов и строка для TAGS. Гоняем на
// настоящем git: теги читаются из версии ветки, а не из рабочего дерева.
console.log('ci-tags.mjs — теги ветки и строка для TAGS:');
{
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'conveyor-tags-'));
  try {
    const repo = path.join(ws, 'repos', 'autotests');
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    const g = (...args) =>
      execFileSync('git', ['-c', 'user.email=check@conveyor', '-c', 'user.name=check', '-c', 'core.autocrlf=false', ...args], {
        cwd: repo,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    g('init', '-q');
    g('checkout', '-q', '-b', 'main');
    fs.writeFileSync(path.join(repo, 'src', 'Old.java'), 'class Old {\n  @Tag("old") void x() {}\n}\n');
    g('add', '-A');
    g('commit', '-q', '-m', 'init');
    g('checkout', '-q', '-b', 'PROJ-1-autotest');
    fs.writeFileSync(
      path.join(repo, 'src', 'A.java'),
      'class A {\n  @Tag("api")\n  @Tags({@Tag("api_regress"), @Tag(value = "api_nsi")})\n  // @Tag("commented")\n  void a() {}\n}\n',
    );
    fs.writeFileSync(path.join(repo, 'src', 'B.kt'), '@Tags(Tag("api"), Tag("kt"))\nclass B {\n  @Tag(Tags.UI) fun b() {}\n}\n');
    g('add', '-A');
    g('commit', '-q', '-m', 'tests');
    // Рабочее дерево после коммита: тег, которого нет в ветке, в сборку не уйдёт.
    fs.writeFileSync(path.join(repo, 'src', 'A.java'), 'class A {\n  @Tag("uncommitted") void a() {}\n}\n');

    const tags = (args, cwd) => {
      const r = runScriptFull('core/scripts/ci-tags.mjs', args, '', cwd || ws);
      try {
        return { ...JSON.parse(r.stdout), status: r.status };
      } catch {
        return { ok: undefined, status: r.status, raw: r.stdout + r.stderr };
      }
    };
    const collect = tags(['collect', '--path', repo, '--base', 'main', '--head', 'PROJ-1-autotest']);
    if (
      collect.ok === true &&
      (collect.tags || []).join(',') === 'api,api_nsi,api_regress,kt' &&
      collect.value === 'api,api_nsi,api_regress,kt' &&
      (collect.warnings || []).length === 1 &&
      /Tags\.UI/.test(collect.warnings[0]) &&
      !(collect.files || []).includes('src/Old.java')
    )
      ok('ci-tags collect: теги из @Tag/@Tags (и Kotlin) изменённых веткой файлов, версия ветки; не-литерал — warning');
    else bad('ci-tags collect: ' + JSON.stringify(collect));

    const value = tags(['value', '--tags', ' api_regress , api,,api ']);
    const piped = tags(['value', '--tags', 'api api_regress', '--separator', '|']);
    const empty = tags(['value', '--tags', ' , ']);
    if (value.value === 'api,api_regress' && piped.value === 'api|api_regress' && empty.ok === false && empty.status === 1)
      ok('ci-tags value: список в любом виде → одна строка без пробелов и повторов; пустой список — ошибка');
    else bad('ci-tags value: ' + JSON.stringify({ value, piped, empty }));

    // Разделитель джобы — из settings.json (repos.autoTest.tagsSeparator).
    fs.writeFileSync(
      path.join(ws, 'settings.json'),
      JSON.stringify({ taskPrefix: 'PROJ', repos: { autoTest: { link: 'repos/autotests', mainBranch: 'main', tagsSeparator: ' ' } } }),
    );
    const fromSettings = tags(['value', '--tags', 'b,a']);
    const resolved = JSON.parse(runScript('core/scripts/resolve-config.mjs', [ws]));
    fs.writeFileSync(
      path.join(ws, 'settings.json'),
      JSON.stringify({ taskPrefix: 'PROJ', repos: { autoTest: { link: 'repos/autotests', mainBranch: 'main', tagsSeparator: ['|'] } } }),
    );
    const badSep = JSON.parse(runScript('core/scripts/resolve-config.mjs', [ws]));
    if (
      fromSettings.value === 'a b' &&
      resolved.links.autoTest.tagsSeparator === ' ' &&
      badSep.links.autoTest.tagsSeparator === ',' &&
      (badSep.configErrors || []).some((e) => /tagsSeparator/.test(e))
    )
      ok('tagsSeparator: берётся из settings.json (пробел — законное значение), не строка — ошибка формы и `,`');
    else bad('tagsSeparator: ' + JSON.stringify({ fromSettings, resolved: resolved.links.autoTest, badSep: badSep.configErrors }));
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
}

// update-tms стоит МЕЖДУ реализацией автотестов и прогоном, и отчёта к нему
// обычно нет. А у задач, начатых по прежней схеме, отчёт лежит — написанный до
// прогона, с маркером ожидания, который валидатор больше не принимает. Этап,
// валидирующий такой отчёт, останавливался бы на задачах в работе; этап,
// требующий отчёт в предусловии, не запускался бы на новых.
console.log('update-tms — отчёт о прогоне не требуется и не валидируется:');
{
  const rels = ['core/stages/update-tms.md', 'adapters/claude-code/skills/update-tms/SKILL.md'];
  const texts = rels.map((rel) => [rel, fs.readFileSync(path.join(root, rel), 'utf8').replace(/\r\n/g, '\n')]);
  const validates = texts.filter(([, t]) => /--type report-auto-test/.test(t)).map(([rel]) => rel);
  const stageText = texts[0][1];
  const pre = (stageText.match(/\*\*Предусловие:\*\*[\s\S]*?(?=\n\n)/) || [''])[0].replace(/\s+/g, ' ');
  const notRequired = /`specification\.md` и `autotest-plan\.md`/.test(pre) && /он не нужен/.test(pre);
  const saysWhy = /НЕ валидируй/.test(stageText);
  if (!validates.length && notRequired && saysWhy)
    ok('update-tms: отчёт не в предусловии и не валидируется (в том числе отчёт прежней схемы у задач в работе)');
  else
    bad(
      'update-tms: отчёт о прогоне — ' +
        [
          validates.length ? `валидация отчёта осталась в ${validates.join(', ')}` : null,
          notRequired ? null : 'предусловие требует report-auto-test.md',
          saysWhy ? null : 'в стейдже не сказано, что отчёт НЕ валидируется',
        ]
          .filter(Boolean)
          .join('; '),
    );
}

console.log('git-ops pushed — ветка автотестов в origin:');
{
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'conveyor-pushed-'));
  const origin = path.join(tmp, 'origin.git');
  const work = path.join(tmp, 'work');
  const g = (cwd, a) => spawnSync('git', a, { cwd, encoding: 'utf8' });
  const commit = (msg) =>
    g(work, ['-c', 'user.email=check@conveyor.local', '-c', 'user.name=check', '-c', 'commit.gpgsign=false', 'commit', '--quiet', '--allow-empty', '-m', msg]);
  fs.mkdirSync(work);
  g(tmp, ['init', '--quiet', '--bare', origin]);
  g(work, ['init', '--quiet']);
  g(work, ['remote', 'add', 'origin', origin]);
  commit('init');
  g(work, ['checkout', '--quiet', '-b', 'TASK-1-autotests']);
  const pushed = () => JSON.parse(runScript('core/scripts/git-ops.mjs', ['pushed', '--path', work, '--branch', 'TASK-1-autotests']) || '{}');
  const absent = pushed();
  g(work, ['push', '--quiet', 'origin', 'TASK-1-autotests']);
  const same = pushed();
  commit('ahead');
  const ahead = pushed();
  const missing = JSON.parse(runScript('core/scripts/git-ops.mjs', ['pushed', '--path', work, '--branch', 'nope']) || '{}');
  g(work, ['push', '--quiet', 'origin', 'TASK-1-autotests']);
  g(origin, ['branch', '--quiet', '-D', 'TASK-1-autotests']);
  const staleRef = g(work, ['rev-parse', '--verify', '--quiet', 'refs/remotes/origin/TASK-1-autotests']).status === 0;
  const deleted = pushed();
  g(work, ['checkout', '--quiet', '-b', 'TASK-2-autotests']);
  g(work, ['remote', 'set-url', 'origin', path.join(tmp, 'no-such-origin.git')]);
  const broken = JSON.parse(runScript('core/scripts/git-ops.mjs', ['pushed', '--path', work, '--branch', 'TASK-2-autotests']) || '{}');
  const missingBroken = JSON.parse(runScript('core/scripts/git-ops.mjs', ['pushed', '--path', work, '--branch', 'nope']) || '{}');
  if (
    absent.ok === true && absent.pushed === false && absent.checkFailed === false && absent.reason === 'ветки нет в origin' && absent.warnings.length === 0 &&
    same.ok === true && same.pushed === true && same.checkFailed === false && same.ahead === 0 &&
    ahead.ok === true && ahead.pushed === false && ahead.checkFailed === false && ahead.ahead === 1 &&
    missing.ok === false &&
    staleRef && deleted.ok === true && deleted.pushed === false && deleted.checkFailed === false && deleted.reason === 'ветки нет в origin' &&
    broken.ok === true && broken.pushed === false && broken.checkFailed === true && broken.warnings.length === 1 &&
    missingBroken.ok === false && /локальной ветки/.test(missingBroken.error || '')
  )
    ok(
      'git-ops pushed: нет в origin → false без warning; совпадает → true; локальная впереди → false (ahead=1); ' +
        'удалена в origin при живом tracking-ref → false; нет локальной ветки → ошибка до сети; ' +
        'origin недоступен → checkFailed:true, а не «ветки нет»',
    );
  else bad('git-ops pushed: ' + JSON.stringify({ absent, same, ahead, missing, staleRef, deleted, broken, missingBroken }));
  fs.rmSync(tmp, { recursive: true, force: true });
}

// 2n) Стейдж /setup создаёт то, из чего потом читает ВЕСЬ плагин, и выполняет
// его основная сессия без агента. Ролей у него две, и они противоположны по
// правам: первичная инициализация (тимлид, один раз) создаёт структуру, а
// диагностика окружения (каждый разработчик после клонирования фасадного
// репозитория) не создаёт ничего — она чаще на порядок. Проверяем то, чего
// пользователь не может исправить постфактум дешёво: пересозданный поверх
// готового settings.json, `git status`, затянувший чужие рабочие деревья,
// шаблон, набранный по памяти (потерянные ключи всплывают этапом позже), и
// таблицу диагностики, разошедшуюся с фактическим ответом repos-status.mjs.
console.log('Стейдж setup — инициализация и диагностика:');
{
  const raw = fs.readFileSync(path.join(root, 'core/stages/setup.md'), 'utf8');
  const flat = raw.replace(/\s+/g, ' ');
  const section = (name) => raw.split(/^## /m).find((s) => s.startsWith(name)) || '';
  const algo = section('Алгоритм');
  const steps = algo.split(/\n(?=\d+\. )/);
  const stepWith = (marker) => (steps.find((s) => s.includes(marker)) || '').replace(/\s+/g, ' ');

  // Роль разработчика — основная по частоте, и её единственная защита в тексте:
  // при существующем settings.json ничего не создаётся и не переписывается.
  // Пересозданный settings.json — это чужие ссылки и taskPrefix команды,
  // затёртые молча, причём заметит это следующий этап, а не /setup.
  // Роли смотрим в шапке (до «## Алгоритм»): это то, что модель прочитает
  // раньше первого шага, и именно там развилка «создать» / «ничего не трогать».
  const preamble = raw.split(/^## /m)[0].replace(/\s+/g, ' ');
  const roles = /перв\S* инициализаци/i.test(preamble) && /диагностик/i.test(preamble);
  const firstStep = stepWith('settings.json');
  // Запрет обязан стоять в ВЕТКЕ «settings.json есть», а не где-нибудь в шаге:
  // рядом живёт фраза про шаги 4-6 («ничего не пересоздают»), и проверка по
  // всему шагу проходила бы, даже если саму гарантию удалить.
  const existsBranch = (firstStep.match(/-\s*\*\*есть\*\*[\s\S]*?(?=-\s*\*\*|$)/) || [''])[0];
  const keeps =
    /(не трога|не перезапис|не пересозда)/i.test(existsBranch) && /диагностик/i.test(existsBranch);
  if (roles && keeps) ok('stage setup: обе роли названы, готовый settings.json не пересоздаётся — сразу диагностика');
  else
    bad(
      'stage setup: две роли — ' +
        [
          roles ? null : 'в тексте нет обеих ролей (первичная инициализация / диагностика)',
          firstStep ? null : 'нет шага, проверяющего наличие settings.json',
          !firstStep || keeps ? null : 'шаг не запрещает трогать существующий settings.json и не уводит в диагностику',
        ]
          .filter(Boolean)
          .join('; '),
    );

  // Шаблоны — копированием ФАЙЛОВ: набранный по памяти settings.json теряет
  // ключи, добавленные в шаблон (их отсутствие вскроется на другом этапе), а
  // самопроверка состава ключей — единственное, что ловит это на месте.
  // Каталоги ищем в САМОМ шаге создания структуры, а не по всему файлу: тот же
  // список перечислен в DoD, и по всему файлу проверка проходит даже когда шаг
  // каталог больше не создаёт.
  const initStep = stepWith('setup-files.mjs" init');
  const dirs = [`${TASKS_DIR}/FE`, `${TASKS_DIR}/BE`, 'intents/', 'repos/'].filter((d) => !initStep.includes(d));
  const copies = /setup-files\.mjs" init/.test(flat) && /settings\.example\.json/.test(flat) && /env\.example/.test(flat);
  const byHand = /(НЕ набирай|не набирай)[^.]{0,80}памяти/i.test(flat);
  const selfCheck = /setup-files\.mjs" check-keys/.test(flat) && /missing/.test(flat);
  if (!dirs.length && copies && byHand && selfCheck)
    ok('stage setup: структура каталогов создаётся, шаблоны копируются скриптом, состав ключей сверяется');
  else
    bad(
      'stage setup: инициализация — ' +
        [
          dirs.length ? `не названы каталоги: ${dirs.join(', ')}` : null,
          copies ? null : 'шаблоны не копируются через setup-files.mjs init (settings.example.json, env.example)',
          byHand ? null : 'нет запрета набирать шаблон по памяти',
          selfCheck ? null : 'нет самопроверки состава ключей (setup-files.mjs check-keys)',
        ]
          .filter(Boolean)
          .join('; '),
    );

  // `.gitignore` обязан появиться ДО того, как в `repos/` окажутся рабочие
  // копии: иначе первый же `git status` в фасадном репозитории покажет чужие
  // рабочие деревья целиком, а разработчик их закоммитит. `.cache/` — строка
  // версии 1.x: область этапа давно живёт в системном temp, а каталог кэша
  // клонов удалён вместе с клонированием.
  const giStep = algo.indexOf('.gitignore');
  const diagStep = algo.indexOf('repos-status');
  const giText = stepWith('.gitignore');
  // Строки берём из перечисления («нужны строки: …»), а не из всего шага: сам
  // `repos/` шаг называет и в объяснении, зачем .gitignore пишется раньше
  // рабочих копий, — по всему шагу проверка проходит с пустым перечислением.
  const giListed = (giText.match(/строк[а-яё]*[^]{0,120}/i) || [''])[0];
  const giLines = ['`repos/`', '`.env`'].filter((l) => !giListed.includes(l));
  const staleCache = /\.cache\//.test(giText);
  // Порядка шагов мало: роль «диагностика» уходит из шага 1 сразу к номеру,
  // который там назван, и если это номер ПОСЛЕ .gitignore — состав .gitignore
  // не проверяет вообще никто (в validate-config.mjs его нет, а
  // migrate-workspace.mjs дописывает строки только с --apply). Прерванная
  // инициализация и 1.x без миграции остаются с чужими рабочими деревьями в
  // `git status`. Шаг только дописывает недостающее, поэтому обязан выполняться
  // в обеих ролях.
  const stepNum = (s) => Number((s.match(/(?:^|\n)(\d+)\. /) || [, 0])[1]);
  const giNum = stepNum(steps.find((s) => s.includes('.gitignore')) || '');
  const jumpTo = Number((firstStep.match(/шаг[уа] (\d+)/i) || [, 0])[1]);
  const giBothRoles = /обе(их)? рол/i.test(giText);
  if (giStep > -1 && diagStep > giStep && !giLines.length && !staleCache && jumpTo && giNum && jumpTo <= giNum && giBothRoles)
    ok('stage setup: .gitignore (repos/, .env) дописывается в обеих ролях и до диагностики рабочих копий');
  else
    bad(
      'stage setup: .gitignore — ' +
        [
          giStep > -1 ? null : 'нет шага, записывающего .gitignore',
          giStep > -1 && diagStep > giStep ? null : 'шаг .gitignore стоит не раньше диагностики рабочих копий',
          giLines.length ? `в шаге нет строк: ${giLines.join(', ')}` : null,
          staleCache ? 'предписан .cache/ от версии 1.x' : null,
          !jumpTo || !giNum
            ? 'не разобран переход из шага 1 (нет «переходи к шагу N») или номер шага .gitignore'
            : jumpTo <= giNum
              ? null
              : `роль «диагностика» уходит к шагу ${jumpTo} и перепрыгивает .gitignore (шаг ${giNum})`,
          giBothRoles ? null : 'не сказано, что шаг .gitignore выполняется в обеих ролях',
        ]
          .filter(Boolean)
          .join('; '),
    );

  // Диагностика — это repos-status.mjs, и стейдж обязан называть его поля и
  // состояния ТАК ЖЕ, как их отдаёт скрипт: по чужому имени состояния модель
  // ветку не найдёт и покажет пользователю таблицу собственного сочинения.
  // Ожидаемое берём из исходников, чтобы проверка не разошлась с ними: поля —
  // из ответа repos-status.mjs, состояния — из ядра (config.repoState), где
  // лежит единственный критерий пригодности рабочей копии. Ищем состояния там,
  // где они объявлены, иначе перенос логики в ядро оставит стейдж сверяться с
  // пустым списком.
  const rsSrc = fs.readFileSync(path.join(root, 'core/scripts/repos-status.mjs'), 'utf8');
  const cfgSrc = fs.readFileSync(path.join(root, 'core/scripts/lib/config.mjs'), 'utf8');
  // Литерал entry разбираем по запятым ВЕРХНЕГО уровня и берём имя из каждой
  // части. Регексп «имя, за которым идёт , или :» так не умеет: он съедает
  // разделитель и пропускает каждое второе поле, а последнее — у него
  // завершающего разделителя нет — не видит вовсе. Из-за этого список молча
  // обмелел до key, path, state, clean, и `hint`, который стейдж обязан
  // показывать дословно, не спрашивался со стейджа ничем.
  // Число полей зафиксировано отдельно: разбор берёт ожидаемое из самого
  // скрипта, поэтому без ассерта сжатие repos-status.mjs так же незаметно
  // уменьшит и требования к стейджу — вместе с регрессией, которую эта
  // проверка ловит.
  const RS_FIELD_COUNT = 8; // id, description, link, path, state, branch, clean, hint
  const topLevelParts = (src) => {
    const parts = [];
    let depth = 0;
    let quote = null;
    let cur = '';
    for (const ch of src) {
      if (quote) {
        cur += ch;
        if (ch === quote) quote = null;
        continue;
      }
      if (ch === "'" || ch === '"' || ch === '`') quote = ch;
      else if ('([{'.includes(ch)) depth++;
      else if (')]}'.includes(ch)) depth--;
      else if (ch === ',' && depth === 0) {
        parts.push(cur);
        cur = '';
        continue;
      }
      cur += ch;
    }
    parts.push(cur);
    return parts.map((p) => p.trim()).filter(Boolean);
  };
  const entryLiteral = (rsSrc.match(/const entry = \{([^}]*)\}/) || [, ''])[1];
  // Имя поля — начало части: `key` (сокращение) или `key: value`.
  const rsFields = topLevelParts(entryLiteral)
    .map((p) => (p.match(/^([A-Za-z_$][\w$]*)\s*(?::|$)/) || [, ''])[1])
    .filter(Boolean);
  // Только тело repoState: в config.mjs есть и состояния рабочей ОБЛАСТИ
  // (none/stale/corrupt/active) — к таблице /setup они отношения не имеют.
  const repoStateSrc = (cfgSrc.match(/export function repoState\(([\s\S]*?)\n\}/) || [''])[0];
  const rsStates = [...new Set([...repoStateSrc.matchAll(/state: '([a-z-]+)'/g)].map((m) => m[1]))];
  // Смотрим шаг диагностики, а не весь файл: часть состояний разбирается ещё
  // и в «Ошибках», и по всему файлу проверка проходит для таблицы, в которой
  // состояния уже нет.
  const diagText = stepWith('repos-status');
  const noField = rsFields.filter((f) => !diagText.includes('`' + f + '`'));
  const noState = rsStates.filter((s) => !diagText.includes('`' + s + '`'));
  const calls = /repos-status\.mjs/.test(diagText);
  const fieldsParsed = rsFields.length === RS_FIELD_COUNT;
  if (calls && fieldsParsed && rsStates.length && !noField.length && !noState.length)
    ok(
      'stage setup: диагностика — repos-status.mjs, все ' +
        RS_FIELD_COUNT +
        ' полей и состояния названы как в скрипте (' +
        rsStates.join(', ') +
        ')',
    );
  else
    bad(
      'stage setup: диагностика — ' +
        [
          calls ? null : 'не вызывается repos-status.mjs',
          fieldsParsed
            ? null
            : `в литерале entry репозиториев разобрано полей: ${rsFields.length} (${rsFields.join(', ') || '—'}), ожидалось ${RS_FIELD_COUNT}` +
              ' — состав ответа repos-status.mjs изменился, обнови RS_FIELD_COUNT и стейдж',
          rsStates.length ? null : 'состояния repoState не разобраны',
          noField.length ? `не названы поля: ${noField.join(', ')}` : null,
          noState.length ? `не названы состояния: ${noState.join(', ')}` : null,
        ]
          .filter(Boolean)
          .join('; '),
    );

  // Плагин не клонирует — это решение всей версии 2.0. Стейдж, предлагающий
  // `git clone` за пользователя, кладёт чужой репозиторий не туда и не тем
  // способом (ssh-ключи, подмодули, LFS — всё это дело разработчика).
  const clones = /git clone/.test(flat);
  const handover = /клонирует\s+(сам\s+)?разработчик|склонир\S+ (его )?сами|разработчик клонирует/i.test(flat);
  const errs = section('Ошибки').replace(/\s+/g, ' ');
  const namedStates = ['missing', 'link-is-url'].filter((s) => !errs.includes(s));
  if (!clones && handover && !namedStates.length)
    ok('stage setup: плагин не клонирует — рабочую копию разработчик заводит сам');
  else
    bad(
      'stage setup: клонирование — ' +
        [
          clones ? 'в тексте есть git clone' : null,
          handover ? null : 'не сказано, что репозиторий клонирует сам разработчик',
          namedStates.length ? `в «Ошибках» не разобраны состояния: ${namedStates.join(', ')}` : null,
        ]
          .filter(Boolean)
          .join('; '),
    );

  // Миграция 1.x правит ЧУЖОЙ рабочий репозиторий с реальными задачами, и её
  // сухой прогон — режим по умолчанию не случайно: `--apply`, предложенный
  // первым, переписывает settings.json и meta.json всех задач до того, как
  // пользователь увидел план.
  const mig = stepWith('migrate-workspace');
  const dryFirst = /(сначала|сухой|без)[^.]{0,140}--apply/i.test(mig);
  // Распознавание 1.x обязано идти ДО диагностики и отменять её. На старом
  // формате ссылки — это ещё `${VAR}`, поэтому repos-status честно отдаёт
  // `outside`/`link-empty` с подсказкой «заполните ссылку»: человек пойдёт
  // править settings.json руками ровно там, где всё чинит миграция.
  // Проверено вживую на репозитории 1.x — четыре строки ложных советов.
  const migStep = algo.indexOf('migrate-workspace');
  const migBeforeDiag = migStep > -1 && diagStep > migStep;
  const skipsDiag = /(не выполняй|НЕ показывай|таблиц[уы] .{0,20}НЕТ|таблицы .{0,30}нет)/i.test(mig);
  if (migBeforeDiag && skipsDiag)
    ok('stage setup: репозиторий 1.x распознаётся до диагностики, и таблица рабочих копий не показывается');
  else
    bad(
      'stage setup: порядок 1.x — ' +
        [
          migBeforeDiag ? null : 'шаг с миграцией стоит не раньше диагностики рабочих копий',
          skipsDiag ? null : 'не сказано, что на 1.x диагностика пропускается и таблица не показывается',
        ]
          .filter(Boolean)
          .join('; '),
    );
  const next = /\/conveyor:intent/.test(section('Вывод').replace(/\s+/g, ' '));
  // Коммит должен быть ПРЕДПИСАН шагом: названный только во вступлении, он
  // остаётся описанием роли, а не действием — и settings.json не доедет до
  // остальной команды.
  const commits = /(закоммит|коммит)[^.]{0,120}settings\.json|settings\.json[^.]{0,120}(закоммит|коммит)/i.test(
    algo.replace(/\s+/g, ' '),
  );
  if (mig && dryFirst && next && commits)
    ok('stage setup: миграция 1.x предлагается сухим прогоном, settings.json коммитится, следующий шаг — /conveyor:intent');
  else
    bad(
      'stage setup: хвост этапа — ' +
        [
          mig ? null : 'нет шага с migrate-workspace.mjs',
          !mig || dryFirst ? null : 'миграция предложена сразу с --apply',
          commits ? null : 'не сказано, что settings.json коммитится',
          next ? null : 'в «Выводе» не назван следующий шаг /conveyor:intent',
        ]
          .filter(Boolean)
          .join('; '),
    );
}

// 2o) _common.md модель читает на КАЖДОМ этапе, и таблица рабочих областей —
// единственное место, откуда она узнаёт, куда этапу можно писать. Строка
// удалённого этапа хуже отсутствующей: своей строки модель не находит и берёт
// ближайшую — то есть считает, что вправе править чужой репозиторий там, где
// scope.mjs этого права не даёт, и упирается в guard посреди этапа. Состав
// строк и колонку «пишет» сверяем со stageWriteRepoKeys, а не с текстом плана.
console.log('_common.md — таблица рабочих областей против stageWriteRepoKeys:');
{
  const commonRaw = fs.readFileSync(path.join(root, 'core/stages/_common.md'), 'utf8');
  const csect = (name) => commonRaw.split(/^## /m).find((s) => s.startsWith(name)) || '';
  const scopeSect = csect('Рабочая область этапа');
  const rows = scopeSect
    .split('\n')
    .filter((l) => l.trim().startsWith('|'))
    .map((l) =>
      l
        .trim()
        .replace(/^\||\|$/g, '')
        .split('|')
        .map((c) => c.trim()),
    )
    .filter((c) => c.length >= 3 && !/^-+$/.test(c[0]) && c[0] !== 'Этап');

  // Область ставят все этапы, кроме служебных setup/task-status: у них нет ни
  // типа задачи, ни рабочих копий.
  const scopedStages = STAGE_NAMES.filter((s) => s !== 'setup' && s !== 'task-status');
  const rowStage = (cell) => (cell.match(/[a-z][a-z-]+/) || [''])[0];
  const listed = rows.map((c) => rowStage(c[0]));
  const unknown = [...new Set(listed.filter((s) => !STAGE_NAMES.includes(s)))];
  const absent = scopedStages.filter((s) => !listed.includes(s));
  if (!unknown.length && !absent.length && rows.length)
    ok('_common.md: в таблице ровно этапы конвейера, у которых есть рабочая область');
  else
    bad(
      '_common.md: состав таблицы рабочих областей — ' +
        [
          rows.length ? null : 'таблица не найдена',
          unknown.length ? `несуществующие этапы: ${unknown.join(', ')}` : null,
          absent.length ? `нет строки для: ${absent.join(', ')}` : null,
        ]
          .filter(Boolean)
          .join('; '),
    );

  // Строка intent появилась в таблице вместе с самим этапом, а образец вызова
  // над таблицей остался с `--type <FE|BE>`: у этапов из STAGES_WITHOUT_TASK_TYPE
  // тип не просто лишний — scope.mjs его ОТВЕРГАЕТ, и область не встанет вовсе.
  const noTypeStage = STAGES_WITHOUT_TASK_TYPE.filter(
    (s) => !new RegExp(`--stage ${s}\\b(?![^\`]*--type)`).test(scopeSect.replace(/\s+/g, ' ')),
  );
  if (!noTypeStage.length)
    ok('_common.md: у этапов без типа задачи показан вызов scope.mjs без --type');
  else
    bad(
      '_common.md: вызов scope.mjs для этапов без типа задачи не показан — ' +
        `${noTypeStage.join(', ')} (scope.mjs отвергает --type у этих этапов)`,
    );

  // Колонка «пишет» = stageWriteRepoKeys. Единственное расхождение с кодом
  // законно и названо в самой таблице: фаза B create-specification снимает
  // право записи вызовом `--write none`, хотя у этапа оно есть.
  const wrong = [];
  for (const c of rows) {
    const stage = rowStage(c[0]);
    if (!STAGE_NAMES.includes(stage)) continue;
    const phaseB = /фаза\s*B/i.test(c[0]);
    const declared = !/^—/.test(c[2]) && !/только артефакт/i.test(c[2]);
    const actual = stageWriteRepoKeys(stage, 'FE').length > 0 && !phaseB;
    if (declared !== actual)
      wrong.push(`${c[0]}: таблица говорит «${c[2]}», stageWriteRepoKeys — ${actual ? 'запись в репозиторий' : 'только артефакты'}`);
  }
  const writeNone = /--write\s+none/.test(scopeSect);
  if (!wrong.length && writeNone)
    ok('_common.md: право записи в колонке «пишет» совпадает с ядром, у фазы B назван --write none');
  else
    bad(
      '_common.md: права записи в таблице — ' +
        [wrong.join('; ') || null, writeNone ? null : 'не сказано, что фаза B снимает запись через --write none']
          .filter(Boolean)
          .join('; '),
    );

  // Папки, которые guard пускает на запись при активном этапе, перечислены в
  // ARTIFACT_DIRS. Правило, называющее только папку задач, отправляет intent.md в
  // отказ guard'а, а обещанный `.cache/` — в отказ гарантированно: этой папки
  // в разрешённых больше нет вовсе.
  const rules = scopeSect.replace(/\s+/g, ' ');
  const missingDirs = ARTIFACT_DIRS.filter((d) => !new RegExp(`${d}/`).test(rules));
  const cacheAllowed = /\.cache\//.test(rules);
  if (!missingDirs.length && !cacheAllowed)
    ok(`_common.md: правило артефактов называет обе папки (${ARTIFACT_DIRS.map((d) => d + '/').join(', ')}) и не обещает .cache/`);
  else
    bad(
      '_common.md: правило про папки артефактов — ' +
        [
          missingDirs.length ? `не названы: ${missingDirs.map((d) => d + '/').join(', ')}` : null,
          cacheAllowed ? '.cache/ назван разрешённым к записи, хотя guard его не пускает' : null,
        ]
          .filter(Boolean)
          .join('; '),
    );

  // Артефакты конвейера = шаблоны в core/templates. Промахнувшийся перечень
  // велит модели вставить в промпт агента шаблон по несуществующему пути, а в
  // «Быстром режиме» — вызвать валидатор с типом, который тот не знает
  // (`неизвестный тип`), и валидация артефакта просто не выполнится.
  const artifacts = fs
    .readdirSync(path.join(root, 'core/templates'))
    .filter((f) => f.endsWith('.md'))
    .sort();
  const tplRule = (commonRaw.split(/\n\n/).find((p) => /Шаблон артефакта/.test(p)) || '').replace(/\s+/g, ' ');
  const tplMiss = artifacts.filter((a) => !tplRule.includes(a));
  const tplExtra = ['feature.md', 'requirements-auto-test.md'].filter((a) => tplRule.includes(a));
  if (tplRule && !tplMiss.length && !tplExtra.length)
    ok('_common.md: «шаблон текстом» перечисляет ровно артефакты из core/templates');
  else
    bad(
      '_common.md: перечень артефактов в правиле «шаблон текстом» — ' +
        [
          tplRule ? null : 'правило не найдено',
          tplMiss.length ? `нет: ${tplMiss.join(', ')}` : null,
          tplExtra.length ? `удалённые: ${tplExtra.join(', ')}` : null,
        ]
          .filter(Boolean)
          .join('; '),
    );

  const bogus = JSON.parse(runScript('core/scripts/validate-artifact.mjs', ['--file', 'x', '--type', '__нет__']));
  const validTypes = ((String(bogus.problems && bogus.problems[0]).match(/Допустимые:\s*(.+)$/) || [])[1] || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const fastRule = (csect('Быстрый режим').match(/--type\s*<[^>]*>/) || [''])[0];
  const typeMiss = validTypes.filter((t) => !new RegExp(`\\b${t}\\b`).test(fastRule));
  const typeExtra = ((fastRule.match(/<(.*)>/) || ['', ''])[1] || '')
    .split('|')
    .map((s) => s.trim())
    .filter((t) => t && !validTypes.includes(t));
  if (validTypes.length && !typeMiss.length && !typeExtra.length)
    ok('_common.md: типы валидатора в «Быстром режиме» совпадают с validate-artifact.mjs');
  else
    bad(
      '_common.md: типы валидатора в «Быстром режиме» — ' +
        [
          validTypes.length ? null : 'список допустимых типов не разобран из validate-artifact.mjs',
          typeMiss.length ? `не названы: ${typeMiss.join(', ')}` : null,
          typeExtra.length ? `неизвестные валидатору: ${typeExtra.join(', ')}` : null,
        ]
          .filter(Boolean)
          .join('; '),
    );
}

// 2p) _review-loop.md — единственное описание цикла ревью, и оба его конца
// сместились: производит содержимое теперь фаза A create-specification, а итог
// ревью по домену systems-analysis ложится в specification.md. Перечень,
// зовущий /create-feature, оставляет цикл без входа на реально производящем
// этапе; названный feature.md — без места для раздела «Ревью».
console.log('_review-loop.md — производящие этапы и место итога:');
{
  const rl = fs.readFileSync(path.join(root, 'core/stages/_review-loop.md'), 'utf8');
  const flat = rl.replace(/\s+/g, ' ');
  // Производящие этапы — ровно те, что ссылаются на цикл (проверено в 2b).
  const producing = ['create-specification', 'implement-plan', 'create-autotest-plan', 'implement-auto-test'];
  const head = rl.split(/^## /m)[0].replace(/\s+/g, ' ');
  const notNamed = producing.filter((s) => !head.includes(s));
  const staleStage = /create-feature/.test(flat);
  // У create-autotest-plan ревьюер свой — test-design-reviewer; без этой
  // оговорки в шапке цикла модель позовёт общий reviewer с доменом autotests,
  // а тот ждёт дифф кода, которого у плана нет.
  const tdrNamed = /create-autotest-plan[^.]{0,200}test-design-reviewer/.test(head);
  if (!tdrNamed) notNamed.push('ревьюер create-autotest-plan — test-design-reviewer');
  if (!notNamed.length && !staleStage)
    ok('_review-loop.md: перечень производящих этапов — фаза A спецификации, реализация, план автотестов (test-design-reviewer), автотесты');
  else
    bad(
      '_review-loop.md: перечень производящих этапов — ' +
        [
          notNamed.length ? `не назван: ${notNamed.join(', ')}` : null,
          staleStage ? 'остался удалённый /create-feature' : null,
        ]
          .filter(Boolean)
          .join('; '),
    );

  const outcome = (rl.split(/^## /m).find((s) => s.startsWith('Запись итога')) || '').replace(/\s+/g, ' ');
  const namesSpec = /specification\.md/.test(outcome) && !/feature\.md/.test(outcome);
  // Три списка держат итог ревью между фазами: раздел «Ревью» в specification.md
  // заполняет фаза B, которая после обрыва идёт ОТДЕЛЬНОЙ сессией и контекста
  // фазы A не видит. Схлопнутый до одного счётчика объект — потерянный итог.
  const lists = ['fixed', 'rebutted', 'unresolved'].filter((k) => !outcome.includes(k));
  if (namesSpec && !lists.length)
    ok('_review-loop.md: итог домена анализа пишется в specification.md, в meta.json — три списка');
  else
    bad(
      '_review-loop.md: запись итога — ' +
        [
          namesSpec ? null : 'артефакт итога назван не specification.md (или остался feature.md)',
          lists.length ? `в meta.json нет списков: ${lists.join(', ')}` : null,
        ]
          .filter(Boolean)
          .join('; '),
    );

  const pair = (rl.split(/^## /m).find((s) => /FE-BE пара/.test(s)) || '').replace(/\s+/g, ' ');
  if (pair && /create-specification/.test(pair) && !/feature\.md/.test(pair))
    ok('_review-loop.md: FE-BE пара описана через create-specification');
  else bad('_review-loop.md: раздел «FE-BE пара» — ' + (pair ? `остался про удалённый этап: «${pair.slice(0, 90)}…»` : 'не найден'));
}

// 2q) reviewer — субагент: перечень доменов в промпте и карточке агента это
// всё, что он знает о своём месте в конвейере. Названный удалённый этап или
// артефакт, которого никто не производит, он не может ни открыть, ни сверить:
// вместо ревью получится ревью «по памяти о конвейере 1.x».
console.log('reviewer — домены и артефакты по фактическим этапам:');
{
  const files = ['core/prompts/reviewer.md', 'adapters/claude-code/agents/reviewer.md'];
  const stale = [];
  for (const rel of files) {
    const txt = fs.readFileSync(path.join(root, rel), 'utf8').replace(/\s+/g, ' ');
    for (const token of ['create-feature', 'feature.md', 'requirements-auto-test'])
      if (txt.includes(token)) stale.push(`${rel}: ${token}`);
  }
  const prompt = fs.readFileSync(path.join(root, 'core/prompts/reviewer.md'), 'utf8').replace(/\s+/g, ' ');
  const card = fs.readFileSync(path.join(root, 'adapters/claude-code/agents/reviewer.md'), 'utf8').replace(/\s+/g, ' ');
  const domainsNamed = ['systems-analysis', 'frontend', 'backend', 'autotests'].filter((d) => !prompt.includes(d));
  const specStage = /create-specification/.test(prompt) && /create-specification/.test(card);
  const testsSot = /autotest-plan\.md/.test(prompt);
  if (!stale.length && !domainsNamed.length && specStage && testsSot)
    ok('reviewer: домены названы через актуальные этапы, источник истины автотестов — autotest-plan.md');
  else
    bad(
      'reviewer: описание доменов — ' +
        [
          stale.length ? `удалённые имена: ${stale.join('; ')}` : null,
          domainsNamed.length ? `в промпте нет доменов: ${domainsNamed.join(', ')}` : null,
          specStage ? null : 'этап домена systems-analysis назван не create-specification (промпт и/или карточка)',
          testsSot ? null : 'source-of-truth для автотестов — не autotest-plan.md',
        ]
          .filter(Boolean)
          .join('; '),
    );
}

// 2q-bis) test-design-reviewer — отдельный ревьюер ОДНОГО этапа,
// /conveyor:create-autotest-plan. Его имя в другом стейдже или скилле — это
// ревьюер тест-дизайна там, где ревьюить нужно код (implement-auto-test) или
// анализ; его проверки в общем reviewer — тот же сдвиг с другого конца.
// Агент только читает: правки плана вносит qa-autotest-engineer, иначе
// ревьюер «чинит» план сам, а спор и эскалация пользователю теряют смысл.
console.log('test-design-reviewer — ревьюер тест-дизайна только для create-autotest-plan:');
{
  const allowed = new Set([
    'core/prompts/test-design-reviewer.md',
    'core/prompts/qa-autotest-engineer.md',
    'core/stages/create-autotest-plan.md',
    'core/stages/_review-loop.md',
    'adapters/claude-code/agents/test-design-reviewer.md',
    'adapters/claude-code/skills/create-autotest-plan/SKILL.md',
    'adapters/gigacode/agents/test-design-reviewer.md',
    'adapters/gigacode/skills/create-autotest-plan/SKILL.md',
    'adapters/gigacode/commands/conveyor/create-autotest-plan.md',
  ]);
  const strays = [];
  const walk = (dir) => {
    for (const e of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
      const rel = `${dir}/${e.name}`;
      if (e.isDirectory()) walk(rel);
      else if (/\.(md|json|mjs)$/.test(e.name) && !allowed.has(rel)) {
        if (fs.readFileSync(path.join(root, rel), 'utf8').includes('test-design-reviewer')) strays.push(rel);
      }
    }
  };
  walk('core');
  walk('adapters');

  const prompt = fs.readFileSync(path.join(root, 'core/prompts/test-design-reviewer.md'), 'utf8').replace(/\s+/g, ' ');
  const checks = [
    ['дубли', /\*\*Дубли\*\*/],
    ['пересказ требования', /\*\*Пересказ требования/],
    ['классы эквивалентности и границы', /классы эквивалентности[^.]{0,80}граничные значения/],
    ['оптимизация набора', /\*\*Оптимизация набора\*\*/],
    ['регресс по @TmsLink', /\*\*Регресс\*\*[^]{0,400}@TmsLink/],
  ]
    .filter(([, re]) => !re.test(prompt))
    .map(([name]) => name);
  const onlyStage = /ОДИН этап[^.]{0,80}create-autotest-plan/.test(prompt);
  const noCode = /НЕ открываешь/.test(prompt) && /plan\.md/.test(prompt);

  const card = fs.readFileSync(path.join(root, 'adapters/claude-code/agents/test-design-reviewer.md'), 'utf8');
  const tools = ((card.match(/^tools:\s*(.+)$/m) || ['', ''])[1] || '').split(/\s*,\s*/);
  const writeTools = tools.filter((x) => ['Edit', 'Write', 'Bash', 'NotebookEdit'].includes(x.trim()));

  const general = ['core/prompts/reviewer.md', 'adapters/claude-code/agents/reviewer.md', 'adapters/gigacode/agents/reviewer.md']
    .filter((rel) => /create-autotest-plan|тест-дизайн/.test(fs.readFileSync(path.join(root, rel), 'utf8')));

  if (!strays.length && !checks.length && onlyStage && noCode && !writeTools.length && tools.includes('Read') && !general.length)
    ok('test-design-reviewer: зовёт только create-autotest-plan, пять проверок в промпте, только чтение; общий reviewer план не ревьюит');
  else
    bad(
      'test-design-reviewer — ' +
        [
          strays.length ? `назван вне своего этапа: ${strays.join(', ')}` : null,
          checks.length ? `в промпте нет проверок: ${checks.join(', ')}` : null,
          onlyStage ? null : 'промпт не говорит, что агент — ОДНОГО этапа create-autotest-plan',
          noCode ? null : 'промпт не запрещает открывать кодовые базы и plan.md',
          writeTools.length ? `в карточке Claude Code инструменты записи: ${writeTools.join(', ')}` : null,
          tools.includes('Read') ? null : 'в карточке Claude Code нет Read',
          general.length ? `общий reviewer взял на себя план автотестов: ${general.join(', ')}` : null,
        ]
          .filter(Boolean)
          .join('; '),
    );
}

// 2r) «Следующий шаг» — единственная навигация по конвейеру: пользователь
// набирает то, что назвал предыдущий этап. Имя удалённого этапа здесь — тупик
// (команды нет), а имя не-соседа тихо пропускает этап. Порядок берём из
// STAGE_NAMES, чтобы проверка не разошлась с ядром.
console.log('Следующий шаг этапов — по порядку STAGE_NAMES:');
{
  const chain = STAGE_NAMES.filter((s) => s !== 'task-status');
  const wrong = [];
  const seen = new Set();
  for (let i = 0; i < chain.length - 1; i++) {
    const stage = chain[i];
    const successor = chain[i + 1];
    for (const rel of [`core/stages/${stage}.md`, `adapters/claude-code/skills/${stage}/SKILL.md`]) {
      const p = path.join(root, rel);
      if (!fs.existsSync(p)) continue;
      const txt = fs.readFileSync(p, 'utf8').replace(/\s+/g, ' ');
      for (const m of txt.matchAll(/ледующий шаг[^.]{0,120}/g)) {
        const named = (m[0].match(/\/(?:conveyor:)?([a-z][a-z-]+)/) || [])[1];
        if (!named) continue;
        seen.add(stage);
        if (named !== successor) wrong.push(`${rel}: «${named}» вместо «${successor}»`);
      }
    }
  }
  // implement-plan — тот самый разрыв: без явного требования проверка
  // молчала бы, просто не найдя предложения про следующий шаг.
  const silent = ['implement-plan'].filter((s) => !seen.has(s));
  if (!wrong.length && !silent.length)
    ok('следующий шаг каждого этапа — его сосед по STAGE_NAMES');
  else
    bad(
      'следующий шаг этапа — ' +
        [wrong.join('; ') || null, silent.length ? `не назван вовсе у: ${silent.join(', ')}` : null]
          .filter(Boolean)
          .join('; '),
    );
}

// Границы markdown-раздела: от заголовка до следующего заголовка того же или
// более высокого уровня. Нужны двум проверкам ниже — 2s исключает из зачистки
// раздел README про миграцию, 2s2 читает разделы README по отдельности (факт,
// уехавший в соседний раздел, читателю не помогает).
function mdSectionRange(lines, heading) {
  const start = lines.findIndex((l) => l.trim().startsWith(heading));
  if (start < 0) return null;
  const level = (lines[start].match(/^#+/) || ['#'])[0].length;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    const m = lines[i].match(/^(#+)\s/);
    if (m && m[1].length <= level) {
      end = i;
      break;
    }
  }
  return { start, end };
}

function mdSection(text, heading) {
  const lines = text.split(/\r?\n/);
  const range = mdSectionRange(lines, heading);
  return range ? lines.slice(range.start, range.end).join('\n') : null;
}

// 2s) Сквозная зачистка: имена удалённых этапов, артефактов и полей конфигурации
// живут ещё и в шапках скриптов и в «кратко» скиллов — тех текстах, которые
// модель читает раньше стейджа. Один общий проход по репозиторию дешевле
// точечных проверок и ловит возврат старого имени в любом новом файле.
console.log('Сквозная зачистка удалённых имён:');
{
  // Файлы, где старые имена ЗАКОННЫ: миграция 1.x переименовывает старое (и
  // потому обязана его называть), а check.mjs это переименование проверяет.
  const allowed = new Set(['core/scripts/migrate-workspace.mjs', 'scripts/check.mjs']);
  // README.md документирует ту же миграцию — и обязан назвать, ЧТО именно
  // переименовано (иначе человек не узнает свой репозиторий 1.x). Поэтому
  // законен не файл целиком, а ровно один его раздел: остальной README
  // проверяется наравне со всеми, и возврат старого имени в шапку или в
  // таблицу команд гейт поймает.
  // Разделы, которые ОБЯЗАНЫ называть удалённые имена: README объясняет
  // миграцию, а setup.md по этим именам и распознаёт немигрированный
  // репозиторий — распознавать «ключ, которого нет» иносказательно нельзя.
  const legacySection = {
    'README.md': '## Обновление с 1.x',
    'core/stages/setup.md': '## Признаки версии 1.x',
  };
  // `.cache/repos` в список не входит: каталог 1.x упоминается законно —
  // setup.md его ищет как признак старого репозитория, scope.mjs и
  // validate-config.mjs подчищают. Проверяются имена, которых больше НЕТ.
  // Помимо удалённых имён этапов и полей конфигурации ловим два класса,
  // которые пережили всю миграцию именно потому, что их никто не искал:
  // выдуманные ключи настроек (linkFrontendCodeBase — такого ключа нет ни в
  // 1.x, ни в 2.0, а стейдж посылал модель его читать) и ссылки на номера
  // разделов спецификации, которой не существует («см. 4.3», «таблица 4.4»).
  // Модель по такому указателю уходит гадать.
  const gone =
    /create-feature|create-requirements-auto-test|requirements-auto-test|missingVars|repoCache|CONVEYOR_REPO_CACHE|repoCacheEnabled|link(Frontend|Backend|SystemsAnalysis|AutoTest)CodeBase|(?:спец\.|см\.|таблица)\s*\d+\.\d+|§\s*\d+\.\d+/;
  const hits = [];
  // Список файлов берём из git, а не обходом каталога. Рядом с исходниками
  // .gitignore разрешает временные workspace `ws*/`, и они по назначению
  // содержат фикстуры 1.x: обход красил гейт по файлам, которых в репозитории
  // нет. `--cached --others --exclude-standard` = отслеживаемые ПЛЮС ещё не
  // добавленные в индекс, минус игнорируемые: `ws*/` остаётся за бортом, а
  // только что созданный файл проверяется сразу — до `git add`, то есть в тот
  // самый момент, когда гейт и прогоняют. Без git (распакованный архив)
  // остаётся обход, но `ws*` пропускается наравне с node_modules.
  const skipTop = ['node_modules', '.git', 'dist', 'docs'];
  const listed = spawnSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], {
    cwd: root,
    encoding: 'utf8',
  });
  const files = [];
  if (listed.status === 0 && listed.stdout) {
    const seen = new Set();
    for (const rel of listed.stdout.split('\0')) {
      if (!rel || seen.has(rel) || skipTop.includes(rel.split('/')[0])) continue;
      seen.add(rel);
      files.push(rel);
    }
  } else {
    (function walk(dir) {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        if (skipTop.includes(e.name) || (e.isDirectory() && /^ws/.test(e.name))) continue;
        const abs = path.join(dir, e.name);
        if (e.isDirectory()) walk(abs);
        else files.push(path.relative(root, abs).split(path.sep).join('/'));
      }
    })(root);
  }
  for (const rel of files) {
    if (!/\.(md|mjs|json)$/.test(rel) || allowed.has(rel)) continue;
    const abs = path.join(root, rel);
    // Файл может числиться в индексе, но быть удалён из рабочего дерева.
    if (!fs.existsSync(abs)) continue;
    const lines = fs.readFileSync(abs, 'utf8').split(/\r?\n/);
    const legacy = legacySection[rel] ? mdSectionRange(lines, legacySection[rel]) : null;
    lines.forEach((line, i) => {
      if (legacy && i >= legacy.start && i < legacy.end) return;
      const m = line.match(gone);
      if (m) hits.push(`${rel}:${i + 1} (${m[0]})`);
    });
  }
  if (!hits.length) ok('удалённых имён этапов, артефактов и полей конфигурации в репозитории нет');
  else bad('остатки старых имён — ' + hits.join('; '));
}

// 2s1) Состав собранного дистрибутива. Ставится и запускается у человека НЕ
// репозиторий, а dist/: удалённый этап, оставшийся в сборке, — это скилл,
// который платформа покажет и выполнит, сколько бы его ни вычистили из
// исходников. Проверять каталог dist/ как он есть нельзя: он в .gitignore и
// остаётся от прошлых прогонов — набор стал бы зависеть от того, кто и когда
// запускал build. Поэтому собираем СВЕЖИЙ дистрибутив во временный каталог
// тем же scripts/build.mjs (проверять копию его логики бессмысленно — расходиться
// будут именно они) и смотрим в получившееся дерево.
console.log('Собранный дистрибутив:');
{
  const outRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'conveyor-dist-'));
  try {
    const b = spawnSync('node', [path.join(root, 'scripts/build.mjs'), '--out', outRoot], { encoding: 'utf8' });
    const targets = ['claude-code', 'gigacode'];
    const built = b.status === 0 && targets.every((t) => fs.existsSync(path.join(outRoot, t)));
    if (built) ok('build.mjs --out: собраны ' + targets.join(' и '));
    else
      bad(
        'build.mjs --out: сборка не удалась — ' +
          JSON.stringify({ status: b.status, err: String(b.stderr || '').slice(0, 200), out: String(b.stdout || '').slice(0, 200) }),
      );

    // Форму «--out=<путь>» когда-то не разбирали: сборка молча уходила в dist/,
    // а человек получал код 0 и был уверен, что собрал в указанный каталог.
    const eqRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'conveyor-dist-eq-'));
    const eqTarget = path.join(eqRoot, 'out');
    const bEq = spawnSync('node', [path.join(root, 'scripts/build.mjs'), '--out=' + eqTarget], { encoding: 'utf8' });
    if (bEq.status === 0 && targets.every((t) => fs.existsSync(path.join(eqTarget, t))))
      ok('build.mjs: форма --out=<путь> собирает в указанный каталог');
    else bad('build.mjs: --out=<путь> не собрал в указанный каталог (status ' + bEq.status + ')');

    // Непустой чужой каталог сборка затирает целиком, поэтому опечатка вида
    // «--out .» стоила бы всего, что в нём лежит: такой каталог отвергаем.
    const guarded = path.join(eqRoot, 'precious');
    fs.mkdirSync(guarded);
    fs.writeFileSync(path.join(guarded, 'data.txt'), 'важное');
    const bGuard = spawnSync('node', [path.join(root, 'scripts/build.mjs'), '--out', guarded], { encoding: 'utf8' });
    if (bGuard.status !== 0 && fs.existsSync(path.join(guarded, 'data.txt')))
      ok('build.mjs: непустой чужой каталог не затирается');
    else bad('build.mjs: непустой каталог затёрт сборкой (status ' + bGuard.status + ')');
    fs.rmSync(eqRoot, { recursive: true, force: true });

    if (built) {
      const listFiles = (dir) => {
        const acc = [];
        (function walk(d, prefix) {
          for (const e of fs.readdirSync(d, { withFileTypes: true })) {
            const rel = prefix ? `${prefix}/${e.name}` : e.name;
            if (e.isDirectory()) walk(path.join(d, e.name), rel);
            else acc.push(rel);
          }
        })(dir, '');
        return acc.sort();
      };

      // Удалённые этапы: и как каталог/файл адаптера, и внутри вложенной core/
      // каждого дистрибутива.
      const goneCore = [
        'core/stages/create-feature.md',
        'core/stages/create-requirements-auto-test.md',
        'core/templates/feature.md',
        'core/templates/requirements-auto-test.md',
      ];
      const gone = [
        'claude-code/skills/create-feature',
        'claude-code/skills/create-requirements-auto-test',
        'gigacode/commands/conveyor/create-feature.md',
        'gigacode/commands/conveyor/create-requirements-auto-test.md',
        ...targets.flatMap((t) => goneCore.map((p) => `${t}/${p}`)),
      ];
      const left = gone.filter((p) => fs.existsSync(path.join(outRoot, ...p.split('/'))));
      if (!left.length) ok('в сборке нет удалённых этапов и шаблонов (' + gone.length + ' путей проверено)');
      else bad('в сборке остались удалённые файлы: ' + left.join(', '));

      // Новое ядра 2.0 обязано доехать до сборки: без этого установка выглядит
      // успешной, а этапа intent у человека нет.
      const needCore = [
        'core/templates/intent.md',
        'core/templates/autotest-plan.md',
        'core/scripts/repos-status.mjs',
        'core/scripts/migrate-workspace.mjs',
      ];
      const need = [
        'claude-code/.claude-plugin/plugin.json',
        'claude-code/hooks/hooks.json',
        'claude-code/skills/intent/SKILL.md',
        'claude-code/skills/create-autotest-plan/SKILL.md',
        'claude-code/agents/business-analyst.md',
        'gigacode/gigacode-extension.json',
        'gigacode/commands/conveyor/intent.md',
        'gigacode/commands/conveyor/create-autotest-plan.md',
        'gigacode/GIGACODE.md',
        'gigacode/skills/intent/SKILL.md',
        'gigacode/agents/business-analyst.md',
        'gigacode/core/scripts/setup-files.mjs',
        ...targets.flatMap((t) => needCore.map((p) => `${t}/${p}`)),
      ];
      const absent = need.filter((p) => !fs.existsSync(path.join(outRoot, ...p.split('/'))));
      if (!absent.length) ok('в сборке есть всё новое 2.0 (' + need.length + ' путей проверено)');
      else bad('в сборке не хватает: ' + absent.join(', '));

      // Список выше именной и стареет вместе с рефакторингом. Обобщение:
      // дистрибутив обязан быть РОВНО adapters/<цель> + core/ — тогда любой
      // новый мусор (или потерянный файл) виден без правки проверки.
      const coreFiles = listFiles(path.join(root, 'core')).map((p) => `core/${p}`);
      for (const t of targets) {
        const want = [...listFiles(path.join(root, 'adapters', t)), ...coreFiles].sort();
        const got = listFiles(path.join(outRoot, t));
        const extra = got.filter((p) => !want.includes(p));
        const lost = want.filter((p) => !got.includes(p));
        if (!extra.length && !lost.length) ok(`dist/${t} = adapters/${t} + core/ (${got.length} файлов)`);
        else
          bad(
            `dist/${t} разошёлся с исходниками: ` +
              [extra.length ? 'лишние: ' + extra.join(', ') : null, lost.length ? 'потеряны: ' + lost.join(', ') : null]
                .filter(Boolean)
                .join('; '),
          );
      }

      // Состав совпадает, но тексты сборка меняет: в GigaCode корень расширения
      // постоянен и подставляется вместо плейсхолдера, а абзацы чужой
      // платформы (`<!-- only:<цель> -->`) вырезаются. Остался плейсхолдер в
      // dist/gigacode — модель снова должна угадывать путь; остался чужой
      // абзац — ей противоречат два правила о корне сразу.
      {
        const mdOf = (t) => listFiles(path.join(outRoot, t)).filter((p) => p.endsWith('.md'));
        const read = (t, p) => fs.readFileSync(path.join(outRoot, t, ...p.split('/')), 'utf8');
        const gigaPh = mdOf('gigacode').filter((p) => read('gigacode', p).includes('<CONVEYOR_ROOT>'));
        const markers = targets.flatMap((t) => mdOf(t).filter((p) => /^<!-- \/?only/m.test(read(t, p))).map((p) => `${t}/${p}`));
        const common = (t) => read(t, 'core/stages/_common.md');
        const split =
          /Корень расширения — `\.gigacode\/extensions\/conveyor`/.test(common('gigacode')) &&
          !/ПЛЕЙСХОЛДЕР/.test(common('gigacode')) &&
          /`<CONVEYOR_ROOT>` — АБСОЛЮТНЫЙ путь/.test(common('claude-code')) &&
          !/Корень расширения — /.test(common('claude-code'));
        if (!gigaPh.length && !markers.length && split)
          ok('сборка: в dist/gigacode корень подставлен, абзацы чужой платформы вырезаны, в dist/claude-code плейсхолдер на месте');
        else
          bad(
            'сборка: тексты по платформам — ' +
              JSON.stringify({ placeholderInGigacode: gigaPh, markersLeft: markers, commonSplit: split }),
          );
      }

      // Имена удалённых этапов не должны встречаться в ПУТЯХ сборки вообще —
      // ни как скилл, ни как команда, ни как шаблон, как бы их ни назвали.
      const badName = /create-feature|requirements-auto-test|(^|\/)feature\.md$/;
      const named = targets.flatMap((t) => listFiles(path.join(outRoot, t)).filter((p) => badName.test(p)).map((p) => `${t}/${p}`));
      if (!named.length) ok('в путях сборки нет имён удалённых этапов');
      else bad('в путях сборки остались удалённые имена: ' + named.join(', '));
    }
  } finally {
    fs.rmSync(outRoot, { recursive: true, force: true });
  }
}

// 2s2) README.md и INSTALL.md — единственное, что человек читает ДО того, как
// взяться за плагин: по ним он заводит рабочий репозиторий и ведёт задачу.
// Ошибка здесь не падает прогоном, а тихо уводит человека не туда (заполнить
// переменную, которой нет; ждать, что плагин склонирует репозиторий). Поэтому
// проверяем не стиль, а факты, и берём их из ядра, а не списком в проверке.
console.log('README и INSTALL — соответствие коду:');
{
  const docs = [
    ['README.md', fs.readFileSync(path.join(root, 'README.md'), 'utf8')],
    ['INSTALL.md', fs.readFileSync(path.join(root, 'INSTALL.md'), 'utf8')],
  ];
  const problems = [];

  // (1) Команды: перечень этапов — из ядра. Не названный этап человек не
  // запустит, а названный лишний он наберёт и получит «нет такой команды».
  for (const [name, txt] of docs) {
    const missing = STAGE_NAMES.filter((s) => !txt.includes(`/conveyor:${s}`));
    if (missing.length) problems.push(`${name}: не названы команды ${missing.join(', ')}`);
    const invented = [...new Set([...txt.matchAll(/\/conveyor:([a-z][a-z-]*)/g)].map((m) => m[1]))].filter(
      (s) => !STAGE_NAMES.includes(s),
    );
    if (invented.length) problems.push(`${name}: таких команд нет — ${invented.join(', ')}`);
  }

  // (2) Переменные окружения: состав задаёт шаблон env.example. Документ,
  // зовущий заполнить переменную, которой больше нет, — тупик для читателя.
  const envKeys = fs
    .readFileSync(path.join(root, 'core/templates/env.example'), 'utf8')
    .split(/\r?\n/)
    .map((l) => (l.match(/^([A-Z][A-Z0-9_]*)=/) || [])[1])
    .filter(Boolean);
  for (const [name, txt] of docs) {
    const used = [
      ...new Set(
        [...txt.matchAll(/\b(CONVEYOR_[A-Z0-9_]+|[A-Z][A-Z0-9_]*_(?:REPO|MAIN_BRANCH))\b/g)].map((m) => m[1]),
      ),
    ];
    const unknown = used.filter((v) => !envKeys.includes(v));
    if (unknown.length) problems.push(`${name}: переменных нет в env.example — ${unknown.join(', ')}`);
  }

  // (3) Куда клонировать: дефолтные пути рабочих копий — из ядра (REPO_DIRS),
  // и INSTALL обязан показать сам шаг клонирования: плагин НЕ клонирует.
  for (const [name, txt] of docs) {
    const missingDirs = Object.values(REPO_DIRS).filter((d) => !txt.includes(d));
    if (missingDirs.length) problems.push(`${name}: не показаны пути рабочих копий ${missingDirs.join(', ')}`);
    if (!/не клонирует/.test(txt)) problems.push(`${name}: не сказано, что плагин ничего не клонирует`);
  }
  if (!/git clone/.test(docs[1][1])) problems.push('INSTALL.md: нет шага «склонируйте репозитории» (git clone)');

  const readme = docs[0][1];
  // (4) Цикл ревью: производящие этапы — те, чей стейдж ПОДКЛЮЧАЕТ
  // _review-loop.md (у intent и create-autotest-plan он назван, чтобы сказать
  // «не запускается»). Названный лишний этап — обещание ревью, которого нет.
  const producing = STAGE_NAMES.filter((s) => {
    const p = path.join(root, `core/stages/${s}.md`);
    return fs.existsSync(p) && fs.readFileSync(p, 'utf8').includes('stages/_review-loop.md');
  });
  const reviewSec = mdSection(readme, '## Цикл ревью');
  if (!reviewSec) problems.push('README.md: нет раздела «## Цикл ревью»');
  else {
    const missing = producing.filter((s) => !reviewSec.includes(s));
    const extra = STAGE_NAMES.filter((s) => !producing.includes(s) && s !== 'setup' && reviewSec.includes(s));
    if (missing.length) problems.push(`README.md, цикл ревью: не названы этапы ${missing.join(', ')}`);
    if (extra.length) problems.push(`README.md, цикл ревью: ревью там не запускается — ${extra.join(', ')}`);
  }

  // (5) SessionStart-хук: он предупреждает и о непригодной ссылке, и о
  // НЕсклонированной рабочей копии (repos-status). Читатель, которому обещали
  // предупреждение только про ссылки, молчание хука понимает как «всё готово».
  const guardSec = mdSection(readme, '## Защита');
  if (!guardSec || !/SessionStart/.test(guardSec)) problems.push('README.md: нет описания SessionStart-хука');
  else if (!/склонирован/.test(guardSec))
    problems.push('README.md: про SessionStart не сказано, что он предупреждает о несклонированных рабочих копиях');

  // (6) Миграция 1.x: сухой прогон ПЕРЕД --apply и продолжение мигрированных
  // задач. Без этого раздела владелец репозитория 1.x остаётся один на один
  // со сломанным settings.json.
  const migSec = mdSection(readme, '## Обновление с 1.x');
  if (!migSec) problems.push('README.md: нет раздела «## Обновление с 1.x»');
  else {
    if (!migSec.includes('migrate-workspace.mjs')) problems.push('README.md, миграция: не назван migrate-workspace.mjs');
    if (!/--apply/.test(migSec)) problems.push('README.md, миграция: не назван --apply');
    if (!/без\s+`?--apply`?|сух/i.test(migSec)) problems.push('README.md, миграция: не сказано про сухой прогон ПЕРЕД --apply');
    if (!/create-specification/.test(migSec))
      problems.push('README.md, миграция: не сказано, с какого этапа продолжаются задачи с пройденным feature');
  }

  // (7) Конфигурация команды: settings.json коммитится, .env не обязателен.
  const cfgSec = mdSection(readme, '## Конфигурация');
  if (!cfgSec) problems.push('README.md: нет раздела «## Конфигурация»');
  else {
    if (!/коммит/.test(cfgSec)) problems.push('README.md, конфигурация: не сказано, что settings.json коммитится');
    if (!/не обязател/.test(cfgSec)) problems.push('README.md, конфигурация: не сказано, что .env не обязателен');
  }

  // (8) Структура рабочего репозитория: папки артефактов — из ядра.
  const treeSec = mdSection(readme, '## Структура рабочего репозитория');
  if (!treeSec) problems.push('README.md: нет раздела «## Структура рабочего репозитория»');
  else {
    const missingDirs = [...ARTIFACT_DIRS, 'repos'].filter((d) => !treeSec.includes(`${d}/`));
    if (missingDirs.length) problems.push(`README.md, структура: нет каталогов ${missingDirs.join(', ')}`);
    if (!/gitignore/.test(treeSec)) problems.push('README.md, структура: не сказано, что repos/ в .gitignore');
  }

  // (9) Роли: карточки агентов лежат в core/prompts — README обязан назвать
  // каждую, иначе непонятно, кто запускает этап.
  const roles = fs.readdirSync(path.join(root, 'core/prompts')).map((f) => f.replace(/\.md$/, ''));
  const missingRoles = roles.filter((r) => !readme.includes(r));
  if (missingRoles.length) problems.push(`README.md: не названы роли ${missingRoles.join(', ')}`);

  if (!problems.length)
    ok('README и INSTALL: команды, переменные, рабочие копии, ревью, миграция и роли совпадают с ядром');
  else bad('README/INSTALL — ' + problems.join('; '));
}

// 2t) GIGACODE.md — это ВЕСЬ системный промпт GigaCode: хуков там нет, стейджи
// модель читает уже после него, и всё, что здесь написано, она исполняет
// буквально. Поэтому проверяем не стиль, а то, что тихо ломает прогон:
// пропущенную причину останова на первом шаге (правило по несуществующему
// полю не сработает НИКОГДА — этап пойдёт дальше на несуществующей рабочей
// копии), состав таблиц (этап, которого нет в таблице команд, модель не
// предложит) и каталоги записи в «Защите».
console.log('GIGACODE.md — протокол GigaCode:');
{
  const qwen = fs.readFileSync(path.join(root, 'adapters/gigacode/GIGACODE.md'), 'utf8');
  const flat = (s) => s.replace(/\s+/g, ' ');
  const section = (name) => qwen.split(/^## /m).find((s) => s.startsWith(name)) || '';
  // Первая ячейка каждой строки таблицы (без шапки и разделителя).
  const firstCells = (text) =>
    text
      .split('\n')
      .filter((l) => l.trim().startsWith('|') && !/^\s*\|[\s-]*\|/.test(l))
      .map((l) => l.split('|')[1].trim())
      .filter((c) => c && !/^Этап$|^Команда$/.test(c));
  const problems = [];

  // 1. Три причины останова resolve-config — те же, что в _common.md. Искать
  // их по ВСЕЙ секции нельзя: слова `missingLinks`, `urlLinks` и `inside` есть
  // и в перечне полей ответа, поэтому удаление самого правила останова такую
  // проверку не роняет — ровно тот fail-open, ради которого она написана.
  // Смотрим в БУЛЛЕТ реакции: от «- » до следующего буллета, обрезанный по
  // первой строке с нулевым отступом (следующий пункт протокола).
  const protoSection = section('Общий протокол');
  const proto = flat(protoSection);
  const stopRule = flat(
    protoSection
      .split(/\n(?=\s*- )/)
      .map((b) => b.split(/\n(?=\S)/)[0])
      .filter((b) => /^\s*- /.test(b) && /останови этап/.test(b) && !/found/.test(b))
      .join(' '),
  );
  if (!stopRule) problems.push('в протоколе нет правила «останови этап», когда репозиторий этапа непригоден');
  else {
    const missingReasons = [
      ['missingLinks', /missingLinks/],
      ['urlLinks', /urlLinks/],
      ['inside', /inside/],
    ]
      .filter(([, re]) => !re.test(stopRule))
      .map(([n]) => n);
    if (missingReasons.length) problems.push('в правиле останова не названы причины: ' + missingReasons.join(', '));
  }
  // Путь рабочей копии — только из конфигурации: угаданный путь уводит агента
  // писать мимо рабочего репозитория, и guard об этом не спросит.
  if (!/links\S*\.path/.test(proto)) problems.push('в протоколе не сказано, что пути рабочих копий берутся из links[<ключ>].path');

  // 2. Таблица рабочих областей — этапы конвейера, кроме setup/task-status,
  // с разбивкой create-specification на фазы (права на анализ у них разные).
  const wantAreas = STAGE_NAMES.filter((s) => s !== 'setup' && s !== 'task-status').flatMap((s) =>
    s === 'create-specification' ? ['create-specification (фаза A)', 'create-specification (фаза B)'] : [s],
  );
  const gotAreas = firstCells(section('Рабочая область'));
  if (gotAreas.join(' | ') !== wantAreas.join(' | '))
    problems.push(`таблица рабочих областей: [${gotAreas.join(', ')}] вместо [${wantAreas.join(', ')}]`);

  // 3. Таблица команд и строка «естественный язык → команда» — обе по
  // STAGE_NAMES: команда без строки в таблице для пользователя не существует.
  const cmdSection = section('Команды');
  const tableCmds = firstCells(cmdSection).map((c) => (c.match(/\/conveyor:([a-z][a-z-]*)/) || [])[1] || c);
  if (tableCmds.join(' | ') !== STAGE_NAMES.join(' | '))
    problems.push(`таблица команд: [${tableCmds.join(', ')}] вместо [${STAGE_NAMES.join(', ')}]`);
  const nlText = flat(cmdSection.split('\n').filter((l) => !l.trim().startsWith('|')).join(' '));
  const mapped = new Set([...nlText.matchAll(/→\s*([a-z][a-z-]*)/g)].map((m) => m[1]));
  const nlMissing = STAGE_NAMES.filter((s) => !mapped.has(s));
  if (nlMissing.length) problems.push('«естественный язык → команда» не покрывает: ' + nlMissing.join(', '));

  // 4. Каталоги записи в «Защите» — по checkWrite: рабочий репозиторий
  // (docs/specs/tasks/, intents/), рабочие копии области этапа (repos/*), temp.
  const guardSection = section('Защита');
  const dirsBullet = flat(guardSection.split(/\n(?=- )/).find((b) => /пиши только внутри/.test(b)) || '');
  if (!dirsBullet) problems.push('в «Защите» нет пункта о разрешённых каталогах записи');
  else {
    const missDirs = [`${TASKS_DIR}/`, 'intents/', 'repos/'].filter((d) => !dirsBullet.includes(d));
    if (missDirs.length) problems.push('каталоги записи не названы: ' + missDirs.join(', '));
  }
  // `.cache/` — каталог 1.x: в протоколе GigaCode его быть не может (признаком
  // старого репозитория он остаётся только в setup.md и migrate-workspace).
  if (/\.cache/.test(qwen)) problems.push('упомянут .cache/ (каталог 1.x)');

  if (!problems.length) ok('GIGACODE.md: протокол, таблицы этапов/команд и каталоги записи — по ядру');
  else bad('GIGACODE.md — ' + problems.join('; '));
}

// 2u) Скилл setup слабая модель читает ПЕРВЫМ и часто вместо стейджа: его
// «Кратко» — это то, что реально будет исполнено. Расхождение со стейджем
// здесь дороже прочих: этап создаёт структуру рабочего репозитория, и
// пропущенный каталог или лишний файл достаются всей команде через git.
console.log('Скилл setup — «Кратко» против стейджа:');
{
  const skill = fs.readFileSync(path.join(root, 'adapters/claude-code/skills/setup/SKILL.md'), 'utf8');
  const flat = skill.replace(/\s+/g, ' ');
  const problems = [];

  // Дальше проверяем ШАГИ «Кратко» — то, что модель реально исполняет.
  // Проверка по всему файлу удовлетворялась бы описанием во frontmatter
  // (оно перечисляет и структуру, и .gitignore): каталог мог бы пропасть из
  // шага, а гейт остался бы зелёным.
  const steps = flat.split(/(?=\d+\. )/).filter((s) => /^\d+\. /.test(s));

  // Структура — ровно та, что создаёт стейдж (ARTIFACT_DIRS + repos/), и
  // названа она должна быть в шаге СОЗДАНИЯ (он же копирует шаблоны
  // конфигурации): `repos/` встречается и в шаге про .gitignore, а каталог
  // нужно завести, а не только спрятать от git.
  const mkStep = steps.find((s) => s.includes('.env.example')) || '';
  if (!mkStep) problems.push('нет шага создания структуры (копирования шаблонов конфигурации)');
  else
    for (const d of [`${TASKS_DIR}/FE`, `${TASKS_DIR}/BE`, 'intents/', 'repos/'])
      if (!mkStep.includes(d)) problems.push('шаг создания структуры не называет: ' + d);

  // .gitignore: repos/ и .env. `.cache/` — строка 1.x, в новом репозитории
  // она прячет не тот каталог и оставляет чужие рабочие деревья в git status.
  // Ищем именно ШАГ (описание в frontmatter .gitignore тоже упоминает).
  const giStep = steps.find((s) => s.includes('.gitignore')) || '';
  if (!giStep) problems.push('нет шага про .gitignore');
  else {
    if (!/`repos\/`/.test(giStep) || !/`\.env`/.test(giStep)) problems.push('в .gitignore не названы строки repos/ и .env');
    if (/\.cache/.test(giStep)) problems.push('в .gitignore предписан .cache/');
  }

  // .env не обязателен, и стейдж прямо запрещает его создавать.
  if (!/\.env не создавай/.test(flat)) problems.push('не сказано, что .env создавать не нужно');
  if (/заполнить[^.]{0,40}\.env/.test(flat)) problems.push('в выводе обещано «что осталось заполнить в .env»');

  // Диагностика — repos-status.mjs (git-ops locate ищет ОДНУ ссылку и молчит
  // про состояние рабочей копии).
  if (!flat.includes('repos-status.mjs')) problems.push('диагностика не через repos-status.mjs');
  if (/git-ops\S*\s+locate/.test(flat)) problems.push('диагностика через git-ops locate');

  if (!problems.length) ok('skill setup: структура, .gitignore, .env и диагностика — по core/stages/setup.md');
  else bad('skill setup — ' + problems.join('; '));
}

// 2v) У команды GigaCode тело безопасное (отсылает к стейджу), но description
// читается ПЕРВЫМ — при выборе команды и при разборе «настрой конвейер». Если
// он обещает структуру 1.x или «проверку ссылок» вместо диагностики рабочих
// копий, пользователь получает не тот этап ещё до чтения стейджа.
console.log('Команда GigaCode setup — описание:');
{
  const cmd = fs.readFileSync(path.join(root, 'adapters/gigacode/commands/conveyor/setup.md'), 'utf8');
  const desc = ((cmd.match(/^---\r?\n([\s\S]*?)\r?\n---/) || [])[1] || '').replace(/\s+/g, ' ');
  const problems = [];
  if (!/description:/.test(desc)) problems.push('нет frontmatter description');
  else {
    for (const d of [`${TASKS_DIR}/FE`, `${TASKS_DIR}/BE`, 'intents/', 'repos/'])
      if (!desc.includes(d)) problems.push('описание не называет часть структуры: ' + d);
    // Вторая (и более частая) роль этапа — диагностика рабочих копий через
    // repos-status; «проверяет ссылки» — формулировка 1.x, когда копий в
    // рабочем репозитории не было.
    // \w в JS — только ASCII, кириллицу им не добрать: класс задаём явно.
    if (!/рабоч[а-яё]* копи/i.test(desc)) problems.push('описание не обещает диагностику рабочих копий');
  }
  if (!problems.length) ok('gigacode setup: описание команды — структура и диагностика по core/stages/setup.md');
  else bad('gigacode setup — ' + problems.join('; '));
}

// 3) Scripts run against a temp workspace
console.log('Поведение скриптов (временный workspace):');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'conveyor-check-'));
try {
  // Рабочие копии лежат внутри workspace: repos/<dir>
  const repoBA = path.join(tmp, 'repos', 'business-analysis');
  const repoSA = path.join(tmp, 'repos', 'system-analysis');
  const repoBE = path.join(tmp, 'repos', 'backend');
  fs.mkdirSync(path.join(repoBA, '.git'), { recursive: true });
  fs.mkdirSync(path.join(repoSA, '.git'), { recursive: true });
  fs.mkdirSync(path.join(repoBE, '.git'), { recursive: true });
  fs.writeFileSync(
    path.join(tmp, 'settings.json'),
    JSON.stringify(
      {
        taskPrefix: 'TASK',
        repos: {
          businessAnalysis: { link: 'repos/business-analysis', mainBranch: 'main' },
          systemsAnalysis: { link: 'repos/system-analysis', mainBranch: 'main' },
          frontend: { link: '', mainBranch: 'main' },
          backend: { link: 'repos/backend', mainBranch: 'master' },
          autoTest: { link: '', mainBranch: 'main' },
        },
        reviewRounds: '${CONVEYOR_REVIEW_ROUNDS}',
        fast: '${CONVEYOR_FAST}',
        language: 'ru',
      },
      null,
      2,
    ),
  );
  fs.writeFileSync(path.join(tmp, '.env'), 'CONVEYOR_REVIEW_ROUNDS=\nCONVEYOR_FAST=\n');

  const rc = JSON.parse(runScript('core/scripts/resolve-config.mjs', [tmp]));
  if (rc.found && rc.links.systemsAnalysis.path === path.resolve(repoSA))
    ok('resolve-config: link резолвится в абсолютный путь от workspaceRoot');
  else bad('resolve-config: путь не разрезолвился: ' + JSON.stringify(rc.links && rc.links.systemsAnalysis));
  if (rc.missingLinks && rc.missingLinks.includes('frontend') && rc.missingLinks.includes('autoTest'))
    ok('resolve-config: пустые ссылки попадают в missingLinks');
  else bad('resolve-config: missingLinks: ' + JSON.stringify(rc.missingLinks));
  if (rc.missingLinks && !rc.missingLinks.includes('systemsAnalysis'))
    ok('resolve-config: заполненная ссылка не в missingLinks');
  else bad('resolve-config: заполненная ссылка ошибочно в missingLinks');
  if (rc.links.backend.mainBranch === 'master' && rc.links.autoTest.mainBranch === 'main')
    ok('resolve-config: mainBranch читается из settings.json');
  else bad('resolve-config: mainBranch: ' + JSON.stringify([rc.links.backend.mainBranch, rc.links.autoTest.mainBranch]));
  if (rc.links.systemsAnalysis.inside === true) ok('resolve-config: inside=true для пути внутри workspace');
  else bad('resolve-config: inside не выставлен');
  if (rc.repoCacheEnabled === undefined) ok('resolve-config: repoCacheEnabled удалён');
  else bad('resolve-config: repoCacheEnabled ещё возвращается');
  if (rc.config && rc.config.reviewRounds === 2) ok('resolve-config: reviewRounds по умолчанию = 2');
  else bad('resolve-config: reviewRounds не 2: ' + (rc.config && rc.config.reviewRounds));

  // Контракт resolve-config в core/stages/_common.md модель читает на КАЖДОМ
  // этапе. Поле, которого скрипт больше не отдаёт, — тихий fail-open:
  // предписанный по нему останов не срабатывает НИКОГДА (undefined вместо
  // списка). Поэтому сверяем названия полей в тексте с реальным ответом
  // скрипта, а не со списком по памяти.
  {
    const commonMd = fs.readFileSync(path.join(root, 'core/stages/_common.md'), 'utf8');
    const section = commonMd.split(/^## /m).find((s) => s.startsWith('Первый шаг')) || '';
    // Берём только одиночные идентификаторы в обратных кавычках: `found:false`
    // или `repos.<ключ>.link` — это не имена полей верхнего уровня.
    const mentioned = [...new Set((section.match(/`[A-Za-z][A-Za-z0-9]*`/g) || []).map((s) => s.slice(1, -1)))];
    const ghosts = mentioned.filter((f) => !Object.keys(rc).includes(f));
    if (section && mentioned.includes('missingLinks') && mentioned.includes('urlLinks') && !ghosts.length)
      ok('_common.md: контракт resolve-config назван полями, которые скрипт действительно отдаёт');
    else
      bad(
        '_common.md: контракт resolve-config разошёлся со скриптом — ' +
          (section ? `нет в ответе: ${ghosts.join(', ') || '(нет)'}; названо: ${mentioned.join(', ')}` : 'секция «Первый шаг» не найдена'),
      );
  }

  // То же для GIGACODE.md: это ВЕСЬ системный промпт GigaCode, и перечисленные в
  // нём поля `links.<ключ>` модель считает существующими. Поле, которого
  // resolve-config не отдаёт, — обещание пустоты: правило, написанное по нему,
  // не сработает никогда. Сверяем перечень с ключами реального ответа.
  {
    const qwenMd = fs.readFileSync(path.join(root, 'adapters/gigacode/GIGACODE.md'), 'utf8');
    // `links` индексируется id РАБОЧЕЙ КОПИИ (`frontend`, `backend.api`), не
    // ключом настроек, — принимаем оба написания заголовка, чтобы проверка
    // осталась про состав полей, а не про формулировку.
    const listed = (qwenMd.replace(/\s+/g, ' ').match(/`links\.<(?:ключ|id)>`\s*=\s*`?\{([^}]*)\}/) || [])[1];
    const fields = (listed || '').split(',').map((s) => s.replace(/[`\s]/g, '')).filter(Boolean);
    const real = Object.keys(rc.links.systemsAnalysis);
    const ghosts = fields.filter((f) => !real.includes(f));
    const forgotten = real.filter((f) => !fields.includes(f));
    // `units` и `codebase` — то, ЧЕМ этап пользуется вместо разбора
    // config.repos. Нет их в системном промпте — модель на GigaCode полезет
    // разбирать форму настроек сама и споткнётся на группе.
    const namesUnits = /`units\b/.test(qwenMd) && /`codebase\./.test(qwenMd);
    if (fields.length && !ghosts.length && !forgotten.length && namesUnits)
      ok('GIGACODE.md: поля links.<id> — те, что resolve-config действительно отдаёт; units/codebase названы');
    else
      bad(
        'GIGACODE.md: контракт resolve-config разошёлся со скриптом — ' +
          (listed === undefined
            ? 'перечень не найден'
            : `нет в ответе: ${ghosts.join(', ') || '(нет)'}; не названы: ${forgotten.join(', ') || '(нет)'}` +
              (namesUnits ? '' : '; в промпте не названы units/codebase')),
      );
  }

  // validate-config — SessionStart-хук с fail-open: любая его ошибка глотается,
  // и вместо подсказок пользователь получает тишину при коде 0. Поэтому
  // проверяем именно ВЫВОД, а не факт запуска.
  const vcCtxOf = (input) => {
    const out = runScript('core/scripts/validate-config.mjs', [], input).trim();
    try {
      return JSON.parse(out).hookSpecificOutput.additionalContext || '';
    } catch {
      return '';
    }
  };

  // Ссылки-исключения — на отдельном мини-workspace: основная фикстура держит
  // проверки scope/guard, а четырёх ключей на все случаи не хватает. git-URL
  // плагин не принимает (он не клонирует): если такая ссылка станет resolved,
  // repoRootFor выдаст путь ВНУТРИ workspace и тихо расширит права записи.
  const tmpLinks = fs.mkdtempSync(path.join(os.tmpdir(), 'conveyor-links-'));
  try {
    // Ссылка наружу уводит ВЫШЕ системного temp (до корня диска): сосед
    // временного workspace лежал бы в temp, а туда запись разрешена сама по
    // себе — и дыра в правах на такой цели не видна. Каталог не создаём:
    // проверяется решение о записи, а не наличие файлов.
    const outsideRepo = path.join(path.parse(tmpLinks).root, 'conveyor-outside-frontend');
    const outsideValue = path.relative(tmpLinks, outsideRepo).split(path.sep).join('/');
    fs.writeFileSync(
      path.join(tmpLinks, 'settings.json'),
      JSON.stringify({
        taskPrefix: 'TASK',
        repos: {
          systemsAnalysis: { link: 'git@git.example.com:group/system-analysis.git', mainBranch: 'main' },
          frontend: { link: outsideValue, mainBranch: 'main' },
          backend: { link: '', mainBranch: 'main' },
          autoTest: { link: '  repos/autotests  ', mainBranch: '  develop  ' },
        },
      }),
    );
    const rcL = JSON.parse(runScript('core/scripts/resolve-config.mjs', [tmpLinks]));
    const urlLink = (rcL.links && rcL.links.systemsAnalysis) || {};
    if (
      (rcL.urlLinks || []).join(',') === 'systemsAnalysis' &&
      urlLink.isGitUrl === true &&
      urlLink.inside === false &&
      urlLink.path === null
    )
      ok('resolve-config: git-URL → urlLinks, inside=false, path=null (в путь не превращается)');
    else bad('resolve-config: git-URL обработан как путь: ' + JSON.stringify({ urlLinks: rcL.urlLinks, urlLink }));
    if (!(rcL.missingLinks || []).includes('systemsAnalysis'))
      ok('resolve-config: git-URL — не пропущенная ссылка (missingLinks про пустые)');
    else bad('resolve-config: git-URL попал в missingLinks: ' + JSON.stringify(rcL.missingLinks));
    // У значения не должно быть двух написаний: stage-файлы отсылают модель к
    // config.repos.<ключ>.link, ядро считает по links.<ключ>.value —
    // нормализация обязана быть одна на оба поля (как у mainBranch).
    const padded = (rcL.config && rcL.config.repos && rcL.config.repos.autoTest) || {};
    if (
      rcL.links.autoTest.value === 'repos/autotests' &&
      padded.link === rcL.links.autoTest.value &&
      padded.mainBranch === rcL.links.autoTest.mainBranch
    )
      ok('resolve-config: пробелы вокруг link/mainBranch срезаны в обоих полях (config.repos и links)');
    else
      bad(
        'resolve-config: у ссылки два написания: ' +
          JSON.stringify({ config: padded, link: rcL.links.autoTest }),
      );
    // Ссылка «../…» выводит из проекта ровно так же, как чужой диск: путь
    // остаётся для диагностики, но пригодной ссылка не считается.
    const outsideLink = (rcL.links && rcL.links.frontend) || {};
    if (outsideLink.inside === false && outsideLink.path === outsideRepo)
      ok('resolve-config: ссылка наружу — path для диагностики, inside=false');
    else bad('resolve-config: путь вне workspace: ' + JSON.stringify(outsideLink));
    // Проверяем не флаг, а его последствие: корень «наружу» не должен
    // становиться записываемым — иначе запись уходит за пределы проекта.
    const outsideWrite = runScript(
      'core/scripts/guard-writes.mjs',
      [],
      JSON.stringify({
        cwd: tmpLinks,
        tool_input: { file_path: path.join(outsideRepo, 'x.js') },
      }),
    ).trim();
    if (outsideWrite && JSON.parse(outsideWrite).hookSpecificOutput.permissionDecision === 'deny')
      ok('guard-writes: ссылка наружу не даёт права записи вне workspace');
    else bad('guard-writes: запись по ссылке наружу разрешена: ' + JSON.stringify(outsideWrite));

    // Хук обязан назвать ОБА вида непригодной ссылки: молчаливая ссылка наружу
    // доводит пользователя до deny guard-writes («путь вне разрешённых
    // корней») — сообщения не про конфигурацию и не про тот скрипт.
    const vcLinksBad = vcCtxOf(JSON.stringify({ cwd: tmpLinks }));
    if (vcLinksBad.includes('frontend') && /вне рабочего репозитория/.test(vcLinksBad))
      ok('validate-config: ссылка наружу названа ключом (третья категория)');
    else bad('validate-config: ссылка наружу не названа: ' + JSON.stringify(vcLinksBad));
    if (vcLinksBad.includes('systemsAnalysis') && vcLinksBad.includes('git-URL'))
      ok('validate-config: ссылка-git-URL названа ключом и по сути');
    else bad('validate-config: git-URL не назван: ' + JSON.stringify(vcLinksBad));
  } finally {
    fs.rmSync(tmpLinks, { recursive: true, force: true });
  }

  // settings.json 1.x правили руками, и repos.<ключ> в нём бывает примитивом
  // (`"systemsAnalysis": "repos/system-analysis"`) — ровно ту форму разбирает
  // предупреждением migrate-workspace. Ядро на ней падало TypeError ещё до
  // возврата: у repos-status stdout оставался ПУСТ (контракт «всегда JSON
  // {ok:false,error}» не работал), а SessionStart-хук глотал ошибку и молчал.
  const tmpPrim = fs.mkdtempSync(path.join(os.tmpdir(), 'conveyor-prim-'));
  try {
    fs.writeFileSync(
      path.join(tmpPrim, 'settings.json'),
      JSON.stringify({
        taskPrefix: 'TASK',
        repos: {
          systemsAnalysis: 'repos/system-analysis',
          frontend: 42,
          backend: { link: 'repos/backend', mainBranch: 'main' },
          autoTest: { link: '', mainBranch: 'main' },
        },
      }),
    );
    const rcPrim = runScriptFull('core/scripts/resolve-config.mjs', [tmpPrim]);
    let rcPrimJson = null;
    try {
      rcPrimJson = JSON.parse(rcPrim.stdout);
    } catch {
      rcPrimJson = null;
    }
    if (
      rcPrim.status === 0 &&
      rcPrimJson &&
      rcPrimJson.found === true &&
      (rcPrimJson.missingLinks || []).includes('systemsAnalysis') &&
      (rcPrimJson.missingLinks || []).includes('frontend') &&
      !(rcPrimJson.missingLinks || []).includes('backend')
    )
      ok('readConfig: repos.<ключ> примитивом не роняет чтение — ключ в missingLinks');
    else
      bad(
        'readConfig: repos.<ключ> примитивом ломает чтение: ' +
          JSON.stringify({
            status: rcPrim.status,
            stderr: rcPrim.stderr.split('\n')[0],
            error: rcPrimJson && rcPrimJson.error,
            missingLinks: rcPrimJson && rcPrimJson.missingLinks,
          }),
      );
    const rsPrim = runScriptFull('core/scripts/repos-status.mjs', [tmpPrim]);
    let rsPrimJson = null;
    try {
      rsPrimJson = JSON.parse(rsPrim.stdout);
    } catch {
      rsPrimJson = null;
    }
    const rsPrimSA = rsPrimJson && (rsPrimJson.repos || []).find((r) => r.id === 'systemsAnalysis');
    if (rsPrimJson && rsPrimSA && rsPrimSA.state === 'link-empty')
      ok('repos-status: repos.<ключ> примитивом — JSON с состоянием, а не стек Node');
    else bad('repos-status: на примитиве нет JSON: ' + JSON.stringify({ status: rsPrim.status, stdout: rsPrim.stdout.slice(0, 200) }));
    const vcPrim = runScriptFull('core/scripts/validate-config.mjs', [], JSON.stringify({ cwd: tmpPrim }));
    let vcPrimCtx = '';
    try {
      vcPrimCtx = JSON.parse(vcPrim.stdout).hookSpecificOutput.additionalContext || '';
    } catch {
      vcPrimCtx = '';
    }
    if (vcPrim.status === 0 && vcPrimCtx.includes('systemsAnalysis') && vcPrimCtx.includes('frontend'))
      ok('validate-config: repos.<ключ> примитивом — ключи названы, хук не молчит');
    else bad('validate-config: на примитиве хук молчит: ' + JSON.stringify({ status: vcPrim.status, ctx: vcPrimCtx }));
  } finally {
    fs.rmSync(tmpPrim, { recursive: true, force: true });
  }

  // Свежий рабочий репозиторий: settings.json взят ИЗ ШАБЛОНА (ссылки заполнены
  // дефолтами repos/*), но ничего ещё не склонировано. Пустых ссылок нет,
  // git-URL нет, inside=true — и по трём «ссылочным» критериям хук молчит,
  // хотя ни один этап работать не может. Первый внятный сигнал человек ловил
  // только глубоко внутри этапа, ошибкой git-ops locate. Фикстура — копия
  // шаблона: разъедься дефолты с REPO_DIRS, проверка поедет вместе с ними.
  const tmpFresh = fs.mkdtempSync(path.join(os.tmpdir(), 'conveyor-fresh-'));
  try {
    fs.copyFileSync(path.join(root, 'core/templates/settings.example.json'), path.join(tmpFresh, 'settings.json'));
    const vcFresh = vcCtxOf(JSON.stringify({ cwd: tmpFresh }));
    // Названа должна быть каждая РАБОЧАЯ КОПИЯ, а не ключ настроек: у группы
    // backend их несколько, и «backend» в тексте не говорит, какую из четырёх
    // не склонировали.
    const freshUnits = templateUnits().map((u) => u.id);
    const namesAll = freshUnits.filter((id) => vcFresh.includes(id));
    if (namesAll.length === freshUnits.length)
      ok('validate-config: в свежем workspace названы все несклонированные рабочие копии (' + freshUnits.length + ')');
    else
      bad(
        'validate-config: несклонированные копии не названы (названы: ' +
          `${namesAll.join(', ') || 'никто'}): ` +
          JSON.stringify(vcFresh),
      );
    // Ради самой ценной части сообщения: какие этапы из-за этого не поедут.
    if (
      /Заблокированы этапы/.test(vcFresh) &&
      ['create-specification', 'implement-plan', 'implement-auto-test'].every((s) => vcFresh.includes(s))
    )
      ok('validate-config: несклонированные копии названы вместе с заблокированными этапами');
    else bad('validate-config: этапы при несклонированных копиях не названы: ' + JSON.stringify(vcFresh));

    // Каталог есть, но это не репозиторий — состояние отдельное, и лечится
    // иначе (git не клонирует в непустой каталог). Не свести его с «копии нет».
    // Каталог берём у ПЕРВОЙ рабочей копии шаблона — не у ключа настроек:
    // при группе `repos/backend` это каталог-родитель, а не копия, и
    // состояние not-a-repo на нём не проверяется вовсе.
    const notRepoUnit = templateUnits()[0];
    const notRepoDir = path.join(tmpFresh, notRepoUnit.link);
    fs.mkdirSync(notRepoDir, { recursive: true });
    fs.writeFileSync(path.join(notRepoDir, 'note.txt'), 'чужой каталог\n');
    const vcNotRepo = vcCtxOf(JSON.stringify({ cwd: tmpFresh }));
    if (/не git-репозитор/i.test(vcNotRepo) && vcNotRepo.includes(notRepoUnit.id))
      ok('validate-config: каталог без .git назван отдельно от «копии нет»');
    else bad('validate-config: not-a-repo не отличён: ' + JSON.stringify(vcNotRepo));

    // Настоящая рабочая копия молчания заслуживает: предупреждение, которое
    // не гаснет после устранения причины, читают как шум и перестают замечать.
    for (const unit of templateUnits()) {
      fs.mkdirSync(path.join(tmpFresh, unit.link, '.git'), { recursive: true });
    }
    const vcCloned = vcCtxOf(JSON.stringify({ cwd: tmpFresh }));
    if (!/⚠ conveyor/.test(vcCloned)) ok('validate-config: при готовых рабочих копиях предупреждений нет');
    else bad('validate-config: предупреждение не гаснет после клонирования: ' + JSON.stringify(vcCloned));

    // Папка задач в корне — раскладка до переезда в docs/specs/tasks. Этапы
    // пишут уже по новому пути, поэтому молчание здесь означает две папки
    // задач у команды, замеченные когда-нибудь потом. Предупреждение обязано
    // назвать и новый путь, и миграцию — иначе непонятно, что делать.
    const legacyTasks = path.join(tmpFresh, 'tasks', 'FE', 'TASK-1');
    fs.mkdirSync(legacyTasks, { recursive: true });
    const vcLegacy = vcCtxOf(JSON.stringify({ cwd: tmpFresh }));
    if (vcLegacy.includes(TASKS_DIR) && /migrate-workspace/.test(vcLegacy))
      ok('validate-config: папка задач в корне названа вместе с новым путём и миграцией');
    else bad('validate-config: папка задач в корне не названа: ' + JSON.stringify(vcLegacy));
    // Подсказку копируют и запускают как есть, а хук работает из cwd СЕССИИ
    // (она бывает и подкаталогом). migrate-workspace требует, чтобы названный
    // каталог САМ содержал settings.json, и вверх не поднимается: «.» в
    // подсказке — это готовый fail «в каталоге нет settings.json».
    const hinted = (vcLegacy.match(/migrate-workspace\.mjs "([^"]+)"/) || [])[1];
    if (hinted && fs.existsSync(path.join(hinted, 'settings.json')))
      ok('validate-config: подсказка называет корень рабочего репозитория, а не «.»');
    else bad('validate-config: подсказка не указывает на корень с settings.json: ' + JSON.stringify(vcLegacy));
    fs.rmSync(path.join(tmpFresh, 'tasks'), { recursive: true, force: true });
    if (!/⚠ conveyor/.test(vcCtxOf(JSON.stringify({ cwd: tmpFresh }))))
      ok('validate-config: после переноса папки задач предупреждение гаснет');
    else bad('validate-config: предупреждение о папке задач не гаснет');
  } finally {
    fs.rmSync(tmpFresh, { recursive: true, force: true });
  }

  // Fail-open — свойство хука, а не деталь: SessionStart с ненулевым кодом или
  // мусором в stdout ломает старт сессии. Проверяем на неразбираемом
  // settings.json (внутренняя ошибка) и на каталоге без него.
  const tmpFail = fs.mkdtempSync(path.join(os.tmpdir(), 'conveyor-failopen-'));
  try {
    fs.writeFileSync(path.join(tmpFail, 'settings.json'), '{ это не JSON');
    const broken = runScriptFull('core/scripts/validate-config.mjs', [], JSON.stringify({ cwd: tmpFail }));
    const parses = (s) => {
      if (!s.trim()) return true;
      try {
        JSON.parse(s);
        return true;
      } catch {
        return false;
      }
    };
    if (broken.status === 0 && parses(broken.stdout))
      ok('validate-config: неразбираемый settings.json — код 0 и валидный stdout (fail-open)');
    else bad('validate-config: сломанный settings.json роняет хук: ' + JSON.stringify(broken));
    const noSettings = runScriptFull(
      'core/scripts/validate-config.mjs',
      [],
      JSON.stringify({ cwd: path.parse(tmpFail).root }),
    );
    if (noSettings.status === 0 && noSettings.stdout.trim() === '')
      ok('validate-config: вне рабочего репозитория — тишина и код 0');
    else bad('validate-config: вне workspace хук не молчит: ' + JSON.stringify(noSettings));
  } finally {
    fs.rmSync(tmpFail, { recursive: true, force: true });
  }

  // BOM (U+FEFF) в начале файла — штатный результат стандартных средств Windows
  // (PowerShell `Set-Content -Encoding utf8`, «UTF-8 with BOM» в редакторе).
  // Голый JSON.parse на таком файле падает, и не работает ВЕСЬ плагин, а не
  // одна команда: settings.json читает ядро, meta.json — хук сессии.
  const tmpBom = fs.mkdtempSync(path.join(os.tmpdir(), 'conveyor-bom-'));
  try {
    const withBom = (obj) => '\uFEFF' + JSON.stringify(obj, null, 2);
    fs.writeFileSync(
      path.join(tmpBom, 'settings.json'),
      withBom({
        taskPrefix: 'TASK',
        repos: {
          systemsAnalysis: { link: 'repos/system-analysis', mainBranch: 'main' },
          frontend: { link: '', mainBranch: 'main' },
          backend: { link: '', mainBranch: 'main' },
          autoTest: { link: '', mainBranch: 'main' },
        },
      }),
    );
    const rcBom = JSON.parse(runScript('core/scripts/resolve-config.mjs', [tmpBom]));
    if (rcBom.found === true && !rcBom.error && rcBom.config && rcBom.config.taskPrefix === 'TASK')
      ok('readConfig: settings.json с BOM читается');
    else bad('readConfig: settings.json с BOM не читается: ' + JSON.stringify(rcBom.error || rcBom.config));

    const bomTask = path.join(tmpBom, TASKS_DIR, 'BE', 'TASK-9');
    fs.mkdirSync(bomTask, { recursive: true });
    fs.writeFileSync(
      path.join(bomTask, 'meta.json'),
      withBom({ taskId: 'TASK-9', type: 'BE', stages: { specification: { done: true }, plan: { done: false } } }),
    );
    const vcBom = vcCtxOf(JSON.stringify({ cwd: tmpBom }));
    if (vcBom.includes('TASK-9')) ok('validate-config: meta.json с BOM разбирается');
    else bad('validate-config: meta.json с BOM не разобран: ' + JSON.stringify(vcBom));
  } finally {
    fs.rmSync(tmpBom, { recursive: true, force: true });
  }

  // git-ops locate: --link — путь ОТ корня рабочего репозитория (settings.json),
  // поэтому резолвится от --workspace. Скрипт запускается из чужого каталога:
  // молчаливый резолв от cwd даёт «не найдено» там, где путь верный.
  const locOk = JSON.parse(
    runScript(
      'core/scripts/git-ops.mjs',
      ['locate', '--link', 'repos/system-analysis', '--workspace', tmp, '--name', 'systemsAnalysis'],
      '',
      os.tmpdir(),
    ),
  );
  if (locOk.ok === true && locOk.path === path.resolve(repoSA))
    ok('git-ops locate: относительный link резолвится от --workspace, а не от cwd');
  else bad('git-ops locate: link не разрезолвился от workspace: ' + JSON.stringify(locOk));
  // Без --workspace резолвить не от чего — отказ, а не тихий резолв от cwd
  // (здесь cwd специально совпадает с workspace, чтобы такой резолв «сработал»).
  const locNoWs = JSON.parse(
    runScript('core/scripts/git-ops.mjs', ['locate', '--link', 'repos/system-analysis'], '', tmp),
  );
  if (locNoWs.ok === false && String(locNoWs.error).includes('--workspace'))
    ok('git-ops locate: без --workspace — ошибка, а не резолв от cwd');
  else bad('git-ops locate: без --workspace принят: ' + JSON.stringify(locNoWs));
  // В ошибке об отсутствующей копии база резолва должна быть НАЗВАНА: иначе
  // «repos/nope» не отличить от опечатки в --workspace.
  const locMissing = JSON.parse(
    runScript('core/scripts/git-ops.mjs', ['locate', '--link', 'repos/nope', '--workspace', tmp, '--name', 'autoTest'], '', tmp),
  );
  if (locMissing.ok === false && String(locMissing.error).includes(path.join(tmp, 'repos', 'nope')))
    ok('git-ops locate: в ошибке об отсутствующей копии назван абсолютный путь');
  else bad('git-ops locate: путь резолва не назван: ' + JSON.stringify(locMissing));

  // Граница проекта — тот же критерий, что у ядра. Фикстура живая: рабочая
  // копия СУЩЕСТВУЕТ и является git-репозиторием, только лежит вне рабочего
  // репозитория. Без общего критерия locate рапортует ok:true, /setup считает
  // репозиторий найденным, а конфигурация разваливается много позже — на
  // guard-writes, чужим текстом про «путь вне разрешённых корней».
  const outsideCopy = fs.mkdtempSync(path.join(os.tmpdir(), 'conveyor-loc-out-'));
  try {
    fs.mkdirSync(path.join(outsideCopy, '.git'), { recursive: true });
    const outsideCopyValue = path.relative(tmp, outsideCopy).split(path.sep).join('/');
    const locOutside = runScriptFull(
      'core/scripts/git-ops.mjs',
      ['locate', '--link', outsideCopyValue, '--workspace', tmp, '--name', 'backend'],
      '',
      tmp,
    );
    const locOutsideObj = JSON.parse(locOutside.stdout || '{}');
    if (
      locOutside.status !== 0 &&
      locOutsideObj.ok === false &&
      String(locOutsideObj.error).includes(outsideCopy) &&
      /внутри рабочего репозитория/.test(String(locOutsideObj.error))
    )
      ok('git-ops locate: копия вне рабочего репозитория отклонена (код ≠ 0, путь назван)');
    else
      bad(
        'git-ops locate: копия вне рабочего репозитория принята: ' +
          JSON.stringify({ status: locOutside.status, out: locOutsideObj }),
      );
  } finally {
    fs.rmSync(outsideCopy, { recursive: true, force: true });
  }

  // repos-status: состояние рабочих копий. Плагин НЕ клонирует, поэтому скрипт —
  // единственный источник «что настроено» для /setup и validate-config, и
  // разница между «ссылки нет», «путь не туда» и «каталог есть, но это не
  // репозиторий» решает, что пользователю делать руками.
  const rs = JSON.parse(runScript('core/scripts/repos-status.mjs', [tmp]));
  const byKey = Object.fromEntries((rs.repos || []).map((r) => [r.id, r]));
  if (byKey.systemsAnalysis && byKey.systemsAnalysis.state === 'ok') ok('repos-status: существующая копия → ok');
  else bad('repos-status: systemsAnalysis: ' + JSON.stringify(byKey.systemsAnalysis));
  if (byKey.frontend && byKey.frontend.state === 'link-empty') ok('repos-status: пустая ссылка → link-empty');
  else bad('repos-status: frontend: ' + JSON.stringify(byKey.frontend));
  if (rs.summary && rs.summary.ok === 3 && rs.summary.problems === 2) ok('repos-status: сводка посчитана');
  else bad('repos-status: сводка: ' + JSON.stringify(rs.summary));

  // Остальные четыре состояния — на отдельном мини-workspace: у основной
  // фикстуры четыре ключа, а состояний шесть. Ключевой случай — `outside` при
  // НЕсуществующем каталоге: проверка границы проекта, отложенная до проверок
  // существования, даёт `missing` и подсказку «склонируйте сюда» на путь, куда
  // клонировать нельзя вовсе (guard-writes такую копию не примет).
  // hint проверяем отдельно: /setup и validate-config показывают его КАК ЕСТЬ.
  const tmpStatus = fs.mkdtempSync(path.join(os.tmpdir(), 'conveyor-status-'));
  try {
    // Как и в проверках ссылок выше, «наружу» уводим ВЫШЕ системного temp:
    // сосед во временном каталоге сам по себе лежит в разрешённом корне.
    const outsideRepo = path.join(path.parse(tmpStatus).root, 'conveyor-outside-frontend');
    const outsideValue = path.relative(tmpStatus, outsideRepo).split(path.sep).join('/');
    fs.mkdirSync(path.join(tmpStatus, 'repos', 'autotests'), { recursive: true });
    fs.mkdirSync(path.join(tmpStatus, 'repos', 'business-analysis', '.git'), { recursive: true });
    fs.writeFileSync(
      path.join(tmpStatus, 'settings.json'),
      JSON.stringify({
        taskPrefix: 'TASK',
        repos: {
          businessAnalysis: { link: 'repos/business-analysis', mainBranch: 'main' },
          systemsAnalysis: { link: 'git@git.example.com:group/system-analysis.git', mainBranch: 'main' },
          frontend: { link: outsideValue, mainBranch: 'main' },
          backend: { link: 'repos/backend', mainBranch: 'main' },
          autoTest: { link: 'repos/autotests', mainBranch: 'main' },
        },
      }),
    );
    const rs2 = JSON.parse(runScript('core/scripts/repos-status.mjs', [tmpStatus]));
    const st = Object.fromEntries((rs2.repos || []).map((r) => [r.id, r]));
    const want = {
      systemsAnalysis: 'link-is-url',
      frontend: 'outside',
      backend: 'missing',
      autoTest: 'not-a-repo',
    };
    const stateDiff = Object.keys(want).filter((k) => !st[k] || st[k].state !== want[k]);
    if (!stateDiff.length) ok('repos-status: состояния link-is-url / outside / missing / not-a-repo различаются');
    else
      bad(
        'repos-status: состояния разошлись: ' +
          stateDiff.map((k) => `${k}→${st[k] ? st[k].state : '(нет)'} (ждали ${want[k]})`).join(', '),
      );
    const noHint = Object.keys(want).filter((k) => !(st[k] && typeof st[k].hint === 'string' && st[k].hint.trim()));
    if (!noHint.length) ok('repos-status: у каждой проблемы есть готовая к показу подсказка');
    else bad('repos-status: подсказки нет у: ' + noHint.join(', '));
    // not-a-repo — каталог СУЩЕСТВУЕТ и не пуст, а `git clone` в непустой
    // каталог не выполняется вовсе. Подсказка «склонируйте сюда» без слова о
    // том, что делать с каталогом, отправляет человека на ошибку git.
    const naHint = String((st['autoTest'] || {}).hint || '');
    if (/очист/i.test(naHint) && /переимен/i.test(naHint))
      ok('repos-status: подсказка not-a-repo говорит очистить или переименовать каталог');
    else bad('repos-status: подсказка not-a-repo не решает непустой каталог: ' + JSON.stringify(naHint));
    if (rs2.summary && rs2.summary.ok === 1 && rs2.summary.problems === 4)
      ok('repos-status: сводка при четырёх непригодных ссылках');
    else bad('repos-status: сводка мини-workspace: ' + JSON.stringify(rs2.summary));
  } finally {
    fs.rmSync(tmpStatus, { recursive: true, force: true });
  }

  // git-ops update: рабочая копия принадлежит разработчику, и его ветку этап
  // не переключает НИ ПРИ КАКИХ условиях. Фикстура — настоящий git-репозиторий:
  // проверяется наблюдаемое состояние (на какой ветке осталась копия), а не
  // текст скрипта. Legacy-флаг `--kind cache` включал здесь checkout main —
  // передаём его специально: устаревший вызов из стейджа не должен воскресить
  // переключение.
  // Копия лежит ВНУТРИ временного workspace: тот же живой репозиторий —
  // единственная фикстура, на которой repos-status может ЗАПОЛНИТЬ branch и
  // clean. У поддельных каталогов `.git` (обе «ok»-фикстуры выше) git падает,
  // и оба поля там всегда null — то есть не проверяются ничем.
  const liveWs = fs.mkdtempSync(path.join(os.tmpdir(), 'conveyor-live-'));
  const liveRepo = path.join(liveWs, 'repos', 'backend');
  try {
    fs.mkdirSync(liveRepo, { recursive: true });
    fs.writeFileSync(
      path.join(liveWs, 'settings.json'),
      JSON.stringify({
        taskPrefix: 'TASK',
        repos: {
          systemsAnalysis: { link: '', mainBranch: 'main' },
          frontend: { link: '', mainBranch: 'main' },
          backend: { link: 'repos/backend', mainBranch: 'main' },
          autoTest: { link: '', mainBranch: 'main' },
        },
      }),
    );
    const g = (a) => spawnSync('git', a, { cwd: liveRepo, encoding: 'utf8' });
    g(['init', '--quiet']);
    fs.writeFileSync(path.join(liveRepo, 'README.md'), '# fixture\n');
    g(['add', '-A']);
    g(['-c', 'user.email=check@conveyor.local', '-c', 'user.name=check', '-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', 'init']);
    g(['branch', '-m', 'main']);
    g(['checkout', '--quiet', '-b', 'TASK-1-feature']);
    const branchNow = () => g(['rev-parse', '--abbrev-ref', 'HEAD']).stdout.trim();
    if (branchNow() !== 'TASK-1-feature') {
      bad('git-ops update: фикстура git-репозитория не собралась (есть ли git в PATH?)');
    } else {
      const upd = JSON.parse(
        runScript('core/scripts/git-ops.mjs', ['update', '--path', liveRepo, '--main', 'main', '--mode', 'read', '--kind', 'cache']),
      );
      if (upd.ok === true && branchNow() === 'TASK-1-feature')
        ok('git-ops update: ветка рабочей копии не переключается (в том числе с legacy --kind cache)');
      else bad('git-ops update: копия оказалась на ветке ' + branchNow() + ': ' + JSON.stringify(upd));

      // /setup печатает branch и clean в таблице «что настроено»: пустые поля
      // на исправной копии человек читает как «git недоступен».
      const liveStatus = () =>
        ((JSON.parse(runScript('core/scripts/repos-status.mjs', [liveWs])).repos || []).find((r) => r.id === 'backend')) || {};
      const liveClean = liveStatus();
      if (liveClean.state === 'ok' && liveClean.branch === 'TASK-1-feature' && liveClean.clean === true)
        ok('repos-status: на живой копии branch — текущая ветка, clean=true у чистого дерева');
      else bad('repos-status: branch/clean на живой копии: ' + JSON.stringify(liveClean));

      // Второй замер обязателен: без него clean=true неотличим от константы.
      fs.writeFileSync(path.join(liveRepo, 'dirty.txt'), 'не закоммичено\n');
      const liveDirty = liveStatus();
      if (liveDirty.state === 'ok' && liveDirty.branch === 'TASK-1-feature' && liveDirty.clean === false)
        ok('repos-status: незакоммиченная правка → clean=false (ветка та же)');
      else bad('repos-status: грязное дерево не отличено от чистого: ' + JSON.stringify(liveDirty));
    }
  } finally {
    fs.rmSync(liveWs, { recursive: true, force: true, maxRetries: 3 });
  }

  // analysis-head удалена: этап спецификации сам вносит правки и знает свой
  // дифф, реконструировать головной ref больше не по чему. Регрессия здесь —
  // вернувшаяся подкоманда, поэтому ждём именно отказ dispatch.
  const ah = runScriptFull(
    'core/scripts/git-ops.mjs',
    ['analysis-head', '--path', repoSA, '--branch', 'TASK-1-analysis', '--main', 'main'],
    '',
    tmp,
  );
  const ahObj = JSON.parse(ah.stdout || '{}');
  if (ah.status !== 0 && ahObj.ok === false && /неизвестная подкоманда/.test(String(ahObj.error)))
    ok('git-ops: подкоманда analysis-head удалена');
  else bad('git-ops: analysis-head отвечает как подкоманда: ' + JSON.stringify({ status: ah.status, out: ahObj }));

  const vcLinks = vcCtxOf(JSON.stringify({ cwd: tmp }));
  if (vcLinks.includes('frontend') && vcLinks.includes('autoTest'))
    ok('validate-config: предупреждает о незаданных ссылках репозиториев');
  else bad('validate-config: нет предупреждения о незаданных ссылках: ' + JSON.stringify(vcLinks));
  if (vcLinks.includes('implement-plan') && vcLinks.includes('implement-auto-test'))
    ok('validate-config: называет заблокированные этапы');
  else bad('validate-config: нет списка заблокированных этапов: ' + JSON.stringify(vcLinks));

  // guard-writes: deny outside allowed roots
  const outside = process.platform === 'win32' ? 'C:/Windows/x.txt' : '/etc/x.txt';
  const gwOut = JSON.parse(
    runScript('core/scripts/guard-writes.mjs', [], JSON.stringify({ cwd: tmp, tool_input: { file_path: outside } })),
  );
  if (gwOut.hookSpecificOutput.permissionDecision === 'deny') ok('guard-writes: deny вне корней');
  else bad('guard-writes: не заблокировал запись вне корней');

  // guard-writes: allow inside workspace (empty output = allow)
  const gwIn = runScript('core/scripts/guard-writes.mjs', [], JSON.stringify({ cwd: tmp, tool_input: { file_path: path.join(tmp, TASKS_DIR, 'FE/x.md') } })).trim();
  if (gwIn === '') ok('guard-writes: allow внутри workspace');
  else bad('guard-writes: неожиданный вывод для разрешённого пути: ' + gwIn);

  // guard-writes: repos.*.link в settings.json — путь ВНУТРИ корня проекта.
  // git-URL плагин не клонирует, а путь наружу (абсолютный, «../», «..») не
  // даёт рабочей копии — всё это отвергается прямо при записи (иначе /setup
  // напишет конфигурацию, с которой ни один этап не соберёт рабочую копию).
  const writeLink = (val) =>
    runScript(
      'core/scripts/guard-writes.mjs',
      [],
      JSON.stringify({
        cwd: tmp,
        tool_input: {
          file_path: path.join(tmp, 'settings.json'),
          content: JSON.stringify({ repos: { backend: { link: val } } }),
        },
      }),
    ).trim();
  const relLink = writeLink('repos/backend');
  if (relLink === '') ok('guard-writes: относительный link в settings.json разрешён');
  else bad('guard-writes: канонический link отклонён: ' + relLink);
  const linkDenied = (val) => {
    const out = writeLink(val);
    return out !== '' && JSON.parse(out).hookSpecificOutput.permissionDecision === 'deny';
  };
  // Относительный выход наружу («../repo», «..») по последствиям равен
  // абсолютному пути чужого каталога, поэтому проверяются они вместе.
  const badLinks = [
    'git@git.example.com:group/backend.git',
    process.platform === 'win32' ? 'C:/repos/backend' : '/repos/backend',
    '../outside-backend',
    '..',
  ];
  const passedLinks = badLinks.filter((v) => !linkDenied(v));
  if (!passedLinks.length) ok('guard-writes: git-URL и любой путь наружу в link ЗАБЛОКИРОВАНЫ');
  else bad('guard-writes: непригодный link прошёл: ' + passedLinks.join(' | '));

  // guard-bash: deny push --force
  const gb = JSON.parse(
    runScript('core/scripts/guard-bash.mjs', [], JSON.stringify({ cwd: tmp, tool_input: { command: 'git push --force origin main' } })),
  );
  if (gb.hookSpecificOutput.permissionDecision === 'deny') ok('guard-bash: deny push --force');
  else bad('guard-bash: не заблокировал push --force');

  // guard-bash: deny push to main branch
  const gb2 = JSON.parse(
    runScript('core/scripts/guard-bash.mjs', [], JSON.stringify({ cwd: tmp, tool_input: { command: 'git push origin main' } })),
  );
  if (gb2.hookSpecificOutput.permissionDecision === 'deny') ok('guard-bash: deny push в main');
  else bad('guard-bash: не заблокировал push в main');

  // guard-bash: ask on plain reset --hard
  const gb3 = JSON.parse(
    runScript('core/scripts/guard-bash.mjs', [], JSON.stringify({ cwd: tmp, tool_input: { command: 'git reset --hard' } })),
  );
  if (gb3.hookSpecificOutput.permissionDecision === 'ask') ok('guard-bash: ask на reset --hard');
  else bad('guard-bash: reset --hard не перевёл в ask');

  // ---- рабочая область этапа (scope) ----
  const writeTo = (p) =>
    runScript('core/scripts/guard-writes.mjs', [], JSON.stringify({ cwd: tmp, tool_input: { file_path: p } })).trim();

  // Без области в рабочие копии не пишем ВООБЩЕ: этап не запущен, значит
  // плагину там делать нечего. Раньше здесь было разрешение, и оно делало
  // условными все остальные правила — скилл забыл поставить область, гарантии
  // молча исчезли, а прогон выглядел успешным. Теперь ошибка видна сразу.
  const noScopeSA = writeTo(path.join(repoSA, 'doc.md'));
  const noScopeBE = writeTo(path.join(repoBE, 'src.js'));
  const bothDenied = [noScopeSA, noScopeBE].every(
    (o) => o && JSON.parse(o).hookSpecificOutput.permissionDecision === 'deny',
  );
  if (bothDenied && /вне этапа/.test(noScopeSA)) ok('scope: без области запись в рабочие копии запрещена');
  else bad('scope: без области запись в репо прошла: ' + JSON.stringify([noScopeSA, noScopeBE]).slice(0, 200));

  // scope: create-specification (фаза A) → писать можно только в SA
  const setOut = JSON.parse(
    runScript('core/scripts/scope.mjs', ['set', '--stage', 'create-specification', '--type', 'BE', '--task', 'TASK-1'], '', tmp),
  );
  if (setOut.ok && setOut.scope.writeRepos.join(',') === 'systemsAnalysis')
    ok('scope: create-specification (фаза A) → writeRepos=[systemsAnalysis]');
  else bad('scope: set вернул неожиданное: ' + JSON.stringify(setOut));

  // Хук досказывает сессию до конца: предупреждение об активной области идёт
  // ПОСЛЕ блока ссылок, и сбой наверху main() уносит его вместе с собой.
  const vcScope = vcCtxOf(JSON.stringify({ cwd: tmp }));
  if (vcScope.includes('create-specification') && vcScope.includes('systemsAnalysis'))
    ok('validate-config: сообщает об активной рабочей области этапа');
  else bad('validate-config: активная область не названа: ' + JSON.stringify(vcScope));

  if (writeTo(path.join(repoSA, 'doc.md')) === '') ok('scope: запись в SA (в области) разрешена');
  else bad('scope: запись в SA ошибочно заблокирована');
  const denyBE = writeTo(path.join(repoBE, 'src.js'));
  if (denyBE && JSON.parse(denyBE).hookSpecificOutput.permissionDecision === 'deny')
    ok('scope: запись в backend (вне области) ЗАБЛОКИРОВАНА');
  else bad('scope: запись в backend вне области не заблокирована');
  // Активен create-specification: свой артефакт разрешён, чужие — нет.
  if (writeTo(path.join(tmp, TASKS_DIR, 'FE/TASK-1/specification.md')) === '')
    ok('scope: артефакт своего этапа в папке задачи разрешён');
  else bad('scope: артефакт своего этапа заблокирован при активном scope');
  // intents/ пишет ТОЛЬКО этап intent; спецификация намерение лишь читает.
  const denyIntentWrite = writeTo(path.join(tmp, 'intents/INTENT-1/intent.md'));
  if (denyIntentWrite && JSON.parse(denyIntentWrite).hookSpecificOutput.permissionDecision === 'deny')
    ok('scope: intent.md на этапе спецификации ЗАБЛОКИРОВАН (его пишет этап intent)');
  else bad('scope: чужой этап смог написать intent.md');
  // repos/<незаконфигуренный> при активном этапе — deny (это чужая рабочая копия)
  const denyUnknownRepo = writeTo(path.join(tmp, 'repos/unknown/x.js'));
  if (denyUnknownRepo && JSON.parse(denyUnknownRepo).hookSpecificOutput.permissionDecision === 'deny')
    ok('scope: запись в незаконфигуренный repos/* заблокирована');
  else bad('scope: незаконфигуренный repos/* прошёл');
  if (writeTo(path.join(tmp, TASKS_DIR, 'FE/TASK-1/meta.json')) === '') ok('scope: meta.json в папке задачи разрешён');
  else bad('scope: meta.json в папке задачи заблокирован');
  // исходник в папке задачи — deny (код пишется в рабочую копию кодовой базы)
  const denyTsx = writeTo(path.join(tmp, TASKS_DIR, 'FE/TASK-1/GreetingModal.tsx'));
  if (denyTsx && JSON.parse(denyTsx).hookSpecificOutput.permissionDecision === 'deny')
    ok('scope: исходник (.tsx) в папке задачи ЗАБЛОКИРОВАН');
  else bad('scope: исходник в папке задачи прошёл');
  const denyNested = writeTo(path.join(tmp, TASKS_DIR, 'FE/TASK-1/src/util.js'));
  if (denyNested && JSON.parse(denyNested).hookSpecificOutput.permissionDecision === 'deny')
    ok('scope: исходник во вложенной папке задачи заблокирован');
  else bad('scope: вложенный исходник в папке задачи прошёл');

  // Папка задач лежит ВНУТРИ документации (docs/specs/tasks), и родительские
  // каталоги прав не дают: разрешением по ПЕРВОМУ сегменту пути («docs»)
  // переезд открыл бы запись во всю документацию фасадного репозитория —
  // ровно то, от чего правило артефактов и защищает.
  // Пробники — СВОЙ артефакт активного этапа и meta.json, а не посторонний
  // файл: посторонний отбивается правилом «артефакт чужого этапа», и проверка
  // осталась бы зелёной ровно в той регрессии, которую сторожит (`docs` снова
  // стал папкой артефактов — specification.md и meta.json в нём разрешены).
  {
    const parents = TASKS_DIR.split('/')
      .slice(0, -1)
      .map((_, i, all) => all.slice(0, i + 1).join('/'));
    const probes = ['specification.md', 'meta.json'];
    const leaked = [];
    for (const d of parents)
      for (const probe of probes) {
        const out = writeTo(path.join(tmp, d, probe));
        if (!(out && JSON.parse(out).hookSpecificOutput.permissionDecision === 'deny')) leaked.push(`${d}/${probe}`);
      }
    if (!leaked.length && parents.length)
      ok(`scope: родительские каталоги папки задач (${parents.join(', ')}) к записи закрыты — и для артефакта своего этапа`);
    else bad('scope: запись разрешена мимо папки задач: ' + (parents.length ? leaked.join(', ') : 'проверять нечего'));
  }


  // Артефакт ЧУЖОГО этапа в папке задачи — та же ошибка, что исходник, и
  // отличается только расширением: разрешение «любой *.md» её не ловит.
  // Так в 1.x один запуск первого этапа заводил артефакты сразу трёх этапов.
  // Проверяем КАЖДЫЙ производящий этап: свой артефакт проходит, чужой
  // отбивается, meta.json разрешён всем (его обновляет каждый этап).
  {
    const task1 = `${TASKS_DIR}/FE/TASK-1`;
    const artefactCases = [
      { stage: 'intent', task: 'INTENT-9', own: 'intents/INTENT-9/intent.md', foreign: `${task1}/plan.md` },
      { stage: 'create-specification', type: 'FE', own: `${task1}/specification.md`, foreign: `${task1}/plan.md` },
      { stage: 'create-plan', type: 'FE', own: `${task1}/plan.md`, foreign: `${task1}/specification.md` },
      { stage: 'implement-plan', type: 'FE', own: `${task1}/plan.md`, foreign: `${task1}/autotest-plan.md` },
      { stage: 'create-autotest-plan', type: 'FE', own: `${task1}/autotest-plan.md`, foreign: `${task1}/report-auto-test.md` },
      // Реализация автотестов отмечает «Статус» в плане; отчёт о прогоне —
      // артефакт run-auto-test, и заводить его этапом раньше нельзя.
      { stage: 'implement-auto-test', type: 'FE', own: `${task1}/autotest-plan.md`, foreign: `${task1}/report-auto-test.md` },
      { stage: 'run-auto-test', type: 'FE', own: `${task1}/report-auto-test.md`, foreign: `${task1}/autotest-plan.md` },
    ];
    const broken = [];
    for (const c of artefactCases) {
      const setArgs = ['set', '--stage', c.stage, '--task', c.task || 'TASK-1'];
      if (c.type) setArgs.push('--type', c.type);
      runScript('core/scripts/scope.mjs', setArgs, '', tmp);
      const ownOut = writeTo(path.join(tmp, c.own));
      if (ownOut !== '') broken.push(`${c.stage}: свой ${path.basename(c.own)} заблокирован`);
      const foreignOut = writeTo(path.join(tmp, c.foreign));
      const denied = foreignOut && JSON.parse(foreignOut).hookSpecificOutput.permissionDecision === 'deny';
      if (!denied) broken.push(`${c.stage}: чужой ${path.basename(c.foreign)} ПРОШЁЛ`);
      if (writeTo(path.join(tmp, TASKS_DIR, 'FE/TASK-1/meta.json')) !== '')
        broken.push(`${c.stage}: meta.json заблокирован`);
    }
    // Возвращаем область, которая была активна до блока: следующие проверки
    // (исходники в папке интента, пробный файл в корне) рассчитывают на неё.
    runScript(
      'core/scripts/scope.mjs',
      ['set', '--stage', 'create-specification', '--type', 'BE', '--task', 'TASK-1'],
      '',
      tmp,
    );
    if (!broken.length)
      ok(`scope: на каждом из ${artefactCases.length} этапов пишется только свой артефакт (+ meta.json)`);
    else bad('scope: артефакты этапов — ' + broken.join('; '));

    // Новый этап без записи в таблице получил бы дыру молча: правило
    // применяется только к известным этапам.
    const noEntry = STAGE_NAMES.filter((s) => !(s in STAGE_ARTIFACTS));
    if (!noEntry.length) ok('config: у каждого этапа из STAGE_NAMES объявлен свой артефакт');
    else bad('config: этапы без записи в STAGE_ARTIFACTS: ' + noEntry.join(', '));
  }
  // то же правило в intents/: интент — документ, исходникам в нём не место
  const denyIntentTsx = writeTo(path.join(tmp, 'intents/INTENT-1/hack.tsx'));
  if (denyIntentTsx && JSON.parse(denyIntentTsx).hookSpecificOutput.permissionDecision === 'deny')
    ok('scope: исходник (.tsx) в папке интента ЗАБЛОКИРОВАН');
  else bad('scope: исходник в папке интента прошёл');
  const denyIntentNested = writeTo(path.join(tmp, 'intents/INTENT-1/src/util.js'));
  if (denyIntentNested && JSON.parse(denyIntentNested).hookSpecificOutput.permissionDecision === 'deny')
    ok('scope: исходник во вложенной папке интента заблокирован');
  else bad('scope: вложенный исходник в папке интента прошёл');
  if (!fs.existsSync(path.join(tmp, '.cache'))) ok('scope: .cache в workspace НЕ создаётся (файл области в temp)');
  else bad('scope: .cache появился в workspace при локальных ссылках');
  // пробный файл в корне workspace при активном этапе — deny
  const probeDeny = writeTo(path.join(tmp, 'test-write.txt'));
  if (probeDeny && JSON.parse(probeDeny).hookSpecificOutput.permissionDecision === 'deny')
    ok('scope: пробный файл в корне workspace заблокирован');
  else bad('scope: test-write.txt в корне workspace прошёл');

  // scope: implement-plan BE → наоборот
  runScript('core/scripts/scope.mjs', ['set', '--stage', 'implement-plan', '--type', 'BE'], '', tmp);
  const denySA = writeTo(path.join(repoSA, 'doc.md'));
  if (denySA && JSON.parse(denySA).hookSpecificOutput.permissionDecision === 'deny' && writeTo(path.join(repoBE, 'src.js')) === '')
    ok('scope: implement-plan(BE) — backend разрешён, SA заблокирован');
  else bad('scope: implement-plan(BE) скоупинг не сработал');

  // read-only этап: create-plan → никакие репо не пишутся
  runScript('core/scripts/scope.mjs', ['set', '--stage', 'create-plan', '--type', 'BE'], '', tmp);
  const denyBoth = writeTo(path.join(repoBE, 'src.js'));
  if (denyBoth && JSON.parse(denyBoth).hookSpecificOutput.permissionDecision === 'deny')
    ok('scope: create-plan — запись в репо запрещена (только артефакты)');
  else bad('scope: create-plan не заблокировал запись в репо');

  // --write none: фаза B спецификации снимает право записи в анализ
  const noneOut = JSON.parse(
    runScript('core/scripts/scope.mjs', ['set', '--stage', 'create-specification', '--type', 'BE', '--write', 'none'], '', tmp),
  );
  if (noneOut.ok && noneOut.scope.writeRepos.length === 0) ok('scope: --write none → writeRepos=[]');
  else bad('scope: --write none не сработал: ' + JSON.stringify(noneOut));
  const denySAphaseB = writeTo(path.join(repoSA, 'doc.adoc'));
  if (denySAphaseB && JSON.parse(denySAphaseB).hookSpecificOutput.permissionDecision === 'deny')
    ok('scope: в фазе B запись в анализ заблокирована');
  else bad('scope: фаза B не заблокировала запись в анализ');
  // --write без значения — ошибка, а не «права по умолчанию»: потерянное
  // значение не должно тихо вернуть фазе B право писать в анализ.
  const bareWrite = JSON.parse(
    runScript('core/scripts/scope.mjs', ['set', '--stage', 'create-specification', '--type', 'BE', '--write'], '', tmp),
  );
  const denySAstill = writeTo(path.join(repoSA, 'doc2.adoc'));
  if (
    bareWrite.ok === false &&
    denySAstill &&
    JSON.parse(denySAstill).hookSpecificOutput.permissionDecision === 'deny'
  )
    ok('scope: --write без значения — ошибка, область не перезаписана');
  else bad('scope: --write без значения не отклонён: ' + JSON.stringify(bareWrite));
  // То же правило для остальных флагов со значением. `--type --task TASK-9`
  // (незакавыченная пустая подстановка) не должно дать тип null и область
  // по умолчанию: BE-задача получила бы запись во frontend вместо backend.
  const bareType = JSON.parse(
    runScript('core/scripts/scope.mjs', ['set', '--stage', 'implement-plan', '--type', '--task', 'TASK-9'], '', tmp),
  );
  const scopeAfterBareType = JSON.parse(runScript('core/scripts/scope.mjs', ['show'], '', tmp));
  if (bareType.ok === false && scopeAfterBareType.scope.stage === 'create-specification')
    ok('scope: --type без значения — ошибка, область не перезаписана');
  else bad('scope: --type без значения не отклонён: ' + JSON.stringify(bareType));
  // --task без значения раньше писал в область taskId:true
  const bareTask = JSON.parse(
    runScript('core/scripts/scope.mjs', ['set', '--stage', 'create-specification', '--type', 'BE', '--task'], '', tmp),
  );
  if (bareTask.ok === false) ok('scope: --task без значения — ошибка, а не taskId:true');
  else bad('scope: --task без значения принят: ' + JSON.stringify(bareTask));
  // пустой список — такое же потерянное значение, а не синоним none
  const emptyWrite = JSON.parse(
    runScript('core/scripts/scope.mjs', ['set', '--stage', 'create-specification', '--type', 'BE', '--write', ''], '', tmp),
  );
  const commaWrite = JSON.parse(
    runScript('core/scripts/scope.mjs', ['set', '--stage', 'create-specification', '--type', 'BE', '--write', ','], '', tmp),
  );
  if (emptyWrite.ok === false && commaWrite.ok === false)
    ok('scope: пустой --write — ошибка, а не необъявленный синоним none');
  else bad('scope: пустой --write принят как none: ' + JSON.stringify([emptyWrite, commaWrite]));
  // план автотестов читает автотесты, но не пишет никуда
  const apOut = JSON.parse(
    runScript('core/scripts/scope.mjs', ['set', '--stage', 'create-autotest-plan', '--type', 'FE'], '', tmp),
  );
  if (apOut.ok && apOut.scope.writeRepos.length === 0) ok('scope: create-autotest-plan → writeRepos=[]');
  else bad('scope: create-autotest-plan: ' + JSON.stringify(apOut));

  // clear снимает привязку к ЭТАПУ, но не открывает всё: артефакты остаются
  // артефактами, а рабочие копии — закрытыми до следующего этапа.
  runScript('core/scripts/scope.mjs', ['clear'], '', tmp);
  const afterClearMd = writeTo(path.join(tmp, TASKS_DIR, 'FE/TASK-1/manual.md'));
  if (afterClearMd === '') ok('scope: после clear артефакт (*.md) в папке задачи разрешён');
  else bad('scope: после clear артефакт заблокирован: ' + afterClearMd.slice(0, 160));
  const noScopeSrcTask = writeTo(path.join(tmp, TASKS_DIR, 'FE/TASK-1/manual.tsx'));
  if (noScopeSrcTask && JSON.parse(noScopeSrcTask).hookSpecificOutput.permissionDecision === 'deny')
    ok('scope: исходник в папке задачи запрещён и БЕЗ области');
  else bad('scope: исходник в папке задачи прошёл без области');
  const noScopeSrcIntent = writeTo(path.join(tmp, 'intents/INTENT-1/manual.tsx'));
  if (noScopeSrcIntent && JSON.parse(noScopeSrcIntent).hookSpecificOutput.permissionDecision === 'deny')
    ok('scope: исходник в папке интента запрещён и БЕЗ области');
  else bad('scope: исходник в папке интента прошёл без области');

  // Регистр пути — проверяем ИМЕННО без области: при активном этапе такой путь
  // отбивается общим правилом «запись только в папки артефактов», и дыра под
  // ним не видна. Файловая система Windows регистр не различает, а
  // realpathSync сохраняет регистр вызывающего: пока папку артефактов искали
  // сравнением строк, `<ws>/Docs/Specs/Tasks/FE/TASK-1/x.tsx` физически
  // ложился в папку задачи, но правилом «только *.md/meta.json» не считался.
  {
    const shuffled = TASKS_DIR.split('/')
      .map((seg) => seg[0].toUpperCase() + seg.slice(1))
      .join('/');
    const out = writeTo(path.join(tmp, shuffled, 'FE/TASK-1/GreetingModal.tsx'));
    if (out && JSON.parse(out).hookSpecificOutput.permissionDecision === 'deny')
      ok(`scope: исходник в папке задачи с другим регистром пути (${shuffled}) запрещён и БЕЗ области`);
    else bad(`scope: другой регистр пути (${shuffled}) обходит правило артефактов без области`);
  }
  if (!fs.existsSync(scopeFilePath(tmp))) ok('scope: clear удаляет файл области из temp');
  else bad('scope: clear не удалил файл области');

  // ---- защита от обходов (findings верификации) ----
  const runBash = (cmd) =>
    runScript('core/scripts/guard-bash.mjs', [], JSON.stringify({ cwd: tmp, tool_input: { command: cmd } })).trim();
  const decisionOf = (out) => (out ? JSON.parse(out).hookSpecificOutput.permissionDecision : 'allow');

  runScript('core/scripts/scope.mjs', ['set', '--stage', 'create-specification', '--type', 'FE'], '', tmp);

  // Папка задачи появляется при записи meta.json: сам каталог — не *.md и не
  // meta.json, поэтому mkdir по нему guard запрещает (обе формы, с -p и без),
  // а подсказка отказа говорит про исходники и уводит в сторону. Это опора
  // текста create-specification: он заводит до ДВУХ таких папок и предписывает
  // Write, а не mkdir.
  const mkdirTask = [`mkdir ${TASKS_DIR}/FE`, `mkdir -p ${TASKS_DIR}/FE/TASK-12`].map((c) => decisionOf(runBash(c)));
  if (mkdirTask.every((d) => d === 'deny') && writeTo(path.join(tmp, TASKS_DIR, 'FE/TASK-12/meta.json')) === '')
    ok('guard-bash: mkdir папки задачи запрещён, запись meta.json разрешена');
  else bad('guard-bash: mkdir папки задачи: ' + mkdirTask.join(', '));

  // cd-трекинг: относительный редирект после cd в чужой репозиторий
  if (decisionOf(runBash('cd repos/backend && echo hack > src.js')) === 'deny') ok('guard-bash: cd-трекинг ловит редирект в чужой репо');
  else bad('guard-bash: cd + редирект в чужой репо не заблокирован');

  // tee в чужой репозиторий
  if (decisionOf(runBash(`tee ${repoBE.replace(/\\/g, '/')}/x.txt`)) === 'deny') ok('guard-bash: tee вне области заблокирован');
  else bad('guard-bash: tee вне области прошёл');

  // подстановка в цели — ask
  if (decisionOf(runBash('echo x > $HOME/evil.txt')) === 'ask') ok('guard-bash: цель с подстановкой → ask');
  else bad('guard-bash: цель с подстановкой не ask');

  // cmd-идиома Windows: `> nul` создаёт файл — deny
  if (decisionOf(runBash('dir /b .env > nul')) === 'deny') ok('guard-bash: редирект в nul (cmd-идиома) заблокирован');
  else bad('guard-bash: > nul прошёл — создастся файл nul');

  // git-мутация в чужом репозитории — ask
  if (decisionOf(runBash(`git -C ${repoBE.replace(/\\/g, '/')} checkout main`)) === 'ask') ok('guard-bash: git checkout вне области → ask');
  else bad('guard-bash: git-мутация вне области не ask');

  // rm в чужом репозитории — deny
  if (decisionOf(runBash(`rm -rf ${repoBE.replace(/\\/g, '/')}/src`)) === 'deny') ok('guard-bash: rm вне области заблокирован');
  else bad('guard-bash: rm вне области прошёл');

  // прямое редактирование scope-файла — deny
  const scopeDeny = writeTo(scopeFilePath(tmp));
  if (scopeDeny && JSON.parse(scopeDeny).hookSpecificOutput.permissionDecision === 'deny')
    ok('scope: прямое редактирование файла области запрещено');
  else bad('scope: файл области можно перезаписать напрямую');

  // повреждённый scope → fail-closed для репозиториев
  fs.writeFileSync(scopeFilePath(tmp), '{broken');
  const corruptDeny = writeTo(path.join(repoBE, 'src.js'));
  if (corruptDeny && JSON.parse(corruptDeny).hookSpecificOutput.permissionDecision === 'deny')
    ok('scope: повреждённый файл области — fail-closed для репо');
  else bad('scope: повреждённый файл области открыл запись');

  // устаревший scope (старше TTL) игнорируется
  fs.writeFileSync(
    scopeFilePath(tmp),
    JSON.stringify({ stage: 'create-plan', writeRepos: [], setAt: new Date(Date.now() - 9 * 3600 * 1000).toISOString() }),
  );
  // Битый settings.json не должен «кирпичить» сессию невнятной ошибкой:
  // раньше любая команда, вплоть до `echo hi`, получала deny с текстом
  // «внутренняя ошибка — Cannot read property …». Отказ остаётся (правила прав
  // строятся на конфигурации), но причина обязана быть названа. При этом
  // guard-writes остаётся fail-open — иначе сам settings.json не починить.
  {
    const brokenWs = fs.mkdtempSync(path.join(os.tmpdir(), 'conveyor-broken-'));
    try {
      fs.writeFileSync(path.join(brokenWs, 'settings.json'), '{broken json');
      const bashOut = runScript(
        'core/scripts/guard-bash.mjs',
        [],
        JSON.stringify({ cwd: brokenWs, tool_input: { command: 'echo hi' } }),
      ).trim();
      const bashDec = bashOut ? JSON.parse(bashOut).hookSpecificOutput : null;
      const named = bashDec && /settings\.json/.test(bashDec.permissionDecisionReason || '');
      const noStack = bashDec && !/Cannot read propert|undefined/.test(bashDec.permissionDecisionReason || '');
      if (bashDec && bashDec.permissionDecision === 'deny' && named && noStack)
        ok('guard-bash: битый settings.json — отказ с названной причиной, а не «внутренняя ошибка»');
      else bad('guard-bash: битый settings.json — ' + JSON.stringify(bashDec));

      const writeOut = runScript(
        'core/scripts/guard-writes.mjs',
        [],
        JSON.stringify({ cwd: brokenWs, tool_input: { file_path: path.join(brokenWs, 'settings.json') } }),
      ).trim();
      if (writeOut === '') ok('guard-writes: битый settings.json можно починить (fail-open на запись)');
      else bad('guard-writes: правка битого settings.json заблокирована: ' + writeOut.slice(0, 160));

      const scopeOut = runScriptFull('core/scripts/scope.mjs', ['set', '--stage', 'intent', '--task', 'I-1'], '', brokenWs);
      let scopeObj = {};
      try {
        scopeObj = JSON.parse(scopeOut.stdout);
      } catch {
        /* проверка ниже сообщит */
      }
      if (scopeObj.ok === false && scopeOut.status !== 0 && /settings\.json/.test(scopeObj.error || ''))
        ok('scope.mjs: битый settings.json — отказ, а не область с пустыми правами');
      else bad('scope.mjs: на битом конфиге вернул ' + JSON.stringify(scopeObj).slice(0, 160));

      // .env-каталог: скрипты с контрактом «всегда JSON» не должны падать стеком
      fs.writeFileSync(path.join(brokenWs, 'settings.json'), JSON.stringify({ taskPrefix: 'TASK', repos: {} }));
      fs.mkdirSync(path.join(brokenWs, '.env'));
      const rsOut = runScriptFull('core/scripts/repos-status.mjs', [brokenWs]);
      let rsObj = null;
      try {
        rsObj = JSON.parse(rsOut.stdout);
      } catch {
        /* остаётся null */
      }
      if (rsObj) ok('lib/config: нечитаемый .env не роняет скрипты — контракт JSON сохранён');
      else bad('lib/config: .env-каталог сломал вывод: ' + String(rsOut.stdout).slice(0, 160));
    } finally {
      fs.rmSync(brokenWs, { recursive: true, force: true });
    }
  }

  // Обход git-гардов через глобальные опции git. Разбор аргументов — точка,
  // от которой зависит, найдут ли запреты, к чему прицепиться: если «подкоманда»
  // определена неверно, ни push --force, ни push в основную ветку не сработают.
  // Прежний разбор пропускал `-`-флаг, но не съедал ЗНАЧЕНИЕ пробельных опций,
  // и `git --git-dir <path> push --force` проходил как разрешённый.
  {
    const nl = String.fromCharCode(10);
    const bs = String.fromCharCode(92);
    const gitCases = [
      ['git push --force origin main', 'deny', 'базлайн'],
      ['git --git-dir /r/.git push --force origin main', 'deny', 'пробельный --git-dir'],
      ['git --git-dir /r/.git --work-tree /r push origin main', 'deny', '--git-dir + --work-tree'],
      ['git --namespace ns push origin main', 'deny', 'пробельный --namespace'],
      ['git --git-dir=/r/.git push origin main', 'deny', '=-форма'],
      ['git ' + bs + nl + 'push --force origin main', 'deny', 'продолжение строки'],
      ['git push origin +main', 'deny', 'refspec +main = форс в main'],
      ['git push origin HEAD:refs/heads/main', 'deny', 'полный refspec'],
      ['git -C /r push --force origin main', 'deny', '-C (закрыто ранее)'],
      ['git push origin feature/TASK-1', 'ask', 'обычный push — подтверждение'],
      ['git status', 'allow', 'безобидная команда'],
    ];
    const wrong = [];
    for (const [cmd, want, label] of gitCases) {
      const out = runBash(cmd);
      const got = out ? JSON.parse(out).hookSpecificOutput.permissionDecision : 'allow';
      if (got !== want) wrong.push(`${label}: ${got} вместо ${want}`);
    }
    if (!wrong.length) ok(`guard-bash: ${gitCases.length} форм git-команд классифицированы верно`);
    else bad('guard-bash: обход git-гардов — ' + wrong.join('; '));
  }

  // Протухшая область для ЗАПРЕТОВ равна активной: иначе длинная сессия молча
  // теряет защиту посреди работы. Снимает её SessionStart — и говорит об этом.
  const staleWrite = writeTo(path.join(repoBE, 'src.js'));
  if (staleWrite && JSON.parse(staleWrite).hookSpecificOutput.permissionDecision === 'deny')
    ok('scope: устаревшая область продолжает запрещать (защита не исчезает по TTL)');
  else bad('scope: устаревшая область открыла запись в репо');
  runScript('core/scripts/scope.mjs', ['clear'], '', tmp);

  // scope.mjs валидация аргументов. Отказ должен быть заметен и вызывающему
  // скрипту, и модели: ненулевой код возврата И причина в тексте.
  const badStage = runScriptFull('core/scripts/scope.mjs', ['set', '--stage', 'implment'], '', tmp);
  if (badStage.status === 1 && badStage.stdout.includes('неизвестный этап'))
    ok('scope: неизвестный этап отклоняется с кодом 1');
  else bad(`scope: опечатка в этапе не отлавливается: код ${badStage.status}, вывод: ${(badStage.stdout || badStage.stderr).trim()}`);

  // Парная проверка: без неё регрессия «всегда единица» выглядит как успех —
  // код 1 у отказа перестал бы что-либо означать.
  const okStage = runScriptFull('core/scripts/scope.mjs', ['set', '--stage', 'create-plan', '--type', 'BE'], '', tmp);
  if (okStage.status === 0) ok('scope: корректный set возвращает код 0');
  else bad(`scope: корректный set вернул код ${okStage.status}: ${(okStage.stdout || okStage.stderr).trim()}`);
  runScript('core/scripts/scope.mjs', ['clear'], '', tmp); // проверки ниже ждут «области нет»

  // Отказ от неизвестного флага проверяется так же по двум признакам: код
  // возврата и названный флаг в тексте. Здесь ещё и разобранный JSON.
  const runScope = (argv) => {
    const r = runScriptFull('core/scripts/scope.mjs', argv, '', tmp);
    return { code: r.status, out: JSON.parse(r.stdout || '{}') };
  };

  // Опечатка в имени флага СО значением раньше проходила молча: `--tpye BE`
  // терял тип и выдавал BE-задаче запись во frontend вместо backend.
  const typoFlag = runScope(['set', '--stage', 'implement-plan', '--tpye', 'BE', '--task', 'TASK-1']);
  if (typoFlag.code !== 0 && typoFlag.out.ok === false && typoFlag.out.error.includes('--tpye'))
    ok('scope: опечатка в имени флага (--tpye) отклоняется с названием флага');
  else bad('scope: опечатка в имени флага принята: ' + JSON.stringify(typoFlag));

  // Выдуманный флаг тоже игнорировался молча: фаза B спецификации сохраняла
  // запись в анализ, хотя вызывающий думал, что её снял.
  const inventedFlag = runScope(['set', '--stage', 'create-specification', '--type', 'BE', '--no-write', 'true']);
  if (inventedFlag.code !== 0 && inventedFlag.out.ok === false && inventedFlag.out.error.includes('--no-write'))
    ok('scope: выдуманный флаг (--no-write) отклоняется');
  else bad('scope: выдуманный флаг принят: ' + JSON.stringify(inventedFlag));

  // clear флагов не принимает вовсе — и говорит про неизвестный флаг, а не
  // про потерянное значение (иначе вызывающий начнёт подбирать значение).
  const clearFlag = runScope(['clear', '--force']);
  if (
    clearFlag.code !== 0 &&
    clearFlag.out.ok === false &&
    clearFlag.out.error.includes('--force') &&
    !clearFlag.out.error.includes('требует значение')
  )
    ok('scope: clear --force — неизвестный флаг, а не «требует значение»');
  else bad('scope: clear --force принят или ошибка не про флаг: ' + JSON.stringify(clearFlag));

  // Пропуск --type даёт тот же отказ, что и опечатка в его имени: на
  // implement-plan область считается по типу, и BE-задача без --type получила
  // бы запись во frontend вместо backend. У set тип обязателен.
  const noType = runScope(['set', '--stage', 'implement-plan', '--task', 'TASK-1']);
  const scopeAfterNoType = JSON.parse(runScript('core/scripts/scope.mjs', ['show'], '', tmp));
  if (noType.code !== 0 && noType.out.ok === false && noType.out.error.includes('--type') && scopeAfterNoType.state === 'none')
    ok('scope: set без --type отклоняется, область не установлена');
  else bad('scope: set без --type принят: ' + JSON.stringify(noType));

  // У intent типа задачи НЕТ вовсе (FE/BE решает системный аналитик позже),
  // поэтому обязательный --type сделал бы этап невыполнимым, а придуманный
  // «FE» — записал бы в область неправду. Тип у такого этапа запрещён: иначе
  // скопированная из соседнего этапа строка молча проходит.
  const intentWithType = runScope(['set', '--stage', 'intent', '--type', 'FE', '--task', 'INTENT-7']);
  const scopeAfterIntentType = JSON.parse(runScript('core/scripts/scope.mjs', ['show'], '', tmp));
  if (
    intentWithType.code !== 0 &&
    intentWithType.out.ok === false &&
    intentWithType.out.error.includes('--type') &&
    intentWithType.out.error.includes('intent') &&
    scopeAfterIntentType.state === 'none'
  )
    ok('scope: --type у этапа без типа (intent) отклоняется, область не установлена');
  else bad('scope: --type у intent принят: ' + JSON.stringify(intentWithType));

  const intentSet = runScope(['set', '--stage', 'intent', '--task', 'INTENT-7']);
  const intentWriteWhileDisabled = runScope([
    'set', '--stage', 'intent', '--task', 'INTENT-7', '--write', 'businessAnalysis',
  ]);
  if (
    intentSet.code === 0 &&
    intentSet.out.scope.taskType === null &&
    intentSet.out.scope.taskId === 'INTENT-7' &&
    intentSet.out.scope.writeRepos.length === 0 &&
    intentWriteWhileDisabled.code !== 0
  )
    ok('scope: intent при businessAnalysis.update=false не получает запись в репозиторий');
  else bad('scope: intent без --type не принят: ' + JSON.stringify(intentSet));

  runScript('core/scripts/scope.mjs', ['clear'], '', tmp);
  const intentSettingsPath = path.join(tmp, 'settings.json');
  const intentSettings = JSON.parse(fs.readFileSync(intentSettingsPath, 'utf8'));
  intentSettings.repos.businessAnalysis.update = true;
  fs.writeFileSync(intentSettingsPath, JSON.stringify(intentSettings, null, 2));
  const intentWriteEnabled = runScope([
    'set', '--stage', 'intent', '--task', 'INTENT-8', '--write', 'businessAnalysis',
  ]);
  if (
    intentWriteEnabled.code === 0 &&
    intentWriteEnabled.out.scope.writeRepos.join(',') === 'businessAnalysis'
  )
    ok('scope: intent при businessAnalysis.update=true получает запись только в businessAnalysis');
  else bad('scope: update=true не открыл businessAnalysis: ' + JSON.stringify(intentWriteEnabled));
  runScript('core/scripts/scope.mjs', ['clear'], '', tmp);
  intentSettings.repos.businessAnalysis.update = false;
  fs.writeFileSync(intentSettingsPath, JSON.stringify(intentSettings, null, 2));

  // Каталог интента появляется при записи артефакта: сам каталог — не *.md и
  // не meta.json, поэтому mkdir по нему guard запрещает (обе формы, с -p и
  // без). Это опора текста стейджа: он предписывает Write, а не mkdir.
  const mkdirIntent = ['mkdir intents/INTENT-7', 'mkdir -p intents/INTENT-7'].map((c) => decisionOf(runBash(c)));
  if (mkdirIntent.every((d) => d === 'deny') && writeTo(path.join(tmp, 'intents/INTENT-7/intent.md')) === '')
    ok('guard-bash: mkdir каталога интента запрещён, запись intent.md разрешена');
  else bad('guard-bash: mkdir каталога интента: ' + mkdirIntent.join(', '));

  runScript('core/scripts/scope.mjs', ['clear'], '', tmp);

  // Легальные вызовы строгостью не задеты
  const legalSet = runScope(['set', '--stage', 'implement-plan', '--type', 'BE', '--task', 'TASK-3']);
  const legalNone = runScope(['set', '--stage', 'create-specification', '--type', 'BE', '--write', 'none']);
  const legalShow = runScope(['show']);
  const legalClear = runScope(['clear']);
  if (
    legalSet.code === 0 &&
    legalSet.out.scope.writeRepos.join(',') === 'backend' &&
    legalSet.out.scope.taskId === 'TASK-3' &&
    legalNone.code === 0 &&
    legalNone.out.scope.writeRepos.length === 0 &&
    legalShow.code === 0 &&
    legalShow.out.scope.stage === 'create-specification' &&
    legalClear.code === 0 &&
    legalClear.out.cleared === true
  )
    ok('scope: легальные set/--write none/show/clear работают по-прежнему');
  else
    bad('scope: легальный вызов сломан: ' + JSON.stringify([legalSet, legalNone, legalShow, legalClear]));

  // Токен без двух дефисов парсер складывал в args._, который никто не читает,
  // — потерянный дефис отказывал так же тихо, как неизвестный флаг: фаза B
  // спецификации сохраняла запись в анализ, хотя вызывающий её снимал.
  const lostDash = runScope(['set', '--stage', 'create-specification', '--type', 'BE', '-write', 'none']);
  if (lostDash.code !== 0 && lostDash.out.ok === false && lostDash.out.error.includes('-write'))
    ok('scope: потерянный дефис (-write) отклоняется с названием аргумента');
  else bad('scope: потерянный дефис принят: ' + JSON.stringify(lostDash));

  // Пробел в списке --write отрезал хвост так же молча: запись разрешалась
  // только frontend, а backend выбрасывался.
  const spacedList = runScope(['set', '--stage', 'implement-plan', '--type', 'BE', '--write', 'frontend,', 'backend']);
  if (spacedList.code !== 0 && spacedList.out.ok === false && spacedList.out.error.includes('backend'))
    ok('scope: хвост списка --write через пробел отклоняется');
  else bad('scope: хвост списка --write молча выброшен: ' + JSON.stringify(spacedList));
  runScript('core/scripts/scope.mjs', ['clear'], '', tmp);

  // фолбэк workspace через CLAUDE_PROJECT_DIR (cd наружу не отключает guard)
  const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'conveyor-outside-'));
  try {
    runScript('core/scripts/scope.mjs', ['set', '--stage', 'create-specification', '--type', 'FE'], '', tmp);
    const denyOut = execFileSync(
      'node',
      [path.join(root, 'core/scripts/guard-writes.mjs')],
      {
        input: JSON.stringify({ cwd: outsideDir, tool_input: { file_path: path.join(repoBE, 'x.js') } }),
        encoding: 'utf8',
        env: { ...process.env, CLAUDE_PROJECT_DIR: tmp },
      },
    ).trim();
    if (denyOut && JSON.parse(denyOut).hookSpecificOutput.permissionDecision === 'deny')
      ok('guard-writes: CLAUDE_PROJECT_DIR-фолбэк — cd наружу не отключает защиту');
    else bad('guard-writes: фолбэк workspace не сработал (cd наружу отключает защиту)');
    runScript('core/scripts/scope.mjs', ['clear'], '', tmp);
  } finally {
    fs.rmSync(outsideDir, { recursive: true, force: true });
  }

  // Расширение GigaCode закоммичено в рабочий репозиторий: переписанный
  // моделью стейдж или guard-скрипт уехал бы всей команде через git. Запрет —
  // ВСЕГДА, и без активного этапа (вне этапа остальной фасад писать можно).
  {
    const extFile = path.join(tmp, '.gigacode', 'extensions', 'conveyor', 'core', 'stages', '_common.md');
    const guardExt = (stage) => {
      if (stage) runScript('core/scripts/scope.mjs', ['set', '--stage', stage, '--type', 'FE'], '', tmp);
      const out = execFileSync('node', [path.join(root, 'core/scripts/guard-writes.mjs')], {
        input: JSON.stringify({ cwd: tmp, tool_input: { file_path: extFile } }),
        encoding: 'utf8',
        env: { ...process.env, CLAUDE_PROJECT_DIR: tmp },
      }).trim();
      if (stage) runScript('core/scripts/scope.mjs', ['clear'], '', tmp);
      return out ? JSON.parse(out).hookSpecificOutput.permissionDecision : 'allow';
    };
    const freeDecision = guardExt(null);
    const stageDecision = guardExt('create-plan');
    if (freeDecision === 'deny' && stageDecision === 'deny')
      ok('guard-writes: каталог расширения .gigacode/extensions/conveyor закрыт и вне этапа, и на этапе');
    else bad(`guard-writes: каталог расширения открыт для записи — вне этапа ${freeDecision}, на этапе ${stageDecision}`);
  }

  // setup-files.mjs заменил в /setup два `node -e` (их запрещает политика
  // GigaCode). Гарантии те же: шаблоны копируются файлами, готовый
  // settings.json команды не затирается, потерянный ключ виден в missing.
  {
    const sfWs = fs.mkdtempSync(path.join(os.tmpdir(), 'conveyor-setup-files-'));
    try {
      const sf = (cmd) => {
        const r = spawnSync('node', [path.join(root, 'core/scripts/setup-files.mjs'), cmd], { cwd: sfWs, encoding: 'utf8' });
        return { code: r.status, out: JSON.parse(r.stdout || '{}') };
      };
      const tpl = fs.readFileSync(path.join(root, 'core/templates/settings.example.json'), 'utf8');
      const init = sf('init');
      const copied = init.code === 0 && fs.readFileSync(path.join(sfWs, 'settings.json'), 'utf8') === tpl && fs.existsSync(path.join(sfWs, '.env.example'));
      const fresh = sf('check-keys');
      const own = { taskPrefix: 'MAMGM' };
      const ownEnv = 'CONVEYOR_FAST=true\n';
      fs.writeFileSync(path.join(sfWs, 'settings.json'), JSON.stringify(own));
      fs.writeFileSync(path.join(sfWs, '.env.example'), ownEnv);
      const again = sf('init');
      const kept =
        again.out.skipped.includes('settings.json') &&
        again.out.skipped.includes('.env.example') &&
        fs.readFileSync(path.join(sfWs, 'settings.json'), 'utf8') === JSON.stringify(own) &&
        fs.readFileSync(path.join(sfWs, '.env.example'), 'utf8') === ownEnv;
      const lost = sf('check-keys');
      // settings.json с BOM (Windows-редактор) остальной плагин читает —
      // check-keys обязан тоже, а не объявлять его битым.
      fs.writeFileSync(path.join(sfWs, 'settings.json'), '﻿' + tpl);
      const bom = sf('check-keys');
      // null и массив разбираются, но настройками не являются: причина обязана
      // быть «не объект», а не «не разбирается как JSON».
      const shapes = ['null', '[]'].map((body) => {
        fs.writeFileSync(path.join(sfWs, 'settings.json'), body);
        return sf('check-keys');
      });
      const shapeOk = shapes.every((r) => r.code === 1 && /не объект настроек/.test(r.out.error || ''));
      if (copied && fresh.code === 0 && kept && lost.code === 1 && lost.out.missing.includes('repos') && bom.code === 0 && shapeOk)
        ok('setup-files: init не затирает готовые файлы; check-keys называет недостающие ключи, читает BOM и отличает «не объект» от «не JSON»');
      else bad('setup-files: ' + JSON.stringify({ copied, fresh, kept, lost, bom, shapes }));
    } finally {
      fs.rmSync(sfWs, { recursive: true, force: true });
    }
  }

  // ---- быстрый режим (CONVEYOR_FAST) ----
  const rcFast = JSON.parse(
    execFileSync('node', [path.join(root, 'core/scripts/resolve-config.mjs'), tmp], {
      encoding: 'utf8',
      env: { ...process.env, CONVEYOR_FAST: 'true' },
    }),
  );
  if (rcFast.fastMode === true && rcFast.config.reviewRounds === 0)
    ok('fast: CONVEYOR_FAST=true → fastMode + reviewRounds=0');
  else bad('fast: флаг не включает быстрый режим: ' + JSON.stringify({ f: rcFast.fastMode, r: rcFast.config.reviewRounds }));
  const rcSlow = JSON.parse(runScript('core/scripts/resolve-config.mjs', [tmp]));
  if (rcSlow.fastMode === false && rcSlow.config.reviewRounds === 2)
    ok('fast: по умолчанию выключен (reviewRounds=2)');
  else bad('fast: дефолт не false');

  // Ссылка на джобу автотестов живёт РЯДОМ с репозиторием автотестов
  // (repos.autoTest.linkPipelineAutoTest) и отдельным ключом, потому что это
  // URL: правило «link — путь ВНУТРИ проекта» к джобе неприменимо. Отсюда
  // вторая половина проверки: guard настроек не должен принять этот URL за
  // негодный repos.*.link и заблокировать запись — иначе настроить джобу
  // можно будет только в обход плагина.
  {
    const jobWs = path.join(tmp, 'ws-job');
    fs.mkdirSync(jobWs, { recursive: true });
    const jobUrl = 'https://jenkins.example.com/job/MAM/job/autotest-web/';
    const settings = {
      taskPrefix: 'TASK',
      repos: { autoTest: { link: 'repos/autotests', mainBranch: 'main', linkPipelineAutoTest: ` ${jobUrl} ` } },
    };
    fs.writeFileSync(path.join(jobWs, 'settings.json'), JSON.stringify(settings, null, 2));
    const jobCfg = JSON.parse(runScript('core/scripts/resolve-config.mjs', [jobWs]));
    const guardOut = execFileSync('node', [path.join(root, 'core/scripts/guard-writes.mjs')], {
      input: JSON.stringify({
        cwd: jobWs,
        tool_input: { file_path: path.join(jobWs, 'settings.json'), content: JSON.stringify(settings) },
      }),
      encoding: 'utf8',
      env: { ...process.env, CLAUDE_PROJECT_DIR: jobWs },
    }).trim();

    if (
      jobCfg.links.autoTest.pipelineUrl === jobUrl &&
      jobCfg.links.frontend.pipelineUrl === '' &&
      !/deny/.test(guardOut)
    )
      ok('config: repos.autoTest.linkPipelineAutoTest — URL джобы читается и не отвергается guard настроек');
    else
      bad(
        'config: linkPipelineAutoTest: ' +
          JSON.stringify({ autoTest: jobCfg.links.autoTest.pipelineUrl, guard: guardOut.slice(0, 200) }),
      );
  }

  // repos.autoTest.tms: ссылка на тест-кейсы и ИМЯ MCP-сервера Jira/Zephyr,
  // одна форма — те же имена в settings.json, в config и в links. Имя
  // задаётся явно, чтобы этап не перебирал серверы сессии. Ключи записи
  // репозитория — белый список: опечатка и старый repos.autoTest.linkTMS
  // попадают в configErrors, а не молчат (заполненный по-старому
  // settings.json иначе выглядел бы как «TMS не настроена»).
  {
    const tmsWs = path.join(tmp, 'ws-tms-cfg');
    fs.mkdirSync(tmsWs, { recursive: true });
    const tmsUrl = 'https://jira.example.com/secure/Tests.jspa#/v2/testCases?projectId=10000';
    fs.writeFileSync(
      path.join(tmsWs, 'settings.json'),
      JSON.stringify({
        taskPrefix: 'TASK',
        repos: {
          frontend: { link: 'repos/frontend', tms: {} },
          autoTest: {
            link: 'repos/autotests',
            mainBranch: 'main',
            linkTMS: 'old',
            linkPipelineAutotest: 'typo',
            tms: { linkTMS: ` ${tmsUrl} `, mcpTMS: ' jira ', extra: 1 },
          },
        },
      }),
    );
    const c = JSON.parse(runScript('core/scripts/resolve-config.mjs', [tmsWs]));
    const errs = (c.configErrors || []).join('\n');
    const at = c.links.autoTest.tms || {};
    if (
      at.linkTMS === tmsUrl && at.mcpTMS === 'jira' &&
      c.config.repos.autoTest.tms.linkTMS === tmsUrl && c.config.repos.autoTest.tms.mcpTMS === 'jira' &&
      !('tms' in c) && !('tmsUrl' in c.links.autoTest) &&
      c.links.frontend.tms.linkTMS === '' &&
      /repos\.autoTest\.linkTMS больше не читается/.test(errs) &&
      /repos\.autoTest\.tms\.extra — неизвестный ключ/.test(errs) &&
      /repos\.autoTest\.linkPipelineAutotest — неизвестный ключ/.test(errs) &&
      /repos\.frontend\.tms — неизвестный ключ/.test(errs)
    )
      ok('config: repos.autoTest.tms — одна форма (linkTMS, mcpTMS) в config и links; старый linkTMS, опечатка в ключе и tms у frontend — в configErrors');
    else bad('config: repos.autoTest.tms — ' + JSON.stringify({ at, cfg: c.config.repos.autoTest, errs }));
    const emptyWs = path.join(tmp, 'ws-tms-empty');
    fs.mkdirSync(emptyWs, { recursive: true });
    fs.writeFileSync(
      path.join(emptyWs, 'settings.json'),
      JSON.stringify({ taskPrefix: 'TASK', repos: { autoTest: { link: 'repos/autotests', mainBranch: 'main' } } }),
    );
    const e = JSON.parse(runScript('core/scripts/resolve-config.mjs', [emptyWs]));
    const et = e.links.autoTest.tms || {};
    if (et.linkTMS === '' && et.mcpTMS === '' && !(e.configErrors || []).some((x) => /tms/.test(x)))
      ok('config: без repos.autoTest.tms — пустые linkTMS/mcpTMS (TMS не настроена), без ошибок конфигурации');
    else bad('config: без repos.autoTest.tms — ' + JSON.stringify({ tms: et, errs: e.configErrors }));

    // migrate-workspace переносит старый ключ сам: сухой прогон только
    // называет перенос, --apply переписывает файл и заводит пустой mcpTMS с
    // предупреждением — имя сервера взять неоткуда.
    const migWs = path.join(tmp, 'ws-tms-migrate');
    fs.mkdirSync(migWs, { recursive: true });
    const oldSettings = {
      taskPrefix: 'TASK',
      repos: { autoTest: { link: 'repos/autotests', mainBranch: 'main', linkTMS: ` ${tmsUrl} ` } },
    };
    fs.writeFileSync(path.join(migWs, 'settings.json'), JSON.stringify(oldSettings, null, 2));
    const dryTms = JSON.parse(runScript('core/scripts/migrate-workspace.mjs', [migWs]));
    const stillOld = JSON.parse(fs.readFileSync(path.join(migWs, 'settings.json'), 'utf8'));
    const applyTms = JSON.parse(runScriptFull('core/scripts/migrate-workspace.mjs', [migWs, '--apply']).stdout);
    const migrated = JSON.parse(fs.readFileSync(path.join(migWs, 'settings.json'), 'utf8')).repos.autoTest;
    if (
      (dryTms.changes || []).some((x) => /linkTMS -> settings\.repos\.autoTest\.tms\.linkTMS/.test(x)) &&
      'linkTMS' in stillOld.repos.autoTest &&
      applyTms.ok === true &&
      !('linkTMS' in migrated) &&
      migrated.tms && migrated.tms.linkTMS === tmsUrl && migrated.tms.mcpTMS === '' &&
      (applyTms.warnings || []).some((x) => /mcpTMS пуст/.test(x))
    )
      ok('migrate: repos.autoTest.linkTMS -> tms.linkTMS, mcpTMS заведён пустым с предупреждением; сухой прогон файл не трогает');
    else bad('migrate: linkTMS — ' + JSON.stringify({ dry: dryTms.changes, migrated, warnings: applyTms.warnings }));
  }

  // validate-artifact: неполный артефакт (нет разделов) → ok:false
  const artPath = path.join(tmp, 'plan-test.md');
  fs.writeFileSync(artPath, '# План\n## Краткое резюме подхода\nчто-то\n');
  const vaObj = JSON.parse(runScript('core/scripts/validate-artifact.mjs', ['--file', artPath, '--type', 'plan']));
  if (vaObj.ok === false && vaObj.missingSections.length) ok('validate-artifact: неполный план не проходит');
  else bad('validate-artifact: неполный план прошёл валидацию');
  // Каждый шаблон обязан проходить валидацию СВОЕГО типа: шаблон — эталон
  // артефакта, и если он не проходит сам, этап раздаёт агенту заведомо
  // невалидный каркас. Плейсхолдеры при этом остаются предупреждением.
  // Исключение — plan: у него есть требования к ЗАПОЛНЕННОСТИ (какие
  // репозитории правим), а не только к форме, и каркас их выполнить не может.
  // Пойти навстречу проверке, вписав в шаблон настоящие `backend.*`, нельзя:
  // тогда нетронутый каркас читается как готовый план, и /implement-plan
  // открывает запись в репозитории, которых никто не выбирал. Поэтому у plan
  // требуем не `ok`, а РОВНО ожидаемый набор претензий — состав разделов при
  // этом проверяется так же строго (missingSections пуст у всех шаблонов).
  const FILL_ONLY = /Затронутые репозитории|тегом «Репозиторий/;
  const tplChecked = {};
  for (const type of ['plan', 'intent', 'specification', 'autotest-plan', 'report-auto-test']) {
    const tplPath = path.join(tmp, `tpl-${type}.md`);
    fs.copyFileSync(path.join(root, `core/templates/${type}.md`), tplPath);
    const vaTpl = JSON.parse(runScript('core/scripts/validate-artifact.mjs', ['--file', tplPath, '--type', type]));
    tplChecked[type] = vaTpl;
    const shapeOk = !vaTpl.missingSections.length && vaTpl.placeholders.length;
    if (type === 'plan') {
      const onlyFill = vaTpl.problems.length > 0 && vaTpl.problems.every((p) => FILL_ONLY.test(p));
      if (shapeOk && vaTpl.ok === false && onlyFill && !vaTpl.planRepos.repos.length)
        ok('validate-artifact: шаблон plan — все разделы на месте, а незаполненная раскладка по репозиториям не выдаётся за план');
      else bad('validate-artifact: шаблон plan: ' + JSON.stringify(vaTpl));
    } else if (vaTpl.ok === true && shapeOk)
      ok(`validate-artifact: шаблон ${type} проходит валидацию, плейсхолдеры — предупреждение`);
    else bad(`validate-artifact: шаблон ${type} не прошёл: ` + JSON.stringify(vaTpl));
  }

  // КАЖДЫЙ плейсхолдер шаблона обязан быть виден детектору: подсказка, которую
  // детектор не матчит (нет буквы после «<» или длиннее лимита), уезжает в
  // артефакт молча. Для intent, спецификации и плана автотестов это единственный
  // сигнал: у intent нет цикла ревью, у спецификации он ревьюет правки анализа,
  // а не текст требований, а на create-autotest-plan ревью не запускается вовсе.
  // Собираем токены шаблона наивно — всё в угловых скобках, кроме
  // html-комментариев, — и требуем, чтобы каждый попал в placeholders.
  for (const type of ['intent', 'specification', 'autotest-plan']) {
    const tplText = fs.readFileSync(path.join(root, `core/templates/${type}.md`), 'utf8');
    const tokens = [...new Set((tplText.match(/<[^<>\n]+>/g) || []).filter((t) => !t.startsWith('<!')))];
    const unseen = tokens.filter((t) => !tplChecked[type].placeholders.includes(t));
    if (tokens.length && !unseen.length)
      ok(`validate-artifact: все ${tokens.length} плейсхолдеров шаблона ${type} видны детектору`);
    else bad(`validate-artifact: детектор не видит плейсхолдеры шаблона ${type}: ` + JSON.stringify(unseen));
  }

  // Видимости заглушек мало — заглушка нужна в КАЖДОЙ обязательной секции.
  // Секция, у которой в каркасе только html-комментарий, пропускается молча:
  // заголовок на месте → ok:true, missingSections и placeholders пусты, и ни
  // одного сигнала «сюда не написали». Список обязательных секций спрашиваем у
  // самого валидатора (пустой файл называет все), чтобы не разъехаться с
  // REQUIRED. Заглушкой считаем только ту, что валидатор ПОКАЖЕТ в placeholders.
  const emptyArtPath = path.join(tmp, 'empty-artifact.md');
  fs.writeFileSync(emptyArtPath, '# Пусто\n');
  // Тело секции БЕЗ html-комментариев: они инструкция агенту, а не место для
  // заполнения, и заглушкой не считаются (так же смотрит validate-artifact).
  // Иначе секцию с одним комментарием и без единого поля инвариант пропустит.
  const sectionBody = (text, heading) => {
    const lines = text.split('\n');
    const start = lines.findIndex((l) => l.startsWith(heading));
    if (start < 0) return '';
    let end = start + 1;
    while (end < lines.length && !lines[end].startsWith('## ')) end++;
    return lines
      .slice(start + 1, end)
      .join('\n')
      .replace(/<!--[\s\S]*?-->/g, '');
  };
  for (const type of ['intent', 'specification', 'autotest-plan']) {
    const tplText = fs.readFileSync(path.join(root, `core/templates/${type}.md`), 'utf8');
    const required = JSON.parse(
      runScript('core/scripts/validate-artifact.mjs', ['--file', emptyArtPath, '--type', type]),
    ).missingSections;
    const bare = required.filter((h) => {
      const body = sectionBody(tplText, h);
      return !tplChecked[type].placeholders.some((p) => body.includes(p));
    });
    if (required.length && !bare.length)
      ok(`validate-artifact: каждая из ${required.length} обязательных секций шаблона ${type} несёт заглушку`);
    else bad(`validate-artifact: секции шаблона ${type} без заглушки: ` + JSON.stringify(bare));
  }

  // Обратная сторона того же инварианта: раздел, который производящий этап
  // заполнить НЕ МОЖЕТ, не должен нести заглушек. Иначе этап обязан вернуть
  // артефакт агенту («остался каркас»), а заполнить нечем — и корректный
  // артефакт получает бесконечный возврат на доработку. Ровно так и вышло
  // с планом: «Ревью» пишется на /implement-plan, а требует непустой
  // placeholders — /create-plan.
  {
    const reviewStages = ['create-specification', 'implement-plan', 'implement-auto-test'];
    // update-tms ПРАВИТ готовые артефакты (меняет ID тестов), а не производит
    // их по шаблону. run-auto-test отчёт производит, но раздел «Ревью»
    // заполняет из meta.json — итогом ревью этапа implement-auto-test: чем
    // заполнить, у него есть, хотя сам он цикл не гоняет. implement-auto-test
    // правит план только в колонке «Статус».
    const appendStages = ['run-auto-test', 'update-tms'];
    const offenders = [];
    for (const [stage, arts] of Object.entries(STAGE_ARTIFACTS)) {
      if (reviewStages.includes(stage)) continue; // этап сам гоняет ревью — заполнит
      if (appendStages.includes(stage)) continue;
      for (const art of arts) {
        const tplPath = path.join(root, 'core/templates', art);
        if (!fs.existsSync(tplPath)) continue;
        const body = sectionBody(fs.readFileSync(tplPath, 'utf8'), '## Ревью');
        if (!body) continue; // раздела нет — вопрос снят
        const seen = (tplChecked[art.replace(/\.md$/, '')] || {}).placeholders || [];
        const left = seen.filter((ph) => body.includes(ph));
        if (left.length) offenders.push(`${art} (${stage}): ${left.join(', ')}`);
      }
    }
    if (!offenders.length)
      ok('validate-artifact: в разделе «Ревью» нет заглушек там, где производящий этап ревью не запускает');
    else bad('validate-artifact: неисполнимый возврат на доработку — ' + offenders.join('; '));
  }

  // План автотестов читают, чтобы узнать ОБЪЁМ РАБОТ, а не только предмет
  // проверки: ревью команды снимается именно на этом. После правок команды
  // объём работ держит таблица «Автотесты» — колонки «Класс» (куда писать) и
  // «Реализация» (что именно сделать), а прогресс — колонка «Статус»
  // (`[ ]` → `[x]` ставит /conveyor:implement-auto-test). Отдельного раздела
  // с чекбокс-шагами больше нет, и оба конца обязаны проверяться машинно:
  // цикла ревью на create-autotest-plan нет, других сигналов не будет.
  // Ломаем ровно одну вещь за раз, отталкиваясь от шаблона: так падение
  // указывает на причину, а не на «что-то в autotest-plan».
  {
    const tplText = fs.readFileSync(path.join(root, 'core/templates/autotest-plan.md'), 'utf8');
    const atpPath = path.join(tmp, 'atp-test.md');
    const va = (text) => {
      fs.writeFileSync(atpPath, text);
      return JSON.parse(runScript('core/scripts/validate-artifact.mjs', ['--file', atpPath, '--type', 'autotest-plan']));
    };
    const caught = (res, re) => res.ok === false && res.problems.some((p) => re.test(p));

    // Мутации адресуем ТЕЛУ раздела «Автотесты», а не файлу целиком: у таблицы
    // кейсов часть колонок называется так же, и общая замена ломала бы обе.
    const atFrom = tplText.indexOf('## Автотесты');
    const atTo = tplText.indexOf('\n## ', atFrom + 1);
    const inAutotests = (fn) => va(tplText.slice(0, atFrom) + fn(tplText.slice(atFrom, atTo)) + tplText.slice(atTo));

    // 1) в таблице нет колонки «Реализация» — план снова «что проверяем» без
    //    «что делаем»: объём работ по нему не собрать
    const noWork = inAutotests((s) => s.replace('| Реализация |', '| Комментарий |'));
    const noWorkCaught = caught(noWork, /Реализация/);

    // 2) нет колонки «Статус» — прогресс реализации отмечать негде, и
    //    следующий читатель не отличит сделанное от запланированного
    const noStatus = inAutotests((s) => s.replace('| Статус |', '| Заметки |'));
    const noStatusCaught = caught(noStatus, /Статус/);

    // 3) колонка есть, но у строки клетка пустая: «неизвестно» молча выглядит
    //    как «ещё не начинали»
    const emptyStatus = inAutotests((s) => s.replace('| [ ] |', '|  |'));
    const emptyStatusCaught = caught(emptyStatus, /Статус/);

    if (noWorkCaught && noStatusCaught && emptyStatusCaught)
      ok('validate-artifact: таблица автотестов несёт объём работ («Класс»/«Реализация») и отметку прогресса («Статус»)');
    else
      bad(
        'validate-artifact: таблица «Автотесты» — ' +
          [
            noWorkCaught ? null : 'без колонки «Реализация» прошла: ' + JSON.stringify(noWork.problems),
            noStatusCaught ? null : 'без колонки «Статус» прошла: ' + JSON.stringify(noStatus.problems),
            emptyStatusCaught ? null : 'строка с пустым «Статусом» прошла: ' + JSON.stringify(emptyStatus.problems),
          ]
            .filter(Boolean)
            .join('; '),
      );

    // 4) в «Шагах»/«Ожидаемом результате» ссылка вместо текста: REQ-N или ID
    //    другого кейса. В Zephyr шаг читают без плана — ссылку некому раскрыть.
    const reqInStep = va(tplText.replace('| 1) <шаг> 2) <шаг> |', '| 1) сверить с REQ-1 2) <шаг> |'));
    const caseInExpected = va(tplText.replace('| <что ожидаем> | REQ-1 |', '| как в PROJ-T282 | REQ-1 |'));
    // В сообщении — ID строк-нарушителей, а не общий текст.
    const refRe = /кейсов PROJ-T999-1 стоят ссылки \(REQ-N, ID кейсов\)/;
    const cleanTpl = va(tplText);
    if (caught(reqInStep, refRe) && caught(caseInExpected, refRe) && !(cleanTpl.problems || []).some((p) => refRe.test(p)))
      ok('validate-artifact: REQ-N или ID кейса в «Шагах»/«Ожидаемом результате» — план возвращается; шаблон без ссылок проходит');
    else
      bad(
        'validate-artifact: ссылки в шагах — ' +
          JSON.stringify({ reqInStep: reqInStep.problems, caseInExpected: caseInExpected.problems, clean: cleanTpl.problems }),
      );

    // Эталонный пример плана проходит валидатор — и с LF, и с CRLF: на
    // Windows git отдаёт рабочую копию с CRLF, и построчные правила («Кейсы:
    // ID» в «Что не автоматизируем») на `\r` раньше молча не срабатывали.
    const exampleLf = fs
      .readFileSync(path.join(root, 'docs/examples/autotest-plan-example.md'), 'utf8')
      .replace(/\r\n?/g, '\n');
    const exLf = va(exampleLf);
    const exCrlf = va(exampleLf.replace(/\n/g, '\r\n'));
    if (exLf.ok === true && exCrlf.ok === true)
      ok('validate-artifact: пример плана автотестов валиден и с LF, и с CRLF');
    else bad('validate-artifact: пример плана автотестов — ' + JSON.stringify({ lf: exLf.problems, crlf: exCrlf.problems }));

    // Состав обязательных разделов спрашиваем у самого валидатора: перенести
    // «Итого» вниз мало — раздел обязан остаться ОБЯЗАТЕЛЬНЫМ, иначе агент его
    // просто не напишет. Обратная сторона: удалённые по замечанию команды
    // «Что переиспользуем» и «Шаги реализации тестов» не должны вернуться —
    // иначе ревью придёт к тому же замечанию со второго круга.
    const atpRequired = JSON.parse(
      runScript('core/scripts/validate-artifact.mjs', ['--file', emptyArtPath, '--type', 'autotest-plan']),
    ).missingSections;
    const needAtp = ['## Итого', '## Уровни тестирования', '## Тест-кейсы', '## Автотесты'];
    const goneAtp = ['## Что переиспользуем', '## Шаги реализации тестов'];
    const missAtp = needAtp.filter((h) => !atpRequired.includes(h));
    const backAtp = goneAtp.filter((h) => atpRequired.includes(h));
    if (!missAtp.length && !backAtp.length)
      ok('validate-artifact: план автотестов обязан нести «Итого», уровни и обе таблицы, удалённых разделов не требует');
    else
      bad(
        'validate-artifact: обязательные разделы плана автотестов — ' +
          [
            missAtp.length ? 'необязательны: ' + missAtp.join(', ') : null,
            backAtp.length ? 'вернулись удалённые: ' + backAtp.join(', ') : null,
          ]
            .filter(Boolean)
            .join('; '),
      );
  }

  // Замечание команды по плану автотестов: ВСЁ В ТАБЛИЦАХ. Кейс держит себя
  // целиком в строке (шаги и ожидаемый результат — колонки, отдельных описаний
  // под таблицей нет), автотесты лежат второй таблицей о тех же тестах, а
  // связывает их ID теста в Jira. Кейс, которому автотеста не будет, обязан
  // быть назван в «Что не автоматизируем»: колонки «Автотест», которая раньше
  // это показывала, больше нет. Регресс берут выборочно, а уровни перечисляют
  // только те, на которых будут тесты. Цикла ревью на create-autotest-plan
  // нет — каждое из требований держится только машинной проверкой. Ломаем по
  // одному, отталкиваясь от шаблона: падение указывает на конкретную причину.
  {
    const tplText = fs.readFileSync(path.join(root, 'core/templates/autotest-plan.md'), 'utf8');
    const atpPath = path.join(tmp, 'atp-autotests.md');
    const va = (text) => {
      fs.writeFileSync(atpPath, text);
      return JSON.parse(runScript('core/scripts/validate-artifact.mjs', ['--file', atpPath, '--type', 'autotest-plan']));
    };
    const caught = (res, re) => res.ok === false && res.problems.some((p) => re.test(p));
    const section = (text, head) => {
      const from = text.indexOf(head);
      const to = text.indexOf('\n## ', from + 1);
      return [text.slice(0, from), text.slice(from, to), text.slice(to)];
    };

    // 1) раздела «Автотесты» вообще нет — автотесты снова растворены в кейсах,
    //    и сверять отчёт о прогоне с планом будет нечем
    const noSection = va(tplText.replace('## Автотесты', '## Прочее'));
    const noSectionCaught = noSection.ok === false && noSection.missingSections.includes('## Автотесты');

    // 2) раздел есть, но без ID тестов: строки не адресуемы ни из TMS, ни из
    //    отчёта. ID в таблице кейсов при этом остаются — проверка обязана
    //    смотреть в РАЗДЕЛ, а не в файл целиком.
    const [atHead, atBody, atTail] = section(tplText, '## Автотесты');
    const noIds = va(atHead + atBody.replace(/PROJ-T\d+(?:-\d+)?/g, 'тест') + atTail);
    const noIdsCaught = /PROJ-T\d+/.test(atBody) && caught(noIds, /ID теста/);

    // 3) в таблице кейсов нет колонки «Вид тестирования» — не отличить новый
    //    тест от регресса, а подразделов «Новый функционал»/«Регресс», которые
    //    раньше это показывали, больше нет
    const [tcHead, tcBody, tcTail] = section(tplText, '## Тест-кейсы');
    const noKind = va(tcHead + tcBody.replace('| Вид тестирования |', '| Приоритет |') + tcTail);
    const noKindCaught = caught(noKind, /Вид тестирования/);

    // 4) кейс не назван ни в автотестах, ни в «Что не автоматизируем»: решение
    //    не покрывать его выглядит ровно как потерянный кейс
    const orphan = va(tplText.replace('Кейсы: PROJ-T999-2', 'Кейсы: —'));
    const orphanCaught = caught(orphan, /не автоматизируем/);

    // 5) регресс без обоснования выбора — «взяли весь набор целиком» проходило
    //    бы молча
    const noWhy = va(tplText.replace('**Регресс: почему выбраны эти тесты**', '**Список тестов**'));
    const noWhyCaught = caught(noWhy, /Регресс/);

    // 6) в уровнях снова перечислены отклонённые: раздел вернулся к защите
    //    выбора вместо состава работ — ровно то, что сняла команда
    const rejected = va(
      tplText.replace('- **<уровень>** — <почему тесты', '- **Отклонено: <уровень>** — <почему не нужен, а тесты'),
    );
    const rejectedCaught = caught(rejected, /отклонённ/i);

    if (noSectionCaught && noIdsCaught && noKindCaught && orphanCaught && noWhyCaught && rejectedCaught)
      ok('validate-artifact: кейсы и автотесты — две таблицы, связанные ID теста (непокрытый кейс назван, регресс обоснован, уровни только нужные)');
    else
      bad(
        'validate-artifact: таблицы плана автотестов — ' +
          [
            noSectionCaught ? null : 'план без раздела «Автотесты» прошёл: ' + JSON.stringify(noSection.missingSections),
            noIdsCaught ? null : 'раздел без ID тестов прошёл: ' + JSON.stringify(noIds.problems),
            noKindCaught ? null : 'таблица кейсов без «Вида тестирования» прошла: ' + JSON.stringify(noKind.problems),
            orphanCaught ? null : 'кейс без автотеста и без причины прошёл: ' + JSON.stringify(orphan.problems),
            noWhyCaught ? null : 'регресс без обоснования прошёл: ' + JSON.stringify(noWhy.problems),
            rejectedCaught ? null : 'отклонённые уровни прошли: ' + JSON.stringify(rejected.problems),
          ]
            .filter(Boolean)
            .join('; '),
      );
  }

  // ID теста — единственное, что связывает кейс с автотестом, план с отчётом и
  // артефакт с TMS. Считается он ИЗ ПЕРВОЙ ЯЧЕЙКИ строки, и каждое из четырёх
  // свойств этого разбора обязано проверяться машинно: без них строка молча
  // выпадает из всех проверок разом (нераспознанный ID), два теста
  // схлопываются в один (повтор), а упомянутый в прозе идентификатор
  // становится фантомным тестом. Ревью тест-дизайна смотрит на смысл кейсов,
  // а не на разбор таблицы, — эти свойства держит только валидатор.
  {
    const tplText = fs.readFileSync(path.join(root, 'core/templates/autotest-plan.md'), 'utf8');
    const atpPath = path.join(tmp, 'atp-ids.md');
    const va = (text) => {
      fs.writeFileSync(atpPath, text);
      return JSON.parse(runScript('core/scripts/validate-artifact.mjs', ['--file', atpPath, '--type', 'autotest-plan']));
    };
    const caught = (res, re) => res.ok === false && res.problems.some((p) => re.test(p));

    // 1) два теста с одним ID: ради этого у новых тестов сквозной суффикс
    const dup = va(tplText.split('PROJ-T999-2').join('PROJ-T999-1'));
    const dupCaught = caught(dup, /повторяется/);

    // 2) в первой ячейке не ID, а что угодно ещё: строка становится невидимой
    const badId = va(tplText.split('| PROJ-T113 |').join('| TC-3 |'));
    const badIdCaught = caught(badId, /первой ячейке/);

    // 3) ID упомянут в прозе — это НЕ строка таблицы. Проверяем обратное:
    //    посторонний идентификатор в ячейке «Реализация» не должен ни стать
    //    фантомным автотестом, ни закрыть собой непокрытый кейс.
    const prose = va(tplText.replace('создать: <что именно>', 'создать: <что именно>, как в PROJ-T500'));
    const proseOk = prose.ok === true;

    // 4) кейс «покрыт» только упоминанием в тексте причины, а не строкой
    //    «Кейсы: <ID>» — покрытием это не считается
    const looseSkip = va(tplText.replace('Кейсы: PROJ-T999-2', 'похоже на PROJ-T999-2'));
    const looseSkipCaught = caught(looseSkip, /не автоматизируем/);

    // 4b) колонка «Автотест» — вторая запись того же факта, и ценна ровно
    //     пока сходится с таблицей автотестов: «да» без строки там — обещание
    //     без исполнителя, «нет» при живой строке — тест, потерянный для
    //     таблицы кейсов. Обе стороны расходятся молча.
    const promise = va(tplText.replace('| REQ-3 | нет |', '| REQ-3 | да |'));
    const promiseCaught = caught(promise, /Автотест/);
    const hidden = va(tplText.replace('| REQ-1 | да |', '| REQ-1 | нет |'));
    const hiddenCaught = caught(hidden, /Автотест/);
    const vague = va(tplText.replace('| REQ-1 | да |', '| REQ-1 | частично |'));
    const vagueCaught = caught(vague, /Автотест/);
    // Колонки нет вовсе — покрытие снова читается только сверкой двух таблиц
    // построчно, а команда просила видеть его в самой таблице кейсов.
    const noAutoCol = va(
      tplText.split(' | Автотест |').join(' |').split(' | да |').join(' |').split(' | нет |').join(' |'),
    );
    const noAutoColCaught = caught(noAutoCol, /Автотест/);

    // 5) тот же кейс, но упомянутый в прозе ВНУТРИ «Автотестов»: строки с его
    //    ID в таблице нет, автоматизации не будет. Это ровно тот мутант, что
    //    отличает разбор по первой ячейке от поиска ID по телу раздела: с
    //    поиском по телу непокрытый кейс проходит по одному слову в соседней
    //    ячейке.
    const looseCover = va(
      tplText
        .replace('Кейсы: PROJ-T999-2', 'Кейсы: —')
        .replace('создать: <что именно>', 'создать: <что именно>, как в PROJ-T999-2'),
    );
    const looseCoverCaught = caught(looseCover, /не автоматизируем/);

    if (dupCaught && badIdCaught && proseOk && looseSkipCaught && looseCoverCaught && promiseCaught && hiddenCaught && vagueCaught && noAutoColCaught)
      ok('validate-artifact: ID берётся из первой ячейки строки (повтор и нераспознанный ловятся, проза за тест не считается), колонка «Автотест» сверяется с таблицей автотестов');
    else
      bad(
        'validate-artifact: разбор ID — ' +
          [
            dupCaught ? null : 'повтор ID прошёл: ' + JSON.stringify(dup.problems),
            badIdCaught ? null : 'посторонний текст в ячейке ID прошёл: ' + JSON.stringify(badId.problems),
            proseOk ? null : 'ID в прозе засчитан за строку таблицы: ' + JSON.stringify(prose.problems),
            looseSkipCaught ? null : 'кейс закрыт упоминанием мимо «Кейсы:»: ' + JSON.stringify(looseSkip.problems),
            looseCoverCaught
              ? null
              : 'непокрытый кейс закрыт упоминанием в прозе «Автотестов»: ' + JSON.stringify(looseCover.problems),
            promiseCaught ? null : '«да» без строки в «Автотестах» прошло: ' + JSON.stringify(promise.problems),
            hiddenCaught ? null : '«нет» при живом автотесте прошло: ' + JSON.stringify(hidden.problems),
            vagueCaught ? null : 'значение не да/нет прошло: ' + JSON.stringify(vague.problems),
            noAutoColCaught ? null : 'таблица кейсов без колонки «Автотест» прошла: ' + JSON.stringify(noAutoCol.problems),
          ]
            .filter(Boolean)
            .join('; '),
      );

    // Точный дубль кейса: те же шаги и то же ожидание у двух строк. Различия
    // в регистре, пробелах, нумерации шагов и точке в конце кейсы не
    // различают. Каркас шаблона (`<шаг>`) дублем не считается — про него
    // говорит placeholders, иначе незаполненный шаблон не прошёл бы вовсе.
    {
      const filledTpl = tplText
        .replace('| 1) <шаг> 2) <шаг> | <что ожидаем> | REQ-1 |', '| 1) Открыть справочник 2) Нажать «Добавить» | Открылась форма новой записи | REQ-1 |')
        .replace('| 1) <шаг> | <что ожидаем> | REQ-2 |', '| 1) Открыть справочник | Список записей показан | REQ-2 |')
        .replace('| 1) <шаг> | <что ожидаем> | REQ-3 |', '| 1) Выгрузить справочник | Файл выгрузки скачан | REQ-3 |');
      const distinct = va(filledTpl);
      const twin = va(
        filledTpl.replace(
          '| 1) Выгрузить справочник | Файл выгрузки скачан | REQ-3 |',
          '| 1)  открыть   справочник 2) нажать «добавить». | открылась форма новой записи. | REQ-3 |',
        ),
      );
      const distinctOk = !distinct.problems.some((p) => /совпадают по шагам/.test(p));
      const twinCaught = caught(twin, /PROJ-T999-1 и PROJ-T999-2 совпадают по шагам/);
      const tplOk = !va(tplText).problems.some((p) => /совпадают по шагам/.test(p));
      if (distinctOk && twinCaught && tplOk)
        ok('validate-artifact: кейсы с теми же шагами и ожиданием — problem «объедините»; разные кейсы и каркас шаблона проходят');
      else
        bad(
          'validate-artifact: точные дубли кейсов — ' +
            [
              distinctOk ? null : 'разные кейсы приняты за дубль: ' + JSON.stringify(distinct.problems),
              twinCaught ? null : 'дубль (регистр, пробелы, нумерация, точка) прошёл: ' + JSON.stringify(twin.problems),
              tplOk ? null : 'каркас шаблона принят за дубль',
            ]
              .filter(Boolean)
              .join('; '),
        );
    }

    // Колонка на месте, а ячейка пуста — тот же непроходимый кейс и тот же
    // несобираемый объём работ, только заметить труднее. Плюс сама колонка
    // REQ-ID: без неё трассировка держится единственным REQ в другом разделе.
    const emptyStep = va(tplText.replace('| 1) <шаг> 2) <шаг> |', '|  |'));
    const emptyStepCaught = caught(emptyStep, /пустая ячейка/);
    const emptyWork = va(tplText.replace('| создать: <что именно> |', '|  |'));
    const emptyWorkCaught = caught(emptyWork, /пустая ячейка/);
    const noReq = va(tplText.split(' REQ-ID |').join(' |').split(' REQ-1 |').join(' |').split(' REQ-2 |').join(' |'));
    const noReqCaught = caught(noReq, /REQ-ID/);
    // Неэкранированный `|` внутри ячейки сдвигает все колонки строки вправо —
    // после этого «Статус» читается из чужой ячейки, и врут все проверки.
    const pipe = va(tplText.replace('| <что ожидаем> |', '| NEW|DONE |'));
    const pipeCaught = caught(pipe, /число ячеек/);
    // Обратная сторона: `\|` — это ТЕКСТ ячейки, а не разделитель. Шаблон
    // предписывает писать черту именно так, и разбор обязан с ним сходиться,
    // иначе правильно оформленная строка падает с советом сделать то, что уже
    // сделано.
    const escaped = va(tplText.replace('| <что ожидаем> |', '| ответ по ?status=NEW\\|DONE |'));
    const escapedOk = escaped.ok === true;

    if (emptyStepCaught && emptyWorkCaught && noReqCaught && pipeCaught && escapedOk)
      ok('validate-artifact: пустые ячейки, пропавший REQ-ID и неэкранированный «|» в строке не проходят');
    else
      bad(
        'validate-artifact: ячейки таблиц — ' +
          [
            emptyStepCaught ? null : 'пустые «Шаги» прошли: ' + JSON.stringify(emptyStep.problems),
            emptyWorkCaught ? null : 'пустая «Реализация» прошла: ' + JSON.stringify(emptyWork.problems),
            noReqCaught ? null : 'таблицы без REQ-ID прошли: ' + JSON.stringify(noReq.problems),
            pipeCaught ? null : 'строка с лишним «|» прошла: ' + JSON.stringify(pipe.problems),
            escapedOk ? null : 'экранированный «\\|» принят за разделитель: ' + JSON.stringify(escaped.problems),
          ]
            .filter(Boolean)
            .join('; '),
      );

    // Две правки команды, которые иначе не держатся ничем: порядок разделов
    // («Итого» пишется последним и стоит внизу) и невозврат удалённых
    // разделов. Плюс обратная сторона проверки отклонённых уровней: слово
    // «Отклонено» в описании уровня — законный текст, а не отклонённый
    // уровень, и валить на нём готовый план нельзя.
    const lines = tplText.split(/\r?\n/);
    const from = lines.findIndex((l) => l === '## Итого');
    const to = lines.findIndex((l, i) => i > from && l.startsWith('## '));
    const moved = lines.slice();
    moved.splice(2, 0, ...moved.splice(from, to - from));
    const order = va(moved.join('\n'));
    const orderCaught = caught(order, /порядке шаблона/);

    const oldBack = va(tplText + '\n## Шаги реализации тестов\n- [ ] **Шаг 1.** Файл: x. Кейсы: PROJ-T113.\n');
    const oldBackCaught = caught(oldBack, /удалённый формат/);

    const legit = va(
      tplText.replace(
        '- **<уровень>** — <почему тесты этого уровня нужны, одна строка>',
        '- **API** — проверяем переходы в статусы «Одобрено» и «Отклонено»',
      ),
    );
    const legitOk = legit.ok === true;

    if (orderCaught && oldBackCaught && legitOk)
      ok('validate-artifact: порядок разделов и невозврат удалённых держатся машинно, «Отклонено» в тексте уровня не ложно-срабатывает');
    else
      bad(
        'validate-artifact: структура плана — ' +
          [
            orderCaught ? null : '«Итого» наверху прошло: ' + JSON.stringify(order.problems),
            oldBackCaught ? null : 'вернувшийся «Шаги реализации тестов» прошёл: ' + JSON.stringify(oldBack.problems),
            legitOk ? null : 'уровень со словом «Отклонено» в описании не прошёл: ' + JSON.stringify(legit.problems),
          ]
            .filter(Boolean)
            .join('; '),
      );
  }

  // Раздел «Прогон в CI» отвечает на ОДИН вопрос: сборка была или нет. Пустой
  // раздел читается как «прогнали, всё хорошо», хотя за ним обычно отказ
  // пользователя, незапушенная ветка или ненастроенная джоба — то есть
  // прогон, которого не было.
  //
  // Третьего состояния — «ожидается прогон в CI» — больше нет: отчёт пишет
  // /run-auto-test, и к этому моменту сборка либо была, либо известно, почему
  // её нет. Маркер ожидания в разделе — отчёт, написанный этапом раньше
  // положенного, и валидацию он не проходит.
  {
    const ciPath = path.join(tmp, 'report-ci.md');
    const ciTpl = fs.readFileSync(path.join(root, 'core/templates/report-auto-test.md'), 'utf8');
    const vaCi = (text) => {
      fs.writeFileSync(ciPath, text);
      return JSON.parse(runScript('core/scripts/validate-artifact.mjs', ['--file', ciPath, '--type', 'report-auto-test']));
    };

    const noCiSection = vaCi(ciTpl.replace('## Прогон в CI', '## Прочее'));
    const noCiSectionCaught = noCiSection.ok === false && noCiSection.missingSections.includes('## Прогон в CI');

    const ciFrom = ciTpl.indexOf('## Прогон в CI');
    const ciTo = ciTpl.indexOf('\n## ', ciFrom + 1);
    const emptyCi = vaCi(ciTpl.slice(0, ciFrom) + '## Прогон в CI\n\n' + ciTpl.slice(ciTo + 1));
    const emptyCiCaught = emptyCi.ok === false && emptyCi.problems.some((p) => /не запускал/i.test(p));

    // Маркер ожидания на месте сборки и статуса — прежняя схема: не проходит.
    const pendingCi = vaCi(
      ciTpl
        .replace(/^- \*\*Сборка:\*\*.*$/m, '- **Сборка:** ожидается прогон в CI')
        .replace(/^- \*\*Статус:\*\*.*$/m, '- **Статус:** ожидается прогон в CI'),
    );
    const pendingCaught = pendingCi.ok === false && pendingCi.problems.some((p) => /не запускал/i.test(p));

    // Сборка была: номер и статус.
    const finalCi = vaCi(
      ciTpl
        .replace('#<номер> — <ссылка на сборку>', '#417 — https://ci.example/job/at/417')
        .replace(/^- \*\*Статус:\*\*.*$/m, '- **Статус:** SUCCESS'),
    );
    // Сборки не было: причина прямым текстом.
    const skippedCi = vaCi(
      ciTpl
        .replace(/^- \*\*Сборка:\*\*.*$/m, '- **Сборка:** —')
        .replace(/^- \*\*Статус:\*\*.*$/m, '- **Статус:** джоба с автотестами не запускалась: функционал ещё не на стенде'),
    );
    const finalCaught = finalCi.ok === true && skippedCi.ok === true && !('ciPending' in finalCi);

    if (noCiSectionCaught && emptyCiCaught && pendingCaught && finalCaught)
      ok('validate-artifact: «Прогон в CI» — сборка либо причина её отсутствия; маркер ожидания не проходит');
    else
      bad(
        'validate-artifact: «Прогон в CI» — ' +
          [
            noCiSectionCaught ? null : 'отчёт без раздела прошёл: ' + JSON.stringify(noCiSection.missingSections),
            emptyCiCaught ? null : 'пустой раздел прошёл: ' + JSON.stringify(emptyCi.problems),
            pendingCaught ? null : 'отчёт с маркером ожидания прошёл: ' + JSON.stringify(pendingCi.problems),
            finalCaught ? null : 'отчёт со сборкой / с причиной её отсутствия: ' + JSON.stringify([finalCi, skippedCi]),
          ]
            .filter(Boolean)
            .join('; '),
      );
  }

  // Замечание команды по отчёту: количество тестов из плана обязано совпадать
  // с количеством в отчёте. Сверяем СОСТАВ ID, а не число из «Итога»:
  // правленое руками число расходится с таблицей молча. Потерянный автотест —
  // ошибка (работа исчезла), лишний — предупреждение (бывает законно, но
  // обязан быть объяснён в «Расхождении с планом»).
  {
    const planPath = path.join(tmp, 'atp-for-report.md');
    fs.copyFileSync(path.join(root, 'core/templates/autotest-plan.md'), planPath);
    const repPath = path.join(tmp, 'report-vs-plan.md');
    const repTpl = fs.readFileSync(path.join(root, 'core/templates/report-auto-test.md'), 'utf8');
    const vaRep = (text, withPlan = true) => {
      fs.writeFileSync(repPath, text);
      return JSON.parse(
        runScript(
          'core/scripts/validate-artifact.mjs',
          ['--file', repPath, '--type', 'report-auto-test', ...(withPlan ? ['--plan', planPath] : [])],
        ),
      );
    };

    const same = vaRep(repTpl);
    const sameOk = same.ok === true && same.planMismatch && !same.planMismatch.missing.length && !same.planMismatch.extra.length;

    // тест из плана не дошёл до отчёта.
    // `.*$\n` здесь не работает: шаблоны лежат с CRLF, `$` встаёт ПЕРЕД `\r`,
    // и замена молча не срабатывает — фикстура остаётся исходной, проверка
    // «потерянный автотест — ошибка» проходит ни на чём. Поэтому `\r?\n`.
    const dropped = vaRep(repTpl.replace(/^\| PROJ-T113 .*\r?\n/m, ''));
    const droppedCaught =
      dropped.ok === false &&
      dropped.planMismatch.missing.includes('PROJ-T113') &&
      dropped.problems.some((p) => /PROJ-T113/.test(p));

    // тест сверх плана: не роняем валидацию, но обязаны показать
    const added = vaRep(repTpl.replace(/^\| PROJ-T113 .*$/m, (row) => row + '\n' + row.replace('PROJ-T113', 'PROJ-T777')));
    const addedCaught = added.ok === true && added.planMismatch.extra.includes('PROJ-T777') && !added.planMismatch.missing.length;

    // без --plan сверки нет: этап плана отчёта ещё не видит
    const solo = vaRep(repTpl, false);
    const soloOk = solo.ok === true && !('planMismatch' in solo);

    // Повтор ID в плане: два теста схлопнулись в один ID, а написан только
    // один. Состав ID отчёта с планом СОЙДЁТСЯ (множества равны), и
    // ненаписанный тест прошёл бы молча — ловим по числу строк.
    fs.writeFileSync(planPath, fs.readFileSync(planPath, 'utf8').split('PROJ-T999-1').join('PROJ-T113'));
    const collapsed = vaRep(repTpl.replace(/^\| PROJ-T999-1 .*\r?\n/m, ''));
    const collapsedCaught =
      collapsed.ok === false &&
      !collapsed.planMismatch.missing.length &&
      collapsed.problems.some((p) => /повторяется/.test(p));

    // Посторонний ID в прозе плана («переиспользуется, как в PROJ-T500»,
    // обоснование регресса) не должен становиться фантомным missing: этап
    // вернул бы отчёт агенту дописывать несуществующую строку.
    fs.copyFileSync(path.join(root, 'core/templates/autotest-plan.md'), planPath);
    fs.writeFileSync(
      planPath,
      fs.readFileSync(planPath, 'utf8').replace('создать: <что именно>', 'создать: <что именно>, как в PROJ-T500'),
    );
    const phantom = vaRep(repTpl);
    const phantomOk = phantom.ok === true && !phantom.planMismatch.missing.length;
    fs.copyFileSync(path.join(root, 'core/templates/autotest-plan.md'), planPath);

    if (sameOk && droppedCaught && addedCaught && soloOk && collapsedCaught && phantomOk)
      ok('validate-artifact: состав автотестов отчёта сверяется с планом (потерянный — ошибка, лишний — предупреждение)');
    else
      bad(
        'validate-artifact: сверка отчёта с планом — ' +
          [
            sameOk ? null : 'совпадающие отчёт и план не сошлись: ' + JSON.stringify(same),
            droppedCaught ? null : 'потерянный автотест прошёл: ' + JSON.stringify(dropped),
            addedCaught ? null : 'лишний автотест не показан: ' + JSON.stringify(added.planMismatch),
            soloOk ? null : 'без --plan появился planMismatch: ' + JSON.stringify(solo),
            collapsedCaught ? null : 'повтор ID в плане скрыл ненаписанный тест: ' + JSON.stringify(collapsed),
            phantomOk ? null : 'ID из прозы плана стал фантомным missing: ' + JSON.stringify(phantom.planMismatch),
          ]
            .filter(Boolean)
            .join('; '),
      );
  }

  const intentPath = path.join(tmp, 'intent-test.md');
  const intentSections = [
    '## Процесс AS IS',
    '## Описание процесса TO BE',
    '## Границы',
    '## Критерии приёмки',
    '## Открытые вопросы',
  ];

  // Каркас из правильных заголовков с пустыми телами — не заполненный intent:
  // структурное правило требует хотя бы один критерий приёмки чекбоксом.
  fs.writeFileSync(intentPath, intentSections.map((h) => h + '\n').join('\n'));
  const vaIntentSkel = JSON.parse(runScript('core/scripts/validate-artifact.mjs', ['--file', intentPath, '--type', 'intent']));
  if (vaIntentSkel.ok === false && !vaIntentSkel.missingSections.length && vaIntentSkel.problems.length)
    ok('validate-artifact: intent из одних заголовков не проходит (нет критериев приёмки)');
  else bad('validate-artifact: каркас intent прошёл валидацию: ' + JSON.stringify(vaIntentSkel));

  // Обратная сторона: пустой файл обязан назвать ВСЕ обязательные разделы —
  // иначе выпадение любого из них из REQUIRED.intent не поймается.
  fs.writeFileSync(intentPath, '# Пусто\n');
  const vaIntentBad = runScriptFull('core/scripts/validate-artifact.mjs', ['--file', intentPath, '--type', 'intent']);
  const vaIntentBadOut = JSON.parse(vaIntentBad.stdout);
  if (
    vaIntentBadOut.ok === false &&
    vaIntentBad.status === 1 &&
    JSON.stringify(vaIntentBadOut.missingSections) === JSON.stringify(intentSections)
  )
    ok('validate-artifact: пустой intent называет все обязательные разделы (код возврата 1)');
  else bad('validate-artifact: состав missingSections у intent: ' + JSON.stringify(vaIntentBadOut));

  // Типы удалённых этапов больше не принимаются, тип плана автотестов принимается.
  for (const gone of ['feature', 'requirements-auto-test']) {
    const vaGone = runScript('core/scripts/validate-artifact.mjs', ['--file', intentPath, '--type', gone]);
    if (/неизвестный тип/.test(vaGone)) ok(`validate-artifact: тип ${gone} удалён`);
    else bad(`validate-artifact: тип ${gone} ещё есть: ${vaGone}`);
  }
  const vaAtp = JSON.parse(runScript('core/scripts/validate-artifact.mjs', ['--file', intentPath, '--type', 'autotest-plan']));
  if (vaAtp.missingSections && vaAtp.missingSections.includes('## Тест-кейсы'))
    ok('validate-artifact: тип autotest-plan известен');
  else bad('validate-artifact: тип autotest-plan не заведён: ' + JSON.stringify(vaAtp));

  // Спецификация получила два новых обязательных раздела (шаблон правит Task 15).
  const specPath = path.join(tmp, 'spec-test.md');
  fs.writeFileSync(specPath, '# Спецификация\n## Цель\nх\n## Открытые вопросы\nх\n');
  const vaSpec = JSON.parse(runScript('core/scripts/validate-artifact.mjs', ['--file', specPath, '--type', 'specification']));
  if (
    vaSpec.missingSections.includes('## Границы задачи') &&
    vaSpec.missingSections.includes('## Внесённые изменения анализа')
  )
    ok('validate-artifact: спецификация требует «Границы задачи» и «Внесённые изменения анализа»');
  else bad('validate-artifact: новые разделы спецификации не обязательны: ' + JSON.stringify(vaSpec.missingSections));

  // validate-task-folder: исходник в папке задачи → ok:false + имя файла
  const vtDir = path.join(tmp, TASKS_DIR, 'FE/TASK-7');
  fs.mkdirSync(path.join(vtDir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(vtDir, 'feature.md'), '# f\n');
  fs.writeFileSync(path.join(vtDir, 'meta.json'), '{}');
  fs.writeFileSync(path.join(vtDir, 'GreetingModal.tsx'), 'export {}\n');
  fs.writeFileSync(path.join(vtDir, 'src/util.js'), 'export {}\n');
  const vtObj = JSON.parse(runScript('core/scripts/validate-task-folder.mjs', ['--task', vtDir]));
  if (
    vtObj.ok === false &&
    vtObj.unexpectedFiles.includes('GreetingModal.tsx') &&
    vtObj.unexpectedFiles.includes('src/util.js')
  )
    ok('validate-task-folder: исходники в папке задачи найдены');
  else bad('validate-task-folder: исходники не найдены: ' + JSON.stringify(vtObj));
  fs.unlinkSync(path.join(vtDir, 'GreetingModal.tsx'));
  fs.rmSync(path.join(vtDir, 'src'), { recursive: true, force: true });
  const vt2 = JSON.parse(runScript('core/scripts/validate-task-folder.mjs', ['--task', vtDir]));
  if (vt2.ok === true && vt2.checkedFiles === 2) ok('validate-task-folder: чистая папка задачи проходит');
  else bad('validate-task-folder: чистая папка не прошла: ' + JSON.stringify(vt2));

  // ---- миграция рабочего репозитория 1.x -> 2.0 ----
  {
    const old = fs.mkdtempSync(path.join(os.tmpdir(), 'conveyor-old-'));
    try {
      fs.writeFileSync(
        path.join(old, 'settings.json'),
        JSON.stringify({
          taskPrefix: 'TASK',
          repos: {
            systemsAnalysis: { link: '${SYSTEMS_ANALYSIS_REPO}', mainBranch: '${SYSTEMS_ANALYSIS_MAIN_BRANCH}' },
            frontend: { link: '${FRONTEND_REPO}', mainBranch: '${FRONTEND_MAIN_BRANCH}' },
            backend: { link: '${BACKEND_REPO}', mainBranch: '${BACKEND_MAIN_BRANCH}' },
            autoTest: { link: '${AUTOTEST_REPO}', mainBranch: '${AUTOTEST_MAIN_BRANCH}' },
          },
          repoCache: '${CONVEYOR_REPO_CACHE}',
          reviewRounds: '${CONVEYOR_REVIEW_ROUNDS}',
          fast: '${CONVEYOR_FAST}',
          language: 'ru',
        }, null, 2),
      );
      fs.writeFileSync(path.join(old, '.env'), 'SYSTEMS_ANALYSIS_REPO=C:/work/sa\nBACKEND_MAIN_BRANCH=master\n');
      // Задачи фикстуры лежат в КОРНЕ (tasks/) — это и есть раскладка, с
      // которой миграция начинает; после --apply их читают по новому пути
      // (<ws>/docs/specs/tasks), поэтому у каждой папки две переменные.
      const movedTask = (...parts) => path.join(old, TASKS_DIR, ...parts);
      const taskDir = path.join(old, 'tasks', 'BE', 'TASK-3');
      const taskDirNew = movedTask('BE', 'TASK-3');
      fs.mkdirSync(taskDir, { recursive: true });
      fs.writeFileSync(
        path.join(taskDir, 'meta.json'),
        JSON.stringify({
          taskId: 'TASK-3',
          type: 'BE',
          analysisBranch: 'TASK-3-analysis',
          analysisShaAtFeature: 'abc123',
          stages: {
            feature: { done: true },
            specification: { done: true, baseSha: 'abc123', headSha: 'def456' },
            plan: { done: false },
            'implement-plan': { done: false },
            'requirements-auto-test': { done: false },
            'implement-auto-test': { done: false },
          },
        }, null, 2),
      );
      fs.writeFileSync(path.join(taskDir, 'feature.md'), '# Фича\n');
      fs.writeFileSync(path.join(taskDir, 'requirements-auto-test.md'), '# Требования\n');

      // Задача с meta.json только для чтения (на Windows это же даёт файл,
      // открытый редактором, OneDrive или антивирус). Идёт ПЕРВОЙ по имени:
      // сбой записи на ней не должен оставить остальные задачи не
      // мигрированными и не должен превратить stdout в сырой стек.
      const roDir = path.join(old, 'tasks', 'BE', 'TASK-1');
      fs.mkdirSync(roDir, { recursive: true });
      const roMeta = path.join(roDir, 'meta.json');
      fs.writeFileSync(roMeta, JSON.stringify({ taskId: 'TASK-1', type: 'BE', stages: { feature: { done: true } } }, null, 2));
      fs.chmodSync(roMeta, 0o444);

      // meta.json с BOM: тот же дефект чтения, что и у settings.json.
      const bomDir = path.join(old, 'tasks', 'BE', 'TASK-5');
      const bomDirNew = movedTask('BE', 'TASK-5');
      fs.mkdirSync(bomDir, { recursive: true });
      fs.writeFileSync(
        path.join(bomDir, 'meta.json'),
        '\uFEFF' + JSON.stringify({ taskId: 'TASK-5', type: 'BE', stages: { feature: { done: false } } }, null, 2),
      );

      // сухой прогон ничего не меняет
      const dry = JSON.parse(runScript('core/scripts/migrate-workspace.mjs', [old]));
      const stillOld = JSON.parse(fs.readFileSync(path.join(old, 'settings.json'), 'utf8'));
      if (dry.ok && dry.applied === false && 'repoCache' in stillOld) ok('migrate: сухой прогон ничего не меняет');
      else bad('migrate: сухой прогон изменил файлы');

      // Вызывающая сторона парсит stdout как JSON: сбой записи обязан остаться
      // внутри контракта вывода, а не уйти сырым стеком в stderr.
      const applyRun = runScriptFull('core/scripts/migrate-workspace.mjs', [old, '--apply']);
      let res;
      try {
        res = JSON.parse(applyRun.stdout);
        ok('migrate: при сбое записи stdout остаётся валидным JSON');
      } catch (e) {
        res = { changes: [], warnings: [], writeErrors: [] };
        bad('migrate: stdout не JSON: ' + JSON.stringify(applyRun.stdout.slice(0, 120)));
      }
      const st = JSON.parse(fs.readFileSync(path.join(old, 'settings.json'), 'utf8'));
      if (!('repoCache' in st) && st.repos.systemsAnalysis.link === 'repos/system-analysis')
        ok('migrate: settings.json переведён на пути repos/*');
      else bad('migrate: settings.json не мигрирован: ' + JSON.stringify(st.repos));
      if (st.repos.backend.mainBranch === 'master') ok('migrate: mainBranch перенесён из .env');
      else bad('migrate: mainBranch не перенесён: ' + st.repos.backend.mainBranch);

      // Папка задач переехала: старого пути после --apply быть не должно.
      if (!fs.existsSync(path.join(old, 'tasks')) && fs.existsSync(taskDirNew))
        ok(`migrate: папка задач перенесена из корня в ${TASKS_DIR}`);
      else bad(`migrate: папка задач не перенесена в ${TASKS_DIR}`);
      if (res.changes.some((c) => c.includes(TASKS_DIR))) ok('migrate: перенос папки задач назван в отчёте');
      else bad('migrate: перенос папки задач не назван в отчёте: ' + JSON.stringify(res.changes));

      const meta = JSON.parse(fs.readFileSync(path.join(taskDirNew, 'meta.json'), 'utf8'));
      if (meta.schemaVersion === 2) ok('migrate: schemaVersion добавлен');
      else bad('migrate: нет schemaVersion');
      if (meta.stages.specification.analysisDone === true && meta.analysisBaseSha === 'abc123')
        ok('migrate: этап feature свёрнут в specification.analysisDone');
      else bad('migrate: feature не свёрнут: ' + JSON.stringify(meta.stages.specification));
      if (meta.stages['autotest-plan'] && !meta.stages['requirements-auto-test'])
        ok('migrate: этап requirements-auto-test переименован');
      else bad('migrate: этап не переименован: ' + Object.keys(meta.stages).join(','));
      if (fs.existsSync(path.join(taskDirNew, 'autotest-plan.md')) && !fs.existsSync(path.join(taskDirNew, 'requirements-auto-test.md')))
        ok('migrate: артефакт переименован в autotest-plan.md');
      else bad('migrate: артефакт не переименован');
      if (fs.existsSync(path.join(taskDirNew, 'feature.md'))) ok('migrate: feature.md сохранён как легаси-артефакт');
      else bad('migrate: feature.md удалён — так нельзя');
      if (fs.readFileSync(path.join(old, '.gitignore'), 'utf8').includes('repos/'))
        ok('migrate: .gitignore дополнен');
      else bad('migrate: .gitignore не дополнен');
      if (res.changes.length >= 4) ok('migrate: отчёт о изменениях сформирован');
      else bad('migrate: пустой отчёт: ' + JSON.stringify(res.changes));

      // Порядок этапов в meta.json — канонический: иначе «следующий этап»
      // в /task-status считается по autotest-plan ПОСЛЕ implement-auto-test.
      const stageOrder = Object.keys(meta.stages).join(',');
      if (stageOrder === 'specification,plan,implement-plan,autotest-plan,implement-auto-test')
        ok('migrate: этапы в meta.json пересобраны в каноническом порядке');
      else bad('migrate: порядок этапов: ' + stageOrder);

      // Миграция трогает ТОЛЬКО задачи 1.x (у них нет schemaVersion). Прежнее
      // условие `!== 2` захватывало и 2.0-задачу с забытым полем, и будущую
      // v3: analysisDone сбрасывался в false, и фаза A спецификации повторно
      // правила репозиторий анализа. Это порча чужих данных, а не миграция.
      {
        const mkTask = (meta) => {
          const w = fs.mkdtempSync(path.join(os.tmpdir(), 'conveyor-mg-'));
          fs.writeFileSync(
            path.join(w, 'settings.json'),
            JSON.stringify({ taskPrefix: 'TASK', repos: Object.fromEntries(REPO_KEYS.map((k) => [k, { link: REPO_DIRS[k] }])) }),
          );
          const td = path.join(w, 'tasks', 'FE', 'TASK-9');
          fs.mkdirSync(td, { recursive: true });
          fs.writeFileSync(path.join(td, 'meta.json'), JSON.stringify(meta, null, 2));
          // Читать после --apply — уже по новому пути: папку задач миграция
          // переносит первым шагом.
          return { w, metaPath: path.join(w, TASKS_DIR, 'FE', 'TASK-9', 'meta.json') };
        };
        const migrated = (w) => {
          const r = runScriptFull('core/scripts/migrate-workspace.mjs', [w, '--apply']);
          let out = {};
          try {
            out = JSON.parse(r.stdout);
          } catch {
            /* проверка ниже сообщит */
          }
          return out;
        };
        const problems = [];

        const future = mkTask({ taskId: 'TASK-9', type: 'FE', schemaVersion: 3, stages: { specification: { done: true, analysisDone: true } } });
        const futureOut = migrated(future.w);
        const futureMeta = JSON.parse(fs.readFileSync(future.metaPath, 'utf8'));
        if (futureMeta.schemaVersion !== 3 || futureMeta.stages.specification.analysisDone !== true)
          problems.push('v3-задача изменена: ' + JSON.stringify(futureMeta.stages.specification));
        if (!(futureOut.warnings || []).some((w) => /новее/.test(w))) problems.push('v3 без предупреждения');
        fs.rmSync(future.w, { recursive: true, force: true });

        const noVer = mkTask({ taskId: 'TASK-9', type: 'FE', stages: { specification: { done: false, analysisDone: true } } });
        migrated(noVer.w);
        if (JSON.parse(fs.readFileSync(noVer.metaPath, 'utf8')).stages.specification.analysisDone !== true)
          problems.push('уже проставленный analysisDone сброшен');
        fs.rmSync(noVer.w, { recursive: true, force: true });

        const both = mkTask({ taskId: 'TASK-9', type: 'FE', stages: { 'requirements-auto-test': { done: false }, 'autotest-plan': { done: true } } });
        const bothOut = migrated(both.w);
        const bothMeta = JSON.parse(fs.readFileSync(both.metaPath, 'utf8'));
        if (bothMeta.stages['autotest-plan'].done !== true) problems.push('прогресс autotest-plan затёрт старым ключом');
        if (!(bothOut.warnings || []).some((w) => /отброшен/.test(w))) problems.push('затирание ключа без предупреждения');
        fs.rmSync(both.w, { recursive: true, force: true });

        if (!problems.length) ok('migrate: 2.0-задачи не портятся (v3, забытый schemaVersion, оба ключа этапа)');
        else bad('migrate: порча данных — ' + problems.join('; '));
      }

      // Обе папки задач сразу (перенос делали наполовину руками). Слить их
      // автоматически нельзя: совпавший TASK-ID означал бы затёртые артефакты
      // команды — миграция обязана сказать об этом и не трогать ни одну.
      {
        const w = fs.mkdtempSync(path.join(os.tmpdir(), 'conveyor-two-'));
        try {
          fs.writeFileSync(
            path.join(w, 'settings.json'),
            JSON.stringify({ taskPrefix: 'TASK', repos: Object.fromEntries(REPO_KEYS.map((k) => [k, { link: REPO_DIRS[k] }])) }),
          );
          const oldTask = path.join(w, 'tasks', 'FE', 'TASK-1');
          const newTask = path.join(w, TASKS_DIR, 'FE', 'TASK-2');
          fs.mkdirSync(oldTask, { recursive: true });
          fs.mkdirSync(newTask, { recursive: true });
          fs.writeFileSync(path.join(oldTask, 'meta.json'), JSON.stringify({ taskId: 'TASK-1', type: 'FE', stages: {} }));
          fs.writeFileSync(path.join(newTask, 'meta.json'), JSON.stringify({ taskId: 'TASK-2', type: 'FE', schemaVersion: 2, stages: {} }));
          const run = runScriptFull('core/scripts/migrate-workspace.mjs', [w, '--apply']);
          let out = {};
          try {
            out = JSON.parse(run.stdout);
          } catch {
            /* проверка ниже сообщит */
          }
          const warned = (out.blockers || []).some((m) => m.includes(TASKS_DIR));
          const kept = fs.existsSync(path.join(oldTask, 'meta.json')) && fs.existsSync(path.join(newTask, 'meta.json'));
          // ok:false и ненулевой код — не придирка: задачи из корня шаги 3-4 НЕ
          // мигрируют (они читают новую папку), и прогон с ok:true прочитали бы
          // как «мигрировано», а форму 1.x нашли бы потом на этапе.
          const failed = out.ok === false && run.status !== 0;
          if (warned && kept && failed) ok('migrate: две папки задач сразу — блокер, ok:false, ничего не слито');
          else bad('migrate: конфликт папок задач — ' + JSON.stringify({ blockers: out.blockers, kept, ok: out.ok, status: run.status }));
        } finally {
          fs.rmSync(w, { recursive: true, force: true });
        }
      }

      // Посторонняя папка `tasks/` в фасадном репозитории (скрипты сборки,
      // роли Ansible) — не наши данные: раскладку конвейера выдают подпапки
      // типов (FE/BE). Без этого признака миграция унесла бы чужие файлы в
      // документацию и отчиталась «папка задач перенесена».
      {
        const w = fs.mkdtempSync(path.join(os.tmpdir(), 'conveyor-alien-'));
        try {
          fs.writeFileSync(
            path.join(w, 'settings.json'),
            JSON.stringify({ taskPrefix: 'TASK', repos: Object.fromEntries(REPO_KEYS.map((k) => [k, { link: REPO_DIRS[k] }])) }),
          );
          fs.mkdirSync(path.join(w, 'tasks', 'deploy'), { recursive: true });
          fs.writeFileSync(path.join(w, 'tasks', 'deploy', 'main.yml'), '- hosts: all\n');
          const run = runScriptFull('core/scripts/migrate-workspace.mjs', [w, '--apply']);
          let out = {};
          try {
            out = JSON.parse(run.stdout);
          } catch {
            /* проверка ниже сообщит */
          }
          const untouched = fs.existsSync(path.join(w, 'tasks', 'deploy', 'main.yml')) && !fs.existsSync(path.join(w, TASKS_DIR));
          const silent = ![...(out.changes || []), ...(out.warnings || [])].some((m) => m.includes(TASKS_DIR));
          // Тем же признаком живёт и SessionStart: предупреждать о папке,
          // которую миграция не переносит, значит слать за лекарством, которого
          // нет, — и предупреждение не погаснет никогда.
          const hook = JSON.parse(runScript('core/scripts/validate-config.mjs', [], JSON.stringify({ cwd: w })).trim() || '{}');
          const hookCtx = ((hook.hookSpecificOutput || {}).additionalContext || '');
          if (untouched && silent && !hookCtx.includes(TASKS_DIR))
            ok('migrate/validate-config: посторонняя tasks/ без FE и BE не переносится и не поминается');
          else
            bad(
              'migrate: посторонняя tasks/ — ' +
                JSON.stringify({ untouched, changes: out.changes, warnings: out.warnings, hook: hookCtx.slice(0, 160) }),
            );
        } finally {
          fs.rmSync(w, { recursive: true, force: true });
        }
      }

      // Папка задач коммитится, поэтому перенос обязан попасть в ИНДЕКС:
      // переименование мимо индекса даёт `git commit -a`, который унесёт
      // удаление старых файлов, а новые оставит неотслеженными — коллеги
      // вытянут репозиторий без артефактов.
      {
        const w = fs.mkdtempSync(path.join(os.tmpdir(), 'conveyor-gitmv-'));
        try {
          const g = (a) => spawnSync('git', a, { cwd: w, encoding: 'utf8' });
          fs.writeFileSync(
            path.join(w, 'settings.json'),
            JSON.stringify({ taskPrefix: 'TASK', repos: Object.fromEntries(REPO_KEYS.map((k) => [k, { link: REPO_DIRS[k] }])) }),
          );
          fs.mkdirSync(path.join(w, 'tasks', 'FE', 'TASK-1'), { recursive: true });
          fs.writeFileSync(
            path.join(w, 'tasks', 'FE', 'TASK-1', 'meta.json'),
            JSON.stringify({ taskId: 'TASK-1', type: 'FE', schemaVersion: 2, stages: {} }),
          );
          g(['init', '--quiet']);
          g(['add', '-A']);
          const committed = g([
            '-c', 'user.email=check@conveyor.local', '-c', 'user.name=check', '-c', 'commit.gpgsign=false',
            'commit', '--quiet', '-m', 'init',
          ]);
          if (committed.status !== 0) {
            bad('migrate: фикстура git-репозитория не собралась (есть ли git в PATH?)');
          } else {
            runScriptFull('core/scripts/migrate-workspace.mjs', [w, '--apply']);
            const status = g(['status', '--short']).stdout;
            const renamed = /^R.*docs\/specs\/tasks\/FE\/TASK-1\/meta\.json/m.test(status);
            const untracked = /^\?\?.*docs\/specs/m.test(status);
            if (renamed && !untracked) ok('migrate: перенос папки задач попал в индекс git (переименование, а не удаление+новые файлы)');
            else bad('migrate: перенос мимо индекса git: ' + JSON.stringify(status));
          }
        } finally {
          fs.rmSync(w, { recursive: true, force: true });
        }
      }

      // Задача с BOM в meta.json мигрирована, а не отброшена как «не
      // разбирается».
      const bomMeta = JSON.parse(fs.readFileSync(path.join(bomDirNew, 'meta.json'), 'utf8').replace(/^\uFEFF/, ''));
      if (bomMeta.schemaVersion === 2) ok('migrate: meta.json с BOM мигрирован');
      else bad('migrate: meta.json с BOM не мигрирован: ' + JSON.stringify(res.warnings));

      // Сбой записи назван отдельно от обычных предупреждений, код возврата
      // ненулевой, остальные задачи при этом мигрированы (проверено выше).
      const writeErrors = res.writeErrors || [];
      if (writeErrors.some((w) => w.includes('TASK-1')) && applyRun.status !== 0)
        ok('migrate: сбой записи назван в writeErrors, код возврата ненулевой');
      else
        bad(
          'migrate: сбой записи не назван: ' +
            JSON.stringify({ writeErrors, status: applyRun.status }),
        );

      // Явно переданный каталог обязан САМ быть корнем workspace. Существующий
      // подкаталог (копия без settings.json, копия внутри настоящего
      // workspace) не должен уводить миграцию вверх — под --apply это правки
      // в репозитории, который человек не называл.
      const deeper = path.join(old, 'sub', 'deeper');
      fs.mkdirSync(deeper, { recursive: true });
      const deeperRun = runScriptFull('core/scripts/migrate-workspace.mjs', [deeper]);
      let deeperObj = {};
      try {
        deeperObj = JSON.parse(deeperRun.stdout);
      } catch {
        /* проверка ниже сообщит */
      }
      if (
        deeperObj.ok === false &&
        deeperRun.status !== 0 &&
        String(deeperObj.error || '').includes('settings.json')
      )
        ok('migrate: существующий подкаталог без settings.json отвергается, без подъёма вверх');
      else
        bad(
          'migrate: подъём вверх от явного пути: ' +
            JSON.stringify({ stdout: deeperRun.stdout.slice(0, 160), status: deeperRun.status }),
        );

      // Явно переданный путь с опечаткой: молчаливый подъём вверх взял бы
      // корень СОВСЕМ ДРУГОГО workspace — под --apply это правки не в том
      // репозитории.
      const missRun = runScriptFull('core/scripts/migrate-workspace.mjs', [path.join(old, 'tasks', 'BE', 'TASK-999')]);
      let missObj = {};
      try {
        missObj = JSON.parse(missRun.stdout);
      } catch {
        /* проверка ниже сообщит */
      }
      if (missObj.ok === false && missRun.status !== 0 && String(missObj.error || '').includes('TASK-999'))
        ok('migrate: несуществующий путь — остановка с ошибкой, без подъёма вверх');
      else
        bad(
          'migrate: несуществующий путь принят: ' +
            JSON.stringify({ out: missRun.stdout.slice(0, 160), status: missRun.status }),
        );
    } finally {
      // Атрибут «только чтение» снимаем, иначе каталог не удалить. Где лежит
      // файл, зависит от того, дошёл ли прогон до переноса папки задач.
      for (const p of [path.join(old, TASKS_DIR, 'BE', 'TASK-1', 'meta.json'), path.join(old, 'tasks', 'BE', 'TASK-1', 'meta.json')]) {
        try {
          fs.chmodSync(p, 0o666);
        } catch {
          /* файла может не быть */
        }
      }
      fs.rmSync(old, { recursive: true, force: true });
    }

    // settings.json версии 1.x правили руками: форма может быть любой.
    // Непонятную запись скрипт обязан положить в warnings, а не упасть стеком.
    const bent = fs.mkdtempSync(path.join(os.tmpdir(), 'conveyor-bent-'));
    try {
      fs.writeFileSync(path.join(bent, 'settings.json'), '{"repos":{"backend":"C:/work/be"}}');
      const bentRun = runScriptFull('core/scripts/migrate-workspace.mjs', [bent]);
      let bentObj = {};
      try {
        bentObj = JSON.parse(bentRun.stdout);
      } catch {
        /* проверка ниже сообщит */
      }
      if ((bentObj.warnings || []).some((w) => w.includes('backend')))
        ok('migrate: repos.<ключ> строкой вместо объекта — предупреждение, а не падение');
      else
        bad(
          'migrate: нестандартный settings.json уронил скрипт: ' +
            JSON.stringify({ out: bentRun.stdout.slice(0, 160), err: bentRun.stderr.slice(0, 160) }),
        );
    } finally {
      fs.rmSync(bent, { recursive: true, force: true });
    }
  }
  // ---- многорепозиторный бэкенд: сквозной прогон -------------------------
  //
  // Бэкенд разложен на несколько рабочих копий, и вся защита держится на трёх
  // стыках: конфигурация → область записи → guard. Разъедься любой из них —
  // и этап либо пишет туда, куда план не разрешал, либо не пишет никуда.
  console.log('Многорепозиторный бэкенд — конфигурация, область, план:');
  {
    const mrWs = fs.mkdtempSync(path.join(os.tmpdir(), 'conveyor-multirepo-'));
    try {
      const parts = ['core', 'api', 'common', 'config'];
      fs.writeFileSync(
        path.join(mrWs, 'settings.json'),
        JSON.stringify({
          taskPrefix: 'TASK',
          repos: {
            businessAnalysis: { link: 'repos/business-analysis', mainBranch: 'main' },
            systemsAnalysis: { link: 'repos/system-analysis', mainBranch: 'main' },
            frontend: { link: 'repos/frontend', mainBranch: 'main' },
            backend: Object.fromEntries(
              parts.map((p) => [p, { link: `repos/backend/${p}`, mainBranch: 'develop', description: p }]),
            ),
            autoTest: { link: 'repos/autotests', mainBranch: 'main' },
          },
        }),
      );
      for (const rel of ['repos/business-analysis', 'repos/system-analysis', 'repos/frontend', 'repos/autotests', ...parts.map((p) => `repos/backend/${p}`)])
        fs.mkdirSync(path.join(mrWs, rel, '.git'), { recursive: true });

      const rcMr = JSON.parse(runScript('core/scripts/resolve-config.mjs', [mrWs]));
      const ids = (rcMr.units || []).map((u) => u.id).join(',');
      if (
        ids === 'businessAnalysis,systemsAnalysis,frontend,backend.core,backend.api,backend.common,backend.config,autoTest' &&
        (rcMr.codebase || {}).BE.join(',') === 'backend.core,backend.api,backend.common,backend.config' &&
        (rcMr.codebase || {}).FE.join(',') === 'frontend' &&
        (rcMr.units || []).every((u) => u.state === 'ok' && u.path)
      )
        ok('resolve-config: группа отдана списком units + codebase (стейджу не надо разбирать repos)');
      else bad('resolve-config: units/codebase при группе: ' + JSON.stringify({ ids, codebase: rcMr.codebase }));

      // Ветка части читается из НЕЁ: у бэкенда develop, у остальных main.
      // Ошибись это — guard-bash перестанет защищать основную ветку бэкенда.
      const branches = Object.fromEntries((rcMr.units || []).map((u) => [u.id, u.mainBranch]));
      if (branches['backend.api'] === 'develop' && branches.frontend === 'main')
        ok('resolve-config: mainBranch части группы берётся из части');
      else bad('resolve-config: mainBranch частей: ' + JSON.stringify(branches));

      // repos-status: строка на КОПИЮ, части группы идут подряд — так их и
      // показывает /setup.
      const rsMr = JSON.parse(runScript('core/scripts/repos-status.mjs', [mrWs]));
      const rsIds = (rsMr.repos || []).map((r) => r.id);
      const first = rsIds.indexOf('backend.core');
      const consecutive = rsIds.slice(first, first + 4).join(',') === 'backend.core,backend.api,backend.common,backend.config';
      if (rsIds.length === 8 && consecutive && rsMr.summary.ok === 8)
        ok('repos-status: строка на рабочую копию, части группы подряд');
      else bad('repos-status: состав строк при группе: ' + JSON.stringify({ rsIds, summary: rsMr.summary }));

      // Область записи: id частей принимаются, ключ ГРУППЫ — нет. Приняв
      // «backend», scope выдал бы этапу права, не покрывающие ни одной копии,
      // и первая же запись упёрлась бы в отказ без объяснимой причины.
      const scopeOk = runScriptFull(
        'core/scripts/scope.mjs',
        ['set', '--stage', 'implement-plan', '--type', 'BE', '--task', 'TASK-1', '--write', 'backend.api,backend.core'],
        '',
        mrWs,
      );
      const scopeGroup = runScriptFull(
        'core/scripts/scope.mjs',
        ['set', '--stage', 'implement-plan', '--type', 'BE', '--task', 'TASK-1', '--write', 'backend'],
        '',
        mrWs,
      );
      const scopeOkJson = JSON.parse(scopeOk.stdout);
      if (
        scopeOkJson.ok === true &&
        scopeOkJson.scope.writeRepos.join(',') === 'backend.api,backend.core' &&
        scopeOkJson.scope.writeRoots.length === 2 &&
        scopeGroup.status !== 0 &&
        /группа репозиториев/.test(scopeGroup.stdout)
      )
        ok('scope: --write принимает id частей, ключ группы отвергает с подсказкой');
      else bad('scope: --write при группе: ' + JSON.stringify({ okRun: scopeOk.stdout.slice(0, 200), group: scopeGroup.stdout.slice(0, 200) }));

      // Дефолт области (без --write) — все части группы: этап, забывший
      // передать список, не должен молча остаться без прав.
      const scopeDefault = JSON.parse(
        runScriptFull('core/scripts/scope.mjs', ['set', '--stage', 'implement-plan', '--type', 'BE'], '', mrWs).stdout,
      );
      if (scopeDefault.ok && scopeDefault.scope.writeRepos.join(',') === 'backend.core,backend.api,backend.common,backend.config')
        ok('scope: дефолт области BE-этапа — все части бэкенда');
      else bad('scope: дефолт области: ' + JSON.stringify(scopeDefault.scope && scopeDefault.scope.writeRepos));

      // guard-writes при активной области: запись в часть ИЗ области
      // разрешена, в соседнюю — нет. Это и есть обещание «пишем только туда,
      // где сказал план».
      runScriptFull(
        'core/scripts/scope.mjs',
        ['set', '--stage', 'implement-plan', '--type', 'BE', '--task', 'TASK-1', '--write', 'backend.api'],
        '',
        mrWs,
      );
      // Пустой вывод хука = allow (так он и устроен): голый JSON.parse на нём
      // падает и уносит весь набор.
      const decisionOf = (out) => {
        const s = String(out).trim();
        if (!s) return 'allow';
        try {
          return JSON.parse(s).hookSpecificOutput.permissionDecision;
        } catch {
          return `(не JSON: ${s.slice(0, 80)})`;
        }
      };
      const guardOn = (file) =>
        decisionOf(
          runScript(
            'core/scripts/guard-writes.mjs',
            [],
            JSON.stringify({ cwd: mrWs, tool_name: 'Write', tool_input: { file_path: path.join(mrWs, file) } }),
            mrWs,
          ),
        );
      const allowed = guardOn('repos/backend/api/src/Dto.java');
      const denied = guardOn('repos/backend/common/src/Util.java');
      if (allowed === 'allow' && denied === 'deny')
        ok('guard-writes: запись в часть из области разрешена, в соседнюю часть группы — запрещена');
      else bad('guard-writes: решения при группе: ' + JSON.stringify({ allowed, denied }));

      // guard-bash: основная ветка КАЖДОЙ копии под защитой. У частей бэкенда
      // это develop — пропусти его, и push в основную ветку пройдёт.
      const bashOn = (cmd) =>
        decisionOf(
          runScript(
            'core/scripts/guard-bash.mjs',
            [],
            JSON.stringify({ cwd: mrWs, tool_name: 'Bash', tool_input: { command: cmd } }),
            mrWs,
          ),
        );
      if (bashOn('git push origin develop') === 'deny' && bashOn('git push origin main') === 'deny')
        ok('guard-bash: основные ветки всех копий (develop у бэкенда, main у остальных) защищены');
      else
        bad(
          'guard-bash: защита основных веток при группе: ' +
            JSON.stringify([bashOn('git push origin develop'), bashOn('git push origin main')]),
        );
      runScriptFull('core/scripts/scope.mjs', ['clear'], '', mrWs);

      // План как источник области: plan-repos читает то же, что валидатор.
      // Разъедься они — валидатор признавал бы план годным, а этап ставил бы
      // область по другому списку.
      const planPath = path.join(mrWs, 'plan-mr.md');
      // Каркас заполняем так же, как это сделал бы агент: подставляем id в
      // строки таблицы и в теги шагов (и только в них — `<id>` из пояснения в
      // html-комментарии трогать не надо, его всё равно вырезает разбор).
      const fillIds = (tpl, ids) => {
        let i = 0;
        return tpl
          .split('\n')
          .map((l) => (/^\||^- \[[ xX]\]/.test(l) ? l.replace(/`<id>`/g, () => '`' + ids[i++] + '`') : l))
          .join('\n');
      };
      const planText = fillIds(fs.readFileSync(path.join(root, 'core/templates/plan.md'), 'utf8'), [
        'backend.common',
        'backend.core',
        'backend.common',
        'backend.core',
      ]);
      fs.writeFileSync(planPath, planText);
      const pr = JSON.parse(runScriptFull('core/scripts/plan-repos.mjs', ['--file', planPath, '--workspace', mrWs], '', mrWs).stdout);
      const va = JSON.parse(
        runScript('core/scripts/validate-artifact.mjs', ['--file', planPath, '--type', 'plan', '--workspace', mrWs]),
      );
      if (pr.ok === true && pr.repos.join(',') === 'backend.common,backend.core' && va.planRepos.repos.join(',') === pr.repos.join(','))
        ok('plan-repos: список репозиториев плана — один и тот же у скрипта области и у валидатора');
      else bad('plan-repos: расхождение: ' + JSON.stringify({ pr: pr.repos, va: va.planRepos, problems: pr.problems }));

      // Несуществующий репозиторий в плане ловится ДО реализации: иначе этап
      // поставит область по выдуманному id и упрётся в отказ guard'а.
      fs.writeFileSync(planPath, planText.replace(/backend\.core/g, 'backend.gateway'));
      const prUnknown = JSON.parse(
        runScriptFull('core/scripts/plan-repos.mjs', ['--file', planPath, '--workspace', mrWs], '', mrWs).stdout,
      );
      if (prUnknown.ok === false && prUnknown.unknown.includes('backend.gateway'))
        ok('plan-repos: репозиторий, которого нет в settings.json, — остановка с именем');
      else bad('plan-repos: неизвестный репозиторий прошёл: ' + JSON.stringify(prUnknown));

      // Расхождение таблицы и шагов роняет валидацию намеренно: план выглядит
      // заполненным, а область записи по нему встанет неверная.
      fs.writeFileSync(planPath, planText.replace('- [ ] **Шаг 2.** Репозиторий: `backend.core`.', '- [ ] **Шаг 2.**'));
      const vaMismatch = JSON.parse(runScript('core/scripts/validate-artifact.mjs', ['--file', planPath, '--type', 'plan']));
      if (
        vaMismatch.ok === false &&
        vaMismatch.problems.some((p) => /без тега «Репозиторий/.test(p)) &&
        vaMismatch.problems.some((p) => /ни один шаг их не правит/.test(p))
      )
        ok('validate-artifact: шаг без тега и репозиторий без шага — ошибка плана');
      else bad('validate-artifact: расхождение плана прошло: ' + JSON.stringify(vaMismatch.problems));

      // Одиночный бэкенд остаётся законной конфигурацией: команда, у которой
      // он в одном репозитории, ничего не меняет.
      const soloWs = fs.mkdtempSync(path.join(os.tmpdir(), 'conveyor-solo-'));
      try {
        fs.writeFileSync(
          path.join(soloWs, 'settings.json'),
          JSON.stringify({
            taskPrefix: 'TASK',
            repos: {
              businessAnalysis: { link: 'repos/business-analysis', mainBranch: 'main' },
              systemsAnalysis: { link: 'repos/system-analysis', mainBranch: 'main' },
              frontend: { link: 'repos/frontend', mainBranch: 'main' },
              backend: { link: 'repos/backend', mainBranch: 'main' },
              autoTest: { link: 'repos/autotests', mainBranch: 'main' },
            },
          }),
        );
        const rcSolo = JSON.parse(runScript('core/scripts/resolve-config.mjs', [soloWs]));
        const scopeSolo = JSON.parse(
          runScriptFull('core/scripts/scope.mjs', ['set', '--stage', 'implement-plan', '--type', 'BE'], '', soloWs).stdout,
        );
        runScriptFull('core/scripts/scope.mjs', ['clear'], '', soloWs);
        if (
          rcSolo.codebase.BE.join(',') === 'backend' &&
          rcSolo.units.length === 5 &&
          scopeSolo.ok === true &&
          scopeSolo.scope.writeRepos.join(',') === 'backend'
        )
          ok('обратная совместимость: бэкенд в одном репозитории работает как раньше');
        else bad('обратная совместимость одиночного бэкенда: ' + JSON.stringify({ codebase: rcSolo.codebase, scope: scopeSolo.scope }));
      } finally {
        fs.rmSync(soloWs, { recursive: true, force: true });
      }

      // Стейджи обязаны звать plan-repos ДО постановки области: иначе список
      // репозиториев берётся «на глаз», и обещание «пишем только по плану»
      // держится на внимательности модели.
      const implStage = fs.readFileSync(path.join(root, 'core/stages/implement-plan.md'), 'utf8');
      const prPos = implStage.indexOf('plan-repos.mjs');
      const scopePos = implStage.indexOf('scope.mjs set');
      if (prPos !== -1 && scopePos !== -1 && prPos < scopePos && /--write/.test(implStage))
        ok('стейдж implement-plan: область ставится по списку из plan-repos, а не по типу задачи');
      else bad('стейдж implement-plan: plan-repos не вызывается до scope.mjs set');

      // Сверка «репозиторий чужой кодовой базы» включается флагом. Забудь его
      // стейдж — проверка есть в скрипте, но не работает ни на одном прогоне.
      const cpStageSrc = fs.readFileSync(path.join(root, 'core/stages/create-plan.md'), 'utf8');
      const prTyped = /plan-repos\.mjs[^\n]*--type/.test(implStage);
      const vaTyped = /validate-artifact\.mjs[^\n]*--taskType/.test(cpStageSrc);
      if (prTyped && vaTyped)
        ok('стейджи передают тип задачи: план сверяется с кодовой базой СВОЕГО типа');
      else
        bad(
          'тип задачи не передан в сверку: ' +
            [prTyped ? null : 'implement-plan → plan-repos --type', vaTyped ? null : 'create-plan → validate-artifact --taskType']
              .filter(Boolean)
              .join(', '),
        );

      // Идентификаторы копий, названные в текстах этапов и промптов, обязаны
      // существовать: опечатка в промпте (backend.apis) уводит агента в
      // репозиторий, которого нет, и обнаруживается только на прогоне.
      const knownIds = new Set(['backend', ...(DEFAULT_GROUP_PARTS.backend || []).map((p) => `backend.${p}`)]);
      const textFiles = [
        'core/stages/_common.md',
        'core/stages/create-plan.md',
        'core/stages/implement-plan.md',
        'core/stages/_review-loop.md',
        'core/prompts/backend-developer.md',
        'core/prompts/reviewer.md',
        'core/templates/plan.md',
      ];
      const ghostIds = [];
      for (const rel of textFiles) {
        const txt = fs.readFileSync(path.join(root, rel), 'utf8');
        for (const m of txt.match(/backend\.[a-zA-Z]+/g) || []) {
          if (!knownIds.has(m)) ghostIds.push(`${rel}: ${m}`);
        }
      }
      if (!ghostIds.length) ok('тексты этапов и промптов называют только существующие рабочие копии бэкенда');
      else bad('в текстах названы несуществующие копии: ' + ghostIds.join(', '));

      // create-plan обязан обойти ВСЕ копии кодовой базы: пропустит одну —
      // агент разложит по репозиториям задачу, не увидев части кода.
      const cpStage = fs.readFileSync(path.join(root, 'core/stages/create-plan.md'), 'utf8');
      const cpLoops = /КАЖДОГО юнита[\s\S]{0,200}git-ops locate/.test(cpStage.replace(/\s+/g, ' ')) ||
        /для КАЖДОГО[\s\S]{0,160}locate/i.test(cpStage.replace(/\s+/g, ' '));
      if (cpLoops && /codebase\.<тип>/.test(cpStage) && /Затронутые репозитории/.test(cpStage))
        ok('стейдж create-plan: обход всех копий кодовой базы и требование заполнить «Затронутые репозитории»');
      else bad('стейдж create-plan: нет обхода копий или требования к разделу плана');

      // Промпт бэкендера — единственное место, где записано, ЧТО в каком
      // репозитории лежит. Без правила размещения слабая модель кладёт всё в
      // core, и раскладка в плане становится формальной.
      const bePrompt = fs.readFileSync(path.join(root, 'core/prompts/backend-developer.md'), 'utf8');
      const placement = ['backend.api', 'backend.core', 'backend.common', 'backend.config'].every((id) => bePrompt.includes(id));
      if (placement && /Куда что класть|раскладк/i.test(bePrompt) && /запрос на уточнение/.test(bePrompt))
        ok('промпт backend-developer: правило размещения по репозиториям и запрос на уточнение вместо самовольного расширения');
      else bad('промпт backend-developer: нет правила размещения или порядка расширения области');

      // Ревью одно на задачу, дифф общий: рассогласование между копиями
      // видно только так, и промпт ревьюера обязан его искать.
      const loopMd = fs.readFileSync(path.join(root, 'core/stages/_review-loop.md'), 'utf8');
      const revPrompt = fs.readFileSync(path.join(root, 'core/prompts/reviewer.md'), 'utf8');
      if (/### Репозиторий/.test(loopMd) && /### Репозиторий/.test(revPrompt) && /согласованност/i.test(revPrompt))
        ok('цикл ревью: объединённый дифф с разметкой по репозиториям, ревьюер ищет рассогласование');
      else bad('цикл ревью: объединённый дифф или сквозная согласованность не описаны');

      // Ветки задачи теперь карта «копия → ветка». Старая строка обязана
      // читаться: задачи в работе заведены до этой доработки.
      const tsStage = fs.readFileSync(path.join(root, 'core/stages/task-status.md'), 'utf8');
      const branchesOk = [implStage, tsStage].every((t) => t.includes('implementBranches') && /`implementBranch`/.test(t));
      if (branchesOk) ok('meta.json: ветки реализации — карта implementBranches, старая строка читается');
      else bad('meta.json: implementBranches/implementBranch описаны не везде (implement-plan, task-status)');

      // Миграция не должна ломать уже настроенную группу: безусловная запись
      // link дописала бы ей собственную ссылку и свела четыре копии к одной.
      const migWs = fs.mkdtempSync(path.join(os.tmpdir(), 'conveyor-mig-group-'));
      try {
        const groupSettings = {
          taskPrefix: 'TASK',
          repos: {
            systemsAnalysis: { link: 'repos/system-analysis', mainBranch: 'main' },
            frontend: { link: 'repos/frontend', mainBranch: 'main' },
            backend: Object.fromEntries(parts.map((p) => [p, { link: `repos/backend/${p}`, mainBranch: 'develop' }])),
            autoTest: { link: 'repos/autotests', mainBranch: 'main' },
          },
        };
        fs.writeFileSync(path.join(migWs, 'settings.json'), JSON.stringify(groupSettings, null, 2));
        runScriptFull('core/scripts/migrate-workspace.mjs', [migWs, '--apply']);
        const after = JSON.parse(fs.readFileSync(path.join(migWs, 'settings.json'), 'utf8'));
        if (JSON.stringify(after.repos.backend) === JSON.stringify(groupSettings.repos.backend))
          ok('migrate: настроенная группа backend не переписывается миграцией');
        else bad('migrate: группа backend испорчена: ' + JSON.stringify(after.repos.backend));

        // И собственный (не дефолтный) путь у одиночного репозитория тоже
        // остаётся: молчаливая замена дефолтом ломает рабочую конфигурацию
        // под видом миграции.
        fs.writeFileSync(
          path.join(migWs, 'settings.json'),
          JSON.stringify({ taskPrefix: 'TASK', repos: { frontend: { link: 'repos/front-web', mainBranch: 'main' } } }, null, 2),
        );
        runScriptFull('core/scripts/migrate-workspace.mjs', [migWs, '--apply']);
        const after2 = JSON.parse(fs.readFileSync(path.join(migWs, 'settings.json'), 'utf8'));
        if (after2.repos.frontend.link === 'repos/front-web') ok('migrate: собственный путь рабочей копии сохраняется');
        else bad('migrate: собственный путь затёрт дефолтом: ' + after2.repos.frontend.link);

        // …а ссылка формы 1.x (${VAR}) по-прежнему мигрирует в путь.
        fs.writeFileSync(
          path.join(migWs, 'settings.json'),
          JSON.stringify({ taskPrefix: 'TASK', repos: { frontend: { link: '${FRONTEND_REPO}' } } }, null, 2),
        );
        runScriptFull('core/scripts/migrate-workspace.mjs', [migWs, '--apply']);
        const after3 = JSON.parse(fs.readFileSync(path.join(migWs, 'settings.json'), 'utf8'));
        if (after3.repos.frontend.link === REPO_DIRS.frontend) ok('migrate: ссылка ${VAR} версии 1.x по-прежнему переводится в путь');
        else bad('migrate: ссылка 1.x не мигрировала: ' + after3.repos.frontend.link);

        // Группа, у частей которой ссылки ЕЩЁ НЕ заполнены, — тоже группа.
        // Проверка «только полностью заполненная группа» пропускала её в
        // общую ветку, и миграция дописывала группе собственный link: четыре
        // рабочих копии команды схлопывались в одну прямо в общем
        // settings.json.
        const halfGroup = { backend: { core: { mainBranch: 'develop' }, api: { mainBranch: 'develop' } } };
        fs.writeFileSync(path.join(migWs, 'settings.json'), JSON.stringify({ taskPrefix: 'TASK', repos: halfGroup }, null, 2));
        const halfRun = runScriptFull('core/scripts/migrate-workspace.mjs', [migWs, '--apply']);
        const after4 = JSON.parse(fs.readFileSync(path.join(migWs, 'settings.json'), 'utf8'));
        let halfWarned = false;
        try {
          halfWarned = (JSON.parse(halfRun.stdout).warnings || []).some((w) => /link/.test(w) && /backend/.test(w));
        } catch {
          /* сообщит проверка ниже */
        }
        if (JSON.stringify(after4.repos.backend) === JSON.stringify(halfGroup.backend) && halfWarned)
          ok('migrate: группа с незаполненными ссылками частей не переписывается, а называется в warnings');
        else bad('migrate: недозаполненная группа испорчена: ' + JSON.stringify({ after: after4.repos.backend, warned: halfWarned }));
      } finally {
        fs.rmSync(migWs, { recursive: true, force: true });
      }

      // ---- находки ревью: форма настроек и разбор аргументов ---------------

      // Нетронутый каркас плана — НЕ план. Настоящих id в шаблоне нет
      // намеренно: с ними пустой каркас читался бы как готовая раскладка и
      // /implement-plan открыл бы запись в репозитории, которых никто не
      // выбирал (на FE-задаче — прямо в бэкенд).
      const tplPlanPath = path.join(mrWs, 'plan-untouched.md');
      fs.copyFileSync(path.join(root, 'core/templates/plan.md'), tplPlanPath);
      const prTpl = JSON.parse(
        runScriptFull('core/scripts/plan-repos.mjs', ['--file', tplPlanPath, '--workspace', mrWs], '', mrWs).stdout,
      );
      if (prTpl.ok === false && !prTpl.repos.length)
        ok('plan-repos: нетронутый шаблон плана не выдаётся за заполненную раскладку');
      else bad('plan-repos: каркас шаблона прошёл как план: ' + JSON.stringify(prTpl.repos));

      // Репозиторий ЧУЖОЙ кодовой базы существует — ни «неизвестный id», ни
      // guard о нём не скажут, а область записи ставится по плану. Ловим на
      // самом плане (--type) и, что важнее, на постановке области.
      const fePlan = path.join(mrWs, 'plan-fe.md');
      fs.writeFileSync(fePlan, planText);
      const prFe = JSON.parse(
        runScriptFull('core/scripts/plan-repos.mjs', ['--file', fePlan, '--workspace', mrWs, '--type', 'FE'], '', mrWs).stdout,
      );
      const scopeFe = runScriptFull(
        'core/scripts/scope.mjs',
        ['set', '--stage', 'implement-plan', '--type', 'FE', '--task', 'TASK-1', '--write', 'backend.core'],
        '',
        mrWs,
      );
      if (
        prFe.ok === false &&
        prFe.foreign.join(',') === 'backend.common,backend.core' &&
        scopeFe.status !== 0 &&
        /вне кодовой базы этапа/.test(scopeFe.stdout)
      )
        ok('план и область: FE-задача не получает запись в бэкенд ни через план, ни через --write');
      else bad('чужая кодовая база прошла: ' + JSON.stringify({ foreign: prFe.foreign, scope: scopeFe.stdout.slice(0, 160) }));

      // Деградировавший юнит (группа под чужим ключом) — записи-репозитория у
      // него нет. Дописав в объект группы `link`, readConfig испортил бы
      // конфигурацию, которую resolve-config печатает наружу.
      const degWs = fs.mkdtempSync(path.join(os.tmpdir(), 'conveyor-degraded-'));
      try {
        fs.writeFileSync(
          path.join(degWs, 'settings.json'),
          JSON.stringify({ repos: { frontend: { web: { link: 'repos/frontend/web' } } } }, null, 2),
        );
        const rcDeg = JSON.parse(runScript('core/scripts/resolve-config.mjs', [degWs]));
        const fe = rcDeg.config.repos.frontend;
        if (!('link' in fe) && !('mainBranch' in fe) && (rcDeg.configErrors || []).some((e) => /только backend/.test(e)))
          ok('readConfig: в объект группы под чужим ключом ничего не дописывается, причина названа');
        else bad('readConfig: объект группы испорчен: ' + JSON.stringify({ fe, errors: rcDeg.configErrors }));
      } finally {
        fs.rmSync(degWs, { recursive: true, force: true });
      }

      // description на уровне группы — документированное поле репозитория,
      // написать его на группе естественно. Ошибкой это быть не должно: убрать
      // такое предупреждение было бы нечем.
      const metaWs = fs.mkdtempSync(path.join(os.tmpdir(), 'conveyor-groupmeta-'));
      try {
        fs.writeFileSync(
          path.join(metaWs, 'settings.json'),
          JSON.stringify(
            { repos: { backend: { description: 'бэкенд целиком', core: { link: 'repos/backend/core' } } } },
            null,
            2,
          ),
        );
        const rcMeta = JSON.parse(runScript('core/scripts/resolve-config.mjs', [metaWs]));
        const metaErr = (rcMeta.configErrors || []).filter((e) => /description/.test(e));
        if (!metaErr.length && rcMeta.units.some((u) => u.id === 'backend.core'))
          ok('readUnits: description на уровне группы — метаданные, а не сломанная часть');
        else bad('readUnits: description на группе: ' + JSON.stringify({ errors: rcMeta.configErrors, units: rcMeta.units.map((u) => u.id) }));
      } finally {
        fs.rmSync(metaWs, { recursive: true, force: true });
      }

      // Флаг без значения не должен съедать следующий флаг: `--workspace
      // --plan x` давал workspace="--plan", readConfig поднимался вверх до
      // ЧУЖОГО settings.json и сверял план с посторонней конфигурацией.
      const argRun = runScriptFull('core/scripts/validate-artifact.mjs', [
        '--file', planPath, '--type', 'plan', '--workspace', '--plan', 'x',
      ]);
      let argJson = {};
      try {
        argJson = JSON.parse(argRun.stdout);
      } catch {
        /* сообщит проверка ниже */
      }
      if (argJson.ok === false && (argJson.problems || []).some((p) => /--workspace требует значение/.test(p)))
        ok('validate-artifact: флаг без значения — ошибка, а не молчаливая сверка с чужой конфигурацией');
      else bad('validate-artifact: --workspace без значения: ' + JSON.stringify(argJson.problems || argRun.stdout.slice(0, 160)));
    } finally {
      fs.rmSync(mrWs, { recursive: true, force: true });
    }
  }
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

// ---- /conveyor:update-tms: план автотестов → Zephyr --------------------------
//
// Скрипт tms-cases.mjs — единственное, что стоит между таблицей плана и
// кейсами в Zephyr. Ошибись разбор шагов — в TMS уйдёт другой кейс; ошибись
// граница ID — `T999-1` испортит `T999-10` в коде автотестов; пиши он мимо
// рабочей области — guard-хуки (они видят только `node …`) его не остановят.
console.log('update-tms: разбор плана, учёт ключей, замена заглушек:');
{
  const tmsWs = fs.mkdtempSync(path.join(os.tmpdir(), 'conveyor-tms-'));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'conveyor-tms-out-'));
  try {
    fs.writeFileSync(
      path.join(tmsWs, 'settings.json'),
      JSON.stringify({
        taskPrefix: 'PROJ',
        repos: {
          autoTest: {
            link: 'repos/autotests',
            mainBranch: 'main',
            tms: {
              linkTMS: 'https://jira.example.com/secure/Tests.jspa#/v2/testCases?projectId=329301',
              mcpTMS: ' jira ',
            },
          },
        },
      }),
    );
    const taskDir = path.join(tmsWs, ...TASKS_DIR.split('/'), 'FE', 'PROJ-7');
    const repo = path.join(tmsWs, 'repos', 'autotests');
    fs.mkdirSync(taskDir, { recursive: true });
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(taskDir, 'meta.json'), JSON.stringify({ schemaVersion: 2, taskId: 'PROJ-7', type: 'FE', stages: {} }));
    const plan = [
      '# План автотестов: x (PROJ-7)',
      '',
      '## Тест-кейсы',
      '',
      '| ID | Вид тестирования | Уровень | Название | Шаги | Ожидаемый результат | REQ-ID | Автотест |',
      '|---|---|---|---|---|---|---|---|',
      '| PROJ-T999-1 | НФ | API | Создание `create` | 1) Создать задачу (200) 2) Вызвать `a\\|b` 3) Выгрузить логи | 1) Задача создана (200) 2) Ответ 200 3) Записи найдены | REQ-1, REQ-2 | да |',
      '| PROJ-T999-10 | НФ | E2E | Форма | Открыть форму | Ошибка показана | НФТ: ответ < 2 с | нет |',
      '| PROJ-T113 | Регресс | UI | Старый кейс | 1) a 2) b | Всё хорошо | REQ-3 | да |',
      '',
      '## Автотесты',
      '',
      '| ID | Вид тестирования | Уровень | Класс | Реализация | REQ-ID | Статус |',
      '|---|---|---|---|---|---|---|',
      '| PROJ-T999-1 | НФ | API | `A.java` | создать | REQ-1 | [x] |',
      '| PROJ-T113 | Регресс | UI | `B.java` | без правок | REQ-3 | [ ] |',
      '',
    ].join('\n');
    fs.writeFileSync(path.join(taskDir, 'autotest-plan.md'), plan);
    // Тексты требований для цели кейса — из спецификации задачи.
    const spec = [
      '# Спецификация: x (PROJ-7)',
      '',
      '## Функциональные требования',
      '| REQ-ID | Формулировка | Источник (файл + раздел) | Приоритет |',
      '|---|---|---|---|',
      '| REQ-1 | Задача создаётся методом `create` | a.adoc | P1 |',
      '| REQ-2 | Логи выгружаются | a.adoc | P2 |',
      '| REQ-3 | Старое поведение сохраняется | a.adoc | P1 |',
      '',
      '## Нефункциональные требования',
      '- нет',
      '',
    ].join('\n');
    const specPath = path.join(taskDir, 'specification.md');
    fs.writeFileSync(specPath, spec);
    fs.writeFileSync(path.join(taskDir, 'report-auto-test.md'), '| PROJ-T999-1 | ok |\n| PROJ-T999-10 | — |\n');
    // Заглушки в коде: в @TmsLink (меняются), в комментарии и константе
    // (скрипт их не трогает, но обязан показать) и чужая T999-3 (пришла из
    // основной ветки, этап ею не блокируется).
    const java = [
      'class A {',
      '  @TmsLink("PROJ-T999-1") void a() {}',
      '  @TmsLink(value = "PROJ-T999-10") void b() {}',
      '  // PROJ-T999-1 в комментарии не меняется',
      '  @TmsLink("PROJ-T999-3") void c() {}',
      '}',
      '',
    ].join('\n');
    const ids = 'class Ids {\n  static final String CREATE = "PROJ-T999-1";\n}\n';
    fs.writeFileSync(path.join(repo, 'src', 'A.java'), java);
    fs.writeFileSync(path.join(repo, 'src', 'Ids.java'), ids);
    // Конвенции полей Zephyr — в репозитории автотестов, не в плагине.
    const tmsConf = {
      namePrefix: 'В работе | ',
      priority: 'Normal',
      status: 'Approved',
      fields: {
        kind: { name: 'Вид тестирования', values: { НФ: 'Новый функционал', Регресс: 'Регресс' } },
        automated: { name: 'Автоматизирован', values: { done: 'Да', planned: 'На автоматизации', no: 'Нет' } },
        level: { name: 'Уровень теста', values: { api: 'API', DB: 'DB', UI: 'UI' } },
      },
      constantFields: { Актуальный: 'Да', Команда: 'Команда X' },
      fieldsByTaskType: { FE: { АС: 'АС FE' }, BE: { АС: 'АС BE' } },
    };
    const tmsConfPath = path.join(repo, ...TMS_CONFIG_PATH.split('/'));
    // Настоящий git: check-diff смотрит в git status / git diff.
    const g = (...args) =>
      execFileSync('git', ['-c', 'user.email=check@conveyor', '-c', 'user.name=check', '-c', 'core.autocrlf=false', ...args], {
        cwd: repo,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    g('init', '-q');
    g('add', '-A');
    g('commit', '-q', '-m', 'init');

    const tms = (args, cwd) => {
      const r = runScriptFull('core/scripts/tms-cases.mjs', args, '', cwd || tmsWs);
      try {
        return { ...JSON.parse(r.stdout), status: r.status };
      } catch {
        return { ok: undefined, status: r.status, raw: r.stdout + r.stderr };
      }
    };

    // Конфига нет — parse останавливается и называет образец. pending
    // работает и без него и смотрит не только план, но и код: чужая
    // заглушка (T999-3) — отдельно и не в pending.
    const noConf = tms(['parse', '--task', taskDir]);
    const pendNoConf = tms(['pending', '--task', taskDir]);
    if (
      noConf.ok === false && noConf.status === 1 && /tms\.example\.json/.test(noConf.error || '') &&
      pendNoConf.ok === true && (pendNoConf.pending || []).join(',') === 'PROJ-T999-1,PROJ-T999-10' &&
      /PROJ-T999-3/.test((pendNoConf.foreignPlaceholders || []).join(','))
    )
      ok('tms-cases: без .conveyor/tms.json parse останавливается с образцом; pending — по плану и коду, чужие заглушки отдельно');
    else bad('tms-cases без конфига: ' + JSON.stringify({ noConf, pendNoConf }));
    fs.mkdirSync(path.dirname(tmsConfPath), { recursive: true });
    fs.writeFileSync(tmsConfPath, JSON.stringify({ ...tmsConf, fields: { ...tmsConf.fields, automated: { name: 'Автоматизирован', values: { done: 'Да' } } } }));
    const badConf = tms(['parse', '--task', taskDir]);
    if (badConf.ok === false && ((badConf.tmsConfig || {}).errors || []).some((e) => /automated\.values\.planned/.test(e)))
      ok('tms-cases: неполный конфиг — ok:false с названным полем');
    else bad('tms-cases неполный конфиг: ' + JSON.stringify(badConf));
    fs.writeFileSync(tmsConfPath, JSON.stringify(tmsConf, null, 2));
    g('add', '-A');
    g('commit', '-q', '-m', 'tms.json');

    const p = tms(['parse', '--task', taskDir]);
    const c1 = (p.cases || []).find((c) => c.id === 'PROJ-T999-1') || {};
    const c10 = (p.cases || []).find((c) => c.id === 'PROJ-T999-10') || {};
    const c113 = (p.cases || []).find((c) => c.id === 'PROJ-T113') || {};
    const s1 = (c1.testCase || {}).steps || [];
    const cf1 = (c1.testCase || {}).customFields || {};
    if (
      p.ok === true &&
      p.projectKey === 'PROJ' &&
      p.projectId === '329301' &&
      /Tests\.jspa/.test(p.tmsUrl || '') &&
      p.tmsMcp === 'jira' &&
      s1.length === 3 &&
      s1[0].description === 'Создать задачу (200)' &&
      s1[1].description === 'Вызвать a|b' &&
      s1[2].expectedResult === 'Записи найдены' &&
      c1.testCase.name === 'В работе | Создание create' &&
      c1.testCase.title === 'Создание create' &&
      !('precondition' in c1.testCase)
    )
      ok('tms-cases parse: repos.autoTest.tms — linkTMS, projectId и mcpTMS; шаги и ожидание по номерам; название и отдельно title без префикса (для поиска дубля)');
    else bad('tms-cases parse: шаги/поля — ' + JSON.stringify({ ok: p.ok, steps: s1, testCase: c1.testCase, raw: p.raw }));
    const s10 = (c10.testCase || {}).steps || [];
    if (s10.length === 1 && s10[0].expectedResult === 'Ошибка показана')
      ok('tms-cases parse: кейс без нумерации — один шаг с ожиданием целиком');
    else bad('tms-cases parse: ненумерованный кейс — ' + JSON.stringify(s10));
    if (
      cf1['Вид тестирования'] === 'Новый функционал' &&
      cf1['Автоматизирован'] === 'Да' &&
      cf1['АС'] === 'АС FE' &&
      cf1['Команда'] === 'Команда X' &&
      cf1['Уровень теста'] === 'API' &&
      ((c10.testCase || {}).customFields || {})['Уровень теста'] === null &&
      ((c10.testCase || {}).customFields || {})['Автоматизирован'] === 'Нет'
    )
      ok('tms-cases parse: поля из .conveyor/tms.json — НФ/Регресс, «Автоматизирован» по колонке и [x], поля по типу задачи, уровень без регистра');
    else bad('tms-cases parse: кастомные поля — ' + JSON.stringify([cf1, (c10.testCase || {}).customFields]));
    // Регресс с «[ ]» в этой задаче мог быть автоматизирован в другой: у
    // существующего кейса поле автоматизации только повышается.
    if (
      !c1.raiseOnly &&
      c113.raiseOnly && c113.raiseOnly.field === 'Автоматизирован' && c113.raiseOnly.value === 'На автоматизации' &&
      ((p.automatedRank || {}).order || []).join(',') === 'Нет,На автоматизации,Да'
    )
      ok('tms-cases parse: у существующего кейса «Автоматизирован» помечен raiseOnly, порядок значений — в automatedRank');
    else bad('tms-cases parse: raiseOnly — ' + JSON.stringify({ c1: c1.raiseOnly, c113: c113.raiseOnly, rank: p.automatedRank }));
    if (c1.kind === 'new' && c113.kind === 'existing' && (p.pending || []).join(',') === 'PROJ-T999-1,PROJ-T999-10')
      ok('tms-cases parse: заглушки — new и в pending, настоящий ключ — existing');
    else bad('tms-cases parse: виды кейсов — ' + JSON.stringify({ c1: c1.kind, c113: c113.kind, pending: p.pending }));

    // Цель кейса — тексты требований из спецификации, а не REQ-ID: в Zephyr
    // их некому расшифровать. Поле — rich text: строки через `<br>` (перевод
    // строки схлопнулся бы в пробел), текст экранирован. Ячейка без ID
    // (нефункциональное требование) уходит как есть.
    const obj1 = (c1.testCase || {}).objective || '';
    const obj10 = (c10.testCase || {}).objective || '';
    if (
      obj1 === 'Создание create. Задача разработки: PROJ-7.<br>Требования:<br>- Задача создаётся методом create<br>- Логи выгружаются' &&
      obj10 === 'Форма. Задача разработки: PROJ-7.<br>Требования:<br>- НФТ: ответ &lt; 2 с' &&
      !/REQ-|\n/.test(JSON.stringify(p.cases.map((c) => c.testCase.objective)))
    )
      ok('tms-cases parse: цель кейса — тексты требований из specification.md через <br>, без REQ-ID; текст без ID — как есть');
    else bad('tms-cases parse: цель кейса — ' + JSON.stringify(p.cases && p.cases.map((c) => c.testCase.objective)));
    // Неизвестный REQ-ID и отсутствие спецификации — остановка; ячейка без
    // требований вовсе — только предупреждение, кейс выгружается.
    fs.writeFileSync(specPath, spec.replace(/\| REQ-2 \|[^\n]*\n/, ''));
    const pUnknown = tms(['parse', '--task', taskDir]);
    fs.rmSync(specPath);
    const pNoSpec = tms(['parse', '--task', taskDir]);
    fs.writeFileSync(specPath, spec);
    const planPath = path.join(taskDir, 'autotest-plan.md');
    fs.writeFileSync(planPath, plan.replace('| Всё хорошо | REQ-3 |', '| Всё хорошо | — |'));
    const pNoReq = tms(['parse', '--task', taskDir]);
    fs.writeFileSync(planPath, plan);
    const c113NoReq = (pNoReq.cases || []).find((c) => c.id === 'PROJ-T113') || {};
    if (
      pUnknown.ok === false && (pUnknown.problems || []).some((x) => /PROJ-T999-1: требований REQ-2 нет в specification\.md/.test(x)) &&
      pNoSpec.ok === false && /specification\.md/.test(pNoSpec.error || '') &&
      pNoReq.ok === true && (pNoReq.warnings || []).some((x) => /PROJ-T113: в «REQ-ID» нет требований/.test(x)) &&
      (c113NoReq.testCase || {}).objective === 'Старый кейс. Задача разработки: PROJ-7.'
    )
      ok('tms-cases parse: неизвестный REQ-ID и нет specification.md — ok:false; ячейка без требований — предупреждение');
    else bad('tms-cases parse: проверка требований — ' + JSON.stringify({ pUnknown: pUnknown.problems || pUnknown, pNoSpec, pNoReq: pNoReq.warnings || pNoReq }));
    // Ссылки внутри шага — REQ-N и ID другого кейса — ok:false: в Zephyr шаг
    // читают без плана, а подставлять формулировку скрипт не вправе (шаг,
    // изменённый не как в плане, — другой кейс). Одна политика с валидатором.
    fs.writeFileSync(planPath, plan.replace('1) Создать задачу (200) 2) Вызвать', '1) Создать задачу по REQ-1 (200) 2) Вызвать'));
    const pReqStep = tms(['parse', '--task', taskDir]);
    fs.writeFileSync(planPath, plan.replace('| Ошибка показана |', '| Ошибка показана, как в PROJ-T282 |'));
    const pCaseRef = tms(['parse', '--task', taskDir]);
    fs.writeFileSync(planPath, plan);
    const stepReq = (((pReqStep.cases || []).find((c) => c.id === 'PROJ-T999-1') || {}).testCase || {}).steps || [];
    if (
      pReqStep.ok === false &&
      (pReqStep.problems || []).some((x) => /PROJ-T999-1: в «Шагах»\/«Ожидаемом результате» REQ-1/.test(x)) &&
      (stepReq[0] || {}).description === 'Создать задачу по REQ-1 (200)' &&
      pCaseRef.ok === false &&
      (pCaseRef.problems || []).some((x) => /PROJ-T999-10: .*ссылки на кейсы PROJ-T282/.test(x))
    )
      ok('tms-cases parse: REQ-N в шаге и ID кейса в ожидании — ok:false, текст шага не подменяется');
    else bad('tms-cases parse: ссылки в шагах — ' + JSON.stringify({ ok: pReqStep.ok, problems: pReqStep.problems, steps: stepReq, caseRef: pCaseRef.problems || pCaseRef }));

    // record: ключ пишется в meta.json, один ключ — одной заглушке; кейс,
    // найденный поиском, помечается взятым и своим не становится.
    const r1 = tms(['record', '--task', taskDir, '--id', 'PROJ-T999-1', '--key', 'PROJ-T700']);
    const rDup = tms(['record', '--task', taskDir, '--id', 'PROJ-T999-10', '--key', 'PROJ-T700']);
    const rForeign = tms(['record', '--task', taskDir, '--id', 'PROJ-T999-10', '--key', 'OTHER-T5']);
    const r10 = tms(['record', '--task', taskDir, '--id', 'PROJ-T999-10', '--key', 'PROJ-T701', '--adopted']);
    const rAgain = tms(['record', '--task', taskDir, '--id', 'PROJ-T999-1', '--key', 'PROJ-T700']);
    const rFlip = tms(['record', '--task', taskDir, '--id', 'PROJ-T999-10', '--key', 'PROJ-T701']);
    const meta1 = JSON.parse(fs.readFileSync(path.join(taskDir, 'meta.json'), 'utf8'));
    const metaMap = meta1.tmsCases || {};
    if (
      r1.ok && r10.ok && rAgain.ok && rAgain.changed === false &&
      rDup.ok === false && rDup.status === 1 && rForeign.ok === false && rFlip.ok === false &&
      metaMap['PROJ-T999-1'] === 'PROJ-T700' && metaMap['PROJ-T999-10'] === 'PROJ-T701' &&
      (meta1.tmsAdopted || []).join(',') === 'PROJ-T701'
    )
      ok('tms-cases record: ключ в tmsCases, взятый кейс — ещё и в tmsAdopted; повтор без изменений; чужой ключ и смена признака отвергнуты');
    else bad('tms-cases record: ' + JSON.stringify({ r1, rDup, rForeign, r10, rAgain, rFlip, meta1 }));
    const pm = tms(['parse', '--task', taskDir]);
    const m1 = (pm.cases || []).find((c) => c.id === 'PROJ-T999-1') || {};
    const m10 = (pm.cases || []).find((c) => c.id === 'PROJ-T999-10') || {};
    if (m1.createdByConveyor === true && m10.adopted === true && m10.createdByConveyor === false)
      ok('tms-cases parse: созданный этапом кейс — свой, взятый по поиску — чужой (план его целиком не переписывает)');
    else bad('tms-cases parse: свой/взятый — ' + JSON.stringify({ m1, m10 }));

    // Без конфигурации запись не проверить — значит, её нет (fail-closed):
    // папка задачи вне рабочего репозитория.
    const outTask = path.join(outside, 'PROJ-8');
    fs.mkdirSync(outTask);
    const outMeta = JSON.stringify({ taskId: 'PROJ-8', type: 'FE' });
    fs.writeFileSync(path.join(outTask, 'meta.json'), outMeta);
    const outRec = tms(['record', '--task', outTask, '--id', 'PROJ-T999-1', '--key', 'PROJ-T9'], outside);
    if (outRec.ok === false && /заблокирована/.test(outRec.error || '') && fs.readFileSync(path.join(outTask, 'meta.json'), 'utf8') === outMeta)
      ok('tms-cases: вне рабочего репозитория запись отвергается, а не идёт без проверки');
    else bad('tms-cases вне рабочего репозитория: ' + JSON.stringify(outRec));

    // Репозиторий проверяется ДО записи: битый --repo не оставляет план с
    // ключами при коде с заглушками.
    const planBefore = fs.readFileSync(path.join(taskDir, 'autotest-plan.md'), 'utf8');
    const badRepo = tms(['apply', '--task', taskDir, '--repo', outside]);
    if (badRepo.ok === false && fs.readFileSync(path.join(taskDir, 'autotest-plan.md'), 'utf8') === planBefore)
      ok('tms-cases apply: рабочая копия не найдена — остановка до первой записи, план не тронут');
    else bad('tms-cases apply с битым --repo: ' + JSON.stringify(badRepo));

    // apply без рабочей области: в рабочую копию автотестов не пишет.
    const noScope = tms(['apply', '--task', taskDir, '--repo', repo]);
    if (noScope.ok === false && (noScope.denied || []).length && fs.readFileSync(path.join(repo, 'src', 'A.java'), 'utf8') === java)
      ok('tms-cases apply: без рабочей области код автотестов не тронут (запись через checkWrite)');
    else bad('tms-cases apply без области: ' + JSON.stringify(noScope));

    // apply в области update-tms: граница ID, только @TmsLink, остатки.
    runScript('core/scripts/scope.mjs', ['set', '--stage', 'update-tms', '--type', 'FE', '--task', 'PROJ-7'], '', tmsWs);
    try {
      const ap = tms(['apply', '--task', taskDir]);
      const javaAfter = fs.readFileSync(path.join(repo, 'src', 'A.java'), 'utf8');
      const planAfter = fs.readFileSync(path.join(taskDir, 'autotest-plan.md'), 'utf8');
      const reportAfter = fs.readFileSync(path.join(taskDir, 'report-auto-test.md'), 'utf8');
      const left = (ap.leftovers || {}).repo || [];
      if (
        ap.ok === true &&
        javaAfter.includes('@TmsLink("PROJ-T700")') &&
        javaAfter.includes('@TmsLink(value = "PROJ-T701")') &&
        javaAfter.includes('// PROJ-T999-1 в комментарии') &&
        javaAfter.includes('@TmsLink("PROJ-T999-3")') &&
        fs.readFileSync(path.join(repo, 'src', 'Ids.java'), 'utf8') === ids &&
        !/PROJ-T999-1\b|PROJ-T999-10/.test(planAfter) &&
        reportAfter.includes('| PROJ-T701 |') &&
        !/PROJ-T7000|PROJ-T7010/.test(planAfter + reportAfter + javaAfter) &&
        (ap.repoFiles || []).join(',') === 'src/A.java' &&
        left.some((l) => /^src\/A\.java: PROJ-T999-1$/.test(l)) &&
        left.some((l) => /^src\/Ids\.java: PROJ-T999-1$/.test(l)) &&
        /PROJ-T999-3/.test(((ap.leftovers || {}).foreign || []).join(','))
      )
        ok('tms-cases apply: репозиторий из настроек; T999-1 не задевает T999-10; меняется только @TmsLink; заглушки в комментарии и константе — в leftovers.repo, чужая — в foreign');
      else bad('tms-cases apply: ' + JSON.stringify({ ap, javaAfter, planAfter: planAfter.slice(0, 400), reportAfter }));

      // Перед коммитом: изменены только строки @TmsLink.
      const diffOk = tms(['check-diff', '--task', taskDir]);
      if (diffOk.ok === true && (diffOk.files || []).join(',') === 'src/A.java')
        ok('tms-cases check-diff: после apply в рабочей копии изменены только строки @TmsLink');
      else bad('tms-cases check-diff после apply: ' + JSON.stringify(diffOk));
      fs.writeFileSync(path.join(repo, 'src', 'New.java'), 'class New {}\n');
      const diffNew = tms(['check-diff', '--task', taskDir]);
      if (diffNew.ok === false && diffNew.status === 1 && (diffNew.violations || []).some((x) => /New\.java: новый файл/.test(x)))
        ok('tms-cases check-diff: новый файл в рабочей копии — нарушение');
      else bad('tms-cases check-diff с новым файлом: ' + JSON.stringify(diffNew));
      fs.rmSync(path.join(repo, 'src', 'New.java'));
      fs.writeFileSync(path.join(repo, 'src', 'A.java'), javaAfter.replace('// PROJ-T999-1 в комментарии', '// правка комментария'));
      const diffLine = tms(['check-diff', '--task', taskDir]);
      if (diffLine.ok === false && (diffLine.violations || []).some((x) => /A\.java: изменена строка не с @TmsLink/.test(x)))
        ok('tms-cases check-diff: изменённая строка без @TmsLink — нарушение, коммита не будет');
      else bad('tms-cases check-diff с посторонней правкой: ' + JSON.stringify(diffLine));

      // pending: пока своя заглушка жива в коде (константа), этап не done —
      // даже когда в плане их уже нет. Чужая T999-3 done не блокирует.
      const pend1 = tms(['pending', '--task', taskDir]);
      fs.writeFileSync(path.join(repo, 'src', 'Ids.java'), ids.replace('PROJ-T999-1', 'PROJ-T700'));
      const pend2 = tms(['pending', '--task', taskDir]);
      if (
        (pend1.pending || []).join(',') === 'PROJ-T999-1' && ((pend1.pendingIn || {}).plan || []).length === 0 &&
        (pend2.pending || []).length === 0 && /PROJ-T999-3/.test((pend2.foreignPlaceholders || []).join(','))
      )
        ok('tms-cases pending: своя заглушка в коде держит этап незавершённым при чистом плане; чужая — только предупреждение');
      else bad('tms-cases pending по коду: ' + JSON.stringify({ pend1, pend2 }));

      const again = tms(['apply', '--task', taskDir]);
      if (again.ok && !(again.changed || []).length) ok('tms-cases: повторный apply ничего не меняет');
      else bad('tms-cases повтор apply: ' + JSON.stringify(again.changed));
    } finally {
      runScript('core/scripts/scope.mjs', ['clear'], '', tmsWs);
    }

    // coverage — сверка таблицы «Автотесты» плана с КОДОМ рабочей копии
    // (/conveyor:implement-auto-test): отчёта на том этапе нет, и потерянный
    // автотест больше не поймать сверкой отчёта с планом. Своя задача; коммит
    // и ветку, нужные блоку, он за собой убирает.
    {
      const covTask = path.join(tmsWs, ...TASKS_DIR.split('/'), 'FE', 'PROJ-9');
      fs.mkdirSync(covTask, { recursive: true });
      const covMetaPath = path.join(covTask, 'meta.json');
      const covPlanPath = path.join(covTask, 'autotest-plan.md');
      const covMeta = (stage) =>
        fs.writeFileSync(
          covMetaPath,
          JSON.stringify({
            schemaVersion: 2,
            taskId: 'PROJ-9',
            type: 'FE',
            tmsCases: { 'PROJ-T999-22': 'PROJ-T822' },
            stages: { 'implement-auto-test': stage || {} },
          }),
        );
      covMeta();
      const planHead = '| ID | Вид тестирования | Уровень | Класс | Реализация | REQ-ID | Статус |';
      const covPlan = (rows, head = planHead) =>
        fs.writeFileSync(covPlanPath, ['## Автотесты', '', head, '|---|---|---|---|---|---|---|', ...rows, ''].join('\r\n'));
      const fullPlan = [
        '| PROJ-T999-21 | НФ | API | `src/Cov.java` | создать | REQ-1 | [x] |',
        '| PROJ-T822 | НФ | API | `src/Cov.java` | создать | REQ-2 | [x] |',
        '| PROJ-T501 | Регресс | UI | `src/Keep.java` | переиспользуется без правок: только прогон | REQ-3 | [x] |',
      ];
      covPlan(fullPlan);

      const src = (name) => path.join(repo, 'src', name);
      const covFiles = ['Old.java', 'Keep.java', 'Moved.java', 'Moved2.java', 'Cov.java'];
      const headBefore = g('rev-parse', 'HEAD').trim();
      const statusBefore = g('status', '--porcelain');
      // Основная ветка: тесты, существовавшие до задачи.
      fs.writeFileSync(src('Old.java'), 'class Old {\n  @TmsLink("PROJ-T502") void p() {}\n}\n');
      fs.writeFileSync(src('Keep.java'), 'class Keep {\n  @TmsLink("PROJ-T501") void o() {}\n  @TmsLink("PROJ-T504") void m() {}\n}\n');
      fs.writeFileSync(src('Moved.java'), 'class Moved {\n  @TmsLink("PROJ-T505") void z() {}\n}\n');
      g('add', '-A');
      g('commit', '-q', '-m', 'перед веткой задачи');
      g('branch', '-f', 'cov-base');
      // Ветка задачи:
      //  - новый файл (ещё не в git) с двумя тестами плана и одним сверх плана;
      //  - тест сверх плана, дописанный в существующий класс;
      //  - переформатированная аннотация чужого теста (PROJ-T502) и чужой тест,
      //    перенесённый в другой класс (PROJ-T505): оба были до ветки.
      fs.writeFileSync(
        src('Cov.java'),
        'class Cov {\n  @TmsLink("PROJ-T999-21") void a() {}\n  @TmsLink("PROJ-T822") void b() {}\n  @TmsLink("PROJ-T999-30") void x() {}\n}\n',
      );
      fs.writeFileSync(
        src('Old.java'),
        'class Old {\n  @TmsLink(value = "PROJ-T502") void p() {}\n}\nclass Old2 {\n  @TmsLink(value = "PROJ-T503") void q() {}\n}\n',
      );
      fs.rmSync(src('Moved.java'));
      fs.writeFileSync(src('Moved2.java'), 'class Moved2 {\n  @TmsLink("PROJ-T505") void z() {}\n}\n');

      const cov = (extraArgs = ['--base', 'cov-base']) => tms(['coverage', '--task', covTask, '--repo', repo, ...extraArgs]);
      const ids = (list) => (list || []).map((e) => e.id).sort().join(',');
      const byId = (res, id) => (res.extra || []).find((e) => e.id === id) || {};

      // Всё по плану написано и отмечено; сверх плана — два теста без причины.
      // Переформатированный PROJ-T502 и перенесённый PROJ-T505 «сверх плана»
      // не считаются; нетронутый регресс «без правок» — норма.
      const c1 = cov();
      const extraFound =
        c1.ok === false && c1.status === 1 &&
        c1.planned === 3 && c1.implemented === 3 &&
        !(c1.missing || []).length && !(c1.unticked || []).length && !(c1.untouched || []).length &&
        ids(c1.extra) === 'PROJ-T503,PROJ-T999-30' &&
        (c1.unexplained || []).slice().sort().join(',') === 'PROJ-T503,PROJ-T999-30' &&
        byId(c1, 'PROJ-T999-30').placeholder === true && byId(c1, 'PROJ-T503').placeholder === false;

      // Причины названы — сверка зелёная.
      covMeta({ deviations: { 'PROJ-T999-30': 'сверх плана: вынесена общая проверка', 'PROJ-T503': 'сверх плана: регресс' } });
      const c2 = cov();
      const explained =
        c2.ok === true && !(c2.unexplained || []).length && ids(c2.extra) === 'PROJ-T503,PROJ-T999-30' &&
        (c2.staleDeviations || ['?']).length === 0;

      // Потерянный тест (ID нет в коде), строка без [x] и тест, который план
      // велел ИЗМЕНИТЬ, а ветка не тронула: ID у него в коде был и до ветки,
      // и одно его наличие ничего не доказывает.
      const morePlan = [
        ...fullPlan,
        '| PROJ-T999-23 | НФ | API | `src/Cov.java` | создать | REQ-4 | [x] |',
        '| PROJ-T999-24 | НФ | API | `src/Cov.java` | создать | REQ-5 | [ ] |',
        '| PROJ-T504 | Регресс | UI | `src/Keep.java` | изменить: добавить проверку статуса | REQ-6 | [x] |',
      ];
      covPlan(morePlan);
      const c3 = cov();
      const lostCaught =
        c3.ok === false &&
        (c3.missing || []).join(',') === 'PROJ-T999-23,PROJ-T999-24' &&
        (c3.unticked || []).join(',') === 'PROJ-T999-24' &&
        (c3.untouched || []).join(',') === 'PROJ-T504' &&
        (c3.unexplained || []).join(',') === 'PROJ-T999-23,PROJ-T999-24,PROJ-T504' &&
        c3.implemented === 3;
      covMeta({
        deviations: {
          'PROJ-T999-30': 'x',
          'PROJ-T503': 'x',
          'PROJ-T999-23': 'не реализован: нет тестовых данных',
          'PROJ-T999-24': 'не реализован: вынесен в отдельную задачу',
          'PROJ-T504': 'не изменён: проверка уже есть',
        },
      });
      const c4 = cov();
      const lostExplained = c4.ok === true && (c4.missing || []).length === 2 && c4.implemented === 3;
      // Тест дописали — причина при нём устарела, и сверка её называет: иначе
      // она ушла бы в «Расхождение с планом» отчёта.
      fs.appendFileSync(src('Keep.java'), '// проверка статуса добавлена\n');
      const c4b = cov();
      const staleNamed =
        c4b.ok === true && !(c4b.untouched || []).length && (c4b.staleDeviations || []).join(',') === 'PROJ-T504' && c4b.implemented === 4;

      // Причина записана под заглушкой, а в плане уже ключ из tmsCases.
      covPlan(['| PROJ-T822 | НФ | API | `src/Cov.java` | создать | REQ-2 | [ ] |']);
      covMeta({ deviations: { 'PROJ-T999-22': 'не отмечен: ждёт ревью', 'PROJ-T999-30': 'x', 'PROJ-T503': 'x', 'PROJ-T999-21': 'x' } });
      const c5 = cov();
      const aliasOk =
        c5.ok === true && (c5.unticked || []).join(',') === 'PROJ-T822' &&
        ((c5.tests || [])[0] || {}).deviation === 'не отмечен: ждёт ревью' &&
        (c5.staleDeviations || ['?']).length === 0;

      // Без --base ветка не сверяется — и об этом сказано, а поля не врут нулями.
      covPlan(fullPlan);
      covMeta();
      const c6 = cov([]);
      const noBase =
        c6.ok === true && c6.extra === null && c6.untouched === null && c6.staleDeviations === null &&
        (c6.warnings || []).some((w) => /--base/.test(w));
      // --base передан, но общей точки нет: половина сверки не выполнена, и это
      // ok:false, а не предупреждение, которое этап не читает.
      const c7 = cov(['--base', 'no-such-branch']);
      const badBase =
        c7.ok === false && c7.status === 1 && c7.extra === null &&
        (c7.problems || []).some((p) => /общая точка/.test(p)) && !(c7.unexplained || []).length;

      // Сверка ничего не пишет: ни в план, ни в meta.json, ни отчёта.
      const metaBefore = fs.readFileSync(covMetaPath, 'utf8');
      cov();
      const readOnly = fs.readFileSync(covMetaPath, 'utf8') === metaBefore && !fs.existsSync(path.join(covTask, 'report-auto-test.md'));

      // Ошибки входа — ok:false с названной причиной, а не падение.
      covMeta({ deviations: ['PROJ-T503'] });
      const eDev = cov();
      covMeta();
      covPlan(fullPlan.map((r) => r.replace(/ \| \[x\] \|$/, ' |')), planHead.replace(' | Статус |', ' |'));
      const eStatus = cov();
      fs.rmSync(covPlanPath);
      const ePlan = cov();
      covPlan(fullPlan);
      const eRepo = tms(['coverage', '--task', covTask, '--repo', outside, '--base', 'cov-base']);
      const errorsNamed =
        eDev.ok === false && /deviations/.test(eDev.error || '') &&
        eStatus.ok === false && /Статус/.test(eStatus.error || '') &&
        ePlan.ok === false && /autotest-plan\.md/.test(ePlan.error || '') &&
        eRepo.ok === false && /рабочая копия/.test(eRepo.error || '');

      // Убираем за собой: коммит, ветку и файлы блока. Рабочая копия обязана
      // вернуться ровно в то состояние, в котором блок её получил.
      g('reset', '-q', '--mixed', headBefore);
      for (const f of covFiles) fs.rmSync(src(f), { force: true });
      g('branch', '-q', '-D', 'cov-base');
      const cleaned =
        g('status', '--porcelain') === statusBefore && g('rev-parse', 'HEAD').trim() === headBefore && !/cov-base/.test(g('branch', '--list'));

      if (extraFound && explained && lostCaught && lostExplained && staleNamed && aliasOk && noBase && badBase && readOnly && errorsNamed && cleaned)
        ok(
          'tms-cases coverage: план сверяется с кодом — потерянный тест, строка без [x] и нетронутый веткой тест ловятся; ' +
            'сверх плана — только новые @TmsLink (перенос и переформатирование не считаются); причина в deviations ' +
            'снимает блок, устаревшая — названа; несверенная ветка — ok:false; ничего не пишет',
        );
      else
        bad(
          'tms-cases coverage: ' +
            [
              extraFound ? null : 'тесты сверх плана: ' + JSON.stringify(c1),
              explained ? null : 'расхождения с причинами не прошли: ' + JSON.stringify(c2),
              lostCaught ? null : 'потерянный / неотмеченный / нетронутый тест: ' + JSON.stringify(c3),
              lostExplained ? null : 'нереализованные с причиной: ' + JSON.stringify(c4),
              staleNamed ? null : 'устаревшая причина не названа: ' + JSON.stringify(c4b),
              aliasOk ? null : 'причина под заглушкой при ключе в плане: ' + JSON.stringify(c5),
              noBase ? null : 'без --base: ' + JSON.stringify(c6),
              badBase ? null : 'несуществующая основная ветка: ' + JSON.stringify(c7),
              readOnly ? null : 'сверка что-то записала',
              errorsNamed ? null : 'ошибки входа: ' + JSON.stringify({ eDev, eStatus, ePlan, eRepo }),
              cleaned ? null : 'блок не убрал за собой коммит/ветку/файлы: ' + JSON.stringify(g('status', '--porcelain')),
            ]
              .filter(Boolean)
              .join('; '),
        );
    }

    // Регресс по существующему тесту — ключ из ЕГО @TmsLink. Заглушка у
    // такого теста расползается по конвейеру: implement-auto-test вписывает
    // её в @TmsLink старого теста, update-tms заводит дубль кейса в Zephyr.
    // Три барьера: план (validate-artifact --repo), код (coverage relinked),
    // выгрузка (parse). Своя задача; коммит и ветку блок за собой убирает.
    {
      const regTask = path.join(tmsWs, ...TASKS_DIR.split('/'), 'FE', 'PROJ-10');
      fs.mkdirSync(regTask, { recursive: true });
      const regMetaPath = path.join(regTask, 'meta.json');
      const regPlanPath = path.join(regTask, 'autotest-plan.md');
      const regMeta = (stage) =>
        fs.writeFileSync(regMetaPath, JSON.stringify({ schemaVersion: 2, taskId: 'PROJ-10', type: 'FE', stages: { 'implement-auto-test': stage || {} } }));
      regMeta();
      fs.writeFileSync(path.join(regTask, 'specification.md'), spec);
      const regPlan = (caseRows, autoRows) =>
        fs.writeFileSync(
          regPlanPath,
          [
            '## Тест-кейсы',
            '',
            '| ID | Вид тестирования | Уровень | Название | Шаги | Ожидаемый результат | REQ-ID | Автотест |',
            '|---|---|---|---|---|---|---|---|',
            ...caseRows,
            '',
            '## Автотесты',
            '',
            '| ID | Вид тестирования | Уровень | Класс | Реализация | REQ-ID | Статус |',
            '|---|---|---|---|---|---|---|',
            ...autoRows,
            '',
          ].join('\n'),
        );
      const caseRow = (id, kind) => `| ${id} | ${kind} | API | Справочник ${id} | 1) Запросить справочник | Ответ 200 | REQ-1 | да |`;
      const autoRow = (id, kind, cls, impl, status = '[ ]') => `| ${id} | ${kind} | API | \`${cls}\` | ${impl} | REQ-1 | ${status} |`;
      const reuse = 'переиспользуется без правок: только прогон';

      const src = (name) => path.join(repo, 'src', name);
      const headBefore = g('rev-parse', 'HEAD').trim();
      const statusBefore = g('status', '--porcelain');
      fs.writeFileSync(src('Reg.java'), 'class Reg {\n  @TmsLink("PROJ-T880") void dictionarySuccess() {}\n  @TmsLink("PROJ-T881") void other() {}\n}\n');
      g('add', '--', 'src/Reg.java');
      g('commit', '-q', '-m', 'регресс до ветки задачи');
      g('branch', '-f', 'reg-base');

      // 1) План: валидатор с --repo.
      regPlan(
        ['PROJ-T999-41', 'PROJ-T880', 'PROJ-T882', 'PROJ-T999-42', 'PROJ-T999-43'].map((id) => caseRow(id, 'Регресс')),
        [
          autoRow('PROJ-T999-41', 'Регресс', 'src/Reg.java', reuse),
          autoRow('PROJ-T880', 'Регресс', 'Reg.java', reuse),
          autoRow('PROJ-T882', 'Регресс', 'src/Reg.java', reuse),
          autoRow('PROJ-T999-42', 'Регресс', 'src/Reg.java', 'изменить: добавить проверку статуса'),
          autoRow('PROJ-T999-43', 'НФ', 'src/New.java', 'создать: новый класс'),
        ],
      );
      const va = (extra) => JSON.parse(runScript('core/scripts/validate-artifact.mjs', ['--file', regPlanPath, '--type', 'autotest-plan', ...extra]));
      const v1 = va(['--repo', repo]);
      const vp = v1.problems || [];
      const vw = ((v1.tmsLinks || {}).warnings) || [];
      const has = (list, re) => list.some((x) => re.test(x));
      const planCaught =
        v1.ok === false &&
        has(vp, /^PROJ-T999-41: тест «без правок» уже есть в src\/Reg\.java[^\n]*PROJ-T880/) &&
        has(vp, /^PROJ-T882: нет в src\/Reg\.java/) &&
        !has(vp, /^PROJ-T880:/) &&
        !has(vp, /^PROJ-T999-4[23]:/) &&
        has(vw, /^PROJ-T999-42: регресс с заглушкой/) &&
        has(vw, /^PROJ-T882: ключа нет в исходниках/) &&
        !has(vw, /^PROJ-T999-43/);
      const v2 = va([]);
      const noRepoSame = !has(v2.problems || [], /без правок|нет в src/) && v2.tmsLinks === undefined;
      const v3 = va(['--repo', path.join(outside, 'нет-такой')]);
      const v4 = JSON.parse(runScript('core/scripts/validate-artifact.mjs', ['--file', regPlanPath, '--type', 'autotest-plan', '--repo']));
      const repoArgErrors = has(v3.problems || [], /рабочая копия автотестов не найдена/) && v4.ok === false && has(v4.problems || [], /--repo требует значение/);

      // 2) Код: ветка сменила ключ существующего теста на заглушку из плана.
      fs.writeFileSync(src('Reg.java'), 'class Reg {\n  @TmsLink("PROJ-T999-41") void dictionarySuccess() {}\n  @TmsLink("PROJ-T881") void other() {}\n}\n');
      regPlan([caseRow('PROJ-T999-41', 'Регресс')], [autoRow('PROJ-T999-41', 'Регресс', 'src/Reg.java', 'изменить: проверить новое поле', '[x]')]);
      const cov = () => tms(['coverage', '--task', regTask, '--repo', repo, '--base', 'reg-base']);
      const c1 = cov();
      const r1 = (c1.relinked || [])[0] || {};
      const relinkCaught =
        c1.ok === false &&
        (c1.relinked || []).length === 1 &&
        r1.key === 'PROJ-T880' &&
        (r1.files || []).join(',') === 'src/Reg.java' &&
        (r1.replacedBy || []).join(',') === 'PROJ-T999-41' &&
        (c1.unexplained || []).includes('PROJ-T880');
      regMeta({ deviations: { 'PROJ-T880': 'тест удалён: проверка устарела по спецификации' } });
      const c2 = cov();
      // Рабочее дерево несёт незакоммиченную замену заглушек из блока apply выше
      // (src/A.java) — её `extra` к этому блоку не относятся, смотрим свой ключ.
      const relinkExplained =
        typeof ((c2.relinked || [])[0] || {}).deviation === 'string' &&
        !(c2.unexplained || []).includes('PROJ-T880') &&
        !(c2.staleDeviations || []).includes('PROJ-T880');
      regMeta();

      // 3) Выгрузка: parse не заводит дубль.
      const parse = (extra) => tms(['parse', '--task', regTask, '--repo', repo, ...extra]);
      const p1 = parse(['--base', 'reg-base']);
      const p2 = parse([]);
      regPlan([caseRow('PROJ-T999-41', 'Регресс')], [autoRow('PROJ-T999-41', 'Регресс', 'src/Reg.java', reuse, '[x]')]);
      const p3 = parse([]);
      const parseCaught =
        p1.ok === false &&
        has(p1.problems || [], /^PROJ-T999-41: ветка вставила эту заглушку вместо существующего ключа PROJ-T880/) &&
        p2.ok === true &&
        has(p2.warnings || [], /--base/) &&
        p3.ok === false &&
        has(p3.problems || [], /^PROJ-T999-41: тест «без правок» в src\/Reg\.java уже связан с кейсами/);

      // Убираем за собой: коммит, ветку и файлы блока.
      g('reset', '-q', '--mixed', headBefore);
      fs.rmSync(src('Reg.java'), { force: true });
      g('branch', '-q', '-D', 'reg-base');
      fs.rmSync(regTask, { recursive: true, force: true });
      const cleaned = g('status', '--porcelain') === statusBefore && g('rev-parse', 'HEAD').trim() === headBefore;

      if (planCaught && noRepoSame && repoArgErrors && relinkCaught && relinkExplained && parseCaught && cleaned)
        ok(
          'регресс — ключ существующего @TmsLink: валидатор --repo ловит заглушку у теста «без правок» и чужой ключ, ' +
            'coverage — снятый веткой ключ (relinked), parse — дубль кейса до записи в Zephyr',
        );
      else
        bad(
          'регресс и @TmsLink: ' +
            [
              planCaught ? null : 'валидатор --repo: ' + JSON.stringify({ problems: vp, warnings: vw }),
              noRepoSame ? null : 'без --repo поведение изменилось: ' + JSON.stringify(v2.problems),
              repoArgErrors ? null : '--repo без значения / несуществующий: ' + JSON.stringify({ v3: v3.problems, v4: v4.problems }),
              relinkCaught ? null : 'coverage relinked: ' + JSON.stringify(c1),
              relinkExplained ? null : 'relinked с причиной: ' + JSON.stringify(c2),
              parseCaught ? null : 'parse: ' + JSON.stringify({ p1: p1.problems || p1.error, p2: p2.warnings || p2.error, p3: p3.problems || p3.error }),
              cleaned ? null : 'блок не убрал за собой: ' + JSON.stringify(g('status', '--porcelain')),
            ]
              .filter(Boolean)
              .join('; '),
        );
    }

    // Образец: заглушки не проходят (ушли бы в Zephyr буквально), а
    // заполненный образец — валидный конфиг: в нём есть все обязательные ключи.
    const exText = fs.readFileSync(path.join(root, 'core/templates/tms.example.json'), 'utf8');
    const exRaw = validateTmsConfig(JSON.parse(exText));
    let n = 0;
    const exFilled = validateTmsConfig(JSON.parse(exText.replace(/<[^>]+>/g, () => `значение ${++n}`)));
    if (exRaw.errors.some((e) => /из образца/.test(e)) && !exFilled.errors.length)
      ok('tms.example.json: незаполненный образец отвергается, заполненный — валидный конфиг');
    else bad('tms.example.json: ' + JSON.stringify({ raw: exRaw.errors.slice(0, 3), filled: exFilled.errors }));

    // Конвенции команды живут в её репозитории: в коде плагина их быть не должно.
    const leaked = [];
    const scan = (dir) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const pth = path.join(dir, e.name);
        if (e.isDirectory()) scan(pth);
        else if (e.name.endsWith('.mjs') && /Tiering|CI\d{8}|В работе \||'Автоматизирован'|'Новый функционал'/.test(fs.readFileSync(pth, 'utf8')))
          leaked.push(path.relative(root, pth));
      }
    };
    scan(path.join(root, 'core/scripts'));
    if (!leaked.length) ok('core/scripts: нет значений полей Zephyr команды — они в .conveyor/tms.json репозитория автотестов');
    else bad('в коде плагина остались конвенции команды: ' + leaked.join(', '));

    // Сломанный план не выгружается: строка разъехалась на лишнюю колонку.
    fs.writeFileSync(path.join(taskDir, 'autotest-plan.md'), plan.replace('Вызвать `a\\|b`', 'Вызвать a|b'));
    const broken = tms(['parse', '--task', taskDir]);
    if (broken.ok === false && broken.status === 1 && (broken.problems || []).some((x) => /число ячеек/.test(x)))
      ok('tms-cases parse: неэкранированный «|» — ok:false с причиной, кейс не выгружается со сдвигом колонок');
    else bad('tms-cases parse на сломанной строке: ' + JSON.stringify(broken.problems || broken.raw));
  } finally {
    fs.rmSync(tmsWs, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
}

console.log('');
if (failures) {
  console.error(`Проверка не пройдена: ${failures} ошибок.`);
  process.exit(1);
}
console.log('Все проверки пройдены.');
