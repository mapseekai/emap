import { expectTypeOf } from 'vitest';
import type { CapabilityRegistryContract } from '../../../src/runtime/services/capabilities';

declare const registry: CapabilityRegistryContract;

expectTypeOf(registry.execute('selection.getSelection')).toEqualTypeOf<Promise<unknown>>();
