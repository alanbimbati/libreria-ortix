# Libreria 1.0.17: ritorno al Launcher e stato di Syncthing (contratto 2)

## Intento
Chi apre il Feeder da Ortix Launcher torna al Launcher con «indietro», sempre. La sezione di
sincronizzazione segue il contratto 2 di Ortix (stessi testi in tutte le app).

## Criteri di accettazione
1. Aperta con `ACTION_FEEDER` e senza elenco nativo pronto, sulla pagina `/feeder.html` «indietro»
   torna a chi ha chiamato: nessun avviso «Premi due volte indietro».
2. Senza server scelto, «indietro» nella scelta del server chiude e torna a chi ha chiamato
   (vale anche aprendo l'app dall'icona).
3. Aprendo l'app dall'icona, il resto di «indietro» resta come prima.
4. `CentroOrtix.kt` è la copia esatta del contratto 2 (somma verificata).
5. Sezione «Sincronizzazione»: titolo breve per codice, spiegazione di Ortix, dispositivi, conflitti
   con l'elenco copia–originale, avviso «non è una copia di sicurezza»; Ortix muto: testo del contratto
   e «Apri Ortix»; richiesta non riuscita: testo del contratto.
6. Lo stato si rilegge tornando nell'app e quando Ortix avvisa, senza ricaricare la pagina.
7. Nessuna chiamata a Ortix sul thread principale, nessun permesso nuovo, nessun codice di dispositivo
   salvato o scritto nel registro.
8. Funziona con il server già installato. L'unico testo che cambia solo con il server aggiornato è
   quello di «Ortix non installato».
9. Il menu ⋮ dell’elenco nativo mostra «Gestisci feed e cartella», mai la chiave `feeder.manage`
   (visto sul telefono di prova: testi della pagina rimasti vecchi in memoria).
10. Aggiornando dalla 1.0.16 restano accesso, iscrizioni, letti, salvati e cartella.

## Cartella predefinita in Ortix (regola di Alan, 30/12/2026)
Intento: notizie, fonti e articoli salvati stanno di default anche in `Ortix/Libreria`, condivisibile da Ortix.
I libri stanno sul server e non viaggiano con la cartella.

Criteri:
1. Cartella di Ortix già assegnata: l'app la usa senza chiedere.
2. Ortix presente, nessuna cartella scelta: l'app propone `Ortix/Libreria` una volta; la persona conferma in Ortix
   e il file del Feeder compare nella cartella senza altri passi.
3. «Non ora»: tutto come prima, nessuna altra finestra; resta «Scegli cartella».
4. Cartella già scelta altrove: non si tocca.
5. Niente si sposta né si cancella: la cartella riceve una copia in più; aggiornando dalla 1.0.16 restano
   accesso, iscrizioni, salvati.
6. Con la cartella assegnata il tasto è «Condividi» e apre la condivisione di Ortix.
7. Su un altro telefono, accettata la cartella e fatto l'accesso al proprio server, fonti e salvati compaiono.
   Senza un server Libreria non si vede nulla: l'app è un lettore del proprio server.
8. Nessun permesso nuovo.
