/**
 * Minimal deterministic ZIP writer (deflate) and reader, so packaging and
 * package checks need no external `zip` binary and behave identically on
 * Windows, macOS and the CI runner.
 *
 * Timestamps are pinned to the DOS epoch (1980-01-01) so repackaging the same
 * inputs produces a byte-identical archive - a release asset can be rebuilt and
 * compared rather than trusted.
 */

import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";

const CRC_TABLE = (() => {
    const table = new Uint32Array(256);
    for (let i = 0; i < 256; i += 1) {
        let c = i;
        for (let k = 0; k < 8; k += 1) {
            c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1;
        }
        table[i] = c >>> 0;
    }
    return table;
})();

function crc32(buffer) {
    let crc = 0xFFFFFFFF;
    for (let i = 0; i < buffer.length; i += 1) {
        crc = CRC_TABLE[(crc ^ buffer[i]) & 0xFF] ^ (crc >>> 8);
    }
    return (crc ^ 0xFFFFFFFF) >>> 0;
}

const DOS_DATE = 0x0021; // 1980-01-01
const DOS_TIME = 0x0000;

/**
 * @param {Array<{name: string, data: Buffer}>} files archive-relative paths (forward slashes)
 * @returns {Buffer}
 */
export function createZip(files) {
    const locals = [];
    const centrals = [];
    let offset = 0;

    for (const file of files) {
        const nameBuffer = Buffer.from(file.name, "utf-8");
        const compressed = zlib.deflateRawSync(file.data, { level: 9 });
        const crc = crc32(file.data);

        const local = Buffer.alloc(30);
        local.writeUInt32LE(0x04034B50, 0);
        local.writeUInt16LE(20, 4);
        local.writeUInt16LE(0, 6);
        local.writeUInt16LE(8, 8);
        local.writeUInt16LE(DOS_TIME, 10);
        local.writeUInt16LE(DOS_DATE, 12);
        local.writeUInt32LE(crc, 14);
        local.writeUInt32LE(compressed.length, 18);
        local.writeUInt32LE(file.data.length, 22);
        local.writeUInt16LE(nameBuffer.length, 26);
        local.writeUInt16LE(0, 28);
        locals.push(local, nameBuffer, compressed);

        const central = Buffer.alloc(46);
        central.writeUInt32LE(0x02014B50, 0);
        central.writeUInt16LE(20, 4);
        central.writeUInt16LE(20, 6);
        central.writeUInt16LE(0, 8);
        central.writeUInt16LE(8, 10);
        central.writeUInt16LE(DOS_TIME, 12);
        central.writeUInt16LE(DOS_DATE, 14);
        central.writeUInt32LE(crc, 16);
        central.writeUInt32LE(compressed.length, 20);
        central.writeUInt32LE(file.data.length, 24);
        central.writeUInt16LE(nameBuffer.length, 28);
        central.writeUInt16LE(0, 30);
        central.writeUInt16LE(0, 32);
        central.writeUInt16LE(0, 34);
        central.writeUInt16LE(0, 36);
        central.writeUInt32LE(0, 38);
        central.writeUInt32LE(offset, 42);
        centrals.push(central, nameBuffer);

        offset += local.length + nameBuffer.length + compressed.length;
    }

    const centralBuffer = Buffer.concat(centrals);
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054B50, 0);
    end.writeUInt16LE(0, 4);
    end.writeUInt16LE(0, 6);
    end.writeUInt16LE(files.length, 8);
    end.writeUInt16LE(files.length, 10);
    end.writeUInt32LE(centralBuffer.length, 12);
    end.writeUInt32LE(offset, 16);
    end.writeUInt16LE(0, 20);

    return Buffer.concat([...locals, centralBuffer, end]);
}

/** Collect a directory tree as sorted archive entries (sorted = deterministic). */
export function collectFiles(rootDir, prefix = "") {
    const entries = [];
    for (const dirent of fs.readdirSync(rootDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
        const full = path.join(rootDir, dirent.name);
        const name = prefix ? `${prefix}/${dirent.name}` : dirent.name;
        if (dirent.isDirectory()) {
            entries.push(...collectFiles(full, name));
        } else if (dirent.isFile()) {
            entries.push({ name, data: fs.readFileSync(full) });
        }
    }
    return entries;
}

/**
 * Read every file in an archive into memory: Map<entry name, bytes>.
 *
 * Only what a plugin package needs: stored or deflated entries, no ZIP64, no
 * encryption. Directory entries are skipped. Names are returned as written, so
 * a caller that writes them to disk must check them first (isSafeRelativeEntry).
 */
export function readZip(buffer, { maxTotalBytes = 512 * 1024 * 1024 } = {}) {
    let eocd = -1;
    const lowest = Math.max(0, buffer.length - 0xFFFF - 22);
    for (let i = buffer.length - 22; i >= lowest; i -= 1) {
        if (buffer.readUInt32LE(i) === 0x06054B50) {
            eocd = i;
            break;
        }
    }
    if (eocd < 0) {
        throw new Error("not a zip archive (no end-of-central-directory record)");
    }
    const count = buffer.readUInt16LE(eocd + 10);
    const centralOffset = buffer.readUInt32LE(eocd + 16);
    if (count === 0xFFFF || centralOffset === 0xFFFFFFFF) {
        throw new Error("ZIP64 archives are not supported");
    }

    const entries = new Map();
    let total = 0;
    let p = centralOffset;
    for (let n = 0; n < count; n += 1) {
        if (p + 46 > buffer.length || buffer.readUInt32LE(p) !== 0x02014B50) {
            throw new Error("corrupt central directory");
        }
        const flags = buffer.readUInt16LE(p + 8);
        const method = buffer.readUInt16LE(p + 10);
        const compressedSize = buffer.readUInt32LE(p + 20);
        const size = buffer.readUInt32LE(p + 24);
        const nameLength = buffer.readUInt16LE(p + 28);
        const extraLength = buffer.readUInt16LE(p + 30);
        const commentLength = buffer.readUInt16LE(p + 32);
        const localOffset = buffer.readUInt32LE(p + 42);
        const name = buffer.toString("utf-8", p + 46, p + 46 + nameLength).replace(/\\/g, "/");
        p += 46 + nameLength + extraLength + commentLength;

        if (name.endsWith("/")) {
            continue;
        }
        if (flags & 1) {
            throw new Error(`${name} is encrypted`);
        }
        if (localOffset + 30 > buffer.length || buffer.readUInt32LE(localOffset) !== 0x04034B50) {
            throw new Error(`corrupt local header for ${name}`);
        }
        const start = localOffset + 30 + buffer.readUInt16LE(localOffset + 26) + buffer.readUInt16LE(localOffset + 28);
        const raw = buffer.subarray(start, start + compressedSize);
        if (raw.length !== compressedSize) {
            throw new Error(`${name} is truncated`);
        }
        total += size;
        if (total > maxTotalBytes) {
            throw new Error(`archive expands to more than ${maxTotalBytes} bytes`);
        }
        let data;
        if (method === 0) {
            data = Buffer.from(raw);
        } else if (method === 8) {
            data = zlib.inflateRawSync(raw, { maxOutputLength: Math.max(size, 1) });
        } else {
            throw new Error(`${name} uses unsupported compression method ${method}`);
        }
        if (data.length !== size) {
            throw new Error(`${name} inflated to ${data.length} bytes, header says ${size}`);
        }
        if (entries.has(name)) {
            throw new Error(`${name} appears twice`);
        }
        entries.set(name, data);
    }
    return entries;
}
