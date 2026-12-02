declare module 'bidi-js' {
  interface Embedding {
    levels: Uint8Array;
    paragraphs: { start: number; end: number; level: number }[];
  }
  const create: () => {
    getBidiCharTypeName(char: string): string;
    getMirroredCharacter(char: string): string | null;
    getEmbeddingLevels(text: string): Embedding;
    getReorderSegments(text: string, embedding: Embedding): [number, number][];
  };
  export default create;
}
