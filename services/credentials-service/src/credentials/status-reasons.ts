export type StatusAction = 'REVOKE' | 'SUSPEND' | 'REINSTATE';

export const STATUS_ACTIONS: readonly StatusAction[] = ['REVOKE', 'SUSPEND', 'REINSTATE'];

export const NOTE_MAX_LENGTH = 500;

export const LEGACY_DELETE_REASON = 'UNSPECIFIED';
