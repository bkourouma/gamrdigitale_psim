/**
 * Écran Personnes prévenues (administrateur) : les appareils qui portent l'application d'alerte (Android, Windows).
 * Les créer (QR code et code d'appairage), les modifier, les suspendre, les révoquer, leur envoyer un essai.
 *
 * Aucun import : tout est reçu de app.js, pour que les fonctions pures ci-dessous se testent sans navigateur.
 *
 * Protections : le formulaire d'ajout et la carte d'appairage vivent hors de la liste, qu'un rechargement ne touche donc
 * pas ; un éditeur ouvert est reposé tel quel (saisie comprise) ; tout est vidé à la déconnexion (`reset`) et au
 * changement de compte. Le code n'est montré qu'une fois : le fermer avant l'appairage est confirmé.
 */

// ---------------------------------------------------------------- fonctions pures

export const PLATFORM_LABEL = { android: 'Téléphone Android', windows: 'Ordinateur Windows' };
export const ALERT_LEVEL_LABEL = { 1: 'Niveau 1 : tout de suite', 2: 'Niveau 2 : en renfort' };

/** État d'un appareil : un mot, une icône (formes distinctes) et une pastille. Suspendu l'emporte sur tout. */
export function deviceState(device, now = Date.now()) {
  if (!device.active) return { key: 'suspended', label: 'Suspendu', icon: 'state-offline', tone: 'is-offline is-dashed' };
  if (device.paired) return { key: 'active', label: 'Actif', icon: 'state-ok', tone: 'is-ok' };
  if (device.pairExpiresAt !== null && device.pairExpiresAt > now) return { key: 'waiting', label: 'En attente d’appairage', icon: 'clock', tone: 'is-info' };
  return { key: 'expired', label: 'Code expiré', icon: 'state-warning', tone: 'is-warning' };
}

/** Alarmes reçues : `null` = toutes. */
export function zonesText(zones) {
  return zones === null ? 'Toutes les alarmes' : `Zones : ${zones.join(', ')}`;
}

/** Zones suivies par l'appareil qui n'ont plus aucun détecteur (`current` : zones des détecteurs). */
export function orphanZones(zones, current) {
  return (zones ?? []).filter((zone) => !current.includes(zone));
}

/** Réception hors du site (par Google) : on ne la connaît qu'une fois l'appareil appairé. */
export function pushText(device) {
  if (!device.paired) return 'Pas encore connue';
  return device.push ? 'Oui' : 'Non';
}

/** Résultat d'un essai : le succès, ou l'échec avec la raison donnée par le serveur. */
export function testResultText(result) {
  if (result.ok) return 'L’essai est parti.';
  const reason = (result.error ?? '').trim().replace(/[.\s]+$/, '');
  return reason ? `L’essai n’est pas parti : ${reason}.` : 'L’essai n’est pas parti.';
}

/** Consigne d'appairage, en une phrase, selon le type d'appareil. */
export function pairInstruction(platform) {
  return platform === 'windows'
    ? 'Sur l’ordinateur, ouvrez l’application d’alerte et saisissez l’adresse d’appairage ou le code ci-dessous.'
    : 'Sur le téléphone, ouvrez l’application d’alerte et scannez ce QR code, ou saisissez le code ci-dessous.';
}

/** Durée de validité du code : le serveur donne l'heure de fin. */
export function expiryText(expiresAt) {
  const hm = new Date(expiresAt).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' });
  return `Ce code sert une seule fois et reste valable 15 minutes, jusqu’à ${hm}.`;
}

// ---------------------------------------------------------------- écran

const PATH = '/api/alert-devices';

