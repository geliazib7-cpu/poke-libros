(() => {
  'use strict';

  const $ = (s) => document.querySelector(s);
  const IMG_RE = /\.(jpe?g|png|webp|gif|avif|bmp)$/i;
  const MIME = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif', avif: 'image/avif', bmp: 'image/bmp' };
  const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

  /* ---------------- Almacenamiento local (IndexedDB) ---------------- */
  let dbPromise = null;
  function db() {
    if (!dbPromise) {
      dbPromise = new Promise((resolve, reject) => {
        const r = indexedDB.open('lector-cbz', 2);
        r.onupgradeneeded = () => {
          const d = r.result;
          if (!d.objectStoreNames.contains('meta')) d.createObjectStore('meta', { keyPath: 'id' });
          if (!d.objectStoreNames.contains('blobs')) d.createObjectStore('blobs');
          if (!d.objectStoreNames.contains('folders')) d.createObjectStore('folders', { keyPath: 'id' });
        };
        r.onsuccess = () => resolve(r.result);
        r.onerror = () => reject(r.error);
      });
    }
    return dbPromise;
  }
  const wrap = (req) => new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  const txDone = (tx) => new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });

  async function getAllMeta() {
    const d = await db();
    const list = await wrap(d.transaction('meta').objectStore('meta').getAll());
    return list.sort((a, b) => collator.compare(a.name, b.name));
  }
  async function getAllFolders() {
    const d = await db();
    const list = await wrap(d.transaction('folders').objectStore('folders').getAll());
    return list.sort((a, b) => collator.compare(a.name, b.name));
  }
  async function getFolderRec(id) {
    const d = await db();
    return wrap(d.transaction('folders').objectStore('folders').get(id));
  }
  async function getMetaRec(id) {
    const d = await db();
    return wrap(d.transaction('meta').objectStore('meta').get(id));
  }
  async function putFolder(folder) {
    const d = await db();
    const tx = d.transaction('folders', 'readwrite');
    tx.objectStore('folders').put(folder);
    return txDone(tx);
  }
  async function putMeta(meta) {
    const d = await db();
    const tx = d.transaction('meta', 'readwrite');
    tx.objectStore('meta').put(meta);
    return txDone(tx);
  }
  async function getBlob(id) {
    const d = await db();
    if (window.desktop) {
      // Libro "enlazado": se lee directo del disco, sin copia
      const meta = await wrap(d.transaction('meta').objectStore('meta').get(id));
      if (meta && meta.path) {
        try {
          const buf = await window.desktop.readFile(meta.path);
          return new Blob([buf], { type: 'application/zip' });
        } catch (e) { console.error(e); return null; }
      }
    }
    return wrap(d.transaction('blobs').objectStore('blobs').get(id));
  }
  async function saveBook(meta, blob) {
    const d = await db();
    const tx = d.transaction(['meta', 'blobs'], 'readwrite');
    tx.objectStore('meta').put(meta);
    if (meta.path || !blob) tx.objectStore('blobs').delete(meta.id);
    else tx.objectStore('blobs').put(blob, meta.id);
    return txDone(tx);
  }
  async function deleteBooks(ids) {
    const d = await db();
    const tx = d.transaction(['meta', 'blobs'], 'readwrite');
    ids.forEach((id) => { tx.objectStore('meta').delete(id); tx.objectStore('blobs').delete(id); });
    return txDone(tx);
  }
  async function deleteFolderRec(id) {
    const d = await db();
    const tx = d.transaction('folders', 'readwrite');
    tx.objectStore('folders').delete(id);
    return txDone(tx);
  }
  async function deleteFolder(folderId, bookIds) {
    await deleteBooks(bookIds);
    await deleteFolderRec(folderId);
  }
  // Quita solo el archivo del dispositivo; el capítulo queda "en la nube"
  async function removeFromDevice(book) {
    const d = await db();
    const tx = d.transaction(['meta', 'blobs'], 'readwrite');
    tx.objectStore('blobs').delete(book.id);
    const m = Object.assign({}, book, { remoteOnly: true });
    delete m.path;
    tx.objectStore('meta').put(m);
    return txDone(tx);
  }

  /* ---------------- Progreso y ajustes (solo este dispositivo, se sincronizan aparte) ---------------- */
  function readJSON(key, fallback) {
    try { return JSON.parse(localStorage.getItem(key)) || fallback; } catch (e) { return fallback; }
  }
  function writeJSON(key, value) {
    try { localStorage.setItem(key, JSON.stringify(value)); } catch (e) { /* sin espacio o bloqueado */ }
  }
  const progress = readJSON('lcbz-progress', {});     // { idLibro: página }
  const ptime = readJSON('lcbz-ptime', {});           // { idLibro: momento del último cambio }
  const lastRead = readJSON('lcbz-last', {});         // { idCarpeta: idLibro }
  const lastT = readJSON('lcbz-lastt', {});           // { idCarpeta: momento }
  const settings = Object.assign(
    { rtl: false, fit: 'width', mode: 'page', theme: 'dark', bright: 100, awake: true, ruler: 'band' },
    readJSON('lcbz-settings', {})
  );
  const persistProgress = () => { writeJSON('lcbz-progress', progress); writeJSON('lcbz-ptime', ptime); };
  const persistLast = () => { writeJSON('lcbz-last', lastRead); writeJSON('lcbz-lastt', lastT); };
  const saveProgress = (id, page) => {
    progress[id] = page;
    ptime[id] = Date.now();
    persistProgress();
    scheduleSync(2000);
  };
  // Último capítulo leído en cada carpeta (para el botón Reanudar)
  const setLastRead = (folderId, bookId) => {
    lastRead[folderId] = bookId;
    lastT[folderId] = Date.now();
    persistLast();
  };
  const forgetProgress = (ids) => {
    ids.forEach((id) => { delete progress[id]; delete ptime[id]; });
    persistProgress();
  };
  const saveSettings = () => writeJSON('lcbz-settings', settings);

  /* ---------------- Utilidades ---------------- */
  let toastTimer = null;
  function toast(msg, ms = 2200) {
    const el = $('#toast');
    el.textContent = msg;
    el.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { el.hidden = true; }, ms);
  }
  function setStatus(msg) {
    const el = $('#status');
    el.textContent = msg || '';
    el.hidden = !msg;
  }
  const prettyName = (n) => n.replace(/\.pdf$/i, '');
  // Nombre que se muestra: el que el usuario le puso o, si no, el del archivo
  const displayName = (b) => b.title || prettyName(b.name);

  // Claves iguales en todos los dispositivos: salen del nombre (base64 seguro para la base de datos)
  const b64 = (s) => btoa(unescape(encodeURIComponent(s))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  const fKey = (name) => `f_${b64(name.trim().toLowerCase())}`;
  const cKey = (fileName) => `c_${b64(fileName)}`;
  const chapKey = (b) => b.key || cKey(b.name);

  // PDF: cada página es una "entrada"; se dibuja en un canvas y se entrega como imagen
  if (window.pdfjsLib) window.pdfjsLib.GlobalWorkerOptions.workerSrc = 'pdf.worker.min.js';
  async function loadDoc(input) {
    const data = input instanceof Blob ? new Uint8Array(await input.arrayBuffer()) : new Uint8Array(input);
    const pdf = await window.pdfjsLib.getDocument({ data }).promise;
    const entries = [];
    for (let n = 1; n <= pdf.numPages; n++) entries.push({ pdf, n, name: `p${n}` });
    return { pdf, entries };
  }
  function listImages(zip) {
    return Object.values(zip.files)
      .filter((f) => !f.dir && IMG_RE.test(f.name) && !/(^|\/)__MACOSX\//.test(f.name) && !/(^|\/)\._/.test(f.name))
      .sort((a, b) => collator.compare(a.name, b.name));
  }
  async function entryBlob(entry, maxW) {
    const page = await entry.pdf.getPage(entry.n);
    const base = page.getViewport({ scale: 1 });
    const target = maxW || Math.min(2000, Math.max(1300, Math.round((window.innerWidth || 1200) * (window.devicePixelRatio || 1) * 1.1)));
    const viewport = page.getViewport({ scale: target / base.width });
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(viewport.width);
    canvas.height = Math.round(viewport.height);
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    await page.render({ canvasContext: ctx, viewport }).promise;
    page.cleanup();
    return new Promise((resolve, reject) => canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('sin imagen'))), 'image/jpeg', 0.92));
  }
  async function coverOf(entry) { return makeCover(await entryBlob(entry, 600)); }
  async function makeCover(blob, w = 260, quality = 0.8) {
    const url = URL.createObjectURL(blob);
    try {
      const img = await new Promise((resolve, reject) => {
        const i = new Image();
        i.onload = () => resolve(i);
        i.onerror = reject;
        i.src = url;
      });
      if (!img.naturalWidth) return null;
      const h = Math.round((img.naturalHeight * w) / img.naturalWidth);
      const c = document.createElement('canvas');
      c.width = w; c.height = h;
      c.getContext('2d').drawImage(img, 0, 0, w, h);
      return await new Promise((resolve) => c.toBlob(resolve, 'image/jpeg', quality));
    } catch (e) {
      return null;
    } finally {
      URL.revokeObjectURL(url);
    }
  }
  const blobToDataURL = (blob) => new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(r.result);
    r.onerror = () => reject(r.error);
    r.readAsDataURL(blob);
  });

  /* ---------------- Estado de la biblioteca ---------------- */
  let folders = [];
  let allBooks = [];
  const view = { folderId: null };
  let folderPushed = false;
  let coverUrls = [];

  const currentFolder = () => folders.find((f) => f.id === view.folderId) || null;
  const booksIn = (folderId) => allBooks.filter((b) => b.folderId === folderId);

  // Pasa todo lo de una carpeta a otra (también sirve para renombrar, porque el id sale del nombre)
  async function moveFolder(oldId, newId, patch) {
    const old = await getFolderRec(oldId);
    if (!old) return;
    const target = await getFolderRec(newId);
    const metas = await getAllMeta();
    const moving = metas.filter((m) => m.folderId === oldId);
    const inTarget = metas.filter((m) => m.folderId === newId);
    if (!target) await putFolder(Object.assign({}, old, patch || {}, { id: newId }));
    for (const m of moving) {
      const dup = inTarget.find((x) => x.name === m.name);
      if (!dup) { await putMeta(Object.assign({}, m, { folderId: newId })); continue; }
      // El mismo capítulo estaba en las dos carpetas: nos quedamos con el que tiene archivo
      let keep = dup;
      let drop = m;
      if (dup.remoteOnly && !m.remoteOnly) {
        const blob = await getBlob(m.id);
        await deleteBooks([dup.id]);
        await saveBook(Object.assign({}, m, { folderId: newId }), blob);
        keep = m; drop = dup;
      } else {
        await deleteBooks([m.id]);
      }
      if (progress[drop.id] !== undefined && (ptime[drop.id] || 0) >= (ptime[keep.id] || 0)) {
        progress[keep.id] = progress[drop.id];
        ptime[keep.id] = ptime[drop.id] || 0;
      }
      delete progress[drop.id];
      delete ptime[drop.id];
      if (lastRead[oldId] === drop.id) lastRead[oldId] = keep.id;
    }
    await deleteFolderRec(oldId);
    if (lastRead[oldId] !== undefined) {
      if (lastRead[newId] === undefined) { lastRead[newId] = lastRead[oldId]; lastT[newId] = lastT[oldId] || 0; }
      delete lastRead[oldId];
      delete lastT[oldId];
    }
    persistProgress();
    persistLast();
  }

  async function touchFolder(id) {
    const f = await getFolderRec(id);
    if (f) await putFolder(Object.assign({}, f, { upd: Date.now() }));
  }

  // Los capítulos importados con la versión anterior (sin carpeta) se agrupan en una carpeta
  async function migrateLoose() {
    const metas = await getAllMeta();
    const loose = metas.filter((m) => !m.folderId);
    if (!loose.length) return;
    const id = fKey('Sin carpeta');
    if (!(await getFolderRec(id))) await putFolder({ id, name: 'Sin carpeta', created: Date.now(), upd: Date.now() });
    for (const m of loose) await putMeta(Object.assign({}, m, { folderId: id }));
  }

  // Versiones anteriores usaban ids al azar: ahora salen del nombre para que coincidan entre dispositivos
  async function migrateIds() {
    for (const f of await getAllFolders()) {
      const want = fKey(f.name);
      if (f.id !== want) await moveFolder(f.id, want, { name: f.name });
    }
    const now = Date.now();
    for (const m of await getAllMeta()) {
      const n = Object.assign({}, m);
      let changed = false;
      if (!n.key) { n.key = cKey(n.name); changed = true; }
      if (!n.upd) { n.upd = n.added || now; changed = true; }
      if (n.cover && !n.covT) { n.covT = n.added || now; changed = true; }
      if (changed) await putMeta(n);
    }
    for (const f of await getAllFolders()) {
      if (!f.upd) await putFolder(Object.assign({}, f, { upd: f.created || now }));
    }
  }

  /* ---------------- Importar ---------------- */
  let pendingPlaceholder = null; // capítulo de la nube que el usuario tocó para importar

  function importPlaceholder(book) {
    pendingPlaceholder = book;
    toast(`Elige el archivo «${book.name}»`, 3500);
    $('#file-input').click();
  }

  async function importFiles(files) {
    const folderId = view.folderId;
    if (!folderId) { toast('Primero abre una carpeta'); return; }
    const list = Array.from(files);
    const wanted = pendingPlaceholder;
    pendingPlaceholder = null;
    const known = booksIn(folderId);
    let ok = 0;
    let mismatch = false;
    for (let n = 0; n < list.length; n++) {
      const file = list[n];
      const label = `(${n + 1}/${list.length}) ${file.name}`;
      if (!/\.pdf$/i.test(file.name)) {
        toast(`"${file.name}" no es un PDF.`, 3000);
        continue;
      }
      try {
        const existing = known.find((b) => b.name === file.name);
        if (existing && !existing.remoteOnly) { setStatus(`Ya estaba en esta carpeta: ${file.name}`); continue; }
        setStatus(`Importando ${label}…`);
        const { pdf, entries: pages } = await loadDoc(file);
        if (!pages.length) { toast(`"${file.name}" no tiene páginas.`, 3000); continue; }
        const now = Date.now();
        let filePath = '';
        if (window.desktop) { try { filePath = window.desktop.pathForFile(file) || ''; } catch (e) { filePath = ''; } }
        let meta;
        if (existing) {
          // Era un capítulo de la nube: se llena con el archivo, conserva su avance y su nombre
          meta = Object.assign({}, existing, { remoteOnly: false, pages: pages.length, size: file.size });
          if (!existing.cover) {
            const cover = await coverOf(pages[0]);
            if (cover) { meta.cover = cover; meta.covT = now; }
          }
        } else {
          const cover = await coverOf(pages[0]);
          meta = {
            id: `${folderId}|${file.name}`, folderId, name: file.name, key: cKey(file.name),
            pages: pages.length, cover, size: file.size, added: now, upd: now, covT: cover ? now : 0,
          };
          if (wanted && wanted.name !== file.name) mismatch = true;
        }
        if (filePath) meta.path = filePath;
        await saveBook(meta, file);
        known.push(meta);
        ok++;
      } catch (e) {
        console.error(e);
        toast(`No se pudo importar "${file.name}".`, 3500);
      }
    }
    setStatus('');
    if (ok) {
      await touchFolder(folderId);
      toast(mismatch ? `Ese archivo no se llama «${wanted.name}»; se agregó como libro nuevo.` : (ok === 1 ? 'Libro importado' : `${ok} libros importados`), mismatch ? 4000 : 2200);
      scheduleSync(300);
    }
    await renderLibrary();
    if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
  }

  /* ---------------- Carpetas ---------------- */
  // Escritorio: lee una carpeta del disco (cada subcarpeta = una saga, cada PDF = un libro) sin copiar nada
  let scanning = false;
  async function scanRoot(root, silent) {
    if (!window.desktop || scanning) return;
    scanning = true;
    try {
      if (!silent) setStatus('Buscando libros en la carpeta…');
      const groups = await window.desktop.scanRoot(root);
      let added = 0;
      for (const g of groups) {
        const fid = fKey(g.name);
        const known = allBooks.filter((b) => b.folderId === fid);
        const fresh = g.files.filter((f) => {
          const ex = known.find((b) => b.name === f.name);
          return !ex || ex.remoteOnly;
        });
        // Libros ya enlazados: actualizar la ruta si cambió
        for (const f of g.files) {
          const ex = known.find((b) => b.name === f.name);
          if (ex && !ex.remoteOnly && ex.path && ex.path !== f.path) {
            await putMeta(Object.assign({}, ex, { path: f.path }));
          }
        }
        if (!fresh.length) continue;
        if (!folders.some((x) => x.id === fid)) {
          const now = Date.now();
          await putFolder({ id: fid, name: g.name, created: now, upd: now });
          folders.push({ id: fid, name: g.name });
        }
        for (let n = 0; n < fresh.length; n++) {
          const f = fresh[n];
          setStatus(`Leyendo «${g.name}» (${n + 1}/${fresh.length}): ${f.name}`);
          try {
            const buf = await window.desktop.readFile(f.path);
            const { pdf, entries: pages } = await loadDoc(buf);
            if (!pages.length) continue;
            const ex = known.find((b) => b.name === f.name);
            const now = Date.now();
            let cover = ex && ex.cover;
            if (!cover) cover = await coverOf(pages[0]);
            const meta = Object.assign(ex ? Object.assign({}, ex) : {
              id: `${fid}|${f.name}`, folderId: fid, name: f.name, key: cKey(f.name), added: now, upd: now,
            }, { remoteOnly: false, pages: pages.length, size: f.size, path: f.path, cover, covT: cover ? now : 0 });
            await saveBook(meta, null);
            added++;
          } catch (e) { console.error(e); }
        }
        await touchFolder(fid);
      }
      setStatus('');
      if (added) { scheduleSync(300); await renderLibrary(); if (!silent) toast(`${added} libro(s) agregados`); }
      else if (!silent) { await renderLibrary(); toast('No hay capítulos nuevos'); }
    } catch (e) {
      console.error(e);
      setStatus('');
      if (!silent) toast('No se pudo leer la carpeta', 3000);
    } finally { scanning = false; }
  }

  async function createFolder() {
    const raw = prompt('Nombre de la saga o colección (será una carpeta):');
    if (raw === null) return;
    const name = raw.trim();
    if (!name) { toast('Escribe un nombre'); return; }
    if (folders.some((f) => f.name.toLowerCase() === name.toLowerCase())) { toast('Ya existe una carpeta con ese nombre', 3000); return; }
    const now = Date.now();
    await putFolder({ id: fKey(name), name, created: now, upd: now });
    scheduleSync(300);
    await renderLibrary();
    toast(`Carpeta "${name}" creada`);
  }

  async function renameFolder() {
    const f = currentFolder();
    if (!f) return;
    const raw = prompt('Nuevo nombre de la carpeta:', f.name);
    if (raw === null) return;
    const name = raw.trim();
    if (!name || name === f.name) return;
    if (folders.some((o) => o.id !== f.id && o.name.toLowerCase() === name.toLowerCase())) { toast('Ya existe una carpeta con ese nombre', 3000); return; }
    const newId = fKey(name);
    const now = Date.now();
    if (newId === f.id) {
      await putFolder(Object.assign({}, f, { name, upd: now }));
    } else {
      await cloudDeleteFolder(f.id, booksIn(f.id)); // la carpeta con el nombre viejo desaparece de la nube
      await moveFolder(f.id, newId, { nam
