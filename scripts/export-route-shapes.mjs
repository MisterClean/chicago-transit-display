// Optional GIS export. Neither GDAL nor zip is required by the application.
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

const output = resolve(process.argv[2] ?? '.cache/route-shapes');
const snapshot = JSON.parse(readFileSync('.cache/routes/transit-routes.geojson', 'utf8'));
mkdirSync(output, { recursive: true });
const cwd = mkdtempSync(resolve(output, 'export-'));
try {
  for (const agency of ['cta', 'metra', 'pace']) {
    const source = snapshot.sources.find(row => row.agency === agency);
    const features = snapshot.features.filter(row => row.properties.id.startsWith(agency + ':'));
    if (!source || !features.length) throw Error('Missing source or geometry for ' + agency);
    const notice = {
      cta: 'Data provided by Chicago Transit Authority. This app is not made or endorsed by CTA.',
      metra: 'Not sponsored or operated by Metra.',
      pace: 'Suburban bus geometry for noncommercial transit use. See the linked provider terms.',
    }[agency];
    const terms = {
      cta: 'https://www.transitchicago.com/developers/terms/',
      metra: 'https://metra.com/sites/default/files/assets/developers/gtfs_license_agreement.pdf',
      pace: 'https://www.pacebus.com/route-timetable-data-services',
    }[agency];
    for (const feature of features) {
      feature.properties.snapshot = snapshot.imported_at.slice(0, 10);
      feature.properties.notice = notice;
    }
    const name = agency + '-routes';
    writeFileSync(resolve(cwd, 'input.geojson'), JSON.stringify({ type: 'FeatureCollection', features }));
    writeFileSync(resolve(cwd, 'README.txt'), [
      notice, terms, '', 'Smoothed geographic centerlines for display, WGS 84 (EPSG 4326).',
      'One record per route, including trip variants and both directions. Not for navigation or service planning.',
      'Lines may be split at branches. The map applies additional rail spacing when building tiles.',
      'Snapshot ' + snapshot.imported_at, 'Source ' + source.url, 'GTFS archive SHA-256 ' + source.sha256, '',
    ].join('\n'));
    execFileSync('ogr2ogr', ['-f', 'ESRI Shapefile', name + '.shp', 'input.geojson',
      '-lco', 'ENCODING=UTF-8', '-lco', 'RESIZE=YES'], { cwd });
    const files = ['shp', 'shx', 'dbf', 'prj', 'cpg'].map(ext => name + '.' + ext);
    execFileSync('zip', ['-q', name + '.zip', ...files, 'README.txt'], { cwd });
    renameSync(resolve(cwd, name + '.zip'), resolve(output, name + '.zip'));
    console.log(name, features.length, 'routes');
  }
} finally {
  rmSync(cwd, { recursive: true, force: true });
}
