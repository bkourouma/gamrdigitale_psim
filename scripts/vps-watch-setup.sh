#!/bin/sh
# A lancer SUR LE VPS (sudo) : prepare l'arrivee du tunnel des montres. Voir docs/MONTRES.md § 6.
#  - compte `psimwatch` : sans shell, sans mot de passe, cle unique, ne peut QUE rediriger le port 9030 ;
#  - le reste de sshd (AllowTcpForwarding no, GatewayPorts no) n'est PAS modifie : seul ce compte est autorise ;
#  - pare-feu : 9030/tcp ouvert.
# Usage : sudo sh vps-watch-setup.sh "<contenu de secrets/watch-tunnel.pub>"
set -eu
PUB="${1:?cle publique manquante}"
case "$PUB" in "ssh-ed25519 "*) ;; *) echo "cle publique invalide" >&2; exit 1 ;; esac
id psimwatch >/dev/null 2>&1 || useradd --system --create-home --shell /usr/sbin/nologin psimwatch
install -d -m 700 -o psimwatch -g psimwatch /home/psimwatch/.ssh
printf '%s\n' "restrict,port-forwarding,permitlisten=\"0.0.0.0:9030\" $PUB" > /home/psimwatch/.ssh/authorized_keys
chown psimwatch:psimwatch /home/psimwatch/.ssh/authorized_keys
chmod 600 /home/psimwatch/.ssh/authorized_keys
CONF=/etc/ssh/sshd_config.d/50-psim-watch.conf
# Les fichiers sont lus par ordre alphabetique et la 1re valeur gagne : 50 passe avant 99-hardening.conf.
cat > "$CONF" <<'CONF'
Match User psimwatch
    AllowTcpForwarding remote
    GatewayPorts yes
    PermitTTY no
    X11Forwarding no
    PasswordAuthentication no
    ForceCommand /bin/false
CONF
sshd -t
systemctl reload ssh 2>/dev/null || systemctl reload sshd
ufw allow 9030/tcp comment 'montres PSIM'
echo "OK : tunnel pret. Retrait : userdel -r psimwatch; rm $CONF; ufw delete allow 9030/tcp; systemctl reload ssh"
