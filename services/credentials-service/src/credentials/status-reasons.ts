export type StatusAction = 'REVOKE' | 'SUSPEND' | 'REINSTATE';

export const STATUS_ACTIONS: readonly StatusAction[] = ['REVOKE', 'SUSPEND', 'REINSTATE'];

export const NOTE_MAX_LENGTH = 500;

// recorded when the old DELETE route revokes: it carries no reason
export const LEGACY_DELETE_REASON = 'UNSPECIFIED';
