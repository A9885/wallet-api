import { dbConfigFromEnv, FILE_BUSY_TIMEOUT_MS, initializeSchema, SchemaError, verifySchema } from '../src/db.ts';

// Creates the schema once (remote or file) and verifies it. Prints only generic messages: never the URL or token.
try {
  const config = dbConfigFromEnv(process.env);
  const local = config.url.startsWith('file:');
  const { createClient } = await (local ? import('@libsql/client') : import('@libsql/client/web'));
  const client = createClient(local
    ? { url: config.url, intMode: 'number', timeout: FILE_BUSY_TIMEOUT_MS }
    : { url: config.url, authToken: config.authToken, intMode: 'number' });
  try {
    await initializeSchema(client);
    await verifySchema(client);
  } finally {
    client.close();
  }
  console.log('Database schema is initialised and verified.');
} catch (error) {
  const reason = error instanceof SchemaError ? ` (${error.reason} schema)` : '';
  console.error(`Database initialisation failed${reason}. Check the database environment variables and that the database is empty or already initialised.`);
  process.exitCode = 1;
}
