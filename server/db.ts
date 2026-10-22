import { DatabaseSync } from 'node:sqlite';
import { migrateFloors } from './floors.ts';
import { migrateEvidence } from './evidence.ts';
import { migrateAccess } from './access.ts';
import { migrateActuators } from './actuators.ts';

const SCHEMA = `
-- plan_file / plan_version : ancien plan unique, repris par le premier etage a la migration (voir floors.ts), plus utilises ensuite.
CREATE TABLE IF NOT EXISTS site (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  name TEXT NOT NULL,
  plan_file TEXT,
  plan_version INTEGER NOT NULL DEFAULT 0
);
-- Etages (duplex, immeuble) : position 0 = le plus bas ; chacun son plan. Toujours au moins un.
CREATE TABLE IF NOT EXISTS floor (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  position INTEGER NOT NULL,
  plan_file TEXT,
  plan_version INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS device (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('detector', 'camera')),
  name TEXT NOT NULL,
  zone TEXT NOT NULL DEFAULT '',
  x REAL NOT NULL DEFAULT 50,
  y REAL NOT NULL DEFAULT 50,
  status TEXT NOT NULL DEFAULT 'normal',
  stream_kind TEXT,
  last_seen INTEGER,
  state_since INTEGER
);
CREATE TABLE IF NOT EXISTS device_link (
  detector_id TEXT NOT NULL REFERENCES device(id) ON DELETE CASCADE,
  camera_id TEXT NOT NULL REFERENCES device(id) ON DELETE CASCADE,
  PRIMARY KEY (detector_id, camera_id)
);
-- Source d'evenements d'un detecteur : la detection d'un appareil Dahua (voie d'un enregistreur), via les identifiants
-- de la camera choisie. Pas de ligne = le detecteur parle lui-meme (MQTT, HTTP).
CREATE TABLE IF NOT EXISTS detector_source (
  device_id TEXT PRIMARY KEY REFERENCES device(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('dahua')),
  camera_id TEXT NOT NULL REFERENCES device(id) ON DELETE CASCADE,
  channel INTEGER NOT NULL,
  events TEXT NOT NULL,
  http_port INTEGER NOT NULL DEFAULT 80
);
-- Source d'un detecteur de fumee WiFi Tuya / Smart Life : l'identifiant de l'appareil dans le cloud Tuya (voir server/tuya.ts).
-- Les cles du compte Tuya viennent du .env, ou de l'ecran « Capteurs Tuya » (table tuya_account).
CREATE TABLE IF NOT EXISTS tuya_source (
  device_id TEXT PRIMARY KEY REFERENCES device(id) ON DELETE CASCADE,
  tuya_id TEXT NOT NULL UNIQUE
);
-- Compte Tuya saisi dans l'interface (une seule ligne). Le secret est chiffre (AES-256-GCM, cle hors base : server/secrets.ts).
-- Il l'emporte sur le .env tant qu'il existe ; le supprimer rend la main au .env.
CREATE TABLE IF NOT EXISTS tuya_account (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  access_id TEXT NOT NULL,
  secret TEXT NOT NULL,
  region TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
-- Source video reelle d'une camera. Pas de ligne = camera simulee.
-- Le mot de passe est chiffre (AES-256-GCM, cle hors base) : voir server/secrets.ts.
CREATE TABLE IF NOT EXISTS camera_source (
  device_id TEXT PRIMARY KEY REFERENCES device(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('onvif', 'rtsp')),
  host TEXT NOT NULL,
  port INTEGER NOT NULL,
  rtsp_path TEXT,
  username TEXT,
  secret TEXT
);
-- Cible reseau d'un equipement d'infrastructure (routeur, switch...) : le PSIM teste que host:port repond (voir networkhealth.ts).
CREATE TABLE IF NOT EXISTS network_target (
  device_id TEXT PRIMARY KEY REFERENCES device(id) ON DELETE CASCADE,
  host TEXT NOT NULL,
  port INTEGER NOT NULL CHECK (port BETWEEN 1 AND 65535)
);
CREATE TABLE IF NOT EXISTS incident (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  detector_id TEXT NOT NULL REFERENCES device(id),
  severity TEXT NOT NULL CHECK (severity IN ('warning', 'critical')),
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'acknowledged', 'closed')),
  qualification TEXT CHECK (qualification IN ('fire', 'false_alarm')),
  comment TEXT,
  opened_at INTEGER NOT NULL,
  acked_at INTEGER,
  acked_by TEXT,
  closed_at INTEGER,
  closed_by TEXT,
  confirmed_at INTEGER,
  confirmation_reason TEXT,
  hint TEXT,
  hint_details TEXT
);
-- Un seul incident non cloture par detecteur : garanti par la base, pas seulement par le code.
CREATE UNIQUE INDEX IF NOT EXISTS one_active_incident_per_detector
  ON incident(detector_id) WHERE status <> 'closed';
-- Images des cameras liees, prises a l'ouverture / l'aggravation / la confirmation d'un incident.
CREATE TABLE IF NOT EXISTS incident_snapshot (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  incident_id INTEGER NOT NULL REFERENCES incident(id),
  camera_id TEXT NOT NULL,
  taken_at INTEGER NOT NULL,
  reason TEXT NOT NULL,
  file TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS snapshot_by_incident ON incident_snapshot(incident_id);
-- Messages d'equipements deja traites, par leur identifiant msgId (voir ingestmeta.ts) : le renvoi d'une passerelle apres
-- une coupure est sans effet. Fenetre et taille bornees, purge automatique. Pas de cle etrangere : purge par anciennete.
CREATE TABLE IF NOT EXISTS ingest_dedup (
  device_id TEXT NOT NULL,
  msg_id TEXT NOT NULL,
  received_at INTEGER NOT NULL,
  PRIMARY KEY (device_id, msg_id)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS ingest_dedup_by_device ON ingest_dedup(device_id, received_at);
CREATE INDEX IF NOT EXISTS ingest_dedup_by_time ON ingest_dedup(received_at);
-- Journal des notifications envoyees (e-mail, Telegram, webhook) et de leur escalade.
CREATE TABLE IF NOT EXISTS notification_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  incident_id INTEGER,
  kind TEXT NOT NULL,
  channel TEXT NOT NULL,
  recipient TEXT NOT NULL,
  level INTEGER NOT NULL,
  status TEXT NOT NULL,
  error TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS notification_by_incident ON notification_log(incident_id, created_at);
-- Evaluation de risque par zone (saisie) ; les valeurs calculees ne sont pas stockees, sauf l'historique.
CREATE TABLE IF NOT EXISTS risk_zone (
  zone TEXT PRIMARY KEY,
  probability INTEGER NOT NULL CHECK (probability BETWEEN 1 AND 3),
  defenses TEXT NOT NULL DEFAULT '[]',
  impact_image INTEGER NOT NULL CHECK (impact_image BETWEEN 1 AND 5),
  impact_economy INTEGER NOT NULL CHECK (impact_economy BETWEEN 1 AND 5),
  impact_human INTEGER NOT NULL CHECK (impact_human BETWEEN 1 AND 5),
  notes TEXT NOT NULL DEFAULT '',
  assessed_by TEXT NOT NULL,
  assessed_at INTEGER NOT NULL
);
-- Un point par jour et par zone (zone vide = indice du site) pour les tendances.
CREATE TABLE IF NOT EXISTS risk_history (
  day TEXT NOT NULL,
  zone TEXT NOT NULL,
  probability INTEGER NOT NULL,
  vulnerability INTEGER NOT NULL,
  impact INTEGER NOT NULL,
  idx INTEGER NOT NULL,
  PRIMARY KEY (day, zone)
);
-- Armement des zones d'intrusion : planning hebdomadaire (JSON) et derogation manuelle qui expire toujours.
CREATE TABLE IF NOT EXISTS arming_zone (
  zone TEXT PRIMARY KEY,
  schedule TEXT,
  override_mode TEXT CHECK (override_mode IN ('armed', 'disarmed')),
  override_until INTEGER,
  override_by TEXT,
  override_at INTEGER
);
CREATE TABLE IF NOT EXISTS audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts INTEGER NOT NULL,
  actor TEXT NOT NULL,
  action TEXT NOT NULL,
  incident_id INTEGER,
  device_id TEXT,
  details TEXT
);
CREATE TABLE IF NOT EXISTS app_user (
  username TEXT PRIMARY KEY,
  role TEXT NOT NULL CHECK (role IN ('operator', 'admin', 'agent')),
  salt TEXT NOT NULL,
  hash TEXT NOT NULL,
  display_name TEXT,
  active INTEGER NOT NULL DEFAULT 1,
  must_change_password INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER,
  last_login_at INTEGER,
  password_changed_at INTEGER,
  -- Incremente a chaque changement de mot de passe, de role ou de statut : toute session ouverte avant est invalide.
  session_epoch INTEGER NOT NULL DEFAULT 0,
  -- Double authentification (TOTP) : secret CHIFFRE ; derniere fenetre acceptee (anti-rejeu).
  totp_secret TEXT,
  totp_enabled_at INTEGER,
  totp_last_step INTEGER
);
-- Codes de secours de la double authentification : seule l'empreinte est stockee, usage unique.
CREATE TABLE IF NOT EXISTS recovery_code (
  username TEXT NOT NULL REFERENCES app_user(username) ON DELETE CASCADE,
  hash TEXT NOT NULL,
  used_at INTEGER,
  PRIMARY KEY (username, hash)
);
-- Destinataires de notification saisis dans l'interface (ceux du .env restent en plus, en lecture seule).
CREATE TABLE IF NOT EXISTS notification_recipient (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  channel TEXT NOT NULL CHECK (channel IN ('email', 'telegram', 'whatsapp', 'vonage', 'webhook')),
  address TEXT NOT NULL,
  level INTEGER NOT NULL CHECK (level IN (1, 2)),
  label TEXT NOT NULL DEFAULT '',
  active INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  created_by TEXT NOT NULL,
  UNIQUE (channel, address, level)
);
-- Sessions de connexion (voir auth.ts) : seule l'empreinte SHA-256 du jeton est gardee, jamais le jeton lui-meme.
-- En base pour qu'un redemarrage du PSIM ne deconnecte personne ; controlees a chaque requete (expiration, compte, epoch).
CREATE TABLE IF NOT EXISTS app_session (
  token_hash TEXT PRIMARY KEY,
  username TEXT NOT NULL REFERENCES app_user(username) ON DELETE CASCADE ON UPDATE CASCADE,
  role TEXT NOT NULL,
  expires INTEGER NOT NULL,
  epoch INTEGER NOT NULL,
  restricted TEXT
);
-- Historique des etats des detecteurs (fin NULL = etat en cours) : base de la disponibilite et des temps d'arret (voir history.ts).
CREATE TABLE IF NOT EXISTS device_state_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  device_id TEXT NOT NULL REFERENCES device(id) ON DELETE CASCADE,
  state TEXT NOT NULL,
  started_at INTEGER NOT NULL,
  ended_at INTEGER
);
CREATE UNIQUE INDEX IF NOT EXISTS one_open_state_per_device ON device_state_history(device_id) WHERE ended_at IS NULL;
CREATE INDEX IF NOT EXISTS state_history_by_device ON device_state_history(device_id, started_at);
-- Periodes pendant lesquelles le PSIM etait arrete : ni disponibles ni indisponibles, a rapporter a part.
CREATE TABLE IF NOT EXISTS blind_period (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  from_ts INTEGER NOT NULL,
  to_ts INTEGER NOT NULL,
  clean INTEGER NOT NULL
);
`;

