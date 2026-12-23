// Pure helpers shared by the server and tests: remote path safety, device identity, ZIP create/parse, board specs.
'use strict';

const path = require('path').posix;
const zlib = require('zlib');

// MAC address prefixes (OUIs) registered to Raspberry Pi.
const PI_OUIS = new Set(['b8:27:eb','dc:a6:32','e4:5f:01','28:cd:c1','d8:3a:dd','2c:cf:67','3a:35:41','88:a2:9e','ba:fb:b3']);

// A MAC address in lower case with two-digit parts (a:b:... becomes 0a:0b:...).
function normalizeMac(mac = '') {
  const parts = mac.toLowerCase().split(':');
  return parts.length === 6 && parts.every(p => /^[0-9a-f]{1,2}$/.test(p))
    ? parts.map(p => p.padStart(2, '0')).join(':') : mac.toLowerCase();
}

// True for a Raspberry Pi MAC prefix or a raspberrypi* hostname.
function isPi(mac, name = '') {
  return PI_OUIS.has(normalizeMac(mac).slice(0, 8)) || name.toLowerCase().startsWith('raspberrypi');
}

// The name in a DNS message at offset, following compression pointers: { name, end }.
function dnsName(message, offset) {
  const labels = [];
  let end = 0;
  for (let hops = 0; hops < 64; hops++) {
    const length = message.readUInt8(offset);
    if (length >= 0xc0) {
      if (!end) end = offset + 2;
      offset = message.readUInt16BE(offset) & 0x3fff;
    } else if (length) {
      labels.push(message.toString('utf8', offset + 1, offset + 1 + length));
      offset += length + 1;
    } else return { name: labels.join('.'), end: end || offset + 1 };
  }
  throw new Error('bad DNS name');
}

// The .local name a device gives for its own address: one mDNS question sent straight to it (a Pi
// answers out of the box), asked three times in 1.2 s. '' without an answer.
function mdnsName(ip, port = 5353) {
  const question = [...ip.split('.').reverse(), 'in-addr', 'arpa'].map(l => String.fromCharCode(l.length) + l).join('') + '\0\0\x0c\0\x01';
  const query = Buffer.from('\0\x07\0\0\0\x01\0\0\0\0\0\0' + question, 'latin1');
  return new Promise(resolve => {
    const socket = require('dgram').createSocket('udp4');
    let left = 3, timer = null;
    const finish = name => { if (left < 0) return; left = -1; clearTimeout(timer); socket.close(); resolve(name); };
    const ask = () => {
      if (left-- <= 0) { left = 0; finish(''); return; }
      socket.send(query, port, ip, () => {});
      timer = setTimeout(ask, 400);
    };
    socket.on('error', () => finish(''));
    socket.on('message', (message, from) => {
      if (from.address !== ip) return;
      try {
        let at = 12;
        for (let n = message.readUInt16BE(4); n > 0; n--) at = dnsName(message, at).end + 4;
        for (let n = message.readUInt16BE(6); n > 0; n--) {
          at = dnsName(message, at).end;
          if (message.readUInt16BE(at) === 12) { finish(dnsName(message, at + 10).name); return; }
          at += 10 + message.readUInt16BE(at + 8);
        }
      } catch { /* Not a readable answer: keep waiting. */ }
    });
    ask();
  });
}

// A path relative to $HOME, refusing empty parts, '.', '..' and NUL.
function safeRelative(value) {
  if (typeof value !== 'string' || value.includes('\0')) throw new Error('Invalid path');
  const clean = value.replace(/^\/+/, '');
  if (!clean || clean === '.') return '';
  if (clean.split('/').some(p => !p || p === '.' || p === '..')) throw new Error('Invalid path');
  return clean;
}

// The absolute remote path of a $HOME-relative path; throws if it would leave $HOME.
function remotePath(home, value) {
  const rel = safeRelative(value);
  const root = path.resolve('/', home);
  const target = path.resolve(root, rel);
  if (target !== root && !target.startsWith(root + '/')) throw new Error('Path escapes home directory');
  return target;
}

