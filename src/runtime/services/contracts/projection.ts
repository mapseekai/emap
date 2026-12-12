export interface ProjectionContract {
  setCRS(crs: string): void;
  reproject(targetCrs: string): Promise<void>;
}
