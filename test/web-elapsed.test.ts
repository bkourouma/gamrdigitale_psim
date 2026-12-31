/** Durée affichée à côté d'une alarme (web/core.js) : minutes toujours sous 60, jours au-delà de 24 h. */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';

const source = readFileSync(join(import.meta.dirname, '..', 'web', 'core.js'), 'utf8');
const body = /export function elapsed\(ts\) \{[\s\S]*?\n\}/.exec(source.replace(/\r\n/g, '\n'))?.[0];
assert.ok(body, 'elapsed introuvable dans web/core.js');

const NOW = 1_800_000_000_000;
const elapsed = new Function('Date', `${body.replace('export ', '')}; return elapsed;`)({ now: () => NOW }) as (ts: number) => string;
const ago = (seconds: number) => elapsed(NOW - seconds * 1000);

describe('duree ecoulee d’une alarme', () => {
  it('sous une heure : minutes et secondes', () => {
    assert.equal(ago(0), '00:00');
    assert.equal(ago(134), '02:14');
    assert.equal(ago(3599), '59:59');
  });

  it('au-dela d’une heure : les minutes repartent de zero', () => {
    assert.equal(ago(3600), '1 h 00 min');
    assert.equal(ago(3900), '1 h 05 min');
    assert.equal(ago(86399), '23 h 59 min');
  });

  it('au-dela d’un jour : jours et heures', () => {
    assert.equal(ago(86400), '1 j 0 h');
    assert.equal(ago(11862 * 60), '8 j 5 h');
  });

  it('une heure dans le futur (horloges decalees) ne donne pas de duree negative', () => {
    assert.equal(ago(-30), '00:00');
  });
});
