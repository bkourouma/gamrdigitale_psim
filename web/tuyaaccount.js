/**
 * Capteurs Tuya / Smart Life : le compte Tuya du site (Access ID, Access Secret, région), l'essai de connexion et la
 * découverte des appareils des comptes Smart Life liés au projet, avec création du détecteur d'un clic. Le détail d'un
 * capteur (identifiant de l'appareil, type, essai de lecture) reste dans l'éditeur de chaque détecteur (tuyasource.js).
 *
 * Le secret n'est jamais renvoyé par le serveur : le champ reste vide, « laisser vide pour le conserver ».
 */
import { $, h, icon, api, toast, S, render } from './core.js';
import { createDialogs } from './account.js';
import { field, setFieldError, clearFieldErrors, statusLine, setStatus, withBusy } from './sources.js';

const PREFIX = { fire: 'D', intrusion: 'I', access: 'A', environment: 'E', people: 'S' };
const CATEGORY_NAME = { fire: 'Incendie', intrusion: 'Intrusion', access: 'Contrôle d’accès', environment: 'Environnement', people: 'Personnes' };
const SOURCE_TEXT = {
  ui: 'Compte saisi dans cet écran.',
  env: 'Compte du fichier .env du serveur (PSIM_TUYA_ACCESS_ID). Enregistrer un compte ici le remplace.',
};

/** Premier identifiant libre de la série de la catégorie (D-03, I-02…), proposé en exemple. */
function nextFreeId(category) {
  const prefix = PREFIX[category] ?? 'D';
  const pattern = new RegExp(`^${prefix}-(\\d+)$`, 'i');
  const max = Math.max(0, ...[...S.devices.keys()].map((id) => Number(pattern.exec(id)?.[1] ?? 0)));
  return `${prefix}-${String(max + 1).padStart(2, '0')}`;
}

let busyLoad = false;

/** (Re)charge le panneau : appelé à chaque entrée dans l'écran Équipements et plan. */
export function loadTuyaPanel() {
  const body = $('tuya-body');
  if (!body || busyLoad || body.querySelector('[aria-busy="true"], input:focus')) return;
  busyLoad = true;
  api('/api/tuya/account')
    .then((account) => body.replaceChildren(buildPanel(account)))
    .catch((err) => {
      const status = statusLine();
      setStatus(status, 'error', `Compte Tuya illisible : ${err.message}`);
      body.replaceChildren(status);
    })
    .finally(() => {
      busyLoad = false;
    });
}

