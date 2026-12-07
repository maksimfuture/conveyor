// tms-links.mjs — аннотации @TmsLink в исходниках репозитория автотестов.
// ОДИН разбор на всех потребителей: tms-cases.mjs меняет по нему заглушки и
// сверяет план с кодом, validate-artifact.mjs проверяет, что регресс в плане
// автотестов назван ключом существующего теста, а не новой заглушкой.
// Разъедься они — и валидатор пропускал бы план, на котором выгрузка в Zephyr
// заведёт дубль кейса.

import fs from 'node:fs';
import path from 'node:path';

// Каталоги рабочей копии автотестов, где исходников тестов не бывает:
// сборка, зависимости, служебные данные IDE и git.
export const SKIP_DIRS = new Set(['.git', 'node_modules', 'target', 'build', 'out', 'dist', '.gradle', '.idea', '.mvn', 'allure-results']);
export const SOURCE_EXT = new Set(['.java', '.kt', '.groovy', '.scala']);
// @TmsLink("PROJ-T1") и @TmsLink(value = "PROJ-T1"), в том числе внутри
// @TmsLinks({...}). Группа 2 — литерал ID.
export const TMS_LINK = /(@TmsLink\s*\(\s*(?:value\s*=\s*)?")([^"\n]+)("\s*\))/g;
// Заглушка нового теста: ключ проекта, `T999` и сквозной номер по плану.
export const PLACEHOLDER = /^([A-Z][A-Z0-9]{1,14})-T999-(\d+)$/;
// «Реализация» строки плана говорит, что код менять не нужно
// («переиспользуется без правок: только прогон» — формулировка шаблона).
// Такой тест обязан уже существовать — значит, и ключ у него уже есть.
export const REUSE_ONLY = /без правок|только прогон/i;

export function walkSources(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.isDirectory()) {
      if (!SKIP_DIRS.has(e.name)) walkSources(path.join(dir, e.name), out);
    } else if (SOURCE_EXT.has(path.extname(e.name).toLowerCase())) out.push(path.join(dir, e.name));
  }
  return out;
}

export function tmsLinksIn(text) {
  return [...String(text).matchAll(TMS_LINK)].map((m) => m[2].trim());
}

const posix = (repo, file) => path.relative(repo, file).split(path.sep).join('/');

// Индекс рабочей копии: все исходники (`files`, POSIX-пути от корня), ключи
// @TmsLink по файлам (`links`, только файлы, где они есть) и тексты
// (`texts`): ID в константе (`@TmsLink(Ids.CREATE)`) литералом аннотации не
// виден, но это тоже написанный тест — его ищут по тексту.
export function indexTmsLinks(repo) {
  const files = [];
  const links = {};
  const texts = new Map();
  for (const file of walkSources(repo, [])) {
    const rel = posix(repo, file);
    const text = fs.readFileSync(file, 'utf8');
    files.push(rel);
    texts.set(rel, text);
    const keys = [...new Set(tmsLinksIn(text))];
    if (keys.length) links[rel] = keys;
  }
  return { files, links, texts };
}

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// Граница ID: `PROJ-T11` не находится внутри `PROJ-T113` и `PROJ-T11-2`.
export const idRe = (id) => new RegExp(`(?<![A-Za-z0-9_-])${escapeRe(id)}(?![A-Za-z0-9_-])`);

// Есть ли ID в тексте исходника — в литерале @TmsLink или в константе.
export function mentions(index, rel, id) {
  return idRe(id).test(index.texts.get(rel) || '');
}

// Путь к исходнику из ячейки «Класс»: `src/.../B.java`, `B.java#method`,
// путь с пояснением рядом. null — в ячейке не исходник (ресурс `*.json`,
// описание словами).
export function classPath(cell) {
  const clean = String(cell || '').replace(/\\\|/g, '|').replace(/`/g, ' ');
  const m = clean.match(/[^\s'"#()]+\.(?:java|kt|groovy|scala)(?![\w])/i);
  return m ? m[0].replace(/\\/g, '/').replace(/^\.\//, '') : null;
}

// Файл класса в индексе: точный путь от корня, иначе — ЕДИНСТВЕННЫЙ файл с
// тем же хвостом пути (план мог записать путь от src/test/java или одно имя
// файла). Несколько кандидатов — `ambiguous`: угадывать нельзя.
export function findClass(index, rel) {
  if (!rel) return { file: null, ambiguous: [] };
  if (index.files.includes(rel)) return { file: rel, ambiguous: [] };
  const tail = rel.startsWith('/') ? rel : `/${rel}`;
  const hits = index.files.filter((f) => `/${f}`.endsWith(tail));
  return hits.length === 1 ? { file: hits[0], ambiguous: [] } : { file: null, ambiguous: hits };
}
