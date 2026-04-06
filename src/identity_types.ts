/** Long-lived peer identity: public key + display name. */
export type Identity = {
  idPublicKey: string;
  name: string | null;
};
