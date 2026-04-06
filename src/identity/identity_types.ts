export type Identity = {
  idPublicKey: string;
  name: string | null;
};
export interface ExternalIdentityState {
  identityByPublicKey: Record<string, Identity>;
  idToTrystero: Record<string, string>;
  trysteroToId: Record<string, string>;
}