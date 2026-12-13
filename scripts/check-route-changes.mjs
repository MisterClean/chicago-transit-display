// Only digests go to the CI cache. Ignore schedule dates, archive hashes and trip IDs.
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';

const file = '.cache/routes/fingerprints.json';
const previous = existsSync(file) ? new Map(JSON.parse(readFileSync(file, 'utf8'))) : undefined;
const { features, sources } = JSON.parse(readFileSync('.cache/routes/transit-routes.geojson', 'utf8'));
const dockerfile = readFileSync('Dockerfile', 'utf8').split(/\r?\n/);
for (const { agency, url } of sources) {
  if (!dockerfile.includes(`ADD ${url} /feeds/${agency}.zip`)) {
    throw Error(`Docker and the importer disagree on the ${agency} feed`);
  }
}
const current = new Map(features.map(feature => [
  feature.properties.id, createHash('sha256').update(JSON.stringify(feature)).digest('hex'),
]));
const changes = [];
if (previous) {
  for (const [id, hash] of current) {
    if (previous.get(id) !== hash) changes.push((previous.has(id) ? '~ ' : '+ ') + id);
  }
  for (const id of previous.keys()) if (!current.has(id)) changes.push('- ' + id);
}
const summary = previous
  ? changes.length + ' routes changed since the last check.'
  : 'Established a baseline for ' + current.size + ' routes.';
console.log((changes.length ? '::warning::' : '') + summary);
if (process.env.GITHUB_STEP_SUMMARY) {
  const details = changes.length ? '\n\nReview additions (+), changes (~) and removals (-) before rebuilding.\n\n'
    + changes.map(line => '    ' + line.replace(/[\r\n]/g, ' ')).join('\n') : '';
  appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary + details + '\n');
}
writeFileSync(file, JSON.stringify([...current]));