/** Colonnes ajoutees apres la premiere version : `CREATE TABLE IF NOT EXISTS` ne modifie pas une table existante. */
const ADDED_COLUMNS: { table: string; column: string; definition: string }[] = [
  { table: 'device', column: 'state_since', definition: 'INTEGER' },
  { table: 'device', column: 'category', definition: "TEXT NOT NULL DEFAULT 'fire'" },
  { table: 'device', column: 'value_unit', definition: 'TEXT' },
  { table: 'device', column: 'warn_at', definition: 'REAL' },
  { table: 'device', column: 'alarm_at', definition: 'REAL' },
  { table: 'device', column: 'direction', definition: "TEXT NOT NULL DEFAULT 'above'" },
  { table: 'device', column: 'last_value', definition: 'REAL' },
  { table: 'device', column: 'heartbeat_s', definition: 'INTEGER' },
  // Etage de l'equipement ; rempli par migrateFloors (etage le plus bas) pour les equipements existants.
  { table: 'device', column: 'floor_id', definition: 'INTEGER REFERENCES floor(id)' },
  // Heure reelle (`ts`) du dernier message qui a fixe l'etat : un message plus ancien ne l'ecrase pas (voir engine.ts, ingest).
  { table: 'device', column: 'state_ts', definition: 'INTEGER' },
  // Passerelle injoignable (voir gatewaylink.ts) : depuis quand le capteur n'est plus surveille, et son etat d'avant.
  { table: 'device', column: 'link_lost_at', definition: 'INTEGER' },
  { table: 'device', column: 'link_lost_status', definition: 'TEXT' },
  // Journal infalsifiable : chaine d'empreintes (voir auditchain.ts). NULL = entree anterieure au mecanisme.
  { table: 'audit_log', column: 'prev_hash', definition: 'TEXT' },
  { table: 'audit_log', column: 'hash', definition: 'TEXT' },
  { table: 'incident', column: 'confirmed_at', definition: 'INTEGER' },
  { table: 'incident', column: 'confirmation_reason', definition: 'TEXT' },
  { table: 'incident', column: 'hint', definition: 'TEXT' },
  { table: 'incident', column: 'hint_details', definition: 'TEXT' },
  // Alarme recue en differe (passerelle qui renvoie apres une coupure) : heure de reception ; NULL = recue en direct.
  { table: 'incident', column: 'received_at', definition: 'INTEGER' },
  // Evenement nomme qui a ouvert (ou aggrave) l'incident : le motif en clair des notifications. NULL = etat ou mesure.
  { table: 'incident', column: 'event', definition: 'TEXT' },
  // Destinataire limite a certaines zones (JSON) ; NULL = toutes les alarmes.
  { table: 'notification_recipient', column: 'zones', definition: 'TEXT' },
  // Format d'affichage de l'image d'une camera (voir video.ts, scaleFilter) : auto, 16:9, 4:3 ou source.
  { table: 'camera_source', column: 'aspect', definition: "TEXT NOT NULL DEFAULT 'auto'" },
  // Type de capteur Tuya choisi dans l'interface (voir tuyasensors.ts) ; NULL = automatique, d'apres la categorie du produit Tuya.
  { table: 'tuya_source', column: 'sensor_type', definition: 'TEXT' },
  { table: 'app_user', column: 'display_name', definition: 'TEXT' },
  { table: 'app_user', column: 'active', definition: 'INTEGER NOT NULL DEFAULT 1' },
  { table: 'app_user', column: 'must_change_password', definition: 'INTEGER NOT NULL DEFAULT 0' },
  { table: 'app_user', column: 'created_at', definition: 'INTEGER' },
  { table: 'app_user', column: 'last_login_at', definition: 'INTEGER' },
  { table: 'app_user', column: 'password_changed_at', definition: 'INTEGER' },
  { table: 'app_user', column: 'session_epoch', definition: 'INTEGER NOT NULL DEFAULT 0' },
  { table: 'app_user', column: 'totp_secret', definition: 'TEXT' },
  { table: 'app_user', column: 'totp_enabled_at', definition: 'INTEGER' },
  { table: 'app_user', column: 'totp_last_step', definition: 'INTEGER' },
  // Session d'un agent : le telephone appaire sur lequel elle a ete ouverte (voir agents.ts) ; NULL = session ordinaire.
  { table: 'app_session', column: 'phone_id', definition: 'INTEGER' },
  // Precision en clair portee par le message de l'equipement (ex. motif d'une ronde ratee) ; NULL = aucune.
  { table: 'incident', column: 'detail', definition: 'TEXT' },
];

