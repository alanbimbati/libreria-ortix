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
- Articoli ridotti a **testo semplice**: niente HTML o script. Delle immagini si tengono solo gli
  indirizzi (al massimo 8 per articolo, senza i tracciatori da un pixel): le scarica il server quando
  un dispositivo le mostra, con le regole sugli indirizzi dei feed, fino a 4 MB, solo JPEG, PNG, GIF
  e WebP. I dispositivi non contattano mai i siti dei feed e tengono copie ridotte entro 40 MB.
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
- Niente podcast, ricerca, notifiche o esportazione OPML. Niente utente e password nell'indirizzo.
- Rimuovere o aggiungere un feed richiede la rete. Un gruppo vuoto non si può togliere.
- Uscendo dall'account la copia offline resta sul dispositivo, separata per utente (come i libri scaricati).
- Con un proxy di rete in mezzo (`HTTP_PROXY`) i download non lo usano.

- La copia offline e le modifiche in attesa si scrivono su disco subito (`durability: 'strict'`): senza, una
  chiusura forzata dell'app poteva lasciare il database a metà, e la WebView lo cancellava per intero.

## Provato su emulatore (Android 15, APK release firmati, dati inventati)
Aggiornamento sopra Libreria 1.0.13 e Launcher 0.4.0 con login, server, libro scaricato e preferiti
conservati; cartella scelta dal selettore di sistema, con importazione del file di un altro dispositivo;
lettura dal Launcher; rifiuto di app con altra firma (anche col nome del Launcher) e di `adb shell`; finta
Libreria ignorata dal Launcher; apertura dell'articolo toccato, anche a Libreria chiusa e senza rete;
elenco cancellato all'uscita. **Non provati:** la cartella data da Ortix File (serve il suo APK firmato
per x86_64), Syncthing vero fra due telefoni, un telefono reale.

## Scambio tramite la cartella di Ortix
Solo nell'app Android: nella pagina Feeder, sezione **Ortix** → «Scegli cartella». Se Ortix File riconosce
Libreria (APK firmato) dà la sua cartella `Libreria`; altrimenti si apre la scelta di sistema (le build di
prova passano di qui). La scelta è per account e il login web resta com'è.

- Ogni installazione scrive **solo il suo** file `ortix-feeder-<numero a caso>.json` e legge tutti gli
  `ortix-feeder-*.json`, copie di conflitto di Syncthing comprese. File a metà, rovinati, di altro formato o
  troppo grandi si saltano.
- L'unione la fa il server di Libreria (`server/utils/feederShare.js`): per ogni iscrizione e per letto e
  salvato di ogni articolo vince il cambio più recente; a parità vince «sì» (e la rimozione). Rileggere non
  cambia niente e il file si riscrive solo se il contenuto cambia.
- Le rimozioni restano segnate (`feeder_removed`): un file vecchio di un altro dispositivo non fa tornare un
  feed tolto; aggiungerlo di nuovo sì.
- Un file contiene gruppi, iscrizioni (indirizzo, titolo), articoli letti o salvati (al massimo 5000, circa
  1,9 MB) e il testo dei soli salvati. **Niente** utenti, password, gettoni, chiavi o indirizzo del server.
- I feed con indirizzo «privato» (utente e password, parametri come `token` o `key`, pezzi lunghi a caso)
  restano fuori, coi loro articoli: la pagina dice quanti sono. Il filtro è prudente ma non può riconoscere
  ogni segreto.
- Lo scambio avviene quando la pagina raggiunge il **suo** server (l'unione sta lì). Senza rete si legge la
  copia in IndexedDB e le modifiche partono dopo. Dal browser del computer non c'è accesso alla cartella: si
  vede ciò che ha il proprio server.
- Le date vengono dall'orologio del server che ha registrato il cambio. Un cambio fatto **dopo aver visto**
  quello altrui vince anche se l'altro orologio è avanti; fra cambi fatti separati, con orologi sbagliati,
  può vincere il meno recente.

## Elenco per Ortix Launcher
Nella sezione **Ortix**: «Mostra nel Launcher» (spento all'inizio) e i gruppi da mostrare.

- L'app tiene in un file privato i gruppi scelti e fino a 50 articoli da leggere o salvati: identificatore,
  titolo, gruppo, stato, data, nome del sito, prime 200 lettere e un'immagine ridotta (al massimo 50
  articoli e 100 KB l'una). Niente indirizzi o testo completo. Prima i non letti e i salvati, poi gli
  ultimi già letti.
- `content://dev.ortix.libreria.feeder/v1/gruppi` e `/v1/articoli`, sola lettura; l'extra `attivo` del
  cursore dice se l'elenco è acceso.
- Risponde solo a `it.ortix.launcher` firmato con il suo certificato (le build di prova anche a
  `it.ortix.launcher.debug` firmato come loro). Il Launcher a sua volta accetta solo la Libreria firmata.
- Uscendo dall'account o cambiando server l'elenco si cancella. I titoli sono quelli dell'ultima apertura
  del Feeder.
- Il ponte `window.OrtixFeeder` esiste solo per le pagine del server configurato (serve una WebView che
  supporti `WEB_MESSAGE_LISTENER`).

Apertura dal Launcher: azione `dev.ortix.libreria.action.FEEDER`, extra `folder` (JSON) e `item` (numero).
