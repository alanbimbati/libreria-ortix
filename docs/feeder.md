# Feeder in Ortix Libreria (attività 108, pannello nel Launcher: 107)

## Com'è fatto
- Scheda **Feeder** nel menu di Libreria (`/feeder.html`).
- Il **server di Libreria** scarica i feed e tiene iscrizioni, gruppi, letti e salvati, per account
  (anche con la libreria condivisa). È quello che i dispositivi hanno in comune, come per scaffali e segnalibri.
- Ogni dispositivo tiene in IndexedDB l'ultima copia (fino a 1000 articoli più tutti i salvati) e le
  modifiche fatte senza rete, che partono al ritorno.
- Fra due modifiche allo stesso articolo vince la più recente; l'orologio sbagliato di un telefono non conta
  (si manda da quanto tempo è stata fatta, non l'ora).
- OPML: anteprima, scelta di gruppi e singoli, struttura e ordine del file. Ripetere l'importazione non
  duplica e non cambia niente di ciò che c'è già.

## Contenuti non fidati
- XML: niente `DOCTYPE` o entità nell'OPML, niente entità nei feed, limiti di dimensione e profondità.
- Articoli ridotti a **testo semplice**: niente HTML, script, immagini o tracciatori.
- Indirizzi: solo http/https; il server rifiuta se stesso e la rete di casa, anche dopo DNS e rinvii.
  Per feed in casa: `FEEDER_ALLOW_PRIVATE=1` nella configurazione del server.
- Gli indirizzi (che a volte contengono una chiave) non finiscono nei registri. Stanno in chiaro nel
  database e arrivano ai dispositivi dello stesso account.

## Limiti
- Sul telefono la lettura senza rete richiede che il server sia in **HTTPS** (come per i libri scaricati): con
  `http://` il service worker non parte e la pagina non si riapre.
- Il tasto Indietro di Android non torna dall'articolo all'elenco (l'app Libreria lo usa per scegliere il
  server): si usa il pulsante «Indietro» della pagina.
- Il server usa `dist/` se c'è: dopo una modifica a `public/` rifare `npm run build`.
- Scarica solo quando si apre il Feeder o si preme «Aggiorna»: non c'è un giro in sottofondo.
- Senza rete si leggono gli articoli presi all'ultima apertura; il testo è quello del feed, non la pagina intera.
- Niente immagini, podcast, ricerca, notifiche o esportazione OPML. Niente utente e password nell'indirizzo.
- Rimuovere o aggiungere un feed richiede la rete. Un gruppo vuoto non si può togliere.
- Uscendo dall'account la copia offline resta sul dispositivo, separata per utente (come i libri scaricati).
- Con un proxy di rete in mezzo (`HTTP_PROXY`) i download non lo usano.

## DA APPROVARE: sincronizzazione «tramite Ortix»
La richiesta dice «sincronizzazione tramite Ortix di iscrizioni, gruppi, letti e salvati». Due letture:

| | A. Account di Ortix Libreria (fatto) | B. Cartella sincronizzata da Ortix (Syncthing) |
|---|---|---|
| Come | Il server che c'è già | File di stato in una cartella, con il client `CentroOrtix` |
| Cambi | Solo tabelle e percorsi nuovi | Ponte Android fra pagina web e file, registrazione della firma di Libreria in Ortix, unione dei conflitti; il browser resta fuori |
| Senza server | No | Lo stato viaggia, ma i feed li scarica comunque il server |
| Segreti | Restano sul server e nei dispositivi dell'account | Gli indirizzi con chiave finiscono nei file condivisi |

**Proposta: A.** B si può aggiungere dopo senza rifare A (esporta e unisce lo stesso stato).

## DA APPROVARE: contratto dei dati per il pannello del Launcher
Il Launcher non ha il permesso di rete («Senza rete», deciso da Alan), quindi non può chiedere al server.

**Proposta:** un `ContentProvider` nell'app Libreria, in sola lettura, alimentato dall'app stessa.
- Riempimento: dopo ogni sincronizzazione la pagina passa all'app (ponte JavaScript) gruppi e al massimo
  50 articoli da leggere: `id`, `gruppo` (elenco di nomi), `feed`, `titolo`, `quando`. Niente indirizzi,
  testo o gettone di accesso. L'app li tiene in un file privato.
- Lettura: `content://dev.ortix.libreria.feeder/gruppi` e `/articoli`, con un numero di versione.
- Chi può leggere: solo `it.ortix.launcher`, controllando pacchetto **e** impronta SHA-256 del certificato
  (le due app hanno chiavi diverse, quindi un permesso «signature» non basta).
- Il ponte va esposto solo alla pagina del server configurato; all'uscita e al cambio server il file si svuota.
- I titoli sono quelli dell'ultima apertura di Libreria: il pannello lo deve dire.

Cambia l'architettura dell'app Android (oggi è solo una finestra web), perciò **non è realizzata**.
Esiste già solo l'apertura: azione `dev.ortix.libreria.action.FEEDER`, extra `folder` (JSON) e `item` (numero).
