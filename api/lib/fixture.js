// Preview and CI cannot accidentally consume the production application quota.
function fixture(endpoint, body) {
  const selection = /where (?:id|game_id) = \(?([\d,]+)/.exec(body);
  const ids = selection ? selection[1].split(',').map(Number) : [1];
  if (endpoint === 'game_time_to_beats') return ids.map(game_id => ({ game_id, normally: 3600 }));
  return ids.map(id => ({ id, name: 'Preview ' + id, screenshots: [] }));
}

function simulate() {
  // CI can also be present in a production build. Deployment context wins.
  if (process.env.VERCEL_ENV === 'production') return false;
  return process.env.VERCEL_ENV === 'preview' || process.env.CI === 'true';
}

module.exports = { simulate, fixture };
