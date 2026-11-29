package codexia.deployment.continuity

import rego.v1

# StrictDoc owns the normative requirements; this Rego module alone owns
# executable checkpoint policy. No parallel JSON policy or JS evaluator exists.
# IDs are traceability references, not certificates of temporal safety.
dlv_ids := {
    "first-activation": ["DLV-R6-01"],
    "better-auth-activation": ["DLV-R6-01"],
    "same-digest-reapply": ["DLV-R8-01"],
    "better-auth-same-digest": ["DLV-R8-01", "DLV-R8-13"],
    "missing-executor": ["DLV-R8-06"],
    "private-backup-socket-restart": ["DLV-R8-08"],
    "console-unconfigured": ["DLV-R8-07"],
    "compatible-update": ["DLV-R8-04", "DLV-R8-12"],
    "better-auth-compatible-update": ["DLV-R8-04", "DLV-R8-13"],
    "failed-candidate-rollback": ["DLV-R8-14"],
    "better-auth-rollback": ["DLV-R8-14"],
    "interrupted-recovery": ["DLV-R8-15"],
    "backup-interruption-recovery": ["DLV-REC-04"],
    "required-off-vm-backup-failure": ["DLV-R8-11"],
}

# Descriptive groups eliminate repetitive conditions without introducing a
# JSON-based interpreter or a new configurable comparison DSL.
same_writer := {"same-digest-reapply", "better-auth-same-digest",
    "missing-executor", "console-unconfigured"}
compatible_update := {"compatible-update", "better-auth-compatible-update"}
rollback := {"failed-candidate-rollback", "better-auth-rollback"}
recovered := {"interrupted-recovery", "backup-interruption-recovery",
    "required-off-vm-backup-failure"}

default allow := false

decision := {
    "allow": allow,
    "dlvIds": object.get(dlv_ids, input.checkpoint, []),
}

snapshot_valid(s) if {
    is_object(s)
    every field in ["apiContainer", "apiImage", "apiHealth", "apiUnit",
        "quadletSha", "releaseSha", "dbContainer", "dbImage", "databaseSentinel"] {
        is_string(s[field])
        s[field] != ""
    }
    is_number(s.apiWriterCount)
    s.apiWriterCount >= 0
    floor(s.apiWriterCount) == s.apiWriterCount
    is_object(s.volumes)
    every volume in ["postgres", "data", "history"] {
        is_object(s.volumes[volume])
        every field in ["name", "mountpoint", "createdAt"] {
            is_string(s.volumes[volume][field])
            s.volumes[volume][field] != ""
        }
    }
}

base_valid if {
    dlv_ids[input.checkpoint]
    snapshot_valid(input.current)
    is_string(input.expectedImageId)
    input.expectedImageId != ""
    input.current.apiHealth == "healthy"
    input.current.apiUnit == "active"
    input.current.apiWriterCount == 1
    input.current.apiImage == input.expectedImageId
    input.checkpoint in {"first-activation", "same-digest-reapply"}
    input.current.databaseSentinel == "not-created"
}

base_valid if {
    dlv_ids[input.checkpoint]
    snapshot_valid(input.current)
    is_string(input.expectedImageId)
    input.expectedImageId != ""
    input.current.apiHealth == "healthy"
    input.current.apiUnit == "active"
    input.current.apiWriterCount == 1
    input.current.apiImage == input.expectedImageId
    input.checkpoint not in {"first-activation", "same-digest-reapply"}
    input.current.databaseSentinel == "preserved"
}

previous_valid if {
    snapshot_valid(input.previous)
    input.current.dbImage == input.previous.dbImage
    input.current.volumes == input.previous.volumes
}

db_identity_unchanged if {
    input.current.dbContainer == input.previous.dbContainer
}

release_unchanged if {
    input.current.quadletSha == input.previous.quadletSha
    input.current.releaseSha == input.previous.releaseSha
}

writer_unchanged if {
    input.current.apiContainer == input.previous.apiContainer
    input.current.apiImage == input.previous.apiImage
}

# The initial activation is the only checkpoint without a predecessor.
transition_valid if {
    input.checkpoint in {"first-activation", "better-auth-activation"}
    input.previous == null
}

# Reapply or refusal must not mutate the admitted writer/release.
transition_valid if {
    input.checkpoint in same_writer
    previous_valid
    db_identity_unchanged
    release_unchanged
    writer_unchanged
}

# A compatible update must activate a different admitted image and release.
transition_valid if {
    input.checkpoint in compatible_update
    previous_valid
    db_identity_unchanged
    input.current.apiContainer != input.previous.apiContainer
    input.current.apiImage != input.previous.apiImage
    input.current.quadletSha != input.previous.quadletSha
    input.current.releaseSha != input.previous.releaseSha
}

# Failed candidate rollback recreates the prior admitted writer image.
transition_valid if {
    input.checkpoint in rollback
    previous_valid
    db_identity_unchanged
    input.current.apiContainer != input.previous.apiContainer
    input.current.apiImage == input.previous.apiImage
    release_unchanged
}

# Explicit private backup socket maintenance recreates both containers.
transition_valid if {
    input.checkpoint == "private-backup-socket-restart"
    previous_valid
    input.current.dbContainer != input.previous.dbContainer
    input.current.apiContainer != input.previous.apiContainer
    input.current.apiImage == input.previous.apiImage
    release_unchanged
}

# Recovery can recreate the old writer; only its admitted identity must stay.
transition_valid if {
    input.checkpoint in recovered
    previous_valid
    db_identity_unchanged
    input.current.apiImage == input.previous.apiImage
    release_unchanged
}

allow if {
    base_valid
    transition_valid
}
