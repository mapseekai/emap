import { nodeHost } from '@mapseekai/tasklane/node';
import { serve } from '@mapseekai/tasklane/host';
import { handleSnapshot } from '../../../src/engine/worker/resident';
serve(nodeHost(), { datasetSnapshot: handleSnapshot });
