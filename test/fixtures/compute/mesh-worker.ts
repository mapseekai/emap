import { nodeHost } from '@mapseekai/tasklane/node';
import { serve } from '@mapseekai/tasklane/host';
import { buildDatasetJob } from '../../../src/engine/rendering/luma/dataset-job';
serve(nodeHost(), { geometry: buildDatasetJob });
