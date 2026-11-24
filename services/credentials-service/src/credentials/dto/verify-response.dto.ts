export type StatusResult = 'OK' | 'FAILED' | 'NOT_CHECKED';

export class StatusDetail {
  purpose: string; // e.g. 'revocation'
  result: StatusResult;
  // Why a status is NOT_CHECKED (or FAILED). W3C Bitstring Status List error names:
  // STATUS_RETRIEVAL_ERROR, STATUS_VERIFICATION_ERROR, STATUS_LIST_LENGTH_ERROR,
  // MALFORMED_VALUE_ERROR, RANGE_ERROR. Ours: REVOKED, NO_STATUS_ENTRY, STATUS_DISABLED,
  // UNSUPPORTED_TYPE, UNSUPPORTED_FORMAT, REMOTE_LIST_NOT_SUPPORTED, DB_STATE (no status entry, stored state active).
  reason?: string;
}

export class VerifyChecks {
  proof?: string; // 'OK' | 'NOK'
  expired?: string; // 'OK' | 'NOK' (NOK = expired)
  validFrom?: string; // 'OK' | 'NOK' (NOK = not valid yet, beyond the allowed clock skew)
  replay?: string; // only when challenge/domain were supplied
  status?: StatusResult;
  statusAccepted?: boolean; // whether the verification policy accepts `status`
  statusDetails?: StatusDetail[];
  /** @deprecated use `status`. Omitted when status is NOT_CHECKED. */
  revoked?: string; // 'OK' | 'NOK'
}

export class VerifyCredentialResponse {
  verified?: boolean; // final verdict: proof, validity dates and status policy
  status?: string; // stored lifecycle state (verify-by-id only)
  checks?: [VerifyChecks];
  warnings?: string[];
  errors?: string[];
}
