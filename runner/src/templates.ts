// What a repository Neon creates starts from, by code only: agents never write its contract, its checks or its license.
// `templates/common/` and `templates/<kind>/` are copied as they are, but for a few `{{marks}}`.
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ProjectKind } from './outputs.js';

const templatesDir = fileURLToPath(new URL('../../templates/', import.meta.url));

/** What each kind can hold, for the agent that chooses. */
export const kindGuide: Record<ProjectKind, string> = {
  web: 'A page or an application used in a browser, with a small Node server that can keep data and show outside data. It may use npm packages; there is no build step. It goes online in the test environment.',
  command: 'A program used in a terminal, in Node. It may use npm packages. It does not go online.',
};

export interface TemplateMarks {
  name: string;
  title: string;
  description: string;
  owner: string;
  year: string;
}

const entities: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' };

const contractPath = '.neon/config.json';

/** The files of a new repository, by path. `sources`: the outside data its application shows. */
export function templateFiles(kind: ProjectKind, marks: TemplateMarks, sources: string[] = []): Record<string, string> {
  const files: Record<string, string> = {};
  for (const root of [join(templatesDir, 'common'), join(templatesDir, kind)]) {
    for (const entry of readdirSync(root, { recursive: true, withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const path = relative(root, join(entry.parentPath, entry.name));
      files[path] = readFileSync(join(root, path), 'utf8').replace(/\{\{(\w+)\}\}/g, (_match, mark: string) => {
        if (!Object.hasOwn(marks, mark)) throw new Error('Unknown mark ' + mark + ' in the template ' + path);
        const value = marks[mark as keyof TemplateMarks];
        return path.endsWith('.html') ? value.replace(/[&<>"]/g, (character) => entities[character]!) : value;
      });
    }
  }
  if (sources.length) {
    const contract = JSON.parse(files[contractPath]!) as { app?: object };
    if (!contract.app) throw new Error('A ' + kind + ' project shows no outside data');
    files[contractPath] = JSON.stringify({ ...contract, app: { ...contract.app, sources } }, null, 2) + '\n';
  }
  return files;
}
