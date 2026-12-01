import type { LocretApi } from '../../shared/contract';

declare global {
  interface Window {
    locret: LocretApi;
  }
}