export function createAlertDevices({ api, h, icon, toast, dialogs, ui, timeEl, getMe, getZones = () => [], onChanged = () => {} }) {
  const { field, setBusy, markInvalid, clearInvalid, copyButton, uid } = ui;
  const statusBox = document.getElementById('alert-devices-status');
  const pairingBox = document.getElementById('alert-devices-pairing');
  const listBox = document.getElementById('alert-devices-list');
  const addBox = document.getElementById('alert-devices-add');

  let generation = 0; // change à chaque remise à zéro : une réponse partie avant n'écrit plus rien dans la page
  let owner = null;
  let reading = 0; // seule la lecture la plus récente est affichée
  const editors = new Map(); // éditeurs ouverts, par appareil
  const pairings = new Map(); // cartes d'appairage affichées, par appareil

  const say = (kind, text) => {
    const glyph = { ok: 'state-ok', alarm: 'state-alarm', info: 'info' }[kind];
    statusBox.replaceChildren(h('div', { class: `notice is-${kind}` }, icon(glyph), h('span', { text })));
  };

  /** Choix des alarmes : toutes, ou certaines zones. `value()` : null = toutes, sinon la liste des zones cochées. */
  function zonePicker(initial, legend) {
    const name = uid('alert-zones');
    const all = h('input', { type: 'radio', name, value: 'all' });
    const some = h('input', { type: 'radio', name, value: 'some' });
    all.checked = initial === null;
    some.checked = initial !== null;
    const list = h('div', { class: 'adm-zone-list', role: 'group', 'aria-label': 'Zones' });
    const value = () => (all.checked ? null : [...list.querySelectorAll('input:checked')].map((i) => i.value));
    function fill(checked) {
      const current = new Set(getZones());
      const known = [...new Set([...checked, ...current])].sort((a, b) => a.localeCompare(b, 'fr'));
      list.replaceChildren(
        ...(known.length
          ? known.map((zone) => {
              const box = h('input', { type: 'checkbox', value: zone });
              box.checked = checked.includes(zone);
              return h('label', { class: 'check' }, box, h('span', { text: zone }), current.has(zone) ? null : h('span', { class: 'tag is-warning', text: 'aucun détecteur' }));
            })
          : [h('span', { class: 'muted', text: 'Aucune zone : donnez d’abord une zone aux détecteurs, dans « Équipements et plan ».' })]),
      );
    }
    const sync = () => (list.hidden = all.checked);
    all.addEventListener('change', sync);
    some.addEventListener('change', sync);
    fill(initial ?? []);
    sync();
    return {
      el: h(
        'fieldset',
        { class: 'adm-zone-picker' },
        h('legend', { text: legend }),
        h('label', { class: 'check' }, all, h('span', { text: 'Toutes les alarmes' })),
        h('label', { class: 'check' }, some, h('span', { text: 'Seulement les alarmes de certaines zones' })),
        list,
      ),
      value,
      focus: () => (all.checked ? all : some).focus(),
      refresh: () => fill(value() ?? []),
      reset() {
        all.checked = true;
        some.checked = false;
        fill([]);
        sync();
      },
    };
  }

  const levelSelect = (current) => {
    const select = h('select', {}, ...[1, 2].map((n) => h('option', { value: String(n), text: ALERT_LEVEL_LABEL[n] })));
    select.value = String(current);
    return select;
  };

  const NO_ZONE = 'Cochez au moins une zone, ou choisissez « Toutes les alarmes ».';

  // ---------------------------------------------------------------- liste

  async function load() {
    resetIfOtherAccount();
    const gen = generation;
    const turn = ++reading;
    addForm.refreshZones();
    try {
      const list = await api(PATH);
      if (gen !== generation || turn !== reading) return;
      render(list);
    } catch (err) {
      if (gen !== generation || turn !== reading) return;
      listBox.replaceChildren(
        h('div', { class: 'notice is-alarm', role: 'alert' }, icon('state-alarm'), h('span', {}, h('strong', { text: 'Liste des appareils illisible. ' }), `${err.message}. `, h('button', { class: 'btn', type: 'button', text: 'Réessayer', onclick: load }))),
      );
    }
  }

  /** Après une action : la liste, et l'état des envois (le canal « Application d'alerte » en dépend). */
  function changed() {
    onChanged();
    return load();
  }

  function render(list) {
    const focused = document.activeElement;
    const key = focused && listBox.contains(focused) ? (focused.dataset.key ?? null) : null;

    for (const [id] of editors) if (!list.some((d) => d.id === id)) editors.delete(id);
    for (const d of list) if (d.paired) pairings.get(d.id)?.paired();

    const th = (text) => h('th', { scope: 'col', text });
    const refresh = h('button', { class: 'btn', type: 'button', 'data-key': 'refresh', onclick: load }, icon('refresh'), 'Actualiser la liste');
    if (list.length === 0) {
      listBox.replaceChildren(
        h('div', { class: 'empty' }, icon('phone'), h('strong', { text: 'Aucun appareil pour l’instant.' }), h('span', { text: 'Ajoutez le téléphone du gardien ou l’ordinateur du poste avec le formulaire ci-dessous.' })),
      );
    } else {
      listBox.replaceChildren(
        h(
          'div',
          { class: 'table-scroll' },
          h(
            'table',
            { class: 'data adm-stack al-table' },
            h('caption', { class: 'sr-only', text: 'Appareils avec l’application d’alerte' }),
            h('thead', {}, h('tr', {}, th('Appareil'), th('Niveau'), th('Alarmes reçues'), th('État'), th('Dernière connexion'), th('Reçoit hors du site'), h('th', { scope: 'col' }, h('span', { class: 'sr-only', text: 'Actions' })))),
            h('tbody', {}, ...list.flatMap(rows)),
          ),
        ),
        h('div', { class: 'actions' }, refresh),
      );
    }
    if (key) {
      const el = listBox.querySelector(`[data-key="${CSS.escape(key)}"]`);
      (el ?? document.getElementById('alert-devices-title'))?.focus({ preventScroll: Boolean(el) });
    }
  }

  /** Ligne d'un appareil, suivie de son éditeur s'il est ouvert. */
  function rows(d) {
    const path = `${PATH}/${encodeURIComponent(d.id)}`;
    const k = (what) => `d:${d.id}:${what}`;
    const state = deviceState(d);
    const orphans = orphanZones(d.zones, getZones());
    const button = (what, cls, glyph, text, onclick) => h('button', { class: `btn ${cls}`, type: 'button', 'aria-label': `${text} : ${d.label}`, 'data-key': k(what), onclick }, icon(glyph), text);

    const test = button('test', '', 'send', 'Envoyer un essai', async () => {
      const gen = generation;
      setBusy(test, true);
      say('info', `Essai vers « ${d.label} » en cours…`);
      try {
        const result = await api(`${path}/test`, { method: 'POST' });
        if (gen !== generation) return;
        say(result.ok ? 'ok' : 'alarm', `« ${d.label} » : ${testResultText(result)}`);
      } catch (err) {
        if (gen !== generation) return;
        say('alarm', `« ${d.label} » : ${testResultText({ ok: false, error: err.message })}`);
      } finally {
        setBusy(test, false);
      }
      onChanged();
    });
    // Un appareil suspendu ou pas encore appairé ne peut rien recevoir.
    test.disabled = state.key !== 'active';

    const edit = button('edit', '', 'pencil', 'Modifier', () => {
      if (editors.has(d.id)) return editors.get(d.id).close();
      openEditor(d);
    });
    edit.setAttribute('aria-expanded', String(editors.has(d.id)));

    const toggle = button('toggle', '', d.active ? 'volume-off' : 'volume', d.active ? 'Suspendre' : 'Réactiver', async () => {
      const ok = await dialogs.confirm(
        d.active
          ? {
              heading: 'Suspendre l’appareil',
              message: `« ${d.label} » ne recevra plus aucune alarme tant qu’il n’est pas réactivé.`,
              details: 'Ses réglages sont conservés : « Réactiver » le remet en service.',
              confirmLabel: 'Suspendre l’appareil',
              onConfirm: () => api(path, { method: 'PATCH', body: { active: false } }),
            }
          : {
              heading: 'Réactiver l’appareil',
              message: `« ${d.label} » recevra de nouveau les alarmes.`,
              confirmLabel: 'Réactiver l’appareil',
              danger: false,
              onConfirm: () => api(path, { method: 'PATCH', body: { active: true } }),
            },
      );
      if (!ok) return;
      toast(d.active ? `${d.label} suspendu` : `${d.label} réactivé`, 'ok');
      changed();
    });

    const remove = button('remove', 'btn-danger', 'trash', 'Révoquer', async () => {
      const ok = await dialogs.confirm({
        heading: 'Révoquer l’appareil',
        message: `Révoquer définitivement « ${d.label} » ? Il ne recevra plus aucune alarme.`,
        details: 'Pour une pause, choisissez plutôt « Suspendre ». Après une révocation, il faut ajouter et appairer l’appareil de nouveau.',
        confirmLabel: 'Révoquer l’appareil',
        onConfirm: () => api(path, { method: 'DELETE' }),
      });
      if (!ok) return;
      editors.delete(d.id);
      pairings.get(d.id)?.remove();
      toast(`${d.label} révoqué`, 'ok');
      await changed();
      document.getElementById('alert-devices-title')?.focus();
    });

    const row = h(
      'tr',
      { class: d.active ? '' : 'is-inactive' },
      h('td', { 'data-label': 'Appareil' }, h('span', { class: 'adm-cell-stack' }, h('strong', { class: 'al-name', text: d.label }), h('span', { class: 'muted', text: PLATFORM_LABEL[d.platform] ?? d.platform }))),
      h('td', { 'data-label': 'Niveau', text: ALERT_LEVEL_LABEL[d.level] ?? `Niveau ${d.level}` }),
      h(
        'td',
        { 'data-label': 'Alarmes reçues' },
        h('span', { class: 'adm-cell-stack' }, h('span', { text: zonesText(d.zones) }), orphans.length ? h('span', { class: 'tag is-warning' }, icon('state-warning'), `Plus de détecteur dans : ${orphans.join(', ')}`) : null),
      ),
      h(
        'td',
        { 'data-label': 'État' },
        h('span', { class: 'adm-cell-stack' }, h('span', { class: `pill ${state.tone}` }, icon(state.icon), state.label), state.key === 'expired' ? h('span', { class: 'hint', text: 'Révoquez-le, puis ajoutez-le de nouveau.' }) : null),
      ),
      h('td', { 'data-label': 'Dernière connexion' }, d.lastSeenAt ? timeEl(d.lastSeenAt) : h('span', { class: 'muted', text: 'Jamais' })),
      h('td', { 'data-label': 'Reçoit hors du site', text: pushText(d) }),
      h('td', { class: 'adm-actions-cell' }, h('div', { class: 'actions' }, test, edit, toggle, remove)),
    );

    const editor = editors.get(d.id);
    if (!editor) return [row];
    return [row, h('tr', { class: 'adm-zone-row' }, h('td', { colspan: '7' }, editor.el))];
  }

  /** Éditeur d'un appareil : construit à l'ouverture, reposé tel quel à chaque rechargement de la liste. */
  function openEditor(d) {
    const label = h('input', { maxlength: '80', autocomplete: 'off', required: true });
    label.value = d.label;
    const level = levelSelect(d.level);
    const zones = zonePicker(d.zones, `Alarmes envoyées à « ${d.label} »`);
    const error = h('p', { class: 'form-error', role: 'alert' });
    const save = h('button', { class: 'btn btn-primary', type: 'submit' }, 'Enregistrer');
    const close = () => {
      editors.delete(d.id);
      load().then(() => listBox.querySelector(`[data-key="${CSS.escape(`d:${d.id}:edit`)}"]`)?.focus());
    };
    const form = h(
      'form',
      {
        class: 'adm-form adm-zone-editor',
        novalidate: true,
        onsubmit: async (e) => {
          e.preventDefault();
          if (save.disabled) return;
          clearInvalid(form, error);
          if (!label.value.trim()) return markInvalid(label, error, 'Donnez un nom à l’appareil.');
          const chosen = zones.value();
          if (chosen !== null && chosen.length === 0) {
            error.textContent = NO_ZONE;
            return zones.focus();
          }
          const gen = generation;
          setBusy(save, true);
          try {
            await api(`${PATH}/${encodeURIComponent(d.id)}`, { method: 'PATCH', body: { label: label.value.trim(), level: Number(level.value), zones: chosen } });
          } catch (err) {
            setBusy(save, false);
            return markInvalid(/nom|libell/i.test(err.message) ? label : null, error, err.message);
          }
          if (gen !== generation) return;
          toast(`${label.value.trim()} enregistré`, 'ok');
          onChanged();
          close();
        },
      },
      h('div', { class: 'form-grid adm-grid' }, field(h, 'Nom de l’appareil', label), field(h, 'Niveau', level)),
      zones.el,
      error,
      h('div', { class: 'actions' }, save, h('button', { class: 'btn', type: 'button', text: 'Annuler', onclick: close })),
    );
    editors.set(d.id, { el: form, close });
    load().then(() => label.focus());
  }

  // ---------------------------------------------------------------- appairage

  function showPairing({ device, pairCode, pairUrl, expiresAt, qrSvg, urlWarning }) {
    const title = h('h3', { tabindex: '-1', text: `Appairer « ${device.label} »` });
    const code = h('code', { class: 'al-code', text: pairCode });
    const url = h('code', { class: 'al-url', text: pairUrl });
    const secret = h(
      'div',
      { class: 'al-secret' },
      h('p', { text: pairInstruction(device.platform) }),
      urlWarning ? h('div', { class: 'notice is-warning' }, icon('state-warning'), h('span', { text: urlWarning })) : null,
      h('img', { class: 'al-qr', alt: `QR code d’appairage de ${device.label}`, src: `data:image/svg+xml;charset=utf-8,${encodeURIComponent(qrSvg)}` }),
      h('div', { class: 'al-line' }, h('span', { class: 'label', text: 'Code' }), code, copyButton(h, { label: 'Copier le code', done: 'Code copié', text: pairCode, select: code, small: false })),
      h('div', { class: 'al-line' }, h('span', { class: 'label', text: 'Adresse d’appairage' }), url, copyButton(h, { label: 'Copier l’adresse', done: 'Adresse copiée', text: pairUrl, select: url, small: false })),
      h('p', { class: 'hint' }, `${expiryText(expiresAt)} Une fois cette carte fermée, le QR code et le code ne pourront plus être affichés.`),
    );
    const done = h('button', { class: 'btn', type: 'button' }, 'J’ai terminé');
    const card = h('section', { class: 'al-pairing' }, title, secret, h('div', { class: 'actions' }, done));
    let waiting = true;
    const end = (kind, text) => {
      waiting = false;
      clearTimeout(timer);
      secret.replaceChildren(h('div', { class: `notice is-${kind}`, role: 'status' }, icon(kind === 'ok' ? 'state-ok' : 'state-warning'), h('span', { text })));
    };
    const remove = () => {
      clearTimeout(timer);
      card.remove();
      pairings.delete(device.id);
    };
    const timer = setTimeout(() => {
      end('warning', 'Le code a expiré. Révoquez cet appareil, puis ajoutez-le de nouveau.');
      load();
    }, Math.max(0, expiresAt - Date.now()));
    done.addEventListener('click', async () => {
      if (waiting) {
        const ok = await dialogs.confirm({
          heading: 'Fermer le code d’appairage',
          message: `« ${device.label} » est-il appairé ? Une fois fermés, le QR code et le code ne pourront plus être affichés.`,
          details: 'Si l’appareil n’est pas appairé, il faudra le révoquer puis l’ajouter de nouveau.',
          confirmLabel: 'Fermer le code',
        });
        if (!ok) return;
      }
      remove();
      document.getElementById('alert-devices-title')?.focus();
    });
    pairings.set(device.id, {
      remove,
      paired: () => waiting && end('ok', `« ${device.label} » est appairé. Envoyez un essai pour vérifier qu’il sonne.`),
    });
    pairingBox.prepend(card);
    title.focus();
  }

  // ---------------------------------------------------------------- ajout

  // Formulaire construit une fois : une saisie commencée survit à tout rechargement de la liste.
  const addForm = buildAddForm();
  addBox.replaceChildren(addForm.el);

  function buildAddForm() {
    const label = h('input', { maxlength: '80', autocomplete: 'off', required: true, placeholder: 'ex. Téléphone du gardien' });
    const platform = h('select', {}, ...Object.entries(PLATFORM_LABEL).map(([id, text]) => h('option', { value: id, text })));
    const level = levelSelect(1);
    const zones = zonePicker(null, 'Alarmes envoyées à cet appareil');
    const error = h('p', { class: 'form-error', role: 'alert' });
    const submit = h('button', { class: 'btn btn-primary', type: 'submit' }, icon('plus'), 'Ajouter l’appareil');
    let busy = false;
    const form = h(
      'form',
      {
        class: 'adm-form',
        novalidate: true,
        onsubmit: async (e) => {
          e.preventDefault();
          if (busy) return;
          clearInvalid(form, error);
          if (!label.value.trim()) return markInvalid(label, error, 'Donnez un nom à l’appareil.');
          const chosen = zones.value();
          if (chosen !== null && chosen.length === 0) {
            error.textContent = NO_ZONE;
            return zones.focus();
          }
          const gen = generation;
          busy = true;
          setBusy(submit, true);
          try {
            const created = await api(PATH, { method: 'POST', body: { label: label.value.trim(), level: Number(level.value), zones: chosen, platform: platform.value } });
            if (gen !== generation) return;
            reset();
            showPairing(created);
            changed();
          } catch (err) {
            if (gen === generation) markInvalid(/nom|libell/i.test(err.message) ? label : null, error, err.message);
          } finally {
            busy = false;
            setBusy(submit, false);
          }
        },
      },
      h('div', { class: 'form-grid adm-grid' }, field(h, 'Nom de l’appareil', label), field(h, 'Type d’appareil', platform), field(h, 'Niveau', level)),
      zones.el,
      error,
      h('div', { class: 'actions' }, submit),
    );
    function reset() {
      form.reset();
      clearInvalid(form, error);
      zones.reset();
    }
    return { el: form, reset, refreshZones: zones.refresh };
  }

  // ---------------------------------------------------------------- remise à zéro

  /** Déconnexion ou autre compte : ni code, ni QR, ni saisie, ni liste du compte précédent. */
  function reset() {
    generation += 1;
    owner = null;
    for (const pairing of [...pairings.values()]) pairing.remove();
    editors.clear();
    addForm.reset();
    statusBox.replaceChildren();
    listBox.replaceChildren(h('p', { class: 'muted', text: 'Chargement…' }));
  }

  function resetIfOtherAccount() {
    const me = getMe()?.username ?? null;
    if (owner !== null && owner !== me) reset();
    owner = me;
  }

  return { load, reset };
}