function buildPanel(account) {
  const wrap = h('div', { class: 'tuya-panel' });
  const results = h('div', { class: 'tuya-results' });

  // ---- Compte -----------------------------------------------------------------------------------------------
  const accessId = h('input', { type: 'text', value: account.accessId ?? '', maxlength: '40', autocomplete: 'off', spellcheck: 'false', class: 'mono', placeholder: 'ex. mm4ekjgpm8cfad853r48' });
  const secret = h('input', {
    type: 'password',
    value: '',
    maxlength: '64',
    autocomplete: 'new-password',
    spellcheck: 'false',
    class: 'mono',
    placeholder: account.accessId ? 'Laisser vide pour conserver le secret enregistré' : 'Access Secret / Client Secret du projet',
  });
  const region = h('select', {}, ...account.regions.map((r) => h('option', { value: r.id, text: `${r.id} — ${r.label}` })));
  region.value = account.region ?? 'eu';
  const status = statusLine();
  const intro = account.accessId
    ? h('p', { class: `notice ${account.source ? 'is-info' : ''}` }, icon('state-ok'), h('span', { text: `Compte Tuya actif : ${account.accessId} (région ${account.region ?? '?'}). ${SOURCE_TEXT[account.source] ?? ''}` }))
    : h('p', { class: 'notice is-warning' }, icon('state-warning'), h('span', { text: 'Aucun compte Tuya réglé. Saisissez l’Access ID et l’Access Secret du projet créé sur iot.tuya.com (voir docs/TUYA.md), puis testez la connexion.' }));
  const warnings = [
    account.unreadable ? h('p', { class: 'notice is-warning' }, icon('state-warning'), h('span', { text: 'Le compte enregistré dans cet écran est illisible (clé de chiffrement du serveur perdue ou changée) : ressaisissez-le.' })) : null,
    !account.canStore ? h('p', { class: 'notice is-warning' }, icon('state-warning'), h('span', { text: 'Clé de chiffrement indisponible : le compte ne peut pas être enregistré ici, utilisez le fichier .env.' })) : null,
  ].filter(Boolean);

  const body = () => ({ accessId: accessId.value.trim(), accessSecret: secret.value.trim(), region: region.value });
  const check = () => {
    const b = body();
    clearFieldErrors(wrap);
    if (!/^[A-Za-z0-9]{10,40}$/.test(b.accessId)) return void (setFieldError(accessId, 'Access ID de 10 à 40 lettres ou chiffres, tel qu’affiché dans l’onglet « Overview » du projet Tuya.'), accessId.focus());
    if (!b.accessSecret && b.accessId !== account.accessId) return void (setFieldError(secret, 'Saisissez l’Access Secret du projet Tuya.'), secret.focus());
    if (b.accessSecret && !/^[A-Za-z0-9]{16,64}$/.test(b.accessSecret)) return void (setFieldError(secret, 'Access Secret de 16 à 64 lettres ou chiffres, sans espace.'), secret.focus());
    return b;
  };

  const test = h('button', { class: 'btn', type: 'button' }, icon('play'), 'Tester la connexion');
  test.addEventListener('click', async () => {
    const b = check();
    if (!b) return;
    setStatus(status, 'busy', 'Connexion au cloud Tuya…');
    try {
      const r = await withBusy(test, () => api('/api/tuya/account/test', { method: 'POST', body: b }));
      if (r) setStatus(status, r.ok ? 'ok' : 'error', r.message);
    } catch (e) {
      setStatus(status, 'error', e.message);
    }
  });

  const save = h('button', { class: 'btn btn-primary', type: 'button', text: 'Enregistrer le compte', disabled: !account.canStore });
  save.addEventListener('click', async () => {
    const b = check();
    if (!b) return;
    setStatus(status, 'busy', 'Enregistrement…');
    try {
      const saved = await withBusy(save, () => api('/api/tuya/account', { method: 'PUT', body: b }));
      if (!saved) return;
      toast('Compte Tuya enregistré', 'ok');
      wrap.replaceWith(buildPanel(saved));
    } catch (e) {
      setStatus(status, 'error', e.message);
    }
  });

  const remove = account.source === 'ui' ? h('button', { class: 'btn btn-danger', type: 'button' }, icon('trash'), 'Retirer le compte') : null;
  remove?.addEventListener('click', async () => {
    const ok = await createDialogs({ h }).confirm({
      heading: 'Retirer le compte Tuya',
      message: account.detectors > 0 ? `${account.detectors} détecteur${account.detectors > 1 ? 's lisent' : ' lit'} le cloud Tuya : sans compte (ou avec celui du fichier .env, s’il existe), ils passeront « hors ligne » au bout de 5 minutes.` : 'Le compte enregistré dans cet écran sera effacé du serveur.',
      confirmLabel: 'Retirer le compte',
      danger: true,
    });
    if (!ok) return;
    try {
      const view = await withBusy(remove, () => api('/api/tuya/account', { method: 'DELETE' }));
      if (!view) return;
      toast('Compte Tuya retiré', 'ok');
      wrap.replaceWith(buildPanel(view));
    } catch (e) {
      setStatus(status, 'error', e.message);
    }
  });

  // ---- Découverte ------------------------------------------------------------------------------------------
  const scan = h('button', { class: 'btn', type: 'button', disabled: !account.accessId }, icon('search'), 'Rechercher mes appareils Tuya');
  const scanStatus = statusLine();
  scan.addEventListener('click', async () => {
    setStatus(scanStatus, 'busy', 'Lecture de la liste des appareils dans le cloud Tuya…');
    results.replaceChildren();
    try {
      const r = await withBusy(scan, () => api('/api/tuya/devices'));
      if (!r) return;
      setStatus(scanStatus, r.devices.length ? 'ok' : 'info', r.devices.length ? `${r.devices.length} appareil${r.devices.length > 1 ? 's' : ''} dans les comptes Smart Life liés au projet.` : 'Aucun appareil : liez votre compte Smart Life au projet Tuya (console Tuya, onglet « Devices », « Link App Account »), puis relancez la recherche.');
      results.replaceChildren(...(r.devices.length ? [deviceTable(r.devices, () => scan.click())] : []));
    } catch (e) {
      setStatus(scanStatus, 'error', e.message);
    }
  });

  wrap.replaceChildren(
    intro,
    ...warnings,
    h(
      'div',
      { class: 'eq-grid' },
      field('Access ID (Client ID)', accessId, 'Console Tuya (iot.tuya.com), votre projet, onglet « Overview ».'),
      field('Access Secret (Client Secret)', secret, account.accessId ? 'Jamais réaffiché : laissez vide pour garder le secret enregistré.' : 'Même onglet. Il est chiffré sur le serveur et ne ressort jamais.'),
      field('Centre de données', region, 'Celui choisi à la création du projet (« eu » pour l’Afrique).'),
    ),
    h('div', { class: 'actions' }, test, save, remove),
    status,
    h('h3', { class: 'tuya-sub', text: 'Mes appareils Tuya' }),
    h('p', { class: 'hint', text: 'Liste les appareils des comptes Smart Life liés au projet : on y retrouve le Device ID, et on crée le détecteur du PSIM d’un clic (avec son capteur déjà relié).' }),
    h('div', { class: 'actions' }, scan, scanStatus),
    results,
  );
  return wrap;
}

