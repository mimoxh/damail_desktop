/**
 * Seam C — migration contract for upstream v0.8.0 (`0034_unsubscribe_draft`, `0035_message_grams`).
 *
 * Locks the SQL/ journal contract and the standalone packaging contract:
 * - both v0.8.0 migrations are registered in `meta/_journal.json` in order with matching SQL files;
 * - no migration introduces a PostgreSQL extension that the pruned portable runtime does not ship;
 * - `verifyDrizzleMigrations(dir, { expectedLatestTag })` rejects stale/incomplete migration directories;
 * - the Rust upgrade marker tests (standalone.rs) recognize `0033_removed_messages` -> `0035_message_grams`.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP_DIR = path.resolve(__dirname, '..');
const REPO_ROOT = path.resolve(DESKTOP_DIR, '..');
const REPO_DRIZZLE = path.join(REPO_ROOT, 'server', 'drizzle');
const PREPARE_SCRIPT = path.join(DESKTOP_DIR, 'scripts', 'prepare-standalone-runtime.mjs');

type DrizzleInspection = {
  ok: boolean;
  problems: string[];
  tags: string[];
  latestTag: string | null;
  entries: Array<{ idx: number; tag: string }>;
};

type PrepareModule = {
  verifyDrizzleMigrations(
    drizzleDir: string,
    options?: { expectedLatestTag?: string; requiredTags?: string[] },
  ): DrizzleInspection;
};

async function loadPrepareModule(): Promise<PrepareModule> {
  return (await import(pathToFileURL(PREPARE_SCRIPT).href)) as PrepareModule;
}

function readDrizzle(file: string): string {
  return fs.readFileSync(path.join(REPO_DRIZZLE, file), 'utf8');
}

function makeTempDrizzle(entries: Array<{ idx: number; tag: string }>, sqlFiles: string[], rawJournal?: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'damail-drizzle-contract-'));
  fs.mkdirSync(path.join(dir, 'meta'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'meta', '_journal.json'),
    rawJournal ?? JSON.stringify({ version: '7', dialect: 'postgresql', entries }),
  );
  for (const file of sqlFiles) fs.writeFileSync(path.join(dir, file), `-- ${file}\n`);
  return dir;
}

describe('v0.8.0 drizzle migration contract', () => {
  it('registers 0034_unsubscribe_draft and 0035_message_grams in the journal with matching SQL files', () => {
    const journal = JSON.parse(readDrizzle('meta/_journal.json')) as {
      entries: Array<{ idx: number; tag: string }>;
    };
    const entries = journal.entries;
    const idx34 = entries.findIndex((e) => e.tag === '0034_unsubscribe_draft');
    const idx35 = entries.findIndex((e) => e.tag === '0035_message_grams');
    assert.ok(idx34 >= 0, '0034_unsubscribe_draft must be registered in _journal.json');
    assert.ok(idx35 >= 0, '0035_message_grams must be registered in _journal.json');
    assert.ok(idx34 < idx35, '0034 must come before 0035');
    assert.equal(entries[idx34].idx, 34);
    assert.equal(entries[idx35].idx, 35);
    assert.equal(entries.at(-1)?.tag, '0035_message_grams', 'v0.8.0 bundle must end at 0035_message_grams');
    assert.ok(fs.existsSync(path.join(REPO_DRIZZLE, '0034_unsubscribe_draft.sql')));
    assert.ok(fs.existsSync(path.join(REPO_DRIZZLE, '0035_message_grams.sql')));

    // Journal idx values must be contiguous from 0 so drizzle sees a linear history.
    entries.forEach((entry, position) => assert.equal(entry.idx, position));
  });

  it('0034 adds unsubscriptions.draft_id referencing drafts with ON DELETE set null', () => {
    const sql = readDrizzle('0034_unsubscribe_draft.sql');
    assert.match(sql, /ALTER TABLE "unsubscriptions" ADD COLUMN "draft_id" integer;/);
    assert.match(
      sql,
      /ALTER TABLE "unsubscriptions" ADD CONSTRAINT "unsubscriptions_draft_id_drafts_id_fk" FOREIGN KEY \("draft_id"\) REFERENCES "public"\."drafts"\("id"\) ON DELETE set null ON UPDATE no action;/,
    );
  });

  it('0035 creates message_grams (integer[] + built-in GIN) and the plpgsql reset trigger without splitting the function body', () => {
    const sql = readDrizzle('0035_message_grams.sql');
    assert.match(sql, /CREATE TABLE "message_grams" \(\s*"message_id" bigint PRIMARY KEY NOT NULL,\s*"grams" integer\[\] NOT NULL\s*\);/);
    assert.match(sql, /ALTER TABLE "message_grams" ADD CONSTRAINT "message_grams_message_id_messages_id_fk" FOREIGN KEY \("message_id"\) REFERENCES "public"\."messages"\("id"\) ON DELETE cascade/);
    assert.match(sql, /CREATE INDEX "message_grams_grams" ON "message_grams" USING gin \("grams"\);/);
    assert.match(sql, /CREATE FUNCTION message_grams_reset\(\) RETURNS trigger LANGUAGE plpgsql AS \$\$/);

    // The $$ ... $$ function body must be a single drizzle statement: no statement-breakpoint inside it.
    const fnStart = sql.indexOf('CREATE FUNCTION message_grams_reset');
    const fnEnd = sql.indexOf('END $$;');
    assert.ok(fnStart >= 0 && fnEnd > fnStart, 'plpgsql function body must be present');
    const fnBody = sql.slice(fnStart, fnEnd);
    assert.equal(fnBody.includes('statement-breakpoint'), false, 'statement-breakpoint must not split the plpgsql function body');
    assert.match(sql.slice(fnEnd), /END \$\$;\s*--> statement-breakpoint\s*CREATE TRIGGER message_grams_reset AFTER UPDATE OF search_text ON messages\s*FOR EACH ROW WHEN \(OLD\.search_text IS DISTINCT FROM NEW\.search_text\) EXECUTE FUNCTION message_grams_reset\(\);/);
  });

  it('introduces no PostgreSQL extension beyond pg_trgm and keeps the runtime packaged for every used extension', () => {
    const sqlFiles = fs.readdirSync(REPO_DRIZZLE).filter((f) => f.endsWith('.sql')).sort();
    const created: Array<{ file: string; extension: string }> = [];
    for (const file of sqlFiles) {
      const sql = fs.readFileSync(path.join(REPO_DRIZZLE, file), 'utf8');
      for (const match of sql.matchAll(/CREATE\s+EXTENSION\s+(?:IF\s+NOT\s+EXISTS\s+)?"?([A-Za-z0-9_]+)"?/gi)) {
        created.push({ file, extension: match[1].toLowerCase() });
      }
    }
    assert.deepEqual(created, [{ file: '0000_extensions.sql', extension: 'pg_trgm' }]);

    // 0035 relies on plpgsql (bundled with PostgreSQL) and built-in GIN array_ops, not on contrib modules.
    const m0035 = readDrizzle('0035_message_grams.sql');
    assert.match(m0035, /LANGUAGE plpgsql/);
    assert.equal(/pg_trgm|gin_trgm_ops|pg_bigm|zhparser/i.test(m0035), false, '0035 must not depend on extra contrib extensions');

    // The standalone builder prunes PostgreSQL: every extension/PL the migrations use must be in its required list.
    const prepareSource = fs.readFileSync(PREPARE_SCRIPT, 'utf8');
    for (const required of [
      "'pgsql/lib/pg_trgm.dll'",
      "'pgsql/lib/plpgsql.dll'",
      "'pgsql/share/extension/pg_trgm.control'",
    ]) {
      assert.ok(prepareSource.includes(required), `prepare-standalone-runtime.mjs must require ${required}`);
    }
    for (const { extension } of created) {
      assert.ok(
        prepareSource.includes(`'pgsql/lib/${extension}.dll'`),
        `extension ${extension} is created by a migration but not verified in the standalone runtime`,
      );
    }
  });

  it('verifyDrizzleMigrations accepts the repo drizzle directory and reports the 0035 latest tag', async () => {
    const mod = await loadPrepareModule();
    const result = mod.verifyDrizzleMigrations(REPO_DRIZZLE, { expectedLatestTag: '0035_message_grams' });
    assert.deepEqual(result.problems, []);
    assert.equal(result.ok, true);
    assert.equal(result.latestTag, '0035_message_grams');
    assert.ok(result.tags.includes('0034_unsubscribe_draft'));
    assert.ok(result.tags.includes('0035_message_grams'));
  });

  it('verifyDrizzleMigrations rejects missing SQL files, non-contiguous idx, stale expected tags and unreadable journals', async () => {
    const mod = await loadPrepareModule();

    const missing = makeTempDrizzle(
      [
        { idx: 0, tag: '0000_extensions' },
        { idx: 34, tag: '0034_unsubscribe_draft' },
        { idx: 35, tag: '0035_message_grams' },
      ],
      ['0000_extensions.sql', '0034_unsubscribe_draft.sql'],
    );
    try {
      const res = mod.verifyDrizzleMigrations(missing);
      assert.equal(res.ok, false);
      assert.ok(res.problems.some((p) => p.includes('0035_message_grams.sql')), res.problems.join('\n'));
    } finally {
      fs.rmSync(missing, { recursive: true, force: true });
    }

    const gap = makeTempDrizzle(
      [
        { idx: 0, tag: '0000_extensions' },
        { idx: 35, tag: '0035_message_grams' },
      ],
      ['0000_extensions.sql', '0035_message_grams.sql'],
    );
    try {
      const res = mod.verifyDrizzleMigrations(gap);
      assert.equal(res.ok, false);
      assert.ok(res.problems.some((p) => /idx/i.test(p)), res.problems.join('\n'));
    } finally {
      fs.rmSync(gap, { recursive: true, force: true });
    }

    // A structurally valid but v0.7.0-shaped journal (ends at 0033) must be distinguished by the
    // expected/required tag options, not by structure alone.
    const stale = makeTempDrizzle(
      [
        { idx: 0, tag: '0000_extensions' },
        { idx: 1, tag: '0033_removed_messages' },
      ],
      ['0000_extensions.sql', '0033_removed_messages.sql'],
    );
    try {
      const res = mod.verifyDrizzleMigrations(stale, { expectedLatestTag: '0035_message_grams' });
      assert.equal(res.ok, false);
      assert.ok(res.problems.some((p) => p.includes('0035_message_grams')), res.problems.join('\n'));
      // Without an expected tag the stale (v0.7.0 shaped) directory is still structurally valid.
      assert.equal(mod.verifyDrizzleMigrations(stale).ok, true);

      const required = mod.verifyDrizzleMigrations(stale, { requiredTags: ['0034_unsubscribe_draft', '0035_message_grams'] });
      assert.equal(required.ok, false);
      assert.ok(required.problems.some((p) => p.includes('0034_unsubscribe_draft')), required.problems.join('\n'));
    } finally {
      fs.rmSync(stale, { recursive: true, force: true });
    }

    const broken = makeTempDrizzle([], [], '{ not json');
    try {
      const res = mod.verifyDrizzleMigrations(broken);
      assert.equal(res.ok, false);
      assert.ok(res.problems.some((p) => /journal/i.test(p)), res.problems.join('\n'));
    } finally {
      fs.rmSync(broken, { recursive: true, force: true });
    }
  });
});
