# Feeder istantaneo, preferiti in cartella, stato di Syncthing (108, versione 1.0.16)

Intento e criteri di accettazione, scritti il 29/12/2026 prima del codice.

## Intento
Alan ha provato la 1.0.15 sul telefono: «L'apertura non è istantanea come su Feeder e i preferiti
devono essere sincronizzati».

- L'elenco già salvato deve comparire subito, dalla copia sul telefono, senza aspettare rete,
  aggiornamento dei feed o caricamento delle pagine di Libreria. L'aggiornamento parte dopo.
- Preferiti (articoli salvati) ed elenco dei feed stanno in file della cartella Ortix/Libreria,
  così Syncthing li porta fra telefono e PC.
- La Libreria mostra lo stato di Syncthing come le altre app Ortix (modulo CentroOrtix).

## Criteri di accettazione
1. Tempi misurati sullo stesso emulatore per 1.0.15, 1.0.16 e l'app Feeder originale (F-Droid), a
   freddo (processo terminato) e a caldo, dall'avvio al primo elenco visibile; per il Launcher,
   dallo scorrimento al pannello.
2. Con la rete spenta, con il server irraggiungibile e con un server lento, l'elenco salvato compare
   negli stessi tempi.
3. La copia sul telefono non dipende dal service worker (vale anche con un server in `http://`).
4. Un articolo salvato senza rete finisce nel file della cartella senza aspettare il server.
5. I file si scrivono con file temporaneo e rinomina, sono leggibili, e due dispositivi che salvano
   articoli diversi li ritrovano tutti, anche con copie di conflitto di Syncthing.
6. Senza Ortix installato l'app funziona e spiega come attivare la condivisione.
7. Aggiornando dalla 1.0.15 restano accesso, libri, iscrizioni, letti, salvati e cartella scelta.
8. Nessuna modifica al server sul Raspberry né al Launcher.

## Come è fatto (deciso dopo le misure)
La 1.0.15 a freddo mostrava l'elenco dopo circa 3,8 s: il solo avvio di WebView e pagina superava
il tempo di Feeder. Per questo elenco e articolo sono disegnati dall'app (`FeederScreen`) da una
copia sul telefono (`FeederLocal`, fuori dai backup), che la pagina aggiorna dopo ogni
sincronizzazione (messaggi `keep`, `keepImage`, `changes`). La pagina web sta sotto: aggiorna i
feed, parla col server, scrive la cartella e gestisce feed, importazione e Launcher (menu ⋮).

| Emulatore Android 15, mediana | 1.0.15 | 1.0.16 | Feeder 2.26.0 |
|---|---|---|---|
| A freddo, elenco visibile | 3,8 s | 1,5 s | 1,7 s |
| A freddo senza rete | — | circa 1,5 s | — |
| A caldo | 0,2 s | 0,2 s | 0,2 s |
| «Feeder» dal menu della Libreria | 1,4 s | subito | — |
| Launcher: scorrimento, pannello | 0,5 s | 0,5 s (invariato) | — |
| Launcher: tocco su un articolo, Libreria chiusa | non misurato | 1,1 s | — |

## Che cosa va nella cartella
Sì: iscrizioni, gruppi, rimozioni; articoli salvati (con il testo) e stato letto/non letto.
No: articoli né letti né salvati, immagini, feed con indirizzo privato, account e password.
Resta solo sul telefono anche la scelta dei gruppi per il Launcher.

## Limiti
- L'elenco nativo e la scrittura dei segni senza server arrivano solo con **il server aggiornato**
  (la pagina è servita da lì). Con il server vecchio l'app si comporta come la 1.0.15.
- La prima apertura dopo l'aggiornamento passa ancora dalla pagina: la copia si crea lì.
- Con un server in `http://` e senza rete si legge e si segna, ma i segni raggiungono la cartella
  solo quando la pagina si ricarica.
- La copia tiene gli ultimi 200 articoli e i salvati (massimo 400), con la prima immagine dei 60
  più recenti; le altre immagini di un articolo arrivano quando lo si apre.
- Lo stato di Syncthing con Ortix installato non è provato su dispositivo (Ortix è solo arm64).
