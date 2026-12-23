package dev.sunbirdrc.registry.exception;

import dev.sunbirdrc.registry.sink.shard.Shard;

/**
 * A record was saved, but its credential could not be created or linked to it.
 * The record stays in the registry without a credential; it is signed by the next update.
 */
public class RecordSavedWithoutCredentialException extends CustomException {

	private static final long serialVersionUID = 3306618840217705213L;

	private final transient Shard shard;
	private final String entityType;
	private final String entityId;

	public RecordSavedWithoutCredentialException(Shard shard, String entityType, String entityId, String recordId, Throwable cause) {
		super(String.format("%s %s was saved, but its credential could not be created: %s. "
				+ "The record has no credential; update it to sign it.", entityType, recordId, cause.getMessage()));
		initCause(cause);
		this.shard = shard;
		this.entityType = entityType;
		this.entityId = entityId;
	}

	public Shard getShard() {
		return shard;
	}

	public String getEntityType() {
		return entityType;
	}

	/** The id of the record in its shard, without the shard label. */
	public String getEntityId() {
		return entityId;
	}
}
