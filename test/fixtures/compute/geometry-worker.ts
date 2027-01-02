import { nodeHost } from '@mapseekai/tasklane/node';
import { serve } from '@mapseekai/tasklane/host';
import { handleGeometry } from '../../../src/runtime/worker/geometry-host';
serve(nodeHost(), { geometryOperation: handleGeometry });
