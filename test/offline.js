// Contract tests opt into the transport with fixture credentials and no network.
process.env.CATALOG_LIVE = '1';
for (const name of ['API_SECRET', 'VERCEL', 'IGDB_CLIENT_ID', 'IGDB_CLIENT_SECRET',
  'CATALOG_L2', 'CATALOG_METRICS', 'IGDB_COORDINATION', 'UPSTASH_REDIS_REST_TOKEN', 'UPSTASH_REDIS_REST_URL']) {
  delete process.env[name];
}
global.fetch = async () => { throw new Error('Unexpected network request'); };
