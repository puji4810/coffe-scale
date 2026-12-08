// Brew/bean library on IndexedDB — quota is far larger than localStorage
// and survives cache clears, which matters because brew curves are the
// user's data, not app state.
//
//   beans { id, name, brand, process, variety, estate, dose, ratio,
//           roastDate, bagWeight, remainingG, brewer, grind, tempC, recipeId, note, created }
//   brews { id, beanId|null, date, durationS, dose, liquid, rating 0-5,
//           fav, note, brewer, grind, tempC, recipeId,
//           t[], w[], f[], breaks[], flowFit {version,windowS,f[]} }
// f[] is the original device flow; flowFit is derived from weight on reset.
// Older rows need no migration: the library fits their weight on demand.

const DB_NAME = 'coffee-scale', DB_VER = 1;
let dbp = null;

function open() {
    if (dbp) return dbp;
    dbp = new Promise((res, rej) => {
        const r = indexedDB.open(DB_NAME, DB_VER);
        r.onupgradeneeded = () => {
            const db = r.result;
            db.createObjectStore('beans', { keyPath: 'id', autoIncrement: true });
            db.createObjectStore('brews', { keyPath: 'id', autoIncrement: true });
        };
        r.onsuccess = () => res(r.result);
        r.onerror = () => rej(r.error);
    });
    return dbp;
}

function wrap(r) {
    return new Promise((res, rej) => {
        r.onsuccess = () => res(r.result);
        r.onerror = () => rej(r.error);
    });
}

async function store(name, mode, fn) {
    const db = await open();
    return new Promise((res, rej) => {
        const tx = db.transaction(name, mode);
        const out = fn(tx.objectStore(name));
        tx.oncomplete = () => res(out);
        tx.onerror = tx.onabort = () => rej(tx.error);
    });
}

export const beans = {
    list: () => store('beans', 'readonly', s => wrap(s.getAll())),
    add: b => store('beans', 'readwrite', s =>
        wrap(s.add({ brand: '', process: '', variety: '', estate: '',
                     note: '', dose: 0, created: Date.now(), ...b }))),
    update: b => store('beans', 'readwrite', s => wrap(s.put(b))),
    del: id => store('beans', 'readwrite', s => wrap(s.delete(id))),
};

export const brews = {
    list: () => store('brews', 'readonly', s => wrap(s.getAll())),
    add: b => store('brews', 'readwrite', s => wrap(s.add(b))),
    update: b => store('brews', 'readwrite', s => wrap(s.put(b))),
    del: id => store('brews', 'readwrite', s => wrap(s.delete(id))),
    clear: () => store('brews', 'readwrite', s => wrap(s.clear())),
};

export async function exportAll(extras = {}) {
    return {
        app: 'coffee-scale', version: 1, exported: new Date().toISOString(),
        beans: await beans.list(),
        brews: await brews.list(),
        ...extras,
    };
}

// Import merges by id: rows whose ids collide are overwritten, new rows
// are added. One transaction over both stores — atomic and far faster
// than a put-per-row on large backups.
export async function importAll(data) {
    const db = await open();
    const bs = data.beans || [], ws = data.brews || [];
    return new Promise((res, rej) => {
        const tx = db.transaction(['beans', 'brews'], 'readwrite');
        for (const b of bs) tx.objectStore('beans').put(b);
        for (const w of ws) tx.objectStore('brews').put(w);
        tx.oncomplete = () => res({ beans: bs.length, brews: ws.length });
        tx.onerror = tx.onabort = () => rej(tx.error);
    });
}
