// The page of a request made at the front desk: the story, each sentence tied to the facts it rests on, the pictures,
// and the facts themselves with a link to the run that holds them. Made from two artifacts, without a model.
import type { ReportOutput } from '../outputs.js';
import { clock, figureLines, labels, untold, type RequestRecord } from '../report.js';
import { repoUrl } from '../story.js';
import { e, style } from './html.js';

const requestStyle = `
main { max-width: 760px; } main p, main li { font-size: 16px; line-height: 1.6; } sup { line-height: 0; } sup a { margin-left: 2px; font-size: 11px; text-decoration: none; }
tr:target { background: var(--card); outline: 2px solid var(--dev); }
.pictures { display: grid; grid-template-columns: repeat(auto-fill, minmax(280px, 1fr)); gap: 16px; } figure { margin: 0; }
figure img { width: 100%; border: 1px solid var(--line); border-radius: 6px; } figcaption { color: var(--muted); font-size: 13px; }
`;

export function renderRequestHtml(record: RequestRecord, told: ReportOutput | undefined, options: { backHref: string; runsHref: string; picturesHref: string }): string {
  const language = told?.language ?? 'en';
  const words = labels[language];
  const { online, project, facts, figures, pictures, sources } = record;
  const cited = ({ text, facts: ids }: ReportOutput['story'][number]) => e(text) + ids.map((id) => '<sup><a href="#' + e(id) + '">' + e(id) + '</a></sup>').join('');
  const section = (title: string, content: string) => '<section><h2>' + e(title) + '</h2>' + content + '</section>';
  const sections = told ? (['choices', 'failures', 'interventions', 'left'] as const).map((name) => told[name].length
    ? section(words.sections[name], '<ul>' + told[name].map((entry) => '<li>' + cited(entry) + '</li>').join('') + '</ul>')
    : name === 'interventions' ? section(words.sections[name], '<p>' + e(words.nobody) + '</p>') : '').join('') : '';
  const title = told?.title ?? record.request.title;
  const links = [...(online?.outcome === 'online' ? [[words.online, online.url]] : []), [words.repository, repoUrl(project)]];
  return '<!DOCTYPE html>\n<html lang="' + language + '"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">'
    + '<title>' + e(title) + '</title><style>' + style + requestStyle + '</style></head><body>'
    + '<p><a href="' + e(options.backHref) + '">← Neon</a></p><header><h1>' + e(title) + '</h1><p>' + links.map(([label, url]) => '<a href="' + e(url) + '">' + e(label) + '</a>').join(' · ') + '</p></header>'
    + '<main>' + (told ? told.story.map((entry) => '<p>' + cited(entry) + '</p>').join('') : '<p>' + e(untold) + '</p>') + sections + '</main>'
    + (pictures.length ? section(words.pictures, '<div class="pictures">' + pictures.map(({ file, story, visit, about }) => '<figure><img loading="lazy" src="' + e(options.picturesHref + file) + '" alt="' + e(about)
      + '"><figcaption>' + e(story + ' · ' + visit + ' · ' + about) + '</figcaption></figure>').join('') + '</div>') : '')
    + (sources.length ? section(words.sources, '<ul>' + sources.map(({ text, quote, source, readOn }) => '<li>' + e(text) + ' <a href="' + e(source) + '" rel="noreferrer">' + e(new URL(source).hostname) + '</a>, ' + e(words.readOn + ' ' + readOn)
      + '<br><q class="muted">' + e(quote) + '</q></li>').join('') + '</ul>') : '')
    + section(words.figures, '<div class="metrics">' + figureLines(figures, language).map(([name, value]) => '<div class="metric"><span class="muted">' + e(name) + '</span><b>' + e(value) + '</b></div>').join('') + '</div>')
    // Code writes the facts, in English whatever the language of the story.
    + section(words.facts, '<table lang="en"><thead><tr><th></th><th>At</th><th>Who</th><th>What</th><th></th></tr></thead><tbody>' + facts.map(({ id, at, who, text, runId }) => '<tr id="' + e(id) + '"><td>' + e(id)
      + '</td><td class="mono">' + e(clock(at)) + '</td><td>' + e(who) + '</td><td>' + e(text) + '</td><td>' + (runId ? '<a href="' + e(options.runsHref + runId) + '.html">run</a>' : '') + '</td></tr>').join('') + '</tbody></table>')
    + '</body></html>\n';
}
