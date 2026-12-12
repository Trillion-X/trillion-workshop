/** Put the native notice reader's current rows into the existing menu center. */
export function receiveDeviceNotices(center, send) {
  let known = new Set();
  return (rows) => {
    if (!Array.isArray(rows)) return;
    const next = new Set();
    for (const row of rows) {
      if (!row || typeof row.id !== 'string' || typeof row.title !== 'string') continue;
      const id = `device-notice:${row.id}`;
      const at = Date.parse(row.at);
      next.add(id);
      center.emit(row.title, {
        id, detail: row.body ?? '', kind: row.kind ?? undefined,
        at: Number.isFinite(at) ? at : undefined, read: row.read === true, toast: false, kept: true,
        actions: row.open ? [{ label: 'Open', press: true, onAction: () => send({ kind: 'open_device_notice', id: row.id }) }] : [],
        onRead: read => send({ kind: 'read_device_notice', id: row.id, read }),
      });
    }
    for (const id of known) if (!next.has(id)) center.forget(id);
    known = next;
  };
}
