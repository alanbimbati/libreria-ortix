# Manutenzione di Ortix Libreria

Server Express (`server/`), interfaccia web (`public/`) e app Android che la mostra (`Android/`).

## Compilare e provare

- **Server:** Node 24. `npm ci && npm test && npm run build`. I test avviano un server vero su una porta locale libera, con dati finti in una cartella temporanea.
- **Avvio di prova:** `DATA_DIR=$(mktemp -d) HOST=127.0.0.1 JWT_SECRET=$(openssl rand -hex 64) npm start`. Mai puntare `DATA_DIR` alla libreria vera.
- **Immagine:** `docker build -t codexa:ortix .` (base `node:24-alpine`: ricostruirla con `--pull` aggiorna anche Node e Alpine).
- **Android:** JDK 21, SDK 36 (minimo 26), Gradle dal wrapper. `cd Android && JAVA_HOME=~/Android/jdk-21 ./gradlew assembleRelease`.
- **Chiave di firma Android:** `~/.android/libreria-ortix-release.jks`; password in `Android/keystore.properties`, fuori da git. Persa la chiave, niente più aggiornamenti.

## Dipendenze

- Versioni fissate in `package-lock.json`: installare sempre con `npm ci`. Per Android sono in `Android/app/build.gradle` e `Android/build.gradle`.
- Ciò che non passa da npm o Gradle è in `docs/componenti.json`. PDF.js è presente **due volte**, in `public/js/vendor/` e in npm (`pdfjs-dist`): vanno aggiornati insieme.
- `overrides` in `package.json` sostituisce `@napi-rs/canvas` con un segnaposto (`vendor-stubs/`): il server non disegna i PDF.

## Riportare le novità da Codexa

Upstream è `https://codeberg.org/thj/codexa.git`; nel clone attuale è il remoto `origin`, mentre il fork Ortix è `github`. Base di partenza: `327c6fb`. `git fetch origin && git merge origin/main`, poi `npm ci && npm test`. File solo Ortix: `server/utils/library.js`, `server/utils/untrusted.js`, `server/security.test.js`, `server/utils/epub.test.js` e tutto il Feeder (`server/routes/feeder.js`, `server/utils/feeder*.js`, `server/feeder*.test.js`, `server/durevole.test.js`, `public/js/durevole.js`, `Android/.../DurableStore.kt`, `server/db.js` (tabelle `feeder_*`), `Android/.../Feeder*.kt`, `Android/app/src/main/java/it/ortix/centro/CentroOrtix.kt` (copia da Ortix File), `public/feeder.html`, `public/js/feeder*.js`).

## Punti fragili

- **Feeder** (`docs/feeder.md`): i feed sono indirizzi scelti da fuori. Ogni download passa da `server/utils/feederFetch.js`, che rifiuta gli indirizzi interni; il testo degli articoli si mostra solo con `textContent`. Ciò che va nella cartella condivisa passa da `server/utils/feederShare.js` (filtro dei segreti). Le impronte dei certificati sono in `FeederProvider.kt` e `CentroOrtix.kt`: se cambia una chiave vanno aggiornate.

- **Chiusure forzate (app Android):** la WebView salva `localStorage` in ritardo. Segnalibri, note, posizioni e code da inviare, e i dettagli dei libri scaricati, hanno una copia sincrona nell'app (`public/js/durevole.js` + `DurableStore.kt`): deve restare il primo script di ogni pagina. Una nuova coda offline va chiamata con un nome che `durevole.js` riconosce. Le scritture IndexedDB usano `durability: 'strict'`.
- **Spegnimento brusco del telefono (app Android):** può lasciare un tratto di zeri nel registro LevelDB dove la WebView tiene le registrazioni del service worker (`app_webview/Default/Service Worker/Database/*.log`). La WebView riusa quel file e scrive dopo il buco, ma a ogni avvio LevelDB salta il resto del blocco: la registrazione non sopravvive più a un riavvio e l'app non si apre senza rete. `ServiceWorkerRepair.kt` controlla il registro prima che nasca la WebView e, se trova un record illeggibile, cancella `Database` e `ScriptCache`; al primo avvio con la rete il service worker si registra di nuovo e resta. Libri scaricati e pagine in cache stanno in `CacheStorage` e non si toccano. Una chiusura forzata dell'app (processo ucciso) non produce il guasto.
- **`trust proxy` = 1** (`server/index.js`): giusto solo con **un** proxy davanti che imposta `X-Forwarded-For`. Se la porta del server è raggiungibile direttamente, chiunque può falsificare l'indirizzo e aggirare il limite di tentativi all'accesso. Con un proxy sulla stessa macchina pubblicare `127.0.0.1:3000:3000`; con due proxy in fila serve 2.
- **File ricevuti da fuori:** estensioni delle copertine, limiti di dimensione e intestazione che blocca gli script stanno in `server/utils/untrusted.js`. Chi aggiunge un percorso che serve file altrui usi `UNTRUSTED_CSP`.
- **`/users/*` e `/syncs/*`** (KOReader) controllano le stesse password dell'accesso: devono restare dietro `kosyncLimiter`.
- **`JWT_SECRET`:** cambiarlo fa uscire tutti; se manca il server non parte.
- **Database:** `codexa.db` è in modalità WAL. Copiarlo con l'API di backup di SQLite, non con `cp` a server acceso.
