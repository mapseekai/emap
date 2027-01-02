import type { SymbolStyle, VectorLayerSpecification } from '@mapseekai/emap/contracts';

export interface SymbolControlTarget {
  getLayers(): readonly VectorLayerSpecification[];
  setLayerSymbol(id: string, symbol: SymbolStyle | null): void;
  setLayerVisibility(id: string, visibility: 'visible' | 'none'): void;
  getLabelFields(id: string): string[];
  readonly labelControlRevision: string;
  readonly labelStats?: {
    error?: string | null;
    pending?: boolean;
    placed?: number;
    collisionSkipped?: number;
    capacitySkipped?: number;
    atlasBytes?: number;
    glyphCount?: number;
    missingGlyphs?: number;
  };
  readonly iconStats?: {
    errors: readonly string[];
    pending: number;
    images: number;
    imageBytes: number;
    instances: number;
  };
}