/**
 * Une contrainte CHECK ne se modifie pas en SQLite : la table des destinataires est recreee a l'identique, canaux WhatsApp
 * et appel vocal (vonage) en plus, puis ses lignes recopiees (identifiants et zones conserves), en une transaction. Sans
 * effet si c'est deja fait.
 */
function migrateRecipientChannels(db: DatabaseSync): void {
  const row = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'notification_recipient'").get() as { sql: string } | undefined;
  if (!row || row.sql.includes("'vonage'")) return;
  // Une base qui a deja la colonne des zones la garde : la table recreee la porte toujours.
  const hasZones = (db.prepare('PRAGMA table_info(notification_recipient)').all() as { name: string }[]).some((c) => c.name === 'zones');
  db.exec('BEGIN IMMEDIATE');
  try {
    db.exec(`CREATE TABLE notification_recipient_v2 (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      channel TEXT NOT NULL CHECK (channel IN ('email', 'telegram', 'whatsapp', 'vonage', 'webhook')),
      address TEXT NOT NULL,
      level INTEGER NOT NULL CHECK (level IN (1, 2)),
      label TEXT NOT NULL DEFAULT '',
      active INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL,
      created_by TEXT NOT NULL,
      zones TEXT,
      UNIQUE (channel, address, level)
    );
    INSERT INTO notification_recipient_v2 (id, channel, address, level, label, active, created_at, created_by, zones)
      SELECT id, channel, address, level, label, active, created_at, created_by, ${hasZones ? 'zones' : 'NULL'} FROM notification_recipient;
    DROP TABLE notification_recipient;
    ALTER TABLE notification_recipient_v2 RENAME TO notification_recipient;`);
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

/** Colonnes de `app_user`, dans l'ordre : la table recreee par migrateAgentRole doit les porter TOUTES. */
const APP_USER_COLUMNS = [
  'username',
  'role',
  'salt',
  'hash',
  'display_name',
  'active',
  'must_change_password',
  'created_at',
  'last_login_at',
  'password_changed_at',
  'session_epoch',
  'totp_secret',
  'totp_enabled_at',
  'totp_last_step',
];

/**
 * Role `agent` pour une base creee avant lui : le CHECK de `app_user` n'accepte que operator et admin et ne se modifie pas,
 * la table est donc recreee puis ses lignes recopiees. `app_session` et `recovery_code` la referencent avec ON DELETE CASCADE :
 * un DROP TABLE avec les cles etrangeres actives effacerait leurs lignes. Procedure officielle de SQLite : cles etrangeres
 * coupees (hors transaction, sinon sans effet), recreation en transaction, `foreign_key_check`, puis cles etrangeres
 * remises quoi qu'il arrive. Sans effet si c'est deja fait (bases neuves comprises). A appeler APRES migrate() : les
 * colonnes ajoutees apres la premiere version doivent exister pour etre recopiees.
 */
export function migrateAgentRole(db: DatabaseSync): void {
  const row = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'app_user'").get() as { sql: string } | undefined;
  if (!row || row.sql.includes("'agent'")) return;
  const columns = APP_USER_COLUMNS.join(', ');
  // Violations deja presentes avant nous (base ancienne, outil externe) : seules celles que NOUS causerions font echouer.
  const violations = () => db.prepare('PRAGMA foreign_key_check(app_session)').all().length + db.prepare('PRAGMA foreign_key_check(recovery_code)').all().length;
  db.exec('PRAGMA foreign_keys = OFF');
  try {
    db.exec('BEGIN IMMEDIATE');
    try {
      const before = violations();
      db.exec(`CREATE TABLE app_user_v2 (
        username TEXT PRIMARY KEY,
        role TEXT NOT NULL CHECK (role IN ('operator', 'admin', 'agent')),
        salt TEXT NOT NULL,
        hash TEXT NOT NULL,
        display_name TEXT,
        active INTEGER NOT NULL DEFAULT 1,
        must_change_password INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER,
        last_login_at INTEGER,
        password_changed_at INTEGER,
        session_epoch INTEGER NOT NULL DEFAULT 0,
        totp_secret TEXT,
        totp_enabled_at INTEGER,
        totp_last_step INTEGER
      );
      INSERT INTO app_user_v2 (${columns}) SELECT ${columns} FROM app_user;
      DROP TABLE app_user;
      ALTER TABLE app_user_v2 RENAME TO app_user;`);
      if (violations() > before) throw new Error("migration du role agent : cle etrangere rompue (app_session ou recovery_code)");
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  } finally {
    db.exec('PRAGMA foreign_keys = ON');
  }
}

function migrate(db: DatabaseSync): void {
  for (const { table, column, definition } of ADDED_COLUMNS) {
    const existing = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
    if (!existing.some((c) => c.name === column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }
}

export function openDb(path: string): DatabaseSync {
  // Attendre un verrou (sauvegarde, outil, serveur qui ecrit) plutot qu'echouer aussitot sur « database is locked ».
  const db = new DatabaseSync(path, { timeout: 5000 });
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
  db.exec(SCHEMA);
  // AVANT l'ajout des colonnes : la table recreee porte deja la colonne des zones, que migrate() trouvera donc en place.
  migrateRecipientChannels(db); // canaux WhatsApp et appel vocal acceptes pour les destinataires saisis dans l'interface
  migrate(db); // les donnees existantes sont conservees
  migrateAgentRole(db); // APRES migrate : role `agent` accepte par app_user (table recreee, sessions et codes de secours conserves)
  migrateFloors(db); // ancien plan unique -> premier etage ; equipements sans etage -> etage le plus bas
  migrateEvidence(db); // images d'incident : origine et empreinte scellee ; images en attente ; cles d'equipement
  migrateAccess(db); // controle d'acces : controleurs, portes, journal des passages (voir access.ts)
  migrateActuators(db); // commandes des equipements : tables nouvelles seulement (voir actuators.ts)
  return db;
}
