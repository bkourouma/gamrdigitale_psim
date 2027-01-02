/**
 * Appareils avec l'application d'alerte (web/alertdevices.js) : fonctions PURES (le module n'importe rien et ne touche
 * pas au DOM à l'import) et quelques branchements dans les fichiers servis.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, it } from 'node:test';

const WEB = join(import.meta.dirname, '..', 'web');
const read = (file: string) => readFileSync(join(WEB, file), 'utf8').replace(/\r\n/g, '\n');

interface Device {
  active: boolean;
  paired: boolean;
  pairExpiresAt: number | null;
  push?: boolean;
}
interface Mod {
  PLATFORM_LABEL: Record<string, string>;
  ALERT_LEVEL_LABEL: Record<number, string>;
  orphanZones: (zones: string[] | null, current: string[]) => string[];
  deviceState: (d: Device, now?: number) => { key: string; label: string; icon: string; tone: string };
  zonesText: (zones: string[] | null) => string;
  pushText: (d: Device) => string;
  testResultText: (r: { ok: boolean; error: string | null }) => string;
  pairInstruction: (platform: string) => string;
  expiryText: (expiresAt: number) => string;
}

const mod = (await import(pathToFileURL(join(WEB, 'alertdevices.js')).href)) as Mod;
const NOW = 1_800_000_000_000;
const device = (x: Partial<Device> = {}): Device => ({ active: true, paired: false, pairExpiresAt: NOW + 60_000, ...x });

describe('état d’un appareil', () => {
  it('en attente, expiré, actif, suspendu', () => {
    assert.equal(mod.deviceState(device(), NOW).label, 'En attente d’appairage');
    assert.equal(mod.deviceState(device({ pairExpiresAt: NOW }), NOW).label, 'Code expiré');
    assert.equal(mod.deviceState(device({ pairExpiresAt: null }), NOW).label, 'Code expiré');
    assert.equal(mod.deviceState(device({ paired: true, pairExpiresAt: null }), NOW).label, 'Actif');
    assert.equal(mod.deviceState(device({ active: false, paired: true }), NOW).label, 'Suspendu');
  });

  it('chaque état a son icône, présente dans le sprite', () => {
    const states = [device(), device({ pairExpiresAt: null }), device({ paired: true }), device({ active: false })].map((d) => mod.deviceState(d, NOW));
    assert.equal(new Set(states.map((s) => s.icon)).size, 4);
    const sprite = read('icons.svg');
    for (const s of states) assert.ok(sprite.includes(`id="${s.icon}"`), s.icon);
  });
});

describe('textes', () => {
  it('zones et types', () => {
    assert.equal(mod.zonesText(null), 'Toutes les alarmes');
    assert.equal(mod.zonesText(['Portail', 'Hangar']), 'Zones : Portail, Hangar');
    assert.deepEqual(Object.values(mod.PLATFORM_LABEL), ['Téléphone Android', 'Ordinateur Windows']);
  });

  it('niveaux : mêmes libellés que les destinataires, le niveau 2 ne sonne qu’en renfort', () => {
    assert.deepEqual(Object.values(mod.ALERT_LEVEL_LABEL), ['Niveau 1 : tout de suite', 'Niveau 2 : en renfort']);
    assert.match(read('index.html'), /Au niveau 2, il ne sonne qu'en renfort/);
  });

  it('zones suivies sans détecteur', () => {
    assert.deepEqual(mod.orphanZones(null, ['Portail']), []);
    assert.deepEqual(mod.orphanZones(['Portail', 'Hangar'], ['Portail']), ['Hangar']);
  });

  it('réception hors du site', () => {
    assert.equal(mod.pushText(device()), 'Pas encore connue');
    assert.equal(mod.pushText(device({ paired: true, push: true })), 'Oui');
    assert.equal(mod.pushText(device({ paired: true, push: false })), 'Non');
  });

  it('résultat d’un essai, avec la raison sans double point', () => {
    assert.equal(mod.testResultText({ ok: true, error: null }), 'L’essai est parti.');
    assert.equal(mod.testResultText({ ok: false, error: 'Appareil injoignable.' }), 'L’essai n’est pas parti : Appareil injoignable.');
    assert.equal(mod.testResultText({ ok: false, error: null }), 'L’essai n’est pas parti.');
  });

  it('consigne et validité du code', () => {
    assert.match(mod.pairInstruction('android'), /téléphone.*QR code/);
    assert.match(mod.pairInstruction('windows'), /ordinateur/);
    assert.match(mod.expiryText(NOW), /15 minutes, jusqu’à \d{2}:\d{2}\./);
  });
});

describe('branchements', () => {
  it('canal « app » reconnu par identifiant et par le libellé du serveur, sans renvoi vers .env', () => {
    const src = read('notifications.js');
    assert.ok(src.includes(`app: { label: "Application d'alerte", icon: 'phone' }`));
    assert.match(src, /MAIN_CHANNELS = \[[^\]]*'app'\]/);
    assert.ok(src.includes("id !== 'app' && !st.channels"));
  });

  it('panneau présent, liste rechargée à l’entrée et vidée à la déconnexion', () => {
    const html = read('index.html');
    for (const id of ['status', 'pairing', 'list', 'add']) assert.ok(html.includes(`id="alert-devices-${id}"`), id);
    const app = read('app.js');
    assert.ok(app.includes('alertDevices.load();') && app.includes('alertDevices.reset();'));
    assert.ok(!read('alertdevices.js').includes('innerHTML'));
  });

  it('les actions du journal ont un libellé', () => {
    const core = read('core.js');
    for (const a of ['created', 'paired', 'updated', 'removed', 'test', 'ack', 'push_cleared']) assert.ok(core.includes(`alert_device_${a}:`), a);
  });
});