// The key a device is saved under: its MAC, or its IP when there is none.
function deviceKey(host, mac) {
  return normalizeMac(mac || '') || host;
}

// A MAC answering for several IPs (mesh node or range extender proxy ARP) is not a device identity,
// so it is dropped and those devices are keyed by IP.
function uniqueMacs(arp, shared = new Set()) {
  const ips = new Map();
  for (const [ip, mac] of Object.entries(arp)) ips.set(mac, (ips.get(mac) || 0) + 1);
  for (const [mac, count] of ips) if (count > 1) shared.add(mac);
  const out = {};
  for (const [ip, mac] of Object.entries(arp)) if (!shared.has(mac)) out[ip] = mac;
  return out;
}

// The folder summary's limits: at most this many entries are read, for at most this many seconds.
const SUMMARY_MAX_ENTRIES = 1000;
const SUMMARY_SECONDS = 5;

// A string as one single-quoted shell word.
function shellQuote(value) {
  return "'" + String(value).replace(/'/g, "'\\''") + "'";
}

// The command that lists everything inside a folder, all levels, one line per entry:
// type (f, d, l, ...), size, mtime and the path inside the folder, tab separated. Dot files
// and dot folders are skipped unless shown. It stops after SUMMARY_SECONDS or
// SUMMARY_MAX_ENTRIES entries, and its last line is "@rc <find's exit code>" when it ran to the end.
function folderSummaryCommand(abs, showHidden = false) {
  const find = `find . -mindepth 1 ${showHidden ? '' : "-name '.*' -prune -o "}-printf '%y\\t%s\\t%T@\\t%P\\n'`;
  return `cd ${shellQuote(abs)} && { timeout ${SUMMARY_SECONDS} ${find} 2>/dev/null; echo "@rc $?"; } | head -n ${SUMMARY_MAX_ENTRIES + 1}`;
}

// The totals the folder view's cards show, from folderSummaryCommand()'s output: files and
// folders, total size, the largest file, the newest file and the file types (by extension).
// partial is 'limit' or 'time' when the listing stopped early, and the result is null when
// the device's find gave nothing usable (no GNU find -printf).
function parseFolderSummary(stdout) {
  const lines = String(stdout).split('\n').filter(Boolean);
  const last = lines[lines.length - 1] || '';
  const rc = /^@rc (\d+)$/.exec(last);
  if (rc) lines.pop();
  const out = { files: 0, folders: 0, size: 0, largest: null, newest: null, types: {}, typeBytes: {}, partial: null };
  let parsed = 0;
  for (const line of lines.slice(0, SUMMARY_MAX_ENTRIES)) {
    const [type, size, mtime, ...rest] = line.split('\t');
    const rel = rest.join('\t');
    if (!type || !rel) continue;
    parsed++;
    if (type === 'd') { out.folders++; continue; }
    if (type !== 'f') continue;
    const n = Number(size) || 0, t = Math.floor(Number(mtime) || 0);
    out.files++;
    out.size += n;
    if (!out.largest || n > out.largest.size) out.largest = { path: rel, size: n };
    if (t && (!out.newest || t > out.newest.mtime)) out.newest = { path: rel, mtime: t };
    const name = rel.split('/').pop();
    const ext = (/\.([^./]+)$/.exec(name) || [])[1];
    const key = ext ? '.' + ext.toLowerCase() : 'no extension';
    out.types[key] = (out.types[key] || 0) + 1;
    out.typeBytes[key] = (out.typeBytes[key] || 0) + n;
  }
  if (!rc) out.partial = 'limit';
  else if (rc[1] === '124') out.partial = 'time';
  if (!parsed && rc && rc[1] !== '0') return null;
  return out;
}

// A version without a leading 'v'.
function cleanVersion(v) {
  return String(v || '').replace(/^v(?=\d)/i, '');
}

// Splits a model name into the device pill text and the rest ("Rev 1.1", "with ..."); tidies ESP32 names.
function modelParts(model, fallback) {
  if (!model) return { pill: fallback, suffix: '' };
  const m = String(model).match(/^(.*?)(\s+(?:Rev|with)\b.*)$/i);
  let pill = m ? m[1].trim() : String(model).trim();
  let suffix = m ? m[2].trim() : '';
  if (/\bESP32/i.test(pill) || /\bESP32/i.test(model)) {
    pill = pill.replace(/^Generic\s+/i, '').replace(/\s+module$/i, '').trim();
    pill = pill.replace(/^ESP32-?([A-Z]\d+)$/i, (_, variant) => `ESP32-${variant.toUpperCase()}`);
    pill = pill.replace(/^esp32$/i, 'ESP32');
    if (/^with\s+ESP32(?:[A-Z0-9_-]+)?$/i.test(suffix)) {
      suffix = '';
    }
  }
  return { pill, suffix };
}

// The CRC-32 checksum a ZIP entry stores.
function crc32(buf) {
  let crc = 0xFFFFFFFF;
  for (let i = 0; i < buf.length; i++) {
    crc ^= buf[i];
    for (let j = 0; j < 8; j++) crc = (crc >>> 1) ^ (crc & 1 ? 0xEDB88320 : 0);
  }
  return (crc ^ 0xFFFFFFFF) >>> 0;
}

// A standard uncompressed (Store) ZIP of [{ path, content, mtime }].
function createZipBuffer(entries) {
  const parts = [];
  const centralRecords = [];
  let offset = 0;
  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.path, 'utf8');
    const dataBuf = Buffer.isBuffer(entry.content)
      ? entry.content
      : typeof entry.content === 'string'
      ? Buffer.from(entry.content, 'utf8')
      : Buffer.alloc(0);
    const crc = crc32(dataBuf);
    const size = dataBuf.length;
    let dt = entry.mtime ? new Date(entry.mtime * 1000) : new Date();
    if (!Number.isFinite(dt.getTime()) || dt.getFullYear() < 1980) dt = new Date();
    const dosTime = ((dt.getHours() & 0x1f) << 11) | ((dt.getMinutes() & 0x3f) << 5) | ((dt.getSeconds() >> 1) & 0x1f);
    const dosDate = (((dt.getFullYear() - 1980) & 0x7f) << 9) | (((dt.getMonth() + 1) & 0x0f) << 5) | (dt.getDate() & 0x1f);

    const lhdr = Buffer.alloc(30);
    lhdr.writeUInt32LE(0x04034b50, 0);
    lhdr.writeUInt16LE(20, 4);
    lhdr.writeUInt16LE(0, 6);
    lhdr.writeUInt16LE(0, 8);
    lhdr.writeUInt16LE(dosTime, 10);
    lhdr.writeUInt16LE(dosDate, 12);
    lhdr.writeUInt32LE(crc, 14);
    lhdr.writeUInt32LE(size, 18);
    lhdr.writeUInt32LE(size, 22);
    lhdr.writeUInt16LE(nameBuf.length, 26);
    lhdr.writeUInt16LE(0, 28);
    parts.push(lhdr, nameBuf, dataBuf);

    const chdr = Buffer.alloc(46);
    chdr.writeUInt32LE(0x02014b50, 0);
    chdr.writeUInt16LE(20, 4);
    chdr.writeUInt16LE(20, 6);
    chdr.writeUInt16LE(0, 8);
    chdr.writeUInt16LE(0, 10);
    chdr.writeUInt16LE(dosTime, 12);
    chdr.writeUInt16LE(dosDate, 14);
    chdr.writeUInt32LE(crc, 16);
    chdr.writeUInt32LE(size, 20);
    chdr.writeUInt32LE(size, 24);
    chdr.writeUInt16LE(nameBuf.length, 28);
    chdr.writeUInt16LE(0, 30);
    chdr.writeUInt16LE(0, 32);
    chdr.writeUInt16LE(0, 34);
    chdr.writeUInt16LE(0, 36);
    chdr.writeUInt32LE(0x81a40000, 38);
    chdr.writeUInt32LE(offset, 42);
    centralRecords.push(chdr, nameBuf);

    offset += 30 + nameBuf.length + size;
  }

  const centralOffset = offset;
  let centralSize = 0;
  for (const buf of centralRecords) {
    centralSize += buf.length;
    parts.push(buf);
  }

  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralSize, 12);
  eocd.writeUInt32LE(centralOffset, 16);
  eocd.writeUInt16LE(0, 20);
  parts.push(eocd);

  return Buffer.concat(parts);
}

