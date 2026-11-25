import type { FormatRegistryContract } from '../../domain/source/format-registry';
export type {
  DatasetFormatPlugin,
  ExportedFormatFile,
  FormatRegistryContract,
} from '../../domain/source/format-registry';

declare module 'cordis' {
  interface Context {
    formats: FormatRegistryContract;
  }
}
