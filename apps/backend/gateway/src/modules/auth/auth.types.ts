/** Who is calling: attached to the request after authentication. */
export interface AuthContext {
  keyId: string;
  keyPrefix: string;
  teamId: string;
  teamName: string;
  rpm: number;
}

/** A key as stored, joined with its team. */
export interface ApiKeyRecord {
  keyId: string;
  keyPrefix: string;
  keyStatus: 'active' | 'revoked';
  teamId: string;
  teamName: string;
  teamStatus: 'active' | 'suspended';
  rpm: number;
}
