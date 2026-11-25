export const WKB_HEADER_BYTES = 5;

export interface WkbHeader {
  little: boolean;
  type: number;
  hasZ: boolean;
  hasM: boolean;
  dimensions: number;
  srid?: number;
}

export class WkbCursor {
  readonly view: DataView;
  offset = 0;

  constructor(
    bytes: Uint8Array,
    private readonly fail: (message: string) => never = (message) => {
      throw new Error(message);
    },
  ) {
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }

  requireBytes(size: number): void {
    if (!Number.isSafeInteger(size) || size < 0 || size > this.view.byteLength - this.offset)
      this.fail('truncated WKB');
  }

  readUint32(little: boolean): number {
    this.requireBytes(4);
    const value = this.view.getUint32(this.offset, little);
    this.offset += 4;
    return value;
  }

  readHeader(): WkbHeader {
    this.requireBytes(WKB_HEADER_BYTES);
    const order = this.view.getUint8(this.offset++);
    if (order !== 0 && order !== 1) this.fail(`invalid WKB byte order marker: ${order}`);
    const little = order === 1;
    const encoded = this.readUint32(little);
    if (encoded & 0x10000000) this.fail('unsupported WKB BBOX flag');
    const base = encoded & 0x0fffffff;
    const dimensionCode = Math.floor(base / 1000);
    if (dimensionCode > 3) this.fail('unsupported WKB dimension code');
    const hasZ = !!(encoded & 0x80000000) || dimensionCode === 1 || dimensionCode === 3;
    const hasM = !!(encoded & 0x40000000) || dimensionCode === 2 || dimensionCode === 3;
    return {
      little,
      type: base % 1000,
      hasZ,
      hasM,
      dimensions: 2 + Number(hasZ) + Number(hasM),
      srid: encoded & 0x20000000 ? this.readUint32(little) | 0 : undefined,
    };
  }
}
