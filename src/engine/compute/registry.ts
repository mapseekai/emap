import type { ComputeBackend, ComputeRequest, ComputeService } from '../../domain/compute/contract';
import { ComputeMemory, datasetColumns } from './memory';
import { createAbortScope } from '../../shared/abort-scope';

/** Registration owns cancellation. A late result can never outlive the registration. */
export class ComputeRegistry implements ComputeService {
  constructor(readonly memory = new ComputeMemory(512 * 1024 ** 2)) {}
  private readonly providers = new Map<
    string,
    { backend: ComputeBackend; lifetime: AbortController }
  >();
  register(backend: ComputeBackend) {
    if (this.providers.has(backend.id)) throw new Error('Duplicate backend ' + backend.id);
    for (const { operation, version, semantics } of backend.capabilities) {
      for (const provider of this.providers.values()) {
        if (
          provider.backend.capabilities.some(
            (c) => c.operation === operation && c.version === version && c.semantics !== semantics,
          )
        )
          throw new Error('Operation semantics mismatch: ' + operation);
      }
    }
    const lifetime = new AbortController();
    this.providers.set(backend.id, { backend, lifetime });
    return () => {
      if (this.providers.get(backend.id)?.lifetime === lifetime) {
        this.providers.delete(backend.id);
        lifetime.abort();
      }
    };
  }

  private select(request: ComputeRequest) {
    request.signal?.throwIfAborted();
    const layer = new Map(request.input.layers.map((layer) => [layer.id, layer])).get(
      request.layerId,
    );
    if (!layer) throw new Error('Unknown native layer ' + request.layerId);
    const rejected: string[] = [];
    for (const { backend, lifetime } of this.providers.values()) {
      if (request.backend !== undefined && backend.id !== request.backend) continue;
      for (const capability of backend.capabilities) {
        if (capability.operation !== request.operation || capability.version !== request.version)
          continue;
        const reason = !capability.geometry.includes(layer.geometry_type)
          ? 'geometry'
          : request.location && capability.location !== request.location
            ? 'location'
            : request.topology && capability.topology !== request.topology
              ? 'topology'
              : request.precision && capability.precision !== request.precision
                ? 'precision'
                : layer.layout !== 'XY'
                  ? 'layout'
                  : undefined;
        if (reason) {
          rejected.push(backend.id + ' incompatible ' + reason);
          continue;
        }
        capability.validate?.(request, layer);
        return { backend, layer, lifetime, capability };
      }
    }
    throw new Error(
      `Unsupported ${request.operation}@${request.version} on ${request.backend ?? 'registered backends'}: ${rejected.join(', ') || 'operation unavailable'}`,
    );
  }
  plan(request: ComputeRequest) {
    const { backend, capability } = this.select(request);
    return { ...capability, backend: backend.id };
  }
  async run(request: ComputeRequest) {
    const { backend, layer, lifetime } = this.select(request);
    const scope = createAbortScope([request.signal, lifetime.signal]);
    let release: (() => void) | undefined;
    try {
      const columns = datasetColumns(request.input);
      if (request.mask) columns.push(...datasetColumns(request.mask));
      release = this.memory.pin('source', columns);
      const copies =
        layer.featureIds.length * 16 +
        Array.from(new Set(columns.map((view) => view.buffer))).reduce(
          (bytes, buffer) => bytes + buffer.byteLength,
          0,
        );
      const result = await this.memory.reserve('worker', copies, scope.signal, () =>
        backend.execute({ ...request, signal: scope.signal }, layer),
      );
      scope.signal.throwIfAborted();
      return result;
    } finally {
      release?.();
      scope.dispose();
    }
  }
}