function deviceTable(devices, refresh) {
  const rows = devices.map((d) => {
    const action = h('td', { class: 'c-action', 'data-label': 'Dans le PSIM' });
    if (d.linkedTo) action.append(h('span', { class: 'tuya-linked' }, icon('state-ok', 'icon-sm'), ` Relié à ${d.linkedTo}`));
    else if (d.sensor) {
      const add = h('button', { class: 'btn btn-sm', type: 'button' }, icon('plus', 'icon-sm'), 'Ajouter au PSIM');
      add.addEventListener('click', () => action.replaceChildren(createForm(d, refresh, () => action.replaceChildren(add))));
      action.append(add);
    } else action.append(h('span', { class: 'faint', text: 'Type non pris en charge' }));
    return h(
      'tr',
      {},
      h('td', { class: 'c-name', text: d.name || '(sans nom)' }),
      h('td', { class: 'c-id', 'data-label': 'Device ID' }, h('code', { class: 'mono', text: d.id })),
      h('td', { class: 'c-kind', 'data-label': 'Type' }, d.sensorLabel ? `${d.sensorLabel}${d.qualified ? '' : ' (à qualifier)'}` : h('span', { class: 'faint', text: d.productName ?? d.category ?? '—' })),
      h('td', { class: 'c-state', 'data-label': 'Tuya' }, d.online === null ? '—' : d.online ? 'En ligne' : 'Hors ligne'),
      action,
    );
  });
  return h(
    'div',
    { class: 'table-scroll' },
    h(
      'table',
      { class: 'data eq-cards tuya-devices' },
      h('caption', { class: 'sr-only', text: 'Appareils Tuya des comptes Smart Life liés au projet' }),
      h('thead', {}, h('tr', {}, ...['Nom dans Smart Life', 'Device ID', 'Type', 'Tuya', 'Dans le PSIM'].map((t) => h('th', { scope: 'col', text: t })))),
      h('tbody', {}, ...rows),
    ),
  );
}

/** Mini-formulaire dans la ligne : identifiant, nom, zone ; crée le détecteur puis y relie l'appareil. */
function createForm(d, refresh, cancel) {
  const category = d.psimCategory;
  const id = h('input', { type: 'text', value: nextFreeId(category), maxlength: '32', autocomplete: 'off', spellcheck: 'false', 'aria-label': 'Identifiant du détecteur' });
  const name = h('input', { type: 'text', value: d.name ?? '', maxlength: '80', autocomplete: 'off', 'aria-label': 'Nom du détecteur' });
  const zone = h('input', { type: 'text', value: '', maxlength: '80', autocomplete: 'off', placeholder: 'Zone (facultatif)', list: 'eq-zones', 'aria-label': 'Zone' });
  const status = statusLine();
  const go = h('button', { class: 'btn btn-primary btn-sm', type: 'button', text: 'Créer le détecteur' });
  const back = h('button', { class: 'btn btn-sm', type: 'button', text: 'Annuler' });
  back.addEventListener('click', cancel);
  go.addEventListener('click', async () => {
    const detectorId = id.value.trim();
    if (!/^[A-Za-z0-9_-]{1,32}$/.test(detectorId)) return void setStatus(status, 'error', 'Identifiant : lettres sans accent, chiffres, - et _ (32 au plus).');
    if (S.devices.has(detectorId)) return void setStatus(status, 'error', `${detectorId} existe déjà : choisissez-en un autre.`);
    if (!name.value.trim()) return void setStatus(status, 'error', 'Donnez un nom au détecteur.');
    setStatus(status, 'busy', 'Création…');
    let created = null;
    try {
      created = await withBusy(go, () => api('/api/devices', { method: 'POST', body: { kind: 'detector', id: detectorId, name: name.value.trim(), zone: zone.value.trim(), category } }));
      if (!created) return;
      S.devices.set(created.id, created);
      await api(`/api/detectors/${encodeURIComponent(created.id)}/tuya`, { method: 'PUT', body: { deviceId: d.id } });
      toast(`${created.id} créé : le PSIM lit « ${d.name || d.id} » dans le cloud Tuya (catégorie ${CATEGORY_NAME[category] ?? category})`, 'ok');
      render.plan?.();
      render.admin?.();
      refresh();
    } catch (e) {
      render.plan?.();
      render.admin?.();
      setStatus(status, 'error', created ? `${created.id} a été créé mais l’appareil n’a pas pu être relié : ${e.message}. Ouvrez ${created.id} dans l’éditeur, section « Capteur WiFi Tuya ».` : `Détecteur non créé : ${e.message}`);
    }
  });
  return h(
    'div',
    { class: 'tuya-create' },
    h('div', { class: 'tuya-create-fields' }, id, name, zone),
    h('p', { class: 'hint', text: `Détecteur ${CATEGORY_NAME[category] ?? category}, posé au centre du plan : glissez-le ensuite à sa place.` }),
    h('div', { class: 'actions' }, go, back),
    status,
  );
}
