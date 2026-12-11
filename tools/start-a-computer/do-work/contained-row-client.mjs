// Ordinary row statements own short-lived connections. The separate canonical
// advisory-lock client is never shared with, or renewed by, this query adapter.
export async function connectRowClient(createClient, onError) {
  const client = createClient();
  if (onError) client.on('error', onError);
  try {
    await client.connect();
    return client;
  } catch (error) {
    try { await client.end(); } catch {}
    throw error;
  }
}

export function rowStatementQuery(openClient) {
  return async (statement, params) => {
    let client, connectionError;
    // pg rejects an active query itself. Its additional connection error event
    // must also have a listener, including before the first query and at close.
    const onError = error => { connectionError ??= error; };
    try {
      client = await openClient(onError);
      if (connectionError) throw connectionError;
      const answer = await client.query(statement, params);
      return { columns: answer.fields.map(field => field.name), rows: answer.rows, row_count: answer.rowCount };
    } finally {
      // Cleanup cannot retract an acknowledged statement, especially an UPDATE.
      // There is no retry here: an uncertain query outcome stays uncertain.
      try { await client?.end(); } catch {}
    }
  };
}
