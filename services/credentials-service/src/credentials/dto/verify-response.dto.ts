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
  revoked?: string;
  suspended?: string;
  statusPolicy?: string;
}

export class StatusCheck {
  result: StatusResult;
  accepted: boolean;
  details: StatusDetail[];
}

export class VerifyCredentialResponse {
  verified?: boolean;
  status?: string;
  checks?: [VerifyChecks];
  statusCheck?: StatusCheck;
  warnings?: string[];
  errors?: string[];
}
