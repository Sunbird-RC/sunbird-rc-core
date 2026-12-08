export type StatusResult = 'OK' | 'FAILED' | 'NOT_CHECKED';

export class StatusDetail {
  purpose: string;
  result: StatusResult;
  reason?: string;
}

export class VerifyChecks {
  proof?: string;
  expired?: string;
  validFrom?: string;
  replay?: string;
  status?: StatusResult;
  statusAccepted?: boolean;
  statusDetails?: StatusDetail[];
  /** @deprecated use `status`. */
  revoked?: string;
}

export class VerifyCredentialResponse {
  verified?: boolean;
  status?: string;
  checks?: [VerifyChecks];
  warnings?: string[];
  errors?: string[];
}
