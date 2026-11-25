import { Buffer } from 'buffer';

const encodings = { ascii: true, utf8: true };

function supportedEncoding(encoding: string): 'ascii' | 'utf8' | undefined {
  const name = encoding.toLowerCase().replace(/[_-]/g, '');
  return name === 'ascii' || name === 'utf8' ? name : undefined;
}

function requireEncoding(encoding: string): 'ascii' | 'utf8' {
  const name = supportedEncoding(encoding);
  if (!name) throw new Error(`Encoding not recognized: ${encoding}`);
  return name;
}

export default {
  encodings,
  encodingExists: (encoding: string) => supportedEncoding(encoding) !== undefined,
  decode(bytes: Uint8Array, encoding: string): string {
    const name = requireEncoding(encoding);
    const buffer = Buffer.from(bytes);
    return name === 'ascii'
      ? buffer.toString('latin1').replace(/[\u0080-\u00ff]/g, '\uFFFD')
      : buffer.toString('utf8');
  },
  encode(value: string, encoding: string): Buffer {
    const name = requireEncoding(encoding);
    return Buffer.from(name === 'ascii' ? value.replace(/[^\x00-\x7f]/g, '?') : value, name);
  },
};
