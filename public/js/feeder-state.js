/**
 * feeder-state.js — the offline side of the Feeder, without DOM or network, so it can be
 * tested on its own. The server snapshot is what the devices share; changes made on this
 * device wait in `pending` until the server has them.
 */

/** Record a change; a newer one for the same article and field replaces the older. */
export function queueChange(pending, id, field, value, at = Date.now(), seen = 0) {
  const key = `${id}:${field}`;
  // `seen` is the stamp of the state this device had before its first still-unsent change.
  return { ...pending, [key]: { id, field, value: !!value, at, seen: pending[key]?.seen ?? seen } };
}

/** The snapshot as this device should show it: server state plus what is still waiting. */
export function applyPending(snapshot, pending) {
  const changes = Object.values(pending);
  if (!changes.length) return snapshot;
  const byId = new Map();
  for (const c of changes) byId.set(c.id, { ...byId.get(c.id), [c.field]: c.value });
  return { ...snapshot, items: snapshot.items.map(i => (byId.has(i.id) ? { ...i, ...byId.get(i.id) } : i)) };
}

/**
 * Send what is waiting, then take the server state. `store` has get/set, `api` is apiFetch.
 * A change made while the request is in flight stays queued.
 */
export async function syncFeeder({ store, api, now = Date.now }) {
  const sent = (await store.get('pending')) || {};
  const list = Object.values(sent);
  if (list.length) {
    await api('/feeder/state', {
      method: 'POST',
      body: JSON.stringify({ changes: list.map(c => ({ id: c.id, field: c.field, value: c.value, ago: now() - c.at, seen: c.seen })) }),
    });
    const left = (await store.get('pending')) || {};
    for (const [key, c] of Object.entries(sent)) {
      if (left[key] && left[key].at === c.at && left[key].value === c.value) delete left[key];
    }
    await store.set('pending', left);
  }
  const snapshot = await api('/feeder/snapshot');
  await store.set('snapshot', snapshot);
  return applyPending(snapshot, (await store.get('pending')) || {});
}