// Parse Store and Deflate ZIP entries for restore, with strict safety limits.
// Every entry path must already be a clean relative path (see safeRelative).
function parseZipBuffer(buf, { maxFiles = 4096, maxTotal = 256 * 1024 * 1024 } = {}) {
  let eocd = -1;
  const floor = Math.max(0, buf.length - 65557);
  for (let i = buf.length - 22; i >= floor; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('Invalid ZIP: end record not found');
  const count = buf.readUInt16LE(eocd + 10);
  let at = buf.readUInt32LE(eocd + 16);
  if (count > maxFiles) throw new Error(`ZIP contains too many files (maximum ${maxFiles})`);
  const entries = [];
  const names = new Set();
  let total = 0;
  for (let i = 0; i < count; i++) {
    if (at + 46 > buf.length || buf.readUInt32LE(at) !== 0x02014b50) throw new Error('Invalid ZIP central directory');
    const flags = buf.readUInt16LE(at + 8);
    const method = buf.readUInt16LE(at + 10);
    const expectedCrc = buf.readUInt32LE(at + 16);
    const compressedSize = buf.readUInt32LE(at + 20);
    const size = buf.readUInt32LE(at + 24);
    const nameLen = buf.readUInt16LE(at + 28);
    const extraLen = buf.readUInt16LE(at + 30);
    const commentLen = buf.readUInt16LE(at + 32);
    const localAt = buf.readUInt32LE(at + 42);
    const rawName = buf.subarray(at + 46, at + 46 + nameLen).toString('utf8');
    at += 46 + nameLen + extraLen + commentLen;
    if (rawName.endsWith('/')) continue;
    if (flags & 1) throw new Error('Encrypted ZIP files are not supported');
    if (method !== 0 && method !== 8) throw new Error('Unsupported ZIP compression method: ' + method);
    if (method === 0 && compressedSize !== size) throw new Error('Invalid stored ZIP entry');
    if (size > maxTotal - total) throw new Error(`ZIP contents exceed ${Math.round(maxTotal / 1048576)} MiB`);
    let file;
    try { file = safeRelative(rawName); } catch { file = ''; }
    if (!file || file !== rawName || names.has(file)) throw new Error('Invalid ZIP path: ' + rawName);
    if (localAt + 30 > buf.length || buf.readUInt32LE(localAt) !== 0x04034b50) throw new Error('Invalid ZIP entry: ' + file);
    const dataAt = localAt + 30 + buf.readUInt16LE(localAt + 26) + buf.readUInt16LE(localAt + 28);
    if (dataAt + compressedSize > buf.length) throw new Error('Truncated ZIP entry: ' + file);
    const compressed = buf.subarray(dataAt, dataAt + compressedSize);
    let content;
    if (method === 0) {
      content = compressed;
    } else {
      try { content = zlib.inflateRawSync(compressed, { maxOutputLength: size + 1 }); }
      catch { throw new Error('Could not decompress ZIP entry: ' + file); }
      if (content.length !== size) throw new Error('ZIP size mismatch: ' + file);
    }
    if (crc32(content) !== expectedCrc) throw new Error('ZIP checksum failed: ' + file);
    total += size;
    names.add(file);
    entries.push({ path: file, content });
  }
  if (!entries.length) throw new Error('ZIP contains no files');
  return entries;
}

// True when this host is a Raspberry Pi (Linux with a Raspberry Pi device-tree model).
function isRaspberryPi(platform = process.platform, model = null) {
  if (platform !== 'linux') return false;
  if (model === null) {
    try { model = require('fs').readFileSync('/proc/device-tree/model', 'utf8'); }
    catch { return false; }
  }
  return /raspberry pi/i.test(String(model));
}

// True for an environment value of 1, true or yes.
function envEnabled(val) {
  return ['1', 'true', 'yes'].includes(String(val || '').toLowerCase());
}

// Which MCP transports run: --mcp turns one on or off; with none given a Raspberry Pi gets HTTP.
function selectMcpTransports(options) {
  if (options.noMcp) return { stdio: false, http: false };
  const stdio = options.cliStdio;
  const http = options.cliHttp || (options.raspberryPiHost && !options.cliStdio);
  return { stdio, http };
}

// A browser opens on start unless --no-open was given or the host is a Raspberry Pi.
function shouldOpenBrowser(disabled, raspberryPiHost) {
  return !disabled && !raspberryPiHost;
}

// The buffer as UTF-8 text, or null when it looks binary.
function asText(buf) {
  if (buf.includes(0)) return null;
  const text = buf.toString('utf8');
  if (text.includes('\uFFFD')) return null;
  if (/[\x01-\x08\x0e-\x1f]/.test(text)) return null;
  return text;
}

// File content from an MCP call as a Buffer, from UTF-8 or checked base64.
function decodeMcpContent(content, encoding) {
  if (encoding === 'utf8') return Buffer.from(content, 'utf8');
  if (content.length % 4 || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(content)) {
    throw new Error('content is not valid base64');
  }
  return Buffer.from(content, 'base64');
}

// A measured RAM size ("415MB RAM", what Linux reports after the GPU's share) as the board's
// nominal size: the next of 256MB, 512MB, 1GB, 2GB... Anything else is returned as it is.
function nominalRam(value) {
  const match = /^\s*(\d+(?:\.\d+)?)\s*(MB|GB)\b/i.exec(String(value || ''));
  if (!match) return value || null;
  const mb = Number(match[1]) * (/GB/i.test(match[2]) ? 1024 : 1);
  if (!(mb > 0)) return value;
  let size = 256;
  while (size < mb) size *= 2;
  return (size >= 1024 ? size / 1024 + 'GB' : size + 'MB') + ' RAM';
}

// A model without its revision, for telling whether two scans saw the same kind of board.
function modelFamily(model) {
  return String(model || '').replace(/\bRev\s+[0-9a-z.]+/i, '').replace(/\s+/g, ' ').trim().toLowerCase();
}

// Fill RAM, flash, revision, chip, and clock for display, using the board family's typical values where unknown.
function hardwareSpecs(d) {
  if (!d) return { ram: null, flash: null, revision: null, package: null, frequency: null };
  const model = String(d.model || '');
  const type = d.type || (d.model && /ESP32/i.test(d.model) ? 'ESP32' : d.model && /Pico/i.test(d.model) ? 'Pico' : 'Pi');
  let ram = d.ram || null;
  let flash = d.flash || d.sd || null;
  let revision = d.revision || null;
  let pkg = d.package || null;
  let frequency = d.frequency || null;

  if (!revision) {
    const revMatch = model.match(/\bRev\s+([0-9a-z.]+)/i);
    if (revMatch) revision = 'Rev ' + revMatch[1];
  }

  if (type === 'Pico' || /Pico/i.test(model)) {
    const isPico2 = /RP2350|Pico\s*2/i.test(model);
    if (!ram) ram = isPico2 ? '520KB RAM' : '264KB RAM';
    if (!flash) flash = isPico2 ? '4MB Flash' : '2MB Flash';
    if (!frequency) frequency = isPico2 ? '150MHz' : '133MHz';
    if (!pkg) pkg = isPico2 ? 'RP2350' : 'RP2040';
  } else if (type === 'ESP32' || /ESP32/i.test(model)) {
    if (/ESP32-?S3/i.test(model)) {
      if (!ram) ram = '512KB RAM';
      if (!flash) flash = '8MB Flash';
      if (!frequency) frequency = '240MHz';
      if (!pkg) pkg = 'Xtensa LX7';
    } else if (/ESP32-?C3/i.test(model)) {
      if (!ram) ram = '400KB RAM';
      if (!flash) flash = '4MB Flash';
      if (!frequency) frequency = '160MHz';
      if (!pkg) pkg = 'RISC-V';
    } else if (/ESP32-?C6/i.test(model)) {
      if (!ram) ram = '512KB RAM';
      if (!flash) flash = '4MB Flash';
      if (!frequency) frequency = '160MHz';
      if (!pkg) pkg = 'RISC-V';
    } else if (/ESP32-?S2/i.test(model)) {
      if (!ram) ram = '320KB RAM';
      if (!flash) flash = '4MB Flash';
      if (!frequency) frequency = '240MHz';
      if (!pkg) pkg = 'Xtensa LX7';
    } else {
      if (!ram) ram = '520KB RAM';
      if (!flash) flash = '4MB Flash';
      if (!frequency) frequency = '240MHz';
      if (!pkg) pkg = 'Xtensa LX6';
    }
  } else if (type === 'Pi' || d.pi) {
    // Models read "Pi 3 B Plus Rev 1.3", "Pi A Plus Rev 1.1", "Pi Zero 2 W Rev 1.0" ("Raspberry" and
    // "Model" are removed); a first-generation board has no number: "Pi A ...", "Pi B ...".
    const first = /\bPi\s*(1\s*)?(Model\s*)?[AB]\b/i.test(model);
    const plus = /(\+|\bPlus\b)/i.test(model);
    if (!ram) {
      if (/Zero/i.test(model)) ram = '512MB RAM';
      else if (/\b3\s*A/i.test(model)) ram = '512MB RAM';
      else if (/\b[23]\s*B/i.test(model)) ram = '1GB RAM';
      else if (first) ram = /\bPi\s*(1\s*)?(Model\s*)?A\b/i.test(model) ? '256MB RAM' : '512MB RAM';
    }
    if (!frequency) {
      if (/Pi\s*5/i.test(model)) frequency = '2.4GHz';
      else if (/Pi\s*4/i.test(model)) frequency = '1.5GHz';
      else if (/\b3\s*[AB]/i.test(model)) frequency = plus ? '1.4GHz' : '1.2GHz';
      else if (/\b2\s*B/i.test(model)) frequency = '900MHz';
      else if (/Zero/i.test(model)) frequency = '1.0GHz';
      else if (first) frequency = '700MHz';
    }
  }

  if (ram && !/RAM/i.test(String(ram))) ram = String(ram).trim() + ' RAM';
  // A Pico W also has a Raspberry Pi MAC address (d.pi), so the model decides.
  const sd = (type === 'Pi' || d.pi) && !/Pico|ESP32/i.test(model);
  if (flash && !/Flash|SD/i.test(String(flash))) flash = String(flash).trim() + (sd ? ' SD' : ' Flash');
  if (frequency && !/Hz$/i.test(String(frequency))) frequency = String(frequency).trim() + 'MHz';

  return { ram, flash, revision, package: pkg, frequency };
}

module.exports = {
  PI_OUIS,
  normalizeMac,
  isPi,
  mdnsName,
  safeRelative,
  remotePath,
  deviceKey,
  uniqueMacs,
  cleanVersion,
  SUMMARY_MAX_ENTRIES,
  shellQuote,
  folderSummaryCommand,
  parseFolderSummary,
  modelParts,
  hardwareSpecs,
  nominalRam,
  modelFamily,
  crc32,
  createZipBuffer,
  parseZipBuffer,
  isRaspberryPi,
  envEnabled,
  selectMcpTransports,
  shouldOpenBrowser,
  asText,
  decodeMcpContent
};
