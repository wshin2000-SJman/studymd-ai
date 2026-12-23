// Packs one plugin folder into <id>-<version>.zip (manifest.json + web/**) and prints
// { id, version, file, size, sha256, entry } as JSON. `entry` is the catalog entry without `url`.
// CLI: node scripts/plugins/pack-plugin.mjs <pluginDir> <outDir>
// If the folder has package.json, `npm ci --ignore-scripts && npm run build` runs first (its build writes web/).
// No dependencies: the zip is written by hand (deflate from node:zlib).
import { execSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateRawSync } from 'node:zlib';

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** files: [{ name, data }] → zip bytes. Fixed timestamp so the same input gives the same zip. */
export function makeZip(files) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const { name, data } of files) {
    const nameBuf = Buffer.from(name, 'utf8');
    const packed = deflateRawSync(data);
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6); // UTF-8 names
    local.writeUInt16LE(8, 8); // deflate
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0x21, 12); // 1980-01-01
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(packed.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    locals.push(local, nameBuf, packed);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(8, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0x21, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(packed.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, nameBuf);
    offset += 30 + nameBuf.length + packed.length;
  }
  const centralBuf = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(centralBuf.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, centralBuf, end]);
}

function walk(dir) {
  return readdirSync(dir)
    .sort()
    .flatMap((n) => {
      const p = join(dir, n);
      return statSync(p).isDirectory() ? walk(p) : [p];
    });
}

export function packPlugin(pluginDir, outDir) {
  if (existsSync(join(pluginDir, 'package.json'))) {
    // npm's output goes to stderr: the workflow saves this script's stdout as JSON.
    execSync('npm ci --ignore-scripts && npm run build', { cwd: pluginDir, stdio: ['ignore', 2, 'inherit'] });
  }
  const manifest = JSON.parse(readFileSync(join(pluginDir, 'manifest.json'), 'utf8'));
  if (!/^[a-z0-9-]+$/.test(manifest.id ?? '')) throw new Error(`bad id ${manifest.id}`);
  const webDir = join(pluginDir, 'web');
  const files = [
    { name: 'manifest.json', data: readFileSync(join(pluginDir, 'manifest.json')) },
    ...walk(webDir).map((p) => ({ name: relative(pluginDir, p).split(sep).join('/'), data: readFileSync(p) })),
  ];
  const zip = makeZip(files);
  mkdirSync(outDir, { recursive: true });
  const file = `${manifest.id}-${manifest.version}.zip`;
  writeFileSync(join(outDir, file), zip);
  const sha256 = createHash('sha256').update(zip).digest('hex');
  return {
    id: manifest.id,
    version: manifest.version,
    file,
    size: zip.length,
    sha256,
    entry: {
      id: manifest.id,
      name: manifest.name,
      description: manifest.description ?? { ko: '', en: '' },
      version: manifest.version,
      min_app_version: manifest.min_app_version ?? '',
      size: zip.length,
      sha256,
    },
  };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const [pluginDir, outDir] = process.argv.slice(2);
  if (!pluginDir || !outDir) {
    console.error('usage: pack-plugin.mjs <pluginDir> <outDir>');
    process.exit(2);
  }
  console.log(JSON.stringify(packPlugin(pluginDir, outDir), null, 2));
}
