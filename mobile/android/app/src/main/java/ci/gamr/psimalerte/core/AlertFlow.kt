package ci.gamr.psimalerte.core

/** Ce qui était en cours quand les alarmes ont été demandées : la réponse ne dit rien de ce qui a suivi. */
class PollStart(val pending: List<PendingAck>, val confirmed: Set<String>)

/**
 * Enchaînement des événements (sondage, push, « J'ai vu », réponses) entre la sonnerie, la file d'acquittement et ce
 * que dit l'écran. Sans réseau ni stockage. Non protégé contre les accès concurrents : l'appelant synchronise.
 */
class AlertFlow(
    val ring: RingState = RingState(),
    val acks: AckQueue = AckQueue(),
    lastAck: AckReport? = null,
) {
    /** Sort du dernier « J'ai vu » ; null avant le premier, ou s'il a été abandonné. */
    var lastAck: AckReport? = lastAck
        private set

    // Alarmes ouvertes sans sonnerie du dernier sondage réussi (jamais enregistrées).
    private var openSilent: List<Alarm> = emptyList()

    /** Ce qu'on montre sans faire sonner : les critiques d'abord, puis les plus anciennes. */
    fun watching(): List<Alarm> {
        val ringing = ring.ringing().mapNotNullTo(HashSet<String>()) { it.incidentId }
        return openSilent.filter { it.id !in ringing }
    }

    fun acknowledge(keys: Collection<String>, now: Long) {
        // Lu avant de retirer les éléments : « J'ai vu » ne peut pas précéder l'alerte montrée, même si l'heure du
        // serveur est estimée avec un peu de retard (le PSIM refuserait la confirmation).
        val shownAt = keys.mapNotNull { ring.alertedAt(it) }.maxOrNull() ?: 0L
        val ids = ring.acknowledge(keys, now)
        if (ids.isEmpty()) return
        acks.add(ids, maxOf(ring.serverNow(now), shownAt))
        lastAck = AckReport(AckChannel.PENDING, now)
    }

    fun push(message: PushMessage, now: Long): PushEffect {
        val effect = ring.onPush(message, now)
        val id = effect.incidentId
        // L'incident sonne de nouveau : un « J'ai vu » en attente ne doit pas acquitter cette nouvelle alerte.
        if (effect.rings && id != null && acks.drop(id)) forget()
        return effect
    }

    /** À appeler avant de demander les alarmes. */
    fun beginPoll(): PollStart = PollStart(acks.pending(), ring.confirmedIds())

    /** Applique un sondage réussi ; [localNow] est l'heure du téléphone au milieu de la requête. */
    fun poll(start: PollStart, snapshot: AlarmsSnapshot, localNow: Long) {
        val serverTime = snapshot.serverTime?.takeIf { it > 0 } ?: ring.serverNow(localNow)
        for (id in acks.reconcile(start.pending, snapshot.alarms, serverTime)) ring.unmute(id)
        // Une entrée déjà relayée ne tait plus une réouverture : elle n'est pas comptée comme en attente.
        ring.onPoll(snapshot, localNow, acks.untransmittedIds(), start.confirmed)
        acks.dropRinging(ring.ringing().filter { it.handledBy == null }.mapNotNull { it.incidentId })
        forget()
        openSilent = snapshot.alarms
            .filter { it.isOpen && !it.ring }
            .sortedWith(compareBy<Alarm>({ it.severity != "critical" }, { it.openedAt ?: Long.MAX_VALUE }, { it.id }))
    }

    /**
     * Applique la réponse du PSIM à l'envoi direct de [ack] ([status] : code HTTP, ou null sans réponse). Vrai s'il y a
     * quelque chose à enregistrer.
     */
    fun directReply(ack: PendingAck, status: Int?, now: Long): Boolean {
        if (AckPolicy.answeredError(status)) return acks.fail(ack, ring.serverNow(now))
        if (!acks.apply(ack, AckPolicy.decide(status))) return false
        val accepted = status != null && status in 200..299
        // Alarme close (404) : si un sondage la montre quand même à sonner, elle doit sonner, comme après un succès.
        if (accepted || status == 404) ring.confirm(ack.incidentId)
        // Refus : l'incident n'est plus tu, le prochain sondage qui le donne à sonner le fait sonner.
        if (status == 409) ring.unmute(ack.incidentId)
        if (ack.relayedAt == null) {
            if (AckPolicy.received(status)) sent(AckChannel.PSIM, now) else forget()
        } else if (accepted) {
            // Déjà transmis par Internet : un « déjà acquitté » ne change pas ce qui est affiché.
            sent(AckChannel.PSIM, now)
        }
        return true
    }

    /** Applique la réponse du relais ; [depositedAt] : heure serveur de l'envoi. Vrai si la file a changé. */
    fun relayReply(ack: PendingAck, decision: RelayDecision, depositedAt: Long, now: Long): Boolean {
        val changed = when (decision) {
            RelayDecision.QUEUED -> acks.markRelayed(ack, depositedAt)
            RelayDecision.GIVE_UP -> acks.refuseRelay(ack)
            RelayDecision.RETRY -> false
        }
        if (changed && decision == RelayDecision.QUEUED) sent(AckChannel.INTERNET, now)
        return changed
    }

    /** Abandonne ce qui est trop vieux. Vrai si la file a changé. */
    fun expire(now: Long): Boolean = acks.expire(ring.serverNow(now))

    private fun sent(channel: AckChannel, now: Long) {
        lastAck = AckReport.sent(lastAck, channel, acks.untransmittedCount, now)
    }

    private fun forget() {
        lastAck = AckReport.dropped(lastAck, acks.untransmittedCount)
    }
}
