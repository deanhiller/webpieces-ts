/** Minimum retained raster structure. Independent reviewers still open/inspect the actual decoded render. */
export class VisualImageStructure {
    valid(bytes: Buffer): boolean {
        if (bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])))
            return this.png(bytes);
        if (bytes[0] === 255 && bytes[1] === 216) return this.jpeg(bytes);
        if (bytes.subarray(0, 4).toString() === 'RIFF') return this.webp(bytes);
        return false;
    }

    private png(bytes: Buffer): boolean {
        let offset = 8;
        let imageData = false;
        while (offset + 12 <= bytes.length) {
            const length = bytes.readUInt32BE(offset);
            const end = offset + 12 + length;
            if (end > bytes.length) return false;
            const type = bytes.subarray(offset + 4, offset + 8).toString();
            if (this.crc32(bytes.subarray(offset + 4, end - 4)) !== bytes.readUInt32BE(end - 4))
                return false;
            if (offset === 8 && (type !== 'IHDR' || length !== 13)) return false;
            if (
                type === 'IHDR' &&
                (offset !== 8 ||
                    bytes.readUInt32BE(offset + 8) === 0 ||
                    bytes.readUInt32BE(offset + 12) === 0)
            )
                return false;
            if (type === 'IDAT' && length > 0) imageData = true;
            if (type === 'IEND') return length === 0 && end === bytes.length && imageData;
            offset = end;
        }
        return false;
    }

    private crc32(bytes: Buffer): number {
        let crc = 0xffffffff;
        for (const byte of bytes) {
            crc ^= byte;
            for (let bit = 0; bit < 8; bit++)
                crc = (crc >>> 1) ^ ((crc & 1) === 1 ? 0xedb88320 : 0);
        }
        return (crc ^ 0xffffffff) >>> 0;
    }

    private jpeg(bytes: Buffer): boolean {
        if (bytes.length < 16 || bytes[bytes.length - 2] !== 255 || bytes[bytes.length - 1] !== 217)
            return false;
        let offset = 2;
        let dimensions = false;
        while (offset + 4 <= bytes.length) {
            if (bytes[offset] !== 255) return false;
            const marker = bytes[offset + 1];
            if (marker === 255) {
                offset++;
                continue;
            }
            const length = bytes.readUInt16BE(offset + 2);
            if (length < 2 || offset + 2 + length > bytes.length) return false;
            if (
                [192, 193, 194, 195, 197, 198, 199, 201, 202, 203, 205, 206, 207].includes(marker)
            ) {
                if (
                    length < 8 ||
                    bytes.readUInt16BE(offset + 5) === 0 ||
                    bytes.readUInt16BE(offset + 7) === 0
                )
                    return false;
                dimensions = true;
            }
            if (marker === 218) return dimensions && offset + 2 + length < bytes.length - 2;
            offset += 2 + length;
        }
        return false;
    }

    private webp(bytes: Buffer): boolean {
        if (
            bytes.length < 20 ||
            bytes.subarray(8, 12).toString() !== 'WEBP' ||
            bytes.readUInt32LE(4) + 8 !== bytes.length
        )
            return false;
        let offset = 12;
        let pixels = false;
        while (offset + 8 <= bytes.length) {
            const type = bytes.subarray(offset, offset + 4).toString();
            const length = bytes.readUInt32LE(offset + 4);
            const end = offset + 8 + length;
            if (end > bytes.length) return false;
            if (
                type === 'VP8 ' &&
                length >= 10 &&
                bytes.subarray(offset + 11, offset + 14).equals(Buffer.from([157, 1, 42]))
            )
                pixels =
                    (bytes.readUInt16LE(offset + 14) & 0x3fff) > 0 &&
                    (bytes.readUInt16LE(offset + 16) & 0x3fff) > 0;
            if (type === 'VP8L' && length >= 5 && bytes[offset + 8] === 47) pixels = true;
            offset = end + (length % 2);
        }
        return offset === bytes.length && pixels;
    }
}
